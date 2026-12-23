const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const config = require('../config')
const nodeService = require('../models/node')
const taskService = require('../models/task')
const inspectionReportService = require('../models/inspection')
const vulnReportService = require('../models/vuln')
const inspectionService = require('./inspection')
const vulnscanService = require('./vulnscan')
const { execOnNode } = require('../utils/ssh')

const REPORTS_DIR = path.resolve(process.cwd(), 'reports')
const VULN_DIR = path.resolve(process.cwd(), 'vuln_reports')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''))
  const bb = Buffer.from(String(b || ''))
  if (!ba.length || ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function authOk(ctx) {
  const key = config.data().mcp_key
  if (!key) return false
  const header = String(ctx.get('authorization') || '')
  let token = header.replace(/^Bearer\s+/i, '').trim()
  if (!token) token = String(ctx.get('x-mcp-key') || '').trim()
  if (!token) token = String(ctx.query.key || '').trim()
  return safeEqual(token, key)
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function toolText(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: 'text', text }], isError: false }
}

function toolError(message) {
  return { content: [{ type: 'text', text: 'Error: ' + message }], isError: true }
}

function nodeSummary(node) {
  return {
    id: node.index_id || node.id,
    label: node.label || '',
    ip: node.ip || '',
    location: node.location || '',
    installed: Boolean(node.installed),
    online: Boolean(node.online),
    ssh_ready: Boolean(node.ssh_password || node.ssh_key),
    agent_version: parseInt((node.snapshot || {}).agent_version, 10) || 0,
    agent_sudo: parseInt((node.snapshot || {}).agent_sudo, 10) === 1
  }
}

async function findNode(id) {
  const node = await nodeService.getNodeMetaById(id)
  if (!node) throw new Error('节点不存在: ' + id)
  return node
}

async function runAgentTask(node, command, timeoutSec) {
  const taskId = await taskService.createTask({
    batchId: 'mcp_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'),
    nodeId: node.id,
    type: 'exec',
    payload: { command, timeout: timeoutSec }
  })
  if (!taskId) return { status: 'error', output: '', error: '任务入队失败' }

  const deadline = Date.now() + (timeoutSec + 120) * 1000
  while (Date.now() < deadline) {
    await sleep(1000)
    const task = await taskService.getTask(taskId)
    if (!task) return { status: 'error', output: '', error: '任务丢失' }
    if (['success', 'error', 'timeout', 'cancelled'].includes(task.status)) {
      return { status: task.status, output: task.output || '', error: task.error || '' }
    }
  }
  await taskService.completeTask(taskId, 'timeout', '', '等待探针执行超时')
  return { status: 'timeout', output: '', error: '等待探针执行超时（探针可能离线）' }
}

async function execOnNodeByTransport(node, command, timeoutSec, transport) {
  const startedAt = Date.now()
  const hasSsh = Boolean(node.ssh_password || node.ssh_key)
  const ver = parseInt((node.snapshot || {}).agent_version, 10) || 0
  const hasAgent = Boolean(node.installed) && ver >= 2

  let mode = transport
  if (mode !== 'ssh' && mode !== 'agent') mode = hasSsh ? 'ssh' : (hasAgent ? 'agent' : 'none')

  if (mode === 'ssh' && !hasSsh) throw new Error('该节点未配置 SSH 凭据')
  if (mode === 'agent' && !hasAgent) throw new Error('该节点未安装新版探针（v2+），无法使用任务通道')
  if (mode === 'none') throw new Error('该节点既无 SSH 凭据也无可用探针')

  let result
  if (mode === 'ssh') {
    result = await execOnNode(node, command, timeoutSec).promise
  } else {
    result = await runAgentTask(node, command, timeoutSec)
  }

  return {
    id: node.index_id || node.id,
    label: node.label || '',
    ip: node.ip || '',
    transport: mode,
    status: result.status,
    output: result.output || '',
    error: result.error || '',
    duration_ms: Date.now() - startedAt
  }
}

async function readReportHtml(type, id) {
  const isVuln = type === 'vulnerability'
  const dir = isVuln ? VULN_DIR : REPORTS_DIR
  const service = isVuln ? vulnReportService : inspectionReportService
  const report = await service.get(id)
  if (!report || !report.filename) throw new Error('报告不存在: ' + id)
  const filePath = path.resolve(dir, report.filename)
  if (!filePath.startsWith(dir + path.sep) || !fs.existsSync(filePath)) {
    throw new Error('报告文件不存在或已删除')
  }
  const html = fs.readFileSync(filePath, 'utf8')
  return html.length > 200000 ? html.slice(0, 200000) + '\n...[truncated]' : html
}

