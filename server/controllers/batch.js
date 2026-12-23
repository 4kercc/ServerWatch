const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const nodeService = require('../models/node')
const taskService = require('../models/task')
const { execOnNode, uploadToNode } = require('../utils/ssh')
const commandGuard = require('../utils/command_guard')
const config = require('../config')

// 单次批量任务上限，防止误操作把全部节点一次性打爆
const MAX_TARGETS = 500
const MAX_COMMAND_LENGTH = 8000
const MAX_CONCURRENCY = 8
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024 // 单个文件最大 5GB (分片上传)
const MAX_BASE64_BYTES = 32 * 1024 * 1024 // 兼容旧 base64 JSON 通道时的上限
const MAX_CHUNK_BYTES = 32 * 1024 * 1024 // 单个分片上限
const TASK_POLL_INTERVAL = 1000
const TASK_FILE_DIR = path.resolve(process.cwd(), 'task_files')
const UPLOAD_TMP_DIR = path.join(TASK_FILE_DIR, '.uploads')

// 分片上传会话: token -> { filename, size, path, received, createdAt }
const pendingUploads = new Map()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function shq(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "'\\''") + "'"
}

function parseTimeout(value, fallback) {
  let timeout = parseInt(value, 10)
  if (!Number.isFinite(timeout) || timeout < 0) timeout = fallback
  if (timeout > 3600) timeout = 3600
  return timeout
}

function parseMode(value) {
  return ['auto', 'ssh', 'agent'].includes(value) ? value : 'auto'
}

function normalizeRequest(body) {
  body = body || {}
  return {
    ids: Array.isArray(body.ids) ? body.ids : [],
    command: String(body.command || '').trim(),
    timeout: parseTimeout(body.timeout, 10),
    transport: parseMode(body.transport)
  }
}

function normalizeUploadRequest(body) {
  body = body || {}
  const rawDir = String(body.remote_dir || '/tmp').trim()
  const ids = Array.isArray(body.ids) ? body.ids : []
  // 只保留文件名，杜绝通过文件名进行路径穿越
  const filename = String(body.filename || '').replace(/\\/g, '/').split('/').pop().trim()
  const remoteDir = path.posix.normalize(rawDir.startsWith('/') ? rawDir : '/' + rawDir)
  let fileMode = parseInt(String(body.mode || '644'), 8)
  if (!Number.isFinite(fileMode) || fileMode < 0 || fileMode > 0o777) fileMode = 0o644

  let data = Buffer.alloc(0)
  if (body.content_base64) {
    try {
      data = Buffer.from(String(body.content_base64), 'base64')
    } catch (e) {
      data = Buffer.alloc(0)
    }
  }

  return {
    ids,
    filename,
    remoteDir,
    fileMode,
    data,
    // 分片上传完成后由 /api/batch/file/finish 返回的下载令牌
    fileToken: String(body.file_token || '').trim(),
    localPath: '',
    size: 0,
    // 上传成功后的后续部署命令 (可选)：上传失败时自动跳过
    command: String(body.command || '').trim(),
    commandTimeout: parseTimeout(body.command_timeout, 10),
    timeout: parseTimeout(body.timeout, 30),
    transport: parseMode(body.transport),
    hasTraversal: rawDir.split('/').includes('..')
  }
}

function remotePathOf(req) {
  return path.posix.join(req.remoteDir || '/tmp', req.filename || 'file')
}

// 在后续命令前注入 $file 变量，指向上传后的远端完整路径
function injectFileVar(command, remotePath) {
  const cmd = String(command || '').trim()
  if (!cmd) return ''
  return 'file=' + shq(remotePath) + '; export file; ' + cmd
}

// 按 index_id 或原始 token id 解析节点，保持用户勾选顺序并去重
async function resolveNodes(ids) {
  const list = []
  const seen = new Set()
  for (const id of ids) {
    const node = await nodeService.getNodeMetaById(id)
    if (node && !seen.has(node.id)) {
      seen.add(node.id)
      list.push(node)
    }
  }
  return list
}

// 节点通道能力：SSH 凭据 / 新版探针任务通道 (agent_version >= 2)
function detectCapability(node) {
  const hasSsh = Boolean(node.ssh_password || node.ssh_key)
  const ver = parseInt((node.snapshot || {}).agent_version, 10) || 0
  const hasAgent = Boolean(node.installed) && ver >= 2
  return { hasSsh, hasAgent, legacyAgent: Boolean(node.installed) && ver < 2 }
}

