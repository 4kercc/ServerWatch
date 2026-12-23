const crypto = require('crypto')
const { Client } = require('ssh2')
const { WebSocketServer } = require('ws')
const nodeService = require('../models/node')
const taskService = require('../models/task')
const commandGuard = require('./command_guard')
const vault = require('./vault')
const config = require('../config')

const TICKET_TTL_MS = 30 * 1000 // 票据 30 秒一次性有效
const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const MAX_SESSION_MS = 2 * 60 * 60 * 1000

const tickets = new Map()
const activeClients = new Set()

let wss = null

function cleanupTickets() {
  const now = Date.now()
  for (const [k, v] of tickets) {
    if (!v || v.expires < now) tickets.delete(k)
  }
}

// 改密/密钥轮换时调用：清空全部票据并关闭所有活动连接
function revokeAll() {
  tickets.clear()
  for (const ws of activeClients) {
    try {
      ws.send(JSON.stringify({ type: 'error', message: '安全策略已变更，会话已强制撤销' }))
      ws.close(4401, 'revoked')
    } catch (e) {}
  }
  activeClients.clear()
}

async function createTicket(ctx) {
  const cfg = config.data()
  if (!cfg.security_policy || cfg.security_policy.terminal_allow_ssh !== true) {
    ctx.status = 403
    ctx.body = { status: 403, message: '远程交互终端当前已被安全策略禁用' }
    return
  }

  const body = ctx.request.body || {}
  const nodeId = body.node_id || body.nodeId
  const mode = body.mode === 'agent' ? 'agent' : (body.mode === 'pty' ? 'pty' : 'ssh')

  // Agent PTY 反向长连接仍关闭；探针命令控制台（逐条命令下发 + 高危确认）开放
  if (mode === 'pty') {
    ctx.status = 403
    ctx.body = { status: 403, message: 'Agent PTY 长连接当前关闭，可选择探针命令控制台或 SSH 终端' }
    return
  }

  const node = await nodeService.getNodeMetaById(nodeId)
  if (!node) {
    ctx.status = 404
    ctx.body = { status: 404, message: '节点不存在' }
    return
  }
  if (mode === 'ssh' && !node.ssh_password && !node.ssh_key) {
    ctx.status = 400
    ctx.body = { status: 400, message: '该节点未配置 SSH 凭据，无法使用 SSH 终端' }
    return
  }
  if (mode === 'agent') {
    const ver = parseInt((node.snapshot || {}).agent_version, 10) || 0
    if (!node.installed || ver < 2) {
      ctx.status = 400
      ctx.body = { status: 400, message: '该节点探针版本过低或未安装（需新版探针 v4），请先通过「探针一键升级」升级探针' }
      return
    }
  }

  cleanupTickets()
  const ticket = crypto.randomBytes(24).toString('hex')
  tickets.set(ticket, {
    nodeId: node.id,
    mode,
    account: ctx.authData && ctx.authData.account,
    jti: ctx.authData && ctx.authData.jti,
    exp: ctx.authData && ctx.authData.exp,
    expires: Date.now() + TICKET_TTL_MS
  })

  ctx.body = {
    status: 0,
    message: '',
    data: {
      ticket,
      mode,
      node: { id: node.index_id || node.id, label: node.label || '', ip: node.ip || '' }
    }
  }
}

function send(ws, payload) {
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify(payload)) } catch (e) {}
  }
}

function resolvePlainAuth(node) {
  const dec = (v, field) => {
    if (!v) return ''
    const str = String(v)
    if (!vault.isEncrypted(str)) return str
    return vault.decryptSecret(str, 'node:' + node.id + ':' + field)
  }
  return { pass: dec(node.ssh_password, 'ssh_password'), key: dec(node.ssh_key, 'ssh_key') }
}

function setupCommon(ws) {
  activeClients.add(ws)
  ws.isAlive = true
  ws.on('pong', () => { ws.isAlive = true })

  let idleTimer = null
  let maxTimer = null
  const closeAll = () => {
    if (idleTimer) clearTimeout(idleTimer)
    if (maxTimer) clearTimeout(maxTimer)
    activeClients.delete(ws)
  }
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      send(ws, { type: 'error', message: '终端会话空闲超时，已自动断开' })
      try { ws.close(4000, 'idle timeout') } catch (e) {}
    }, IDLE_TIMEOUT_MS)
  }
  resetIdle()
  maxTimer = setTimeout(() => {
    send(ws, { type: 'error', message: '终端会话已达到 2 小时上限，已自动断开' })
    try { ws.close(4001, 'max session') } catch (e) {}
  }, MAX_SESSION_MS)

  ws.on('close', closeAll)
  return { resetIdle, closeAll }
}

