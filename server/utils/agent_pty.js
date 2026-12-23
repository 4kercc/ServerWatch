const crypto = require('crypto')
const taskService = require('../models/task')
const { WebSocketServer } = require('ws')

// Agent PTY 反向 WebSocket 会话管理：
// 浏览器 <-> /api/terminal/ws (mode=pty) <-> 本模块 <-> /api/agent-pty/ws <-> 目标机 python3 PTY 桥接脚本

const CONNECT_TIMEOUT_MS = 45000
const SESSION_IDLE_MS = 10 * 60 * 1000
const RECONNECT_TTL_MS = 60 * 60 * 1000

const sessions = new Map() // sessionId -> session

// 纯标准库 Python3 脚本：在目标机本地 openpty 运行 /bin/bash，与面板建立 WebSocket 长连接
const PY_BRIDGE = [
  'import sys, os, socket, ssl, base64, struct, select, pty, fcntl, termios, time, signal, urllib.parse',
  '',
  'def ws_connect(url, tok):',
  '    u = urllib.parse.urlparse(url)',
  '    sec = (u.scheme == "wss")',
  '    port = u.port or (443 if sec else 80)',
  '    s = socket.create_connection((u.hostname, port), timeout=15)',
  '    if sec:',
  '        ctx = ssl.create_default_context()',
  '        ctx.check_hostname = False',
  '        ctx.verify_mode = ssl.CERT_NONE',
  '        s = ctx.wrap_socket(s, server_hostname=u.hostname)',
  '    key = base64.b64encode(os.urandom(16)).decode()',
  '    p = (u.path or "/") + "?" + (u.query + "&" if u.query else "") + "token=" + tok',
  '    req = "GET " + p + " HTTP/1.1\\r\\nHost: " + u.hostname + "\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: " + key + "\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n"',
  '    s.sendall(req.encode())',
  '    buf = b""',
  '    while b"\\r\\n\\r\\n" not in buf:',
  '        ch = s.recv(4096)',
  '        if not ch: raise Exception("handshake closed")',
  '        buf += ch',
  '    head, rest = buf.split(b"\\r\\n\\r\\n", 1)',
  '    line0 = head.split(b"\\r\\n")[0]',
  '    if b"101" not in line0: raise Exception("handshake failed")',
  '    return s, rest',
  '',
  'def ws_send(s, payload, opcode=2):',
  '    # RFC6455: 客户端发往服务端的帧必须带 MASK',
  '    b1 = 128 | opcode',
  '    n = len(payload)',
  '    hdr = bytearray([b1])',
  '    if n < 126: hdr.append(128 | n)',
  '    elif n < 65536: hdr.append(128 | 126); hdr.extend(struct.pack("!H", n))',
  '    else: hdr.append(128 | 127); hdr.extend(struct.pack("!Q", n))',
  '    mkey = os.urandom(4)',
  '    hdr.extend(mkey)',
  '    pb = bytearray(payload)',
  '    for i in range(n): pb[i] ^= mkey[i % 4]',
  '    s.sendall(bytes(hdr) + bytes(pb))',
  '',
  'def ws_recv_exact(s, n):',
  '    out = b""',
  '    while len(out) < n:',
  '        ch = s.recv(n - len(out))',
  '        if not ch: raise Exception("closed")',
  '        out += ch',
  '    return out',
  '',
  'def ws_recv_frame(s, first_buf):',
  '    # 返回 (opcode, payload, remaining_buf)',
  '    buf = first_buf',
  '    while len(buf) < 2:',
  '        ch = s.recv(65536)',
  '        if not ch: raise Exception("closed")',
  '        buf += ch',
  '    b0, b1 = buf[0], buf[1]',
  '    opcode = b0 & 15',
  '    masked = (b1 & 128) != 0',
  '    n = b1 & 127',
  '    pos = 2',
  '    if n == 126:',
  '        while len(buf) < pos + 2: buf += s.recv(65536)',
  '        n = struct.unpack("!H", buf[pos:pos+2])[0]; pos += 2',
  '    elif n == 127:',
  '        while len(buf) < pos + 8: buf += s.recv(65536)',
  '        n = struct.unpack("!Q", buf[pos:pos+8])[0]; pos += 8',
  '    need = pos + (4 if masked else 0) + n',
  '    while len(buf) < need:',
  '        ch = s.recv(65536)',
  '        if not ch: raise Exception("closed")',
  '        buf += ch',
  '    payload = buf[pos:need]',
  '    rest = buf[need:]',
  '    if masked:',
  '        mkey = payload[:4]',
  '        data = payload[4:]',
  '        payload = bytes(bytearray([c ^ mkey[i % 4] for i, c in enumerate(bytearray(data))]))',
  '    return opcode, payload, rest',
  '',
  'def resize_pty(fd, cols, rows):',
  '    try:',
  '        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(1, rows), max(1, cols), 0, 0))',
  '    except Exception:',
  '        pass',
  '',
  'def main():',
  '    url = sys.argv[1]',
  '    launch_tok = sys.argv[2]',
  '    re_tok = sys.argv[3]',
  '    pid, master = pty.fork()',
  '    if pid == 0:',
  '        os.environ["TERM"] = "xterm-256color"',
  '        shell = "/bin/bash" if os.path.exists("/bin/bash") else "/bin/sh"',
  '        try: os.execvp(shell, [shell, "-l"])',
  '        except Exception: os.execvp("/bin/sh", ["/bin/sh"])',
  '    fcntl.fcntl(master, fcntl.F_SETFL, os.O_NONBLOCK)',
  '    signal.signal(signal.SIGPIPE, signal.SIG_IGN)',
  '    tok = launch_tok',
  '    first = True',
  '    start_ts = time.time()',
  '    while time.time() - start_ts < 3000:',
  '        s = None',
  '        try:',
  '            s, first_buf = ws_connect(url, tok if first else re_tok)',
  '            first = False',
  '            tok = re_tok',
  '            ws_send(s, b"\\x04ready", 2)',
  '            buf = first_buf',
  '            child_dead = False',
  '            while True:',
  '                rlist = [s] if child_dead else [s, master]',
  '                r, _, _ = select.select(rlist, [], [], 15.0)',
  '                if not r:',
  '                    # 发心跳保活，确认服务端在线',
  '                    ws_send(s, b"ping", 9)',
  '                    continue',
  '                if master in r:',
  '                    try:',
  '                        data = os.read(master, 32768)',
  '                    except OSError:',
  '                        data = b""',
  '                    if data:',
  '                        ws_send(s, b"\\x01" + data, 2)',
  '                    else:',
  '                        ws_send(s, b"\\x03", 2)',
  '                        child_dead = True',
  '                        raise Exception("shell exited")',
  '                if s in r:',
  '                    try:',
  '                        opcode, payload, buf = ws_recv_frame(s, buf)',
  '                    except Exception as e:',
  '                        raise',
  '                    if opcode == 8:',
  '                        raise SystemExit(0)',
  '                    elif opcode == 9:',
  '                        ws_send(s, payload, 10)',
  '                    elif opcode == 2 and len(payload) >= 1:',
  '                        kind = payload[0]',
  '                        if kind == 1:',
  '                            body = payload[1:]',
  '                            if body:',
  '                                try: os.write(master, body)',
  '                                except OSError: pass',
  '                        elif kind == 2 and len(payload) >= 5:',
  '                            cols, rows = struct.unpack("!HH", payload[1:5])',
  '                            resize_pty(master, cols, rows)',
  '                        elif kind == 3:',
  '                            raise SystemExit(0)',
  '        except SystemExit:',
  '            break',
  '        except Exception:',
  '            try:',
  '                if s: s.close()',
  '            except Exception: pass',
  '            # 若 PTY 子进程已退出则不再重连',
  '            try:',
  '                wpid, _ = os.waitpid(pid, os.WNOHANG)',
  '                if wpid == pid: break',
  '            except Exception: pass',
  '            time.sleep(2)',
  '        finally:',
  '            pass',
  '    try: os.kill(pid, 9)',
  '    except Exception: pass',
  '',
  'if __name__ == "__main__":',
  '    main()'
].join('\n')