function resolveTransport(node, mode) {
  const cap = detectCapability(node)
  if (mode === 'ssh') {
    if (cap.hasSsh) return { transport: 'ssh' }
    return { transport: 'none', error: '未配置 SSH 凭据（当前为「仅 SSH」模式）' }
  }
  if (mode === 'agent') {
    if (cap.hasAgent) return { transport: 'agent' }
    if (cap.legacyAgent) return { transport: 'none', error: '探针版本过低（不支持任务通道），请重新执行一键安装命令升级探针' }
    return { transport: 'none', error: '节点未安装探针（当前为「仅探针」模式）' }
  }
  // auto：优先 SSH，其次新版探针
  if (cap.hasSsh) return { transport: 'ssh' }
  if (cap.hasAgent) return { transport: 'agent' }
  if (cap.legacyAgent) return { transport: 'none', error: '探针版本过低（不支持任务通道），请重新执行一键安装命令升级探针；也可配置 SSH 凭据' }
  return { transport: 'none', error: '未配置 SSH 凭据且节点未安装探针' }
}

function toResult(node, r, transport) {
  return {
    id: node.index_id || node.id,
    node_id: node.id,
    name: node.label || '未命名主机',
    ip: node.ip || '',
    location: node.location || '',
    transport: transport || '',
    status: r.status,
    output: r.output || '',
    error: r.error || '',
    duration_ms: r.duration_ms || 0,
    bytes: r.bytes || 0
  }
}

function resolvedHandle(result) {
  return {
    promise: Promise.resolve(result),
    cancel: () => {}
  }
}

function failedResult(error) {
  return { status: 'error', output: '', error, duration_ms: 0 }
}

// 创建探针任务并等待其执行完成 (轮询内存数据库，SSE 侧逐台实时回传)
function createAgentTaskHandle(node, taskSpec, timeoutSec, batchId, waitCapSec) {
  let cancelled = false
  let taskId = 0

  const promise = (async () => {
    taskId = await taskService.createTask({
      batchId,
      nodeId: node.id,
      type: taskSpec.type,
      payload: taskSpec.payload
    })
    if (!taskId) return failedResult('任务入队失败')

    const waitMs = (waitCapSec > 0 ? waitCapSec : 3600) * 1000 + 120 * 1000
    const deadline = Date.now() + waitMs

    while (!cancelled && Date.now() < deadline) {
      await sleep(TASK_POLL_INTERVAL)
      const task = await taskService.getTask(taskId)
      if (!task) break
      if (['success', 'error', 'timeout', 'cancelled'].includes(task.status)) {
        return {
          status: task.status,
          output: task.output,
          error: task.error,
          duration_ms: Math.max(0, (task.finished_at || Date.now()) - (task.started_at || task.created_at))
        }
      }
    }

    if (cancelled) {
      await taskService.completeTask(taskId, 'cancelled', '', '任务已被手动中断')
      return { status: 'cancelled', output: '', error: '任务已被手动中断', duration_ms: 0 }
    }

    const msg = '等待探针执行超时（探针可能离线或任务积压）'
    await taskService.completeTask(taskId, 'timeout', '', msg)
    return { status: 'timeout', output: '', error: msg, duration_ms: 0 }
  })()

  return {
    promise,
    cancel: (reason) => {
      cancelled = true
      if (taskId) taskService.completeTask(taskId, 'cancelled', '', reason || '任务已被手动中断')
    }
  }
}

function validateTargets(ctx, ids) {
  if (!ids.length) {
    ctx.status = 400
    ctx.body = { status: 400, message: '请至少选择一台目标服务器' }
    return false
  }
  if (ids.length > MAX_TARGETS) {
    ctx.status = 400
    ctx.body = { status: 400, message: `单次最多选择 ${MAX_TARGETS} 台服务器` }
    return false
  }
  return true
}

function validateCommand(ctx, command) {
  if (!command) {
    ctx.status = 400
    ctx.body = { status: 400, message: 'Shell 命令不能为空' }
    return false
  }
  if (command.length > MAX_COMMAND_LENGTH) {
    ctx.status = 400
    ctx.body = { status: 400, message: `命令长度不能超过 ${MAX_COMMAND_LENGTH} 字符` }
    return false
  }
  return true
}

