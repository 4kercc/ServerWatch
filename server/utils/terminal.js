const crypto = require('crypto')
const { Client } = require('ssh2')
const { WebSocketServer } = require('ws')
const nodeService = require('../models/node')
const taskService = require('../models/task')
const agentPty = require('./agent_pty')
const { safeOrigin } = require('./origin')

const TICKET_TTL_MS = 60 * 1000
const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const MAX_SESSION_MS = 2 * 60 * 60 * 1000
const AGENT_EXEC_TIMEOUT = 60

const tickets = new Map()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let wss = null

function detectCapability(node) {
  const hasSsh = Boolean(node.ssh_password || node.ssh_key)
  const ver = parseInt((node.snapshot || {}).agent_version, 10) || 0
  const hasAgent = Boolean(node.installed) && ver >= 2
  return { hasSsh, hasAgent, ver }
}

function cleanupTickets() {
  const now = Date.now()
  for (const [key, val] of tickets) {
    if (!val || val.expires < now) tickets.delete(key)
  }
}

// 管理员申请一次性终端连接票据（WebSocket 无法携带 Authorization 头）
async function createTicket(ctx) {
  const body = ctx.request.body || {}
  const nodeId = body.node_id || body.nodeId
  const rawMode = String(body.mode || 'ssh')
  const mode = ['ssh', 'agent', 'pty'].includes(rawMode) ? rawMode : 'ssh'

  const node = await nodeService.getNodeMetaById(nodeId)
  if (!node) {
    ctx.status = 404
    ctx.body = { status: 404, message: '节点不存在' }
    return
  }

  const cap = detectCapability(node)
  if (mode === 'ssh' && !cap.hasSsh) {
    ctx.status = 400
    ctx.body = { status: 400, message: '该节点未配置 SSH 凭据，无法使用 SSH 终端' }
    return
  }
  if ((mode === 'agent' || mode === 'pty') && !cap.hasAgent) {
    ctx.status = 400
    ctx.body = { status: 400, message: '该节点探针版本过低或未安装（需探针 v2+），无法使用探针通道' }
    return
  }

  cleanupTickets()
  const ticket = crypto.randomBytes(24).toString('hex')
  tickets.set(ticket, { nodeId: node.id, mode, origin: safeOrigin(ctx), expires: Date.now() + TICKET_TTL_MS })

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

function setupCommon(ws) {
  ws.isAlive = true
  ws.on('pong', () => { ws.isAlive = true })

  let idleTimer = null
  let maxTimer = null

  const closeAll = () => {
    if (idleTimer) clearTimeout(idleTimer)
    if (maxTimer) clearTimeout(maxTimer)
  }
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      send(ws, { type: 'error', message: '会话空闲超时，已自动断开' })
      try { ws.close(4000, 'idle timeout') } catch (e) {}
    }, IDLE_TIMEOUT_MS)
  }
  resetIdle()
  maxTimer = setTimeout(() => {
    send(ws, { type: 'error', message: '会话已达到 2 小时上限，已自动断开' })
    try { ws.close(4001, 'max session') } catch (e) {}
  }, MAX_SESSION_MS)

  ws.on('close', closeAll)
  return { resetIdle, closeAll }
}

function startSshSession(ws, node, common) {
  const client = new Client()
  let stream = null
  let finished = false

  const cleanup = () => {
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
      s.on('close', () => {
        send(ws, { type: 'exit' })
        try { ws.close() } catch (e) {}
        cleanup()
      })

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

  client.on('error', (err) => {
    send(ws, { type: 'error', message: 'SSH 连接失败: ' + err.message })
    try { ws.close() } catch (e) {}
    cleanup()
  })

  client.on('close', () => {
    if (!finished) {
      send(ws, { type: 'exit' })
      try { ws.close() } catch (e) {}
      cleanup()
    }
  })

  const conn = {
    host: node.ip,
    port: node.ssh_port || 22,
    username: node.ssh_user || 'root',
    readyTimeout: 15000,
    keepaliveInterval: 10000,
    keepaliveCountMax: 3
  }
  if (node.ssh_password) conn.password = node.ssh_password
  else conn.privateKey = node.ssh_key

  try {
    client.connect(conn)
  } catch (e) {
    send(ws, { type: 'error', message: 'SSH 连接异常: ' + e.message })
    try { ws.close() } catch (err) {}
    cleanup()
  }
}

function startAgentSession(ws, node, common) {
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
    const timeoutSec = Math.max(1, Math.min(300, parseInt(msg.timeout, 10) || AGENT_EXEC_TIMEOUT))
    busy = true
    send(ws, { type: 'busy' })

    const startedAt = Date.now()
    try {
      currentTaskId = await taskService.createTask({
        batchId: 'term_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'),
        nodeId: node.id,
        type: 'exec',
        payload: { command, timeout: timeoutSec }
      })
      if (!currentTaskId) {
        send(ws, { type: 'result', status: 'error', output: '', error: '任务入队失败', duration_ms: 0 })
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
  if (!node) {
    send(ws, { type: 'error', message: '节点不存在或已被删除' })
    try { ws.close() } catch (e) {}
    return
  }

  if (info.mode === 'pty') {
    // Agent 长连接 PTY：目标机 python3 桥接脚本主动回连面板建立长连接，支持 vim/top 等交互程序
    const ptySession = await agentPty.startPtySession(node, info.origin || 'http://127.0.0.1')
    agentPty.attachBrowser(ws, ptySession, common)
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw))
        if (msg.type === 'fallback_console') {
          agentPty.detachBrowser(ws, ptySession)
          startAgentSession(ws, node, common)
        }
      } catch (e) {}
    })
  } else if (info.mode === 'agent') {
    startAgentSession(ws, node, common)
  } else {
    startSshSession(ws, node, common)
  }
}

// 将 WebSocket 终端挂载到现有 HTTP/HTTPS server 上
function attach(server) {
  if (server && !server.__swPtyAttached) { server.__swPtyAttached = true; agentPty.attachToServer(server) }
  if (!server || wss) return
  wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })

  server.on('upgrade', (req, socket, head) => {
    let url
    try {
      url = new URL(req.url, 'http://localhost')
    } catch (e) {
      return
    }
    if (url.pathname !== '/api/terminal/ws') return

    const ticket = url.searchParams.get('ticket') || ''
    const info = tickets.get(ticket)
    if (!info || info.expires < Date.now()) {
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

  // 心跳与票据清理
  setInterval(() => {
    cleanupTickets()
    if (!wss) return
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) return ws.terminate()
      ws.isAlive = false
      try { ws.ping() } catch (e) {}
    })
  }, 30000)
}

module.exports = { attach, createTicket }