function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex')
}

// 启动一个目标机 PTY 会话：通过现有探针 exec 任务下发脚本并后台拉起
async function startPtySession(node, origin) {
  const sessionId = randomToken(12)
  const launchToken = randomToken(16)
  const reconnectToken = randomToken(16)

  const session = {
    id: sessionId,
    nodeToken: node.id,
    label: node.label || node.ip,
    ip: node.ip,
    launchToken,
    reconnectToken,
    agentWs: null,
    clients: new Set(),
    readyCallbacks: [],
    launchedAt: Date.now(),
    lastActivity: Date.now(),
    closed: false,
    attached: false
  }
  sessions.set(sessionId, session)

  const proto = origin.startsWith('https:') ? 'wss' : 'ws'
  const wsBase = `${proto}://${origin.replace(/^https?:\/\//, '')}`

  // 把脚本写入 /tmp 再后台执行；使用 base64 避免任何转义问题
  const b64Script = Buffer.from(PY_BRIDGE, 'utf8').toString('base64')
  const scriptPath = `/tmp/.swpty_${sessionId}.py`
  const wsUrl = `${wsBase}/api/agent-pty/ws`
  const launchCmd = [
    `echo '${b64Script}' | base64 -d > ${scriptPath} && chmod 700 ${scriptPath}`,
    `command -v python3 >/dev/null 2>&1 || { echo "__SW_NO_PYTHON3__"; exit 3; }`,
    `(nohup python3 ${scriptPath} '${wsUrl}' '${launchToken}' '${reconnectToken}' >/tmp/.swpty_${sessionId}.log 2>&1 &)`
  ].join('\n')

  await taskService.createTask({
    batchId: 'pty_' + Date.now(),
    nodeId: node.id,
    type: 'exec',
    payload: { command: launchCmd, timeout: 30 }
  })

  return session
}