function validateUpload(ctx, req) {
  if (!req.filename) {
    ctx.status = 400
    ctx.body = { status: 400, message: '缺少目标文件名' }
    return false
  }
  if (req.filename.length > 255) {
    ctx.status = 400
    ctx.body = { status: 400, message: '文件名过长' }
    return false
  }
  if (req.hasTraversal) {
    ctx.status = 400
    ctx.body = { status: 400, message: '远端目录不允许包含 .. 路径' }
    return false
  }
  if (!req.size) {
    ctx.status = 400
    ctx.body = { status: 400, message: '文件内容为空或尚未完成上传' }
    return false
  }
  if (req.size > MAX_UPLOAD_BYTES) {
    ctx.status = 400
    ctx.body = { status: 400, message: `单个文件不能超过 ${MAX_UPLOAD_BYTES / 1024 / 1024 / 1024}GB` }
    return false
  }
  if (req.command.length > MAX_COMMAND_LENGTH) {
    ctx.status = 400
    ctx.body = { status: 400, message: `后续部署命令长度不能超过 ${MAX_COMMAND_LENGTH} 字符` }
    return false
  }
  return true
}

// 固定并发数的任务池
async function runPool(items, worker) {
  let cursor = 0
  const runners = []
  const size = Math.min(MAX_CONCURRENCY, items.length)
  for (let i = 0; i < size; i++) {
    runners.push((async () => {
      while (cursor < items.length) {
        const idx = cursor++
        await worker(items[idx], idx)
      }
    })())
  }
  await Promise.all(runners)
}

// 打开 SSE 通道，返回发送/关闭句柄；客户端断开时自动取消所有在途任务
function openSse(ctx) {
  ctx.respond = false
  const res = ctx.res
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  })
  if (typeof res.flushHeaders === 'function') res.flushHeaders()

  let closed = false
  const handles = new Set()

  const send = (event, data) => {
    if (closed) return
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    } catch (e) {}
  }

  const heartbeat = setInterval(() => {
    if (closed) return
    try { res.write(': ping\n\n') } catch (e) {}
  }, 15000)

  const close = () => {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    try { res.end() } catch (e) {}
  }

  res.on('close', () => {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    // 客户端主动断开 (关闭弹窗/取消)：中断所有在途 SSH 会话与探针任务
    for (const h of handles) {
      try { h.cancel('任务已被手动中断') } catch (e) {}
    }
  })

  return { send, close, handles, isClosed: () => closed }
}

async function streamOperation(ctx, nodes, meta, executeFactory) {
  const sse = openSse(ctx)
  const total = nodes.length
  let done = 0
  let success = 0
  let error = 0

  sse.send('start', { total, ...meta })

  await runPool(nodes, async (node) => {
    if (sse.isClosed()) return
    let transport = 'none'
    let handle
    try {
      const picked = await executeFactory(node)
      transport = picked.transport || 'none'
      handle = picked.handle
    } catch (e) {
      handle = resolvedHandle(failedResult('任务创建异常: ' + e.message))
    }
    sse.handles.add(handle)
    const r = await handle.promise
    sse.handles.delete(handle)
    if (sse.isClosed()) return

    done++
    if (r.status === 'success') success++
    else error++
    sse.send('item', toResult(node, r, transport))

    if (done === total) {
      sse.send('done', { total, success, error })
      sse.close()
    }
  })

  // 极端情况下 (worker 提前退出) 兜底关闭
  if (!sse.isClosed()) {
    sse.send('done', { total, success, error })
    sse.close()
  }
}

async function runBatch(nodes, executeFactory) {
  const results = new Array(nodes.length)
  let success = 0
  let error = 0

  await runPool(nodes, async (node, idx) => {
    let transport = 'none'
    let handle
    try {
      const picked = await executeFactory(node)
      transport = picked.transport || 'none'
      handle = picked.handle
    } catch (e) {
      handle = resolvedHandle(failedResult('任务创建异常: ' + e.message))
    }
    const r = await handle.promise
    results[idx] = toResult(node, r, transport)
    if (r.status === 'success') success++
    else error++
  })

  return { results, success, error }
}

