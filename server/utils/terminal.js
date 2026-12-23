const crypto = require('crypto')
const { Client } = require('ssh2')
const { WebSocketServer } = require('ws')
const nodeService = require('../models/node')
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
  const mode = body.mode === 'ssh' ? 'ssh' : 'agent'

  // Agent 命令控制台、Agent PTY 在第一阶段全部禁用
  if (mode !== 'ssh') {
    ctx.status = 403
    ctx.body = { status: 403, message: 'Agent 通道当前为只读监控模式，远程命令控制台与 PTY 已禁用' }
    return
  }

  const node = await nodeService.getNodeMetaById(nodeId)
  if (!node) {
    ctx.status = 404
    ctx.body = { status: 404, message: '节点不存在' }
    return
  }
  if (!node.ssh_password && !node.ssh_key) {
    ctx.status = 400
    ctx.body = { status: 400, message: '该节点未配置 SSH 凭据，无法使用 SSH 终端' }
    return
  }

  cleanupTickets()
  const ticket = crypto.randomBytes(24).toString('hex')
  tickets.set(ticket, {
    nodeId: node.id,
    mode: 'ssh',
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
      mode: 'ssh',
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

async function handleConnection(ws, info) {
  const common = setupCommon(ws)
  if (info.mode !== 'ssh') {
    send(ws, { type: 'error', message: 'Agent 远程终端已禁用（第一阶段只读监控）' })
    try { ws.close(4403, 'readonly') } catch (e) {}
    return
  }
  const node = await nodeService.getNodeMetaById(info.nodeId)
  if (!node) { send(ws, { type: 'error', message: '节点不存在' }); try { ws.close() } catch (e) {} return }
  startSshSession(ws, node, common, info.exp)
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

module.exports = { attach, createTicket, revokeAll }