function encodeInputFrame(data) {
  const body = Buffer.from(String(data || ''), 'utf8')
  return Buffer.concat([Buffer.from([0x01]), body])
}

function encodeResizeFrame(cols, rows) {
  const b = Buffer.alloc(5)
  b[0] = 0x02
  b.writeUInt16BE(Math.max(20, Math.min(400, cols || 80)), 1)
  b.writeUInt16BE(Math.max(5, Math.min(200, rows || 24)), 3)
  return b
}

function sendToClient(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)) } catch (e) {}
  }
}

function broadcast(session, obj) {
  for (const ws of session.clients) sendToClient(ws, obj)
}

// 绑定浏览器 WebSocket 到 PTY 会话
function attachBrowser(ws, session, common) {
  session.clients.add(ws)
  session.lastActivity = Date.now()

  const onAgentReady = () => {
    if (!session.attached) {
      session.attached = true
      broadcast(session, { type: 'pty_attached', message: 'Agent PTY 长连接已建立' })
    }
    sendToClient(ws, { type: 'ready', mode: 'pty', node: session.label, ip: session.ip })
  }

  if (session.agentWs && session.agentWs.readyState === 1 && session.attached) {
    onAgentReady()
    sendToClient(ws, { type: 'info', message: '已重连到现有 PTY 会话' })
  } else {
    sendToClient(ws, { type: 'info', message: '正在通过探针任务下发 PTY 桥接脚本，目标机将主动回连面板（通常需 5~15 秒）...' })
    session.readyCallbacks.push(onAgentReady)
  }

  // 超时提示：若 45 秒未回连（可能目标机无 python3 或网络不通），给出明确提示并保留回退控制台入口
  const failTimer = setTimeout(() => {
    if (!session.attached && session.clients.has(ws)) {
      sendToClient(ws, {
        type: 'pty_unavailable',
        message: '目标机未在 45 秒内回连 PTY 桥（可能未安装 python3，或目标机无法访问面板端口）。可点击下方「回退到命令控制台」使用普通命令执行模式。'
      })
    }
  }, CONNECT_TIMEOUT_MS)

  ws.on('message', (raw) => {
    common && common.resetIdle && common.resetIdle()
    session.lastActivity = Date.now()
    let msg
    try { msg = JSON.parse(String(raw)) } catch (e) { return }
    if (!session.agentWs || session.agentWs.readyState !== 1) return
    try {
      if (msg.type === 'input' && typeof msg.data === 'string') {
        session.agentWs.send(encodeInputFrame(msg.data))
      } else if (msg.type === 'resize') {
        session.agentWs.send(encodeResizeFrame(parseInt(msg.cols, 10) || 80, parseInt(msg.rows, 10) || 24))
      }
    } catch (e) {}
  })

  ws.on('close', () => {
    clearTimeout(failTimer)
    session.clients.delete(ws)
    session.lastActivity = Date.now()
    // 若没有任何浏览器在线且超过空闲时间再清理脚本
  })
}