// 文件下发时按需落盘一次，供所有探针节点凭 token 下载
// 解析上传文件：分片上传令牌或旧 base64 内容，统一落盘并返回本地路径
async function resolveUploadFile(ctx, req, batchId) {
  if (req.fileToken) {
    const meta = await taskService.getFile(req.fileToken)
    if (!meta || !meta.path || !fs.existsSync(meta.path)) {
      ctx.status = 400
      ctx.body = { status: 400, message: '上传文件不存在或已过期，请重新上传' }
      return false
    }
    req.localPath = meta.path
    req.size = meta.size
    if (!req.filename) req.filename = meta.filename
    return true
  }

  if (!req.data.length) {
    ctx.status = 400
    ctx.body = { status: 400, message: '文件内容为空或 base64 解析失败' }
    return false
  }
  if (req.data.length > MAX_BASE64_BYTES) {
    ctx.status = 413
    ctx.body = { status: 413, message: 'base64 通道单文件不能超过 32MB，请使用分片上传' }
    return false
  }

  fs.mkdirSync(TASK_FILE_DIR, { recursive: true })
  const token = crypto.randomBytes(16).toString('hex')
  const filePath = path.join(TASK_FILE_DIR, token + '.bin')
  fs.writeFileSync(filePath, req.data)
  await taskService.createFile({
    token,
    filename: req.filename,
    filePath,
    size: req.data.length,
    batchId
  })
  req.fileToken = token
  req.localPath = filePath
  req.size = req.data.length
  return true
}

// 读取原始请求流并追加写入分片文件
function appendRequestBody(req, filePath, maxBytes) {
  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(filePath, { flags: 'a' })
    let received = 0
    let failed = false
    const fail = (err) => {
      if (failed) return
      failed = true
      try { ws.destroy() } catch (e) {}
      reject(err)
    }
    req.on('data', (chunk) => {
      received += chunk.length
      if (received > maxBytes) {
        req.destroy()
        fail(new Error('分片大小超过限制'))
      }
    })
    req.on('error', fail)
    ws.on('error', fail)
    ws.on('finish', () => { if (!failed) resolve(received) })
    req.pipe(ws)
  })
}

function makeExecFactory(command, timeoutSec, transport, batchId) {
  return async (node) => {
    const picked = resolveTransport(node, transport)
    if (picked.transport === 'none') {
      return { transport: 'none', handle: resolvedHandle(failedResult(picked.error)) }
    }
    if (picked.transport === 'agent') {
      return {
        transport: 'agent',
        handle: createAgentTaskHandle(node, {
          type: 'exec',
          payload: { command, timeout: timeoutSec, guard_verified: true }
        }, timeoutSec, batchId, timeoutSec)
      }
    }
    return {
      transport: 'ssh',
      handle: execOnNode(node, command, timeoutSec)
    }
  }
}

// SSH 文件上传 + 上传成功后执行部署命令 (上传失败自动跳过命令)
function sshUploadExecHandle(node, req, effectiveCommand) {
  let cancelled = false
  let current = null

  const promise = (async () => {
    const up = uploadToNode(node, {
      filename: req.filename,
      data: req.data,
      localPath: req.localPath,
      size: req.size,
      remoteDir: req.remoteDir,
      mode: req.fileMode
    }, req.timeout)
    current = up
    const ur = await up.promise
    if (cancelled) return { ...ur, status: 'cancelled', error: '任务已被手动中断' }

    // 上传失败或未配置后续命令：直接返回上传结果，不执行任何后续操作
    if (ur.status !== 'success' || !effectiveCommand) return ur

    const ex = execOnNode(node, effectiveCommand, req.commandTimeout)
    current = ex
    const er = await ex.promise
    if (cancelled) return { ...er, status: 'cancelled', error: '任务已被手动中断' }

    return {
      status: er.status,
      output: [ur.output, er.output].filter(Boolean).join('\n'),
      error: er.error,
      duration_ms: (ur.duration_ms || 0) + (er.duration_ms || 0),
      bytes: ur.bytes || 0
    }
  })()

  return {
    promise,
    cancel: (reason) => {
      cancelled = true
      try { if (current) current.cancel(reason) } catch (e) {}
    }
  }
}