const TOOLS = [
  {
    name: 'list_nodes',
    description: '列出 ServerWatch 中已接入的服务器节点（ID、名称、IP、在线状态、SSH/探针能力）。',
    inputSchema: {
      type: 'object',
      properties: {
        online_only: { type: 'boolean', description: '仅返回在线节点' }
      }
    }
  },
  {
    name: 'get_node',
    description: '获取单个节点的元信息与最新快照（不包含 SSH 密码/私钥）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['string', 'number'], description: '节点 index_id 或内部 ID' }
      },
      required: ['id']
    }
  },
  {
    name: 'exec_command',
    description: '在单个节点执行 Shell 命令（自动选择 SSH 或探针任务通道），返回输出。',
    inputSchema: {
      type: 'object',
      properties: {
        node_id: { type: ['string', 'number'], description: '节点 index_id 或内部 ID' },
        command: { type: 'string', description: '要执行的 Shell 命令' },
        timeout: { type: 'number', description: '命令超时秒数，默认 30，0 表示不限' },
        transport: { type: 'string', enum: ['auto', 'ssh', 'agent'], description: '通道选择，默认 auto' }
      },
      required: ['node_id', 'command']
    }
  },
  {
    name: 'batch_exec',
    description: '在多个节点并发执行同一条 Shell 命令，返回每台结果。',
    inputSchema: {
      type: 'object',
      properties: {
        node_ids: { type: 'array', items: { type: ['string', 'number'] }, description: '节点 ID 列表' },
        command: { type: 'string', description: '要执行的 Shell 命令' },
        timeout: { type: 'number', description: '命令超时秒数，默认 30' },
        transport: { type: 'string', enum: ['auto', 'ssh', 'agent'], description: '通道选择，默认 auto' }
      },
      required: ['node_ids', 'command']
    }
  },
  {
    name: 'run_inspection',
    description: '立即触发一次服务器巡检，生成 HTML 巡检报告（异步执行，返回报告 ID）。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'list_inspection_reports',
    description: '列出巡检报告（时间、触发方式、正常/警告/异常统计）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回条数，默认 20' }
      }
    }
  },
  {
    name: 'run_vulnerability_scan',
    description: '立即触发一次漏洞扫描（sbscan：Spring Boot/Swagger/Actuator 未授权与主机软件漏洞）。targets 留空则扫描所有已接入节点 IP。',
    inputSchema: {
      type: 'object',
      properties: {
        targets: { type: 'string', description: '扫描目标，支持 IP/CIDR/IP 段，空格或逗号分隔；留空=所有节点 IP' },
        ports: { type: 'string', description: '端口，如 80,443,8080-8090；留空使用面板默认端口' },
        only: { type: 'string', description: '只扫描类别：swagger,actuator,druid,eureka,spring,nacos,tomcat,shiro' },
        prefix: { type: 'string', description: '应用上下文路径，如 /api' },
        host_header: { type: 'string', description: '强制 Host 头（虚拟主机场景）' },
        no_discover: { type: 'boolean', description: '关闭上下文路径/JS 关键字发现' },
        host_scan: { type: 'boolean', description: '是否在目标节点本机执行 sbscan --host-scan 软件漏洞检测（默认跟随面板设置）' }
      }
    }
  },
  {
    name: 'list_vulnerability_reports',
    description: '列出漏洞扫描报告（时间、目标、主机数、严重/高危/中危/低危统计）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回条数，默认 20' }
      }
    }
  },
  {
    name: 'get_report',
    description: '读取一份巡检或漏洞扫描报告的 HTML 内容（最多 200KB）。',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['inspection', 'vulnerability'], description: '报告类型' },
        id: { type: ['string', 'number'], description: '报告 ID' }
      },
      required: ['type', 'id']
    }
  }
]

const READONLY_TOOLS = new Set(["list_nodes","get_node","list_inspection_reports","list_vulnerability_reports","get_report"])
const VISIBLE_TOOLS = TOOLS.filter((t) => READONLY_TOOLS.has(t.name))

function sanitizeSnapshot(snapshot) {
  const copy = JSON.parse(JSON.stringify(snapshot || {}))
  delete copy.sync_token
  delete copy.token
  return copy
}