function startSshSession(ws, node, common, authExpSec) {
  const client = new Client()
  let stream = null
  let finished = false

  const loginLeftMs = authExpSec ? (authExpSec * 1000 - Date.now()) : MAX_SESSION_MS
  const authTimer = setTimeout(() => {
    send(ws, { type: 'error', message: '登录会话到期，终端已断开，请重新登录' })
    try { ws.close(4401, 'login expired') } catch (e) {}
  }, Math.max(1000, Math.min(loginLeftMs, MAX_SESSION_MS)))

  const cleanup = () => {
    clearTimeout(authTimer)
    if (finished) return
    finished = true
    try { if (stream) stream.close() } catch (e) {}
    try { client.end() } catch (e) {}
    common.closeAll()
  }
  ws.on('close', cleanup)

  client.on('ready', () => {
    client.shell({ term: 'xterm-256color', cols: 100, rows: 30 }, (err, s) => {
      if (err) {
        send(ws, { type: 'error', message: '打开远程 Shell 失败: ' + err.message })
        try { ws.close() } catch (e) {}
        return
      }
      stream = s
      send(ws, { type: 'ready', mode: 'ssh', node: node.label, ip: node.ip })
      s.on('data', (d) => send(ws, { type: 'output', data: d.toString('utf8') }))
      if (s.stderr) s.stderr.on('data', (d) => send(ws, { type: 'output', data: d.toString('utf8') }))
      s.on('close', () => { send(ws, { type: 'exit' }); try { ws.close() } catch (e) {} cleanup() })

      ws.on('message', (raw) => {
        common.resetIdle()
        let msg
        try { msg = JSON.parse(String(raw)) } catch (e) { return }
        if (msg.type === 'input' && typeof msg.data === 'string' && stream) {
          try { stream.write(msg.data) } catch (e) {}
        } else if (msg.type === 'resize' && stream) {
          const cols = Math.max(20, Math.min(400, parseInt(msg.cols, 10) || 100))
          const rows = Math.max(5, Math.min(200, parseInt(msg.rows, 10) || 30))
          try { stream.setWindow(rows, cols, 0, 0) } catch (e) {}
        }
      })
    })
  })

  client.on('error', (err) => { send(ws, { type: 'error', message: 'SSH 连接失败: ' + err.message }); cleanup() })
  client.on('close', () => { if (!finished) send(ws, { type: 'exit' }); cleanup() })

  try {
    const auth = resolvePlainAuth(node)
    const conn = {
      host: node.ip,
      port: node.ssh_port || 22,
      username: node.ssh_user || 'root',
      readyTimeout: 15000,
      keepaliveInterval: 10000,
      keepaliveCountMax: 3
    }
    if (auth.pass) conn.password = auth.pass
    else conn.privateKey = auth.key
    client.connect(conn)
  } catch (e) {
    send(ws, { type: 'error', message: 'SSH 连接异常: ' + e.message })
    cleanup()
  }
}

