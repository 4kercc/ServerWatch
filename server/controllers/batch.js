const path = require('path')
const nodeService = require('../models/node')
const { execOnNode, uploadToNode } = require('../utils/ssh')

// 单次批量任务上限，防止误操作把全部节点一次性打爆
const MAX_TARGETS = 500
const MAX_COMMAND_LENGTH = 8000
const MAX_CONCURRENCY = 8
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024 // 单个文件最大 32MB

function parseTimeout(value, fallback) {
  let timeout = parseInt(value, 10)
  if (!Number.isFinite(timeout) || timeout < 0) timeout = fallback
  if (timeout > 3600) timeout = 3600
  return timeout
}

function normalizeRequest(body) {
  body = body || {}
  return {
    ids: Array.isArray(body.ids) ? body.ids : [],
    command: String(body.command || '').trim(),
    timeout: parseTimeout(body.timeout, 10)
  }
}

function normalizeUploadRequest(body) {
  body = body || {}
  const rawDir = String(body.remote_dir || '/tmp').trim()
  const ids = Array.isArray(body.ids) ? body.ids : []
  // 只保留文件名，杜绝通过文件名进行路径穿越
  const filename = String(body.filename || '').replace(/\\/g, '/').split('/').pop().trim()
  const remoteDir = path.posix.normalize(rawDir.startsWith('/') ? rawDir : '/' + rawDir)
  let mode = parseInt(String(body.mode || '644'), 8)
  if (!Number.isFinite(mode) || mode < 0 || mode > 0o777) mode = 0o644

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
    mode,
    data,
    timeout: parseTimeout(body.timeout, 30),
    hasTraversal: rawDir.split('/').includes('..')
  }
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

function toResult(node, r) {
  return {
    id: node.index_id || node.id,
    node_id: node.id,
    name: node.label || '未命名主机',
    ip: node.ip || '',
    location: node.location || '',
    status: r.status,
    output: r.output || '',
    error: r.error || '',
    duration_ms: r.duration_ms || 0,
    bytes: r.bytes || 0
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
  if (!req.data.length) {
    ctx.status = 400
    ctx.body = { status: 400, message: '文件内容为空或 base64 解析失败' }
    return false
  }
  if (req.data.length > MAX_UPLOAD_BYTES) {
    ctx.status = 400
    ctx.body = { status: 400, message: `单个文件不能超过 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB` }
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
    // 客户端主动断开 (关闭弹窗/取消)：中断所有在途 SSH 会话
    for (const h of handles) {
      try { h.cancel('任务已被手动中断') } catch (e) {}
    }
  })

  return { send, close, handles, isClosed: () => closed }
}

async function streamOperation(ctx, nodes, meta, execute) {
  const sse = openSse(ctx)
  const total = nodes.length
  let done = 0
  let success = 0
  let error = 0

  sse.send('start', { total, ...meta })

  await runPool(nodes, async (node) => {
    if (sse.isClosed()) return
    const handle = execute(node)
    sse.handles.add(handle)
    const r = await handle.promise
    sse.handles.delete(handle)
    if (sse.isClosed()) return

    done++
    if (r.status === 'success') success++
    else error++
    sse.send('item', toResult(node, r))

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

module.exports = {
  // 同步批量下发：等待所有目标机返回后一次性给出汇总结果 (适合 curl / 脚本调用)
  async exec(ctx) {
    const { ids, command, timeout } = normalizeRequest(ctx.request.body)
    if (!validateTargets(ctx, ids) || !validateCommand(ctx, command)) return

    const nodes = await resolveNodes(ids)
    if (!nodes.length) {
      ctx.status = 412
      ctx.body = { status: 412, message: '没有匹配的节点' }
      return
    }

    const results = new Array(nodes.length)
    let success = 0
    let error = 0

    await runPool(nodes, async (node, idx) => {
      const r = await execOnNode(node, command, timeout).promise
      results[idx] = toResult(node, r)
      if (r.status === 'success') success++
      else error++
    })

    ctx.body = {
      status: 0,
      message: '',
      data: { total: nodes.length, success, error, results }
    }
  },

  // 流式批量下发 (SSE)：每台机器完成即推送一条 item 事件，前端实时渲染
  async execStream(ctx) {
    const { ids, command, timeout } = normalizeRequest(ctx.request.body)
    if (!validateTargets(ctx, ids) || !validateCommand(ctx, command)) return

    const nodes = await resolveNodes(ids)
    if (!nodes.length) {
      ctx.status = 412
      ctx.body = { status: 412, message: '没有匹配的节点' }
      return
    }

    await streamOperation(ctx, nodes, { command, timeout }, (node) => execOnNode(node, command, timeout))
  },

  // 同步批量文件下发：SFTP 上传完成后汇总
  async upload(ctx) {
    const req = normalizeUploadRequest(ctx.request.body)
    if (!validateTargets(ctx, req.ids) || !validateUpload(ctx, req)) return

    const nodes = await resolveNodes(req.ids)
    if (!nodes.length) {
      ctx.status = 412
      ctx.body = { status: 412, message: '没有匹配的节点' }
      return
    }

    const results = new Array(nodes.length)
    let success = 0
    let error = 0

    await runPool(nodes, async (node, idx) => {
      const r = await uploadToNode(node, req, req.timeout).promise
      results[idx] = toResult(node, r)
      if (r.status === 'success') success++
      else error++
    })

    ctx.body = {
      status: 0,
      message: '',
      data: { total: nodes.length, success, error, results }
    }
  },

  // 流式批量文件下发 (SSE)：每台机器上传完成即推送
  async uploadStream(ctx) {
    const req = normalizeUploadRequest(ctx.request.body)
    if (!validateTargets(ctx, req.ids) || !validateUpload(ctx, req)) return

    const nodes = await resolveNodes(req.ids)
    if (!nodes.length) {
      ctx.status = 412
      ctx.body = { status: 412, message: '没有匹配的节点' }
      return
    }

    await streamOperation(
      ctx,
      nodes,
      { filename: req.filename, remote_dir: req.remoteDir, bytes: req.data.length, timeout: req.timeout },
      (node) => uploadToNode(node, req, req.timeout)
    )
  }
}