async function callTool(name, args) {
  if (!READONLY_TOOLS.has(name)) {
    throw new Error('只读安全模式下该 MCP 工具未开放: ' + String(name))
  }
  args = args || {}
  switch (name) {
    case 'list_nodes': {
      let nodes = await nodeService.getNodesWithoutHistory()
      if (args.online_only) nodes = nodes.filter((n) => n.online)
      return toolText(nodes.map(nodeSummary))
    }

    case 'get_node': {
      const node = await findNode(args.id)
      return toolText({
        ...nodeSummary(node),
        hostname: node.hostname || '',
        isp: node.isp || '',
        remark: node.remark || '',
        update_interval: node.update_interval,
        snapshot: sanitizeSnapshot(node.snapshot || {})
      })
    }

    case 'exec_command': {
      const node = await findNode(args.node_id)
      const command = String(args.command || '').trim()
      if (!command) throw new Error('command 不能为空')
      const timeout = Math.max(0, Math.min(3600, parseInt(args.timeout, 10) || 30))
      const result = await execOnNodeByTransport(node, command, timeout, args.transport)
      return toolText(result)
    }

    case 'batch_exec': {
      const ids = Array.isArray(args.node_ids) ? args.node_ids : []
      if (!ids.length) throw new Error('node_ids 不能为空')
      const command = String(args.command || '').trim()
      if (!command) throw new Error('command 不能为空')
      const timeout = Math.max(0, Math.min(3600, parseInt(args.timeout, 10) || 30))
      const transport = args.transport || 'auto'

      const nodes = []
      for (const id of ids) {
        const node = await nodeService.getNodeMetaById(id)
        if (node) nodes.push(node)
      }
      if (!nodes.length) throw new Error('没有匹配的节点')

      const results = new Array(nodes.length)
      let cursor = 0
      const worker = async () => {
        while (cursor < nodes.length) {
          const idx = cursor++
          try {
            results[idx] = await execOnNodeByTransport(nodes[idx], command, timeout, transport)
          } catch (e) {
            results[idx] = {
              id: nodes[idx].index_id || nodes[idx].id,
              label: nodes[idx].label || '',
              ip: nodes[idx].ip || '',
              transport: 'none',
              status: 'error',
              output: '',
              error: e.message,
              duration_ms: 0
            }
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(6, nodes.length) }, worker))
      return toolText({ total: nodes.length, results })
    }

    case 'run_inspection': {
      const job = await inspectionService.startJob('manual')
      return toolText({ report_id: job.id, running: true, message: '巡检已启动，稍后用 list_inspection_reports 查看进度' })
    }

    case 'list_inspection_reports': {
      const limit = Math.max(1, Math.min(200, parseInt(args.limit, 10) || 20))
      const reports = await inspectionReportService.list(limit)
      return toolText(reports.map((r) => ({
        id: r.id,
        created_at: r.created_at,
        trigger: r.trigger_type,
        status: r.status,
        total: r.total,
        ok: r.ok_count,
        warn: r.warn_count,
        fail: r.fail_count,
        error: r.error
      })))
    }

    case 'run_vulnerability_scan': {
      const job = await vulnscanService.startJob('manual', {
        targets: args.targets,
        ports: args.ports,
        only: args.only,
        prefix: args.prefix,
        host_header: args.host_header,
        no_discover: args.no_discover,
        host_scan: args.host_scan
      })
      return toolText({ report_id: job.id, running: true, message: '漏洞扫描已启动，稍后用 list_vulnerability_reports 查看进度' })
    }

    case 'list_vulnerability_reports': {
      const limit = Math.max(1, Math.min(200, parseInt(args.limit, 10) || 20))
      const reports = await vulnReportService.list(limit)
      return toolText(reports.map((r) => ({
        id: r.id,
        created_at: r.created_at,
        trigger: r.trigger_type,
        status: r.status,
        target: r.target,
        hosts: r.total_hosts,
        critical: r.critical,
        high: r.high,
        medium: r.medium,
        low: r.low,
        info: r.info,
        error: r.error
      })))
    }

    case 'get_report': {
      const type = args.type === 'vulnerability' ? 'vulnerability' : 'inspection'
      const html = await readReportHtml(type, args.id)
      return toolText(html)
    }

    default:
      throw new Error('未知工具: ' + name)
  }
}

async function handleRequest(req) {
  if (!req || typeof req !== 'object') return rpcError(null, -32600, 'Invalid Request')
  const id = req.id
  const method = req.method

  if (typeof method !== 'string') return rpcError(id === undefined ? null : id, -32600, 'Invalid Request')

  if (method.startsWith('notifications/')) return null

  switch (method) {
    case 'initialize':
      return rpcResult(id, {
        protocolVersion: (req.params && req.params.protocolVersion) || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ServerWatch MCP', version: '1.0.0' },
        instructions: 'ServerWatch 服务器监控与运维 MCP。可用工具：节点列表、命令执行、批量执行、巡检报告、漏洞扫描报告。'
      })

    case 'ping':
      return rpcResult(id, {})

    case 'tools/list':
      return rpcResult(id, { tools: VISIBLE_TOOLS })

    case 'tools/call': {
      const params = req.params || {}
      try {
        const result = await callTool(params.name, params.arguments)
        return rpcResult(id, result)
      } catch (e) {
        return rpcResult(id, toolError(e.message || '工具执行失败'))
      }
    }

    default:
      if (id === undefined) return null
      return rpcError(id, -32601, 'Method not found: ' + method)
  }
}

module.exports = {
  async handler(ctx) {
    if (!authOk(ctx)) {
      ctx.status = 401
      ctx.body = rpcError(null, -32001, 'Unauthorized: invalid MCP key')
      return
    }

    const body = ctx.request.body
    if (!body) {
      ctx.status = 400
      ctx.body = rpcError(null, -32700, 'Parse error: empty body')
      return
    }

    if (Array.isArray(body)) {
      const responses = []
      for (const item of body) {
        const response = await handleRequest(item)
        if (response) responses.push(response)
      }
      if (!responses.length) {
        ctx.status = 202
        ctx.body = ''
      } else {
        ctx.body = responses
      }
      return
    }

    const response = await handleRequest(body)
    if (!response) {
      ctx.status = 202
      ctx.body = ''
      return
    }
    ctx.body = response
  }
}