function attachToServer(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 })

  server.on('upgrade', (req, socket, head) => {
    let url
    try { url = new URL(req.url, 'http://localhost') } catch (e) { return }
    if (url.pathname !== '/api/agent-pty/ws') return

    const token = url.searchParams.get('token') || ''
    let session = null

    // 1) 首次回连：使用一次性 launchToken
    for (const s of sessions.values()) {
      if (s.launchToken === token && !s.agentWs) {
        session = s
        s.launchToken = null // 一次性令牌立即失效
        break
      }
    }
    // 2) 断线重连：使用 reconnectToken（仅在会话未关闭且旧连接已断开时允许）
    if (!session) {
      for (const s of sessions.values()) {
        if (!s.closed && s.reconnectToken === token && (!s.agentWs || s.agentWs.readyState !== 1)) {
          session = s
          break
        }
      }
    }

    if (!session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    wss.handleUpgrade(req, socket, head, (agentWs) => {
      session.agentWs = agentWs
      session.lastActivity = Date.now()
      session.attached = false

      // 连接刚建立时发送初始尺寸给 PTY，然后通知所有浏览器 ready
      const readyCallbacks = session.readyCallbacks.splice(0)
      readyCallbacks.forEach((fn) => { try { fn() } catch (e) {} })
      if (!session.attached) {
        session.attached = true
        broadcast(session, { type: 'ready', mode: 'pty', node: session.label, ip: session.ip })
      }

      agentWs.on('message', (data, isBinary) => {
        session.lastActivity = Date.now()
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
        if (!buf.length) return
        // 文本帧兜底
        if (!isBinary) {
          const text = buf.toString('utf8')
          if (text.startsWith('{')) {
            try {
              const m = JSON.parse(text)
              if (m.type === 'info') broadcast(session, { type: 'info', message: m.message })
            } catch (e) {}
          }
          return
        }
        const kind = buf[0]
        if (kind === 0x01) {
          // PTY 输出：以 base64 广播给所有浏览器（前端转 Uint8Array 直接 term.write，避免 UTF-8 截断乱码）
          broadcast(session, { type: 'output_b64', data: buf.subarray(1).toString('base64') })
        } else if (kind === 0x03) {
          broadcast(session, { type: 'exit', message: '远端 Shell 已退出' })
          try { agentWs.close() } catch (e) {}
        } else if (kind === 0x04) {
          // 已就绪标记（忽略，ready 已在上面广播）
        }
      })

      agentWs.on('close', (code, reason) => {
        console.log('[PTY] agentWs closed:', code, String(reason), 'session:', session.id)
        if (session.agentWs === agentWs) session.agentWs = null
        // 通知浏览器暂时断线（Python 脚本会 2 秒后自动重连，30 分钟内会话保留）
        broadcast(session, { type: 'info', message: 'PTY 通道暂时断开，正在自动重连...' })
      })

      agentWs.on('error', (e) => console.log('[PTY] agentWs error:', e.message))
    })
  })

  // 定期清理已结束会话并踢出死连接
  setInterval(() => {
    const now = Date.now()
    for (const [id, s] of sessions.entries()) {
      if (s.closed) { sessions.delete(id); continue }
      // 超时时间判定
      const expired = s.clients.size === 0
        ? (now - s.lastActivity > SESSION_IDLE_MS)
        : (now - s.lastActivity > RECONNECT_TTL_MS * 2)
      if (expired || now - s.launchedAt > 24 * 3600 * 1000) {
        try { if (s.agentWs) s.agentWs.close(1000, 'expired') } catch (e) {}
        sessions.delete(id)
      }
    }
  }, 60000)
}

function closeSessionByNodeClient(session, reason) {
  if (!session) return
  session.closed = true
  broadcast(session, { type: 'exit', message: reason || '会话已关闭' })
  for (const ws of session.clients) {
    try { ws.close(1000, 'closed') } catch (e) {}
  }
  try { if (session.agentWs) session.agentWs.close(1000, 'closed') } catch (e) {}
}

function detachBrowser(ws, session) {
  if (!session) return
  session.clients.delete(ws)
  session.lastActivity = Date.now()
}

module.exports = { _PY_BRIDGE: PY_BRIDGE, startPtySession, attachBrowser, detachBrowser, attachToServer, closeSessionByNodeClient }