const AGENT_CONSOLE_TIMEOUT = 60
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function startAgentSession(ws, node, common, account) {
  let busy = false
  let currentTaskId = 0

  send(ws, { type: 'ready', mode: 'agent', node: node.label, ip: node.ip })

  ws.on('close', () => {
    if (currentTaskId) {
      taskService.completeTask(currentTaskId, 'cancelled', '', '终端会话已关闭').catch(() => {})
    }
  })

  ws.on('message', async (raw) => {
    common.resetIdle()
    let msg
    try { msg = JSON.parse(String(raw)) } catch (e) { return }
    if (msg.type === 'resize') return
    if (msg.type !== 'exec') return
    if (busy) {
      send(ws, { type: 'result', status: 'error', output: '', error: '上一条命令仍在执行，请稍候', duration_ms: 0 })
      return
    }
    const command = String(msg.command || '').trim()
    if (!command) return

    // 高危命令拦截：验证绑定当前操作者与单节点的确认令牌
    const scopeHash = commandGuard.hashText(String(node.id) + '|')
    const action = 'agent_console'
    const risk = commandGuard.inspectCommand(command)
    if (risk.blocked) {
      const ok = commandGuard.consumeChallenge(msg.confirm_token, {
        account: account || '', scopeHash, action, contentHash: commandGuard.hashText(command)
      })
      if (!ok) {
        send(ws, { type: 'confirm_required', command, message: '检测到高危命令：' + (risk.reasons || []).join('、') })
        return
      }
    }

    const timeoutSec = Math.max(1, Math.min(300, parseInt(msg.timeout, 10) || AGENT_CONSOLE_TIMEOUT))
    busy = true
    send(ws, { type: 'busy' })
    const startedAt = Date.now()
    try {
      currentTaskId = await taskService.createTask({
        batchId: 'term_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'),
        nodeId: node.id,
        type: 'exec',
        payload: { command, timeout: timeoutSec, guard_verified: true }
      })
      if (!currentTaskId) {
        send(ws, { type: 'result', status: 'error', output: '', error: '任务入队失败（Agent 通道可能已关闭）', duration_ms: 0 })
        return
      }
      const deadline = Date.now() + (timeoutSec + 90) * 1000
      while (Date.now() < deadline) {
        await sleep(1000)
        const task = await taskService.getTask(currentTaskId)
        if (!task) break
        if (['success', 'error', 'timeout', 'cancelled'].includes(task.status)) {
          send(ws, {
            type: 'result',
            status: task.status,
            output: task.output || '',
            error: task.error || '',
            duration_ms: Date.now() - startedAt
          })
          return
        }
      }
      await taskService.completeTask(currentTaskId, 'timeout', '', '等待探针执行超时')
      send(ws, { type: 'result', status: 'timeout', output: '', error: '等待探针执行超时（探针可能离线）', duration_ms: Date.now() - startedAt })
    } catch (e) {
      send(ws, { type: 'result', status: 'error', output: '', error: e.message || '执行异常', duration_ms: Date.now() - startedAt })
    } finally {
      busy = false
      currentTaskId = 0
    }
  })
}

async function handleConnection(ws, info) {
  const common = setupCommon(ws)
  const node = await nodeService.getNodeMetaById(info.nodeId)
  if (!node) { send(ws, { type: 'error', message: '节点不存在' }); try { ws.close() } catch (e) {} return }
  if (info.mode === 'agent') {
    startAgentSession(ws, node, common, info.account)
  } else {
    startSshSession(ws, node, common, info.exp)
  }
}

function attach(server) {
  if (!server || wss) return
  wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })

  server.on('upgrade', (req, socket, head) => {
    let url
    try { url = new URL(req.url, 'http://localhost') } catch (e) { socket.destroy(); return }
    if (url.pathname !== '/api/terminal/ws') return

    // Origin 严格同源校验
    const origin = String(req.headers.origin || '')
    let originOk = false
    try {
      const cfg = config.data()
      const u = new URL(origin)
      originOk = u.protocol === 'https:' && (origin === cfg.public_url || u.host === String(req.headers.host || ''))
    } catch (e) {}
    if (!originOk) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }

    const ticket = url.searchParams.get('ticket') || ''
    const info = tickets.get(ticket)
    if (!info || info.expires < Date.now() || (info.exp && info.exp * 1000 < Date.now())) {
      tickets.delete(ticket)
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    tickets.delete(ticket)

    wss.handleUpgrade(req, socket, head, (ws) => {
      handleConnection(ws, info).catch((e) => {
        send(ws, { type: 'error', message: '终端初始化失败: ' + e.message })
        try { ws.close() } catch (err) {}
      })
    })
  })

  setInterval(() => {
    cleanupTickets()
    if (!wss) return
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) return ws.terminate()
      ws.isAlive = false
      try { ws.ping() } catch (e) {}
    })
  }, 30000).unref()
}


// 探针命令控制台一次性放行令牌签发（绑定当前操作者与指定节点）
async function issueConsoleConfirm(ctx) {
  const body = ctx.request.body || {}
  const command = String(body.command || '')
  const nodeId = body.node_id || body.nodeId
  if (!command || !nodeId) {
    ctx.status = 400
    ctx.body = { status: 400, message: '缺少命令或节点 ID' }
    return
  }
  const node = await nodeService.getNodeMetaById(nodeId)
  if (!node) {
    ctx.status = 404
    ctx.body = { status: 404, message: '节点不存在' }
    return
  }
  const risk = commandGuard.inspectCommand(command)
  if (!risk.blocked) {
    ctx.status = 400
    ctx.body = { status: 400, message: '该命令未命中高危规则，无需确认' }
    return
  }
  const scopeHash = commandGuard.hashText(String(node.id) + '|')
  const token = commandGuard.issueChallenge({
    account: (ctx.authData && ctx.authData.account) || '',
    scopeHash,
    action: 'agent_console',
    contentHash: commandGuard.hashText(command)
  }).token
  ctx.body = { status: 0, message: '', data: { confirm_token: token } }
}

module.exports = { attach, createTicket, issueConsoleConfirm, revokeAll }