function makeUploadFactory(req, transport, batchId) {
  const remotePath = remotePathOf(req)
  const effectiveCommand = injectFileVar(req.command, remotePath)

  return async (node) => {
    const picked = resolveTransport(node, transport)
    if (picked.transport === 'none') {
      return { transport: 'none', handle: resolvedHandle(failedResult(picked.error)) }
    }
    if (picked.transport === 'agent') {
      return {
        transport: 'agent',
        handle: createAgentTaskHandle(node, {
          type: 'upload',
          payload: {
            filename: req.filename,
            remoteDir: req.remoteDir,
            mode: req.fileMode,
            size: req.size,
            fileToken: req.fileToken,
            command: effectiveCommand,
            commandTimeout: req.commandTimeout,
            guard_verified: true
          }
        }, req.timeout, batchId, req.timeout > 0 ? Math.max(req.timeout * 2, 600) : 7200)
      }
    }
    return {
      transport: 'ssh',
      handle: sshUploadExecHandle(node, req, effectiveCommand)
    }
  }
}

function scopeHashOfIds(ids, extra = '') {
  const norm = [...new Set((ids || []).map((x) => String(x)))].sort().join(',')
  return commandGuard.hashText(norm + '|' + extra)
}

module.exports = {
  // 高危命令拦截配置读取（返回内置黑名单清单供前端展示）
  async guardSettings(ctx) {
    const cfg = commandGuard.getGuardConfig()
    ctx.body = {
      status: 0,
      message: '',
      data: {
        enabled: cfg.enabled,
        mode: cfg.mode,
        black: cfg.black,
        white: cfg.white,
        confirm_ttl: cfg.confirm_ttl,
        builtin: [
          { name: '递归强制删除 (rm -rf)', desc: '强制删除文件/目录可能导致数据丢失' },
          { name: '磁盘格式化 (mkfs / dd 写盘)', desc: '清空磁盘数据' },
          { name: '关机 / 重启 (shutdown / reboot / poweroff / halt)', desc: '导致业务中断' },
          { name: '分区操作 (fdisk / parted)', desc: '破坏磁盘分区' },
          { name: 'kill -9 -1 / pkill -9', desc: '杀死大量系统进程' },
          { name: 'DROP DATABASE / DROP TABLE / TRUNCATE', desc: '数据库不可逆删除' },
          { name: 'iptables -F / nft flush ruleset', desc: '清空防火墙规则' },
          { name: 'chmod -R 777 / / chown -R ... /', desc: '破坏系统根目录权限' }
        ]
      }
    }
  },

  // 保存高危命令拦截配置
  async saveGuardSettings(ctx) {
    const body = ctx.request.body || {}
    const old = config.data() || {}
    const prev = old.command_guard || {}
    const toLines = (v) => {
      if (Array.isArray(v)) return v.map((x) => String(x || '').trim()).filter(Boolean)
      if (typeof v === 'string') return v.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
      return null
    }
    const black = toLines(body.black) !== null ? toLines(body.black).slice(0, 300) : (Array.isArray(prev.black) ? prev.black : [])
    const white = toLines(body.white) !== null ? toLines(body.white).slice(0, 300) : (Array.isArray(prev.white) ? prev.white : [])
    // 校验正则合法性
    for (const item of [...black, ...white]) {
      if (item.startsWith('re:')) {
        try { new RegExp(item.slice(3)) } catch (e) {
          ctx.status = 400
          ctx.body = { status: 400, message: '正则表达式无效: ' + item + ' (' + e.message + ')' }
          return
        }
      }
    }
    const next = Object.assign({}, old, {
      command_guard: {
        enabled: body.enabled === undefined ? (prev.enabled !== false) : Boolean(body.enabled),
        mode: body.mode === 'whitelist' ? 'whitelist' : 'blacklist',
        black,
        white,
        confirm_ttl: 300
      }
    })
    await config.save(next)
    ctx.body = { status: 0, message: '', data: { saved: true, black_count: black.length, white_count: white.length } }
  },

  // 获取一次性放行令牌（仅对已二次确认的特定命令签发）
  async issueConfirm(ctx) {
    const body = ctx.request.body || {}
    const command = String(body.command || '')
    const action = String(body.action || 'exec')
    const ids = Array.isArray(body.target_ids) ? body.target_ids : (Array.isArray(body.ids) ? body.ids : [])
    if (!command || !ids.length) {
      ctx.status = 400
      ctx.body = { status: 400, message: '确认签发必须同时提供完整命令与目标服务器列表' }
      return
    }
    const inspect = commandGuard.inspectCommand(command)
    if (!inspect.blocked) {
      ctx.status = 400
      ctx.body = { status: 400, message: '该命令未命中高危规则，无需签发确认令牌' }
      return
    }
    const extra = body.scope_extra || ''
    const expectedSh = scopeHashOfIds(ids, extra)
    if (body.scope_hash && body.scope_hash !== expectedSh) {
      ctx.status = 400
      ctx.body = { status: 400, message: '范围摘要不一致，请重新发起请求' }
      return
    }
    const token = commandGuard.issueChallenge({
      account: (ctx.authData && ctx.authData.account) || 'admin',
      scopeHash: expectedSh,
      action,
      contentHash: commandGuard.hashText(command)
    }).token
    ctx.body = { status: 0, message: '', data: { confirm_token: token } }
  },
  // 同步批量下发：等待所有目标机返回后一次性给出汇总结果 (适合 curl / 脚本调用)
  async exec(ctx) {
    const { ids, command, timeout, transport } = normalizeRequest(ctx.request.body)
    if (!validateTargets(ctx, ids) || !validateCommand(ctx, command)) return
    if (!commandGuard.guardOrReject(ctx, command, { scopeHash: scopeHashOfIds(ids), action: 'exec' })) return

    const nodes = await resolveNodes(ids)
    if (!nodes.length) {
      ctx.status = 412
      ctx.body = { status: 412, message: '没有匹配的节点' }
      return
    }

    const batchId = 'b_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex')
    const { results, success, error } = await runBatch(nodes, makeExecFactory(command, timeout, transport, batchId))

    ctx.body = {
      status: 0,
      message: '',
      data: { total: nodes.length, success, error, results }
    }
  },

  // 流式批量下发 (SSE)：每台机器完成即推送一条 item 事件，前端实时渲染
  async execStream(ctx) {
    const { ids, command, timeout, transport } = normalizeRequest(ctx.request.body)
    if (!validateTargets(ctx, ids) || !validateCommand(ctx, command)) return
    if (!commandGuard.guardOrReject(ctx, command, { scopeHash: scopeHashOfIds(ids), action: 'exec' })) return

    const nodes = await resolveNodes(ids)
    if (!nodes.length) {
      ctx.status = 412
      ctx.body = { status: 412, message: '没有匹配的节点' }
      return
    }

    const batchId = 'b_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex')
    await streamOperation(
      ctx,
      nodes,
      { command, timeout, transport },
      makeExecFactory(command, timeout, transport, batchId)
    )
  },

  // 同步批量文件下发：SFTP / 探针文件通道上传完成后汇总
  async upload(ctx) {
    const req = normalizeUploadRequest(ctx.request.body)
    if (!validateTargets(ctx, req.ids)) return

    const nodes = await resolveNodes(req.ids)
    if (!nodes.length) {
      ctx.status = 412
      ctx.body = { status: 412, message: '没有匹配的节点' }
      return
    }

    const batchId = 'u_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex')
    if (!(await resolveUploadFile(ctx, req, batchId))) return
    if (!validateUpload(ctx, req)) return
    if (req.command) {
      if (!commandGuard.guardOrReject(ctx, req.command, { scopeHash: scopeHashOfIds(req.ids, req.remoteDir + '|' + req.filename), scopeExtra: req.remoteDir + '|' + req.filename, action: 'upload' })) return
    }

    const { results, success, error } = await runBatch(nodes, makeUploadFactory(req, req.transport, batchId))

    ctx.body = {
      status: 0,
      message: '',
      data: { total: nodes.length, success, error, results }
    }
  },

  // 流式批量文件下发 (SSE)：每台机器上传完成即推送
  async uploadStream(ctx) {
    const req = normalizeUploadRequest(ctx.request.body)
    if (!validateTargets(ctx, req.ids)) return

    const nodes = await resolveNodes(req.ids)
    if (!nodes.length) {
      ctx.status = 412
      ctx.body = { status: 412, message: '没有匹配的节点' }
      return
    }

    const batchId = 'u_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex')
    if (!(await resolveUploadFile(ctx, req, batchId))) return
    if (!validateUpload(ctx, req)) return
    if (req.command) {
      if (!commandGuard.guardOrReject(ctx, req.command, { scopeHash: scopeHashOfIds(req.ids, req.remoteDir + '|' + req.filename), action: 'upload' })) return
    }

    await streamOperation(
      ctx,
      nodes,
      { filename: req.filename, remote_dir: req.remoteDir, bytes: req.size, timeout: req.timeout, transport: req.transport },
      makeUploadFactory(req, req.transport, batchId)
    )
  },

  // ============ 大文件分片上传 (支持最大 5GB) ============
  // 1) 初始化上传会话
  async fileInit(ctx) {
    const body = ctx.request.body || {}
    const filename = String(body.filename || '').replace(/\\/g, '/').split('/').pop().trim()
    const size = parseInt(body.size, 10) || 0

    if (!filename || filename.length > 255) {
      ctx.status = 400
      ctx.body = { status: 400, message: '文件名无效' }
      return
    }
    if (size <= 0) {
      ctx.status = 400
      ctx.body = { status: 400, message: '文件大小无效或文件为空' }
      return
    }
    if (size > MAX_UPLOAD_BYTES) {
      ctx.status = 400
      ctx.body = { status: 400, message: `单个文件不能超过 ${MAX_UPLOAD_BYTES / 1024 / 1024 / 1024}GB` }
      return
    }

    fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true })
    const token = crypto.randomBytes(16).toString('hex')
    const partPath = path.join(UPLOAD_TMP_DIR, token + '.part')
    fs.writeFileSync(partPath, Buffer.alloc(0))
    pendingUploads.set(token, { filename, size, path: partPath, received: 0, createdAt: Date.now() })

    ctx.body = {
      status: 0,
      message: '',
      data: { token, chunk_size: MAX_CHUNK_BYTES, size }
    }
  },

  // 2) 顺序上传分片 (application/octet-stream 原始字节)
  async fileChunk(ctx) {
    const token = String(ctx.query.token || '')
    const state = pendingUploads.get(token)
    if (!state) {
      ctx.status = 404
      ctx.body = { status: 404, message: '上传会话不存在或已过期，请重新上传' }
      return
    }

    const offset = parseInt(ctx.query.offset, 10) || 0
    if (offset !== state.received) {
      ctx.status = 409
      ctx.body = { status: 409, message: '分片顺序不一致', data: { expected: state.received } }
      return
    }

    const contentLength = parseInt(ctx.get('content-length') || '0', 10) || 0
    if (contentLength > MAX_CHUNK_BYTES) {
      ctx.status = 413
      ctx.body = { status: 413, message: '单个分片不能超过 32MB' }
      return
    }
    if (state.received + contentLength > state.size) {
      ctx.status = 413
      ctx.body = { status: 413, message: '上传内容超过声明的文件大小' }
      return
    }

    const remain = state.size - state.received
    let received = 0
    try {
      received = await appendRequestBody(ctx.req, state.path, Math.min(MAX_CHUNK_BYTES, remain))
    } catch (e) {
      // 回滚本次写入的残缺分片，保证下次重试从正确偏移继续
      try { fs.truncateSync(state.path, state.received) } catch (err) {}
      ctx.status = 400
      ctx.body = { status: 400, message: e.message || '分片写入失败' }
      return
    }

    state.received += received
    ctx.body = {
      status: 0,
      message: '',
      data: { received: state.received, size: state.size }
    }
  },

  // 3) 完成上传，登记为可下发文件
  async fileFinish(ctx) {
    const body = ctx.request.body || {}
    const token = String(body.token || '')
    const state = pendingUploads.get(token)
    if (!state) {
      ctx.status = 404
      ctx.body = { status: 404, message: '上传会话不存在或已过期，请重新上传' }
      return
    }
    if (state.received !== state.size) {
      ctx.status = 400
      ctx.body = { status: 400, message: `文件未上传完整 (${state.received}/${state.size} 字节)` }
      return
    }

    const fileToken = crypto.randomBytes(16).toString('hex')
    const finalPath = path.join(TASK_FILE_DIR, fileToken + '.bin')
    try {
      fs.renameSync(state.path, finalPath)
    } catch (e) {
      fs.copyFileSync(state.path, finalPath)
      try { fs.unlinkSync(state.path) } catch (err) {}
    }
    await taskService.createFile({
      token: fileToken,
      filename: state.filename,
      filePath: finalPath,
      size: state.size,
      batchId: ''
    })
    pendingUploads.delete(token)

    ctx.body = {
      status: 0,
      message: '',
      data: { file_token: fileToken, filename: state.filename, size: state.size }
    }
  }
}
