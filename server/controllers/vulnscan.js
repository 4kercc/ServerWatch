const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const zlib = require('zlib')
const { spawn } = require('child_process')
const AdmZip = require('adm-zip')
const config = require('../config')
const nodeService = require('../models/node')
const taskService = require('../models/task')
const vulnService = require('../models/vuln')
const { execOnNode, uploadToNode } = require('../utils/ssh')

const VULN_DIR = path.resolve(process.cwd(), 'vuln_reports')
const TASK_FILE_DIR = path.resolve(process.cwd(), 'task_files')
const MAX_LIST = 5000
const MAX_TARGETS = 256
const MAX_SCAN_MS = 60 * 60 * 1000

// 节点端主机软件漏洞检测：在目标机本机执行 sbscan --host-scan
const HOST_SCAN_DIR = '/tmp/.serverwatch'
const HOST_SCAN_BIN = HOST_SCAN_DIR + '/sbscan'
const HOST_SCAN_TIMEOUT_SEC = 240
const HOST_SCAN_CONCURRENCY = 6
const HOST_SCAN_TOTAL_MS = 15 * 60 * 1000

let runningJob = null

const DEFAULT_PORTS = '80,443,8080,8081,8082,8443,9000,9090,9091,10000,7001,7002,8000,8888'

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function resolveBinary() {
  const cfg = config.data().vulnscan || {}
  const exe = process.platform === 'win32' ? '.exe' : ''
  const candidates = []
  if (cfg.binary_path) candidates.push(String(cfg.binary_path).trim())
  candidates.push(
    path.resolve(process.cwd(), 'sbscan' + exe),
    path.resolve(process.cwd(), 'sbscan_linux_amd64'),
    path.resolve(process.cwd(), 'sbscan_linux_arm64'),
    path.resolve(process.cwd(), 'sbscan-linux-all.run'),
    path.resolve(process.cwd(), 'sbscan_windows_amd64.exe'),
    '/usr/local/bin/sbscan',
    '/root/sbscan',
    '/opt/sbscan/sbscan'
  )

  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      const st = fs.statSync(candidate)
      if (st.isFile()) return candidate
    } catch (e) {}
  }
  return ''
}

// sbscan 参数白名单：目标/端口/类别等最终会进入子进程 argv，
// 这里统一拒绝控制字符与以 "-" 开头的值，防止被解析成扫描器自身参数。
const SCAN_ARG_RE = /^[A-Za-z0-9.,:_/\[\]-]+$/

function sanitizeScanArg(value, maxLen = 255) {
  const s = String(value == null ? '' : value).trim()
  if (!s) return ''
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error('扫描参数包含非法控制字符')
  if (s.length > maxLen) throw new Error('扫描参数过长')
  if (!SCAN_ARG_RE.test(s)) throw new Error('扫描参数包含非法字符: ' + s.slice(0, 40))
  if (/^-/.test(s)) throw new Error('扫描参数不能以 "-" 开头')
  return s
}

function parseTargetList(input) {
  let list = []
  if (Array.isArray(input)) list = input
  else if (typeof input === 'string') list = input.split(/[\s,]+/)
  list = list.map((s) => String(s || '').trim()).filter(Boolean)
  if (list.length > MAX_TARGETS) {
    throw new Error(`单次最多 ${MAX_TARGETS} 个目标（CIDR/网段算 1 个）`)
  }
  for (const item of list) {
    sanitizeScanArg(item)
  }
  return [...new Set(list)]
}

function normalizeTargets(input, nodes) {
  let list = parseTargetList(input)

  if (!list.length) {
    list = [...new Set((nodes || []).map((n) => String(n.ip || '').trim()).filter(Boolean))]
  }
  if (list.length > MAX_TARGETS) {
    throw new Error(`单次最多 ${MAX_TARGETS} 个目标（CIDR/网段算 1 个）`)
  }
  return [...new Set(list)]
}

function normalizePorts(value) {
  const ports = String(value || DEFAULT_PORTS).trim()
  if (!/^(auto|ss|all|[\d,\-]+)$/.test(ports)) {
    throw new Error('端口格式无效：支持 auto / ss / all / 8080,9000-9100')
  }
  return ports
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function existingBinary(file) {
  if (!file) return ''
  try {
    const st = fs.statSync(file)
    if (st.isFile() && st.size > 1024 * 1024) return path.resolve(file)
  } catch (e) {}
  return ''
}

// 节点端 sbscan 按架构解析：优先配置路径，其次常见文件名/位置
function resolveHostBinary(arch) {
  const cfg = config.data().vulnscan || {}
  const candidates = []
  if (arch === 'arm64') {
    if (cfg.host_binary_arm64) candidates.push(cfg.host_binary_arm64)
    candidates.push(
      path.resolve(process.cwd(), 'sbscan_linux_arm64'),
      '/root/sbscan_arm64',
      '/opt/sbscan/sbscan_linux_arm64'
    )
    if (process.arch === 'arm64') {
      if (cfg.binary_path) candidates.push(cfg.binary_path)
      candidates.push(path.resolve(process.cwd(), 'sbscan'), '/root/sbscan', '/usr/local/bin/sbscan')
    }
  } else {
    if (cfg.host_binary_amd64) candidates.push(cfg.host_binary_amd64)
    candidates.push(
      path.resolve(process.cwd(), 'sbscan_linux_amd64'),
      '/root/sbscan_amd64',
      '/opt/sbscan/sbscan_linux_amd64'
    )
    if (process.arch === 'x64') {
      if (cfg.binary_path) candidates.push(cfg.binary_path)
      candidates.push(path.resolve(process.cwd(), 'sbscan'), '/root/sbscan', '/usr/local/bin/sbscan')
    }
  }
  for (const candidate of candidates) {
    const found = existingBinary(candidate)
    if (found) return found
  }
  return ''
}

function parseArch(output) {
  const text = String(output || '').toLowerCase()
  if (/aarch64|arm64/.test(text)) return 'arm64'
  if (/x86_64|amd64/.test(text)) return 'amd64'
  return ''
}

function targetHostOnly(target) {
  let s = String(target || '').trim()
  if (!s) return ''
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  s = s.split('/')[0]
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    return end > 0 ? s.slice(1, end) : s
  }
  const firstColon = s.indexOf(':')
  if (firstColon > 0 && firstColon === s.lastIndexOf(':')) return s.slice(0, firstColon)
  return s
}

function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const n = parseInt(part, 10)
    if (n > 255) return null
    value = value * 256 + n
  }
  return value >>> 0
}

function targetMatchesIp(target, ip) {
  const text = String(target || '').trim()
  const address = String(ip || '').trim()
  if (!text || !address) return false

  if (text.includes('/')) {
    const [base, bitsText] = text.split('/')
    const bits = parseInt(bitsText, 10)
    const baseInt = ipv4ToInt(base)
    const ipInt = ipv4ToInt(address)
    if (baseInt == null || ipInt == null || !(bits >= 0 && bits <= 32)) return false
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (baseInt & mask) === (ipInt & mask)
  }

  const range = /^(\d+\.\d+\.\d+\.\d+)\s*-\s*(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (range) {
    const start = ipv4ToInt(range[1])
    const end = ipv4ToInt(range[2])
    const value = ipv4ToInt(address)
    if (start == null || end == null || value == null) return false
    return value >= Math.min(start, end) && value <= Math.max(start, end)
  }

  return targetHostOnly(text).toLowerCase() === address.toLowerCase()
}

function decodeHostScanOutput(output) {
  const text = String(output || '').trim()
  if (!text) throw new Error('节点未返回主机扫描数据')
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const last = lines[lines.length - 1] || ''
  const b64 = last.replace(/[^A-Za-z0-9+/=]/g, '')
  if (!b64) throw new Error('节点返回的主机扫描数据不是有效 Base64')
  const raw = Buffer.from(b64, 'base64')
  let data = raw
  try {
    data = zlib.gunzipSync(raw)
  } catch (e) {}
  return JSON.parse(data.toString('utf8'))
}

function flattenHostFindings(report, label, hostIp) {
  const findings = []
  const seen = new Set()
  const hostName = label || hostIp || report.hostname || '未知主机'
  for (const f of (report && report.findings) || []) {
    const key = [f.rule_id, f.matched_name, f.matched_version, f.vuln_name].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    // JAR/npm/pip 等组件需要靠具体文件路径定位所属应用；dpkg/rpm 通常没有 path
    const paths = Array.isArray(f.paths)
      ? f.paths.filter(Boolean)
      : (f.path ? [f.path] : [])
    const pathText = paths.length
      ? '文件路径:\n' + paths.slice(0, 100).map((p) => '  ' + p).join('\n') +
        (paths.length > 100 ? `\n  ... 共 ${paths.length} 个路径` : '')
      : ''
    const evidence = [
      pathText,
      f.evidence,
      f.constraint ? '约束: ' + f.constraint : '',
      f.affected_versions ? '影响版本: ' + f.affected_versions : '',
      f.matched_version ? '命中版本: ' + f.matched_version : '',
      f.source ? '来源: ' + f.source : ''
    ].filter(Boolean).join('\n')
    findings.push({
      host: hostName,
      ip: hostIp || '',
      port: 'host',
      url: f.advisory_no || f.rule_id || '',
      category: '主机软件',
      item: f.product || f.matched_name || '',
      title: f.vuln_name || f.advisory_title || f.product || '主机软件漏洞',
      severity: String(f.severity || 'info').toLowerCase(),
      confidence: f.confidence || '',
      status: 0,
      evidence,
      remediation: f.fix_hint || '',
      cve: Array.isArray(f.cve) ? f.cve.join(', ') : (f.cve || ''),
      rule_id: f.rule_id || '',
      advisory: f.advisory_no || '',
      matched_version: f.matched_version || '',
      paths,
      path_count: parseInt(f.path_count, 10) || paths.length
    })
  }
  return findings
}

function aggregateHostSummary(hostScans, hostFindings) {
  const result = { critical: 0, high: 0, medium: 0, low: 0, info: 0 }
  let summarized = false
  for (const entry of hostScans || []) {
    if (entry.status !== 'ok' || !entry.report || !entry.report.summary) continue
    summarized = true
    for (const key of Object.keys(result)) {
      result[key] += parseInt(entry.report.summary[key], 10) || 0
    }
  }
  if (!summarized) {
    for (const f of hostFindings || []) {
      if (result[f.severity] !== undefined) result[f.severity]++
    }
  }
  return result
}

async function waitForTask(taskId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = await taskService.getTask(taskId)
    if (task && ['success', 'error', 'timeout', 'cancelled'].includes(task.status)) return task
    await sleep(1000)
  }
  return { status: 'timeout', output: '', error: '节点任务等待超时' }
}

async function agentExec(node, command, timeoutSec) {
  const batchId = 'hostscan_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex')
  const taskId = await taskService.createTask({
    batchId,
    nodeId: node.id,
    type: 'exec',
    payload: { command, timeout: timeoutSec, guard_verified: true }
  })
  if (!taskId) return { status: 'error', output: '', error: '任务入队失败' }
  return waitForTask(taskId, (timeoutSec + 180) * 1000)
}

async function agentUpload(node, localPath) {
  const token = crypto.randomBytes(16).toString('hex')
  const targetPath = path.join(TASK_FILE_DIR, token + '.bin')
  fs.mkdirSync(TASK_FILE_DIR, { recursive: true })
  fs.copyFileSync(localPath, targetPath)
  const size = fs.statSync(targetPath).size
  const batchId = 'hostscan_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex')
  await taskService.createFile({ token, filename: 'sbscan', filePath: targetPath, size, batchId })
  const taskId = await taskService.createTask({
    batchId,
    nodeId: node.id,
    type: 'upload',
    payload: {
      filename: 'sbscan',
      remoteDir: HOST_SCAN_DIR,
      mode: 0o755,
      size,
      fileToken: token
    }
  })
  if (!taskId) {
    await taskService.removeFile(token)
    return { status: 'error', output: '', error: '任务入队失败' }
  }
  const result = await waitForTask(taskId, 5 * 60 * 1000)
  if (result.status === 'success') await taskService.removeFile(token)
  return result
}

async function runNodeHostScan(node, reportId) {
  const label = node.label || node.hostname || node.ip || ('节点 ' + node.id)
  const entry = { host: node.ip || '', label, status: 'error', transport: '', error: '', report: null }
  const hasSsh = Boolean(node.ssh_password || node.ssh_key)
  const agentVersion = parseInt((node.snapshot || {}).agent_version, 10) || 0

  if (!hasSsh && agentVersion < 2) {
    entry.status = 'skipped'
    entry.error = '未配置 SSH 凭据，且探针版本低于 v2，无法在节点本机执行扫描'
    return entry
  }

  const transport = hasSsh ? 'ssh' : 'agent'
  entry.transport = transport
  const probeCmd = `if [ -x ${HOST_SCAN_BIN} ] && ${HOST_SCAN_BIN} --version >/dev/null 2>&1; then echo __SW_SBSCAN_READY__; else uname -m; fi`

  let probe
  if (transport === 'ssh') probe = await execOnNode(node, probeCmd, 25).promise
  else probe = await agentExec(node, probeCmd, 25)

  if (probe.status !== 'success') {
    entry.error = '节点探测失败: ' + (probe.error || probe.output || probe.status)
    return entry
  }

  const probeOutput = String(probe.output || '')
  if (!probeOutput.includes('__SW_SBSCAN_READY__')) {
    const arch = parseArch(probeOutput)
    if (!arch) {
      entry.status = 'skipped'
      entry.error = '无法识别节点架构: ' + probeOutput.slice(0, 120)
      return entry
    }
    const binary = resolveHostBinary(arch)
    if (!binary) {
      entry.status = 'skipped'
      entry.error = `面板未找到 ${arch} 版 sbscan，无法下发到该节点`
      return entry
    }
    let upload
    if (transport === 'ssh') {
      upload = await uploadToNode(node, {
        localPath: binary,
        remoteDir: HOST_SCAN_DIR,
        filename: 'sbscan',
        mode: 0o755
      }, 240).promise
    } else {
      upload = await agentUpload(node, binary)
    }
    if (upload.status !== 'success') {
      entry.error = '下发节点扫描器失败: ' + (upload.error || upload.output || upload.status)
      return entry
    }
  }

  const safeId = String(node.id).replace(/[^a-zA-Z0-9_-]/g, '')
  const remoteJson = `${HOST_SCAN_DIR}/hostscan-${reportId}-${safeId}.json`
  const cmd = [
    `mkdir -p ${HOST_SCAN_DIR} 2>/dev/null || true`,
    `${HOST_SCAN_BIN} --host-scan --silent --no-color -o ${remoteJson} >/dev/null 2>&1 || { echo __SW_HOSTSCAN_FAIL__; rm -f ${remoteJson}; exit 1; }`,
    `if command -v gzip >/dev/null 2>&1; then gzip -c ${remoteJson} | base64 | tr -d '\\n'; else base64 ${remoteJson} | tr -d '\\n'; fi`,
    `rm -f ${remoteJson}`
  ].join('\n')

  let scan
  if (transport === 'ssh') scan = await execOnNode(node, cmd, HOST_SCAN_TIMEOUT_SEC + 30).promise
  else scan = await agentExec(node, cmd, HOST_SCAN_TIMEOUT_SEC)

  if (scan.status !== 'success' || String(scan.output || '').includes('__SW_HOSTSCAN_FAIL__')) {
    entry.error = '主机扫描失败: ' + (scan.error || (scan.output || '').slice(0, 160) || scan.status)
    return entry
  }

  try {
    entry.report = decodeHostScanOutput(scan.output)
    entry.status = 'ok'
  } catch (e) {
    entry.error = '主机扫描结果解析失败: ' + e.message
  }
  return entry
}

async function mapLimit(items, limit, fn) {
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = index++
      if (current >= items.length) return
      await fn(items[current], current)
    }
  })
  await Promise.all(workers)
}

async function collectHostScans(reportId, targets, nodes, options) {
  if (!options.hostScan) return { enabled: false, entries: [], findings: [], matched: 0, candidates: 0 }

  const matched = []
  const seen = new Set()
  for (const node of nodes || []) {
    const ip = String(node.ip || '').trim()
    if (!ip || seen.has(ip)) continue
    if (!(targets || []).some((target) => targetMatchesIp(target, ip))) continue
    seen.add(ip)
    matched.push(node)
  }

  const candidates = []
  const entries = []
  for (const node of matched) {
    const hasSsh = Boolean(node.ssh_password || node.ssh_key)
    const agentVersion = parseInt((node.snapshot || {}).agent_version, 10) || 0
    if (!hasSsh && agentVersion < 2) {
      entries.push({
        host: node.ip || '',
        label: node.label || node.hostname || node.ip || ('节点 ' + node.id),
        status: 'skipped',
        transport: '',
        error: '未配置 SSH 凭据，且探针版本低于 v2',
        report: null
      })
    } else {
      candidates.push(node)
    }
  }

  const deadline = Date.now() + HOST_SCAN_TOTAL_MS
  await mapLimit(candidates, HOST_SCAN_CONCURRENCY, async (node) => {
    if (Date.now() > deadline) {
      entries.push({
        host: node.ip || '',
        label: node.label || node.hostname || node.ip || ('节点 ' + node.id),
        status: 'skipped',
        transport: '',
        error: '主机扫描总时长超过限制，已跳过',
        report: null
      })
      return
    }
    entries.push(await runNodeHostScan(node, reportId))
  })

  entries.sort((a, b) => String(a.host).localeCompare(String(b.host)))
  const findings = []
  for (const entry of entries) {
    if (entry.status === 'ok' && entry.report) {
      findings.push(...flattenHostFindings(entry.report, entry.label, entry.host))
    }
  }
  return { enabled: true, entries, findings, matched: matched.length, candidates: candidates.length }
}

function runScanner(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let finished = false
    let child
    try {
      child = spawn(bin, args, { windowsHide: true })
    } catch (e) {
      resolve({ code: -2, stdout: '', stderr: e.message })
      return
    }

    const timer = setTimeout(() => {
      if (finished) return
      finished = true
      try { child.kill('SIGKILL') } catch (e) {}
      resolve({ code: -1, stdout, stderr: stderr + '\n扫描超时（' + Math.round(timeoutMs / 60000) + ' 分钟）' })
    }, timeoutMs)

    child.stdout.on('data', (d) => {
      stdout += d.toString()
      if (stdout.length > 200000) stdout = stdout.slice(-200000)
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString()
      if (stderr.length > 200000) stderr = stderr.slice(-200000)
    })
    child.on('error', (err) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ code: -2, stdout, stderr: err.message })
    })
    child.on('close', (code) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

const SEVERITY_META = {
  critical: { label: '严重', cls: 'sev-critical' },
  high: { label: '高危', cls: 'sev-high' },
  medium: { label: '中危', cls: 'sev-medium' },
  low: { label: '低危', cls: 'sev-low' },
  info: { label: '信息', cls: 'sev-info' }
}

function severityBadge(severity) {
  const meta = SEVERITY_META[severity] || SEVERITY_META.info
  return `<span class="badge ${meta.cls}">${meta.label}</span>`
}

function flattenFindings(report) {
  const findings = []
  for (const host of report.hosts || []) {
    for (const service of host.services || []) {
      for (const finding of service.findings || []) {
        findings.push({
          host: finding.host || host.host,
          port: finding.port || service.port,
          scheme: finding.scheme || service.scheme,
          url: finding.url || '',
          category: finding.category || '',
          item: finding.item || '',
          title: finding.title || '',
          severity: finding.severity || 'info',
          confidence: finding.confidence || '',
          status: finding.status || 0,
          evidence: finding.evidence || '',
          remediation: finding.remediation || '',
          cve: finding.cve || ''
        })
      }
    }
  }
  const rank = { critical: 5, high: 4, medium: 3, low: 2, info: 1 }
  findings.sort((a, b) => (rank[b.severity] || 0) - (rank[a.severity] || 0))
  return findings
}

function renderHtml({ report, findings, hostScans = [], hostFindings = [], options, triggerType, createdAt, scannerPath }) {
  const summary = report.summary || {}
  const hostSummary = aggregateHostSummary(hostScans, hostFindings)
  const date = new Date(createdAt)
  const stamp = date.toLocaleString('zh-CN', { hour12: false })
  const critical = (summary.critical || 0) + hostSummary.critical
  const high = (summary.high || 0) + hostSummary.high
  const medium = (summary.medium || 0) + hostSummary.medium
  const low = (summary.low || 0) + hostSummary.low
  const info = (summary.info || 0) + hostSummary.info
  const totalFindings = findings.length + hostFindings.length
  const hostOkCount = (hostScans || []).filter((s) => s.status === 'ok').length
  const hostFailedCount = (hostScans || []).filter((s) => s.status && s.status !== 'ok' && s.status !== 'skipped').length
  const hostSkippedCount = (hostScans || []).filter((s) => s.status === 'skipped').length
  const hostRuleCount = (hostScans.find((s) => s.status === 'ok' && s.report && s.report.rule_count)?.report.rule_count) || 0

  // 按主机 IP 聚合：网络/Web 漏洞 + 节点主机软件漏洞，报告按 IP 分区展示
  const groupMap = new Map()
  const ensureGroup = (host, label) => {
    const key = String(host || '').trim() || '未知主机'
    if (!groupMap.has(key)) groupMap.set(key, { key, label: '', network: [], host: [], scan: null })
    const group = groupMap.get(key)
    if (label && !group.label && String(label).trim() !== key) group.label = String(label).trim()
    return group
  }
  for (const host of report.hosts || []) ensureGroup(host.host, '')
  for (const f of findings) ensureGroup(f.host, '').network.push(f)
  for (const f of hostFindings) {
    const key = f.ip || f.host
    const group = ensureGroup(key, f.ip ? f.host : '')
    group.host.push(f)
  }
  for (const entry of hostScans || []) {
    if (!entry || !entry.host) continue
    ensureGroup(entry.host, entry.label).scan = entry
  }

  const networkHostByKey = new Map()
  for (const host of report.hosts || []) {
    networkHostByKey.set(String(host.host || '').trim(), host)
  }

  const countGroup = (group) => {
    const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0, total: 0 }
    for (const f of [...group.network, ...group.host]) {
      if (counts[f.severity] !== undefined) counts[f.severity]++
    }
    counts.total = counts.critical + counts.high + counts.medium + counts.low + counts.info
    return counts
  }
  const riskOf = (group) => {
    const c = countGroup(group)
    return c.critical * 100000 + c.high * 1000 + c.medium * 100 + c.low * 10 + c.info
  }
  const groups = [...groupMap.values()].sort((a, b) => {
    const diff = riskOf(b) - riskOf(a)
    if (diff !== 0) return diff
    const ia = ipv4ToInt(a.key)
    const ib = ipv4ToInt(b.key)
    if (ia != null && ib != null) return ia - ib
    return a.key.localeCompare(b.key)
  })

  const usedSlugs = new Set()
  for (const group of groups) {
    let base = 'host-' + group.key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    if (!base || base === 'host-') base = 'host-unknown'
    let slug = base
    let index = 2
    while (usedSlugs.has(slug)) slug = base + '-' + index++
    usedSlugs.add(slug)
    group.slug = slug
  }

  const hostTitle = (group) => {
    const label = group.label && group.label !== group.key ? group.label + ' · ' : ''
    return label + group.key
  }

  const severityPills = (counts) => {
    const pills = [
      counts.critical ? `<span class="pill sev-critical">严重 ${counts.critical}</span>` : '',
      counts.high ? `<span class="pill sev-high">高危 ${counts.high}</span>` : '',
      counts.medium ? `<span class="pill sev-medium">中危 ${counts.medium}</span>` : '',
      counts.low ? `<span class="pill sev-low">低危 ${counts.low}</span>` : '',
      counts.info ? `<span class="pill sev-info">信息 ${counts.info}</span>` : ''
    ].filter(Boolean)
    return pills.length ? pills.join('') : '<span class="pill sev-info">无漏洞</span>'
  }

  const scanStatusBadge = (entry) => {
    if (!entry) return '<span class="badge sev-info">未执行</span>'
    if (entry.status === 'ok') return '<span class="badge sev-low">成功</span>'
    if (entry.status === 'skipped') return `<span class="badge sev-medium" title="${esc(entry.error || '')}">跳过</span>`
    return `<span class="badge sev-high" title="${esc(entry.error || '')}">失败</span>`
  }

  const networkFindingRows = (list) => list.map((f) => `
    <tr>
      <td>${severityBadge(f.severity)}</td>
      <td class="mono">${esc(f.port)}</td>
      <td>${esc(f.category)} / ${esc(f.item)}</td>
      <td><div class="find-title">${esc(f.title)}</div><div class="mono url">${esc(f.url)}</div></td>
      <td><div class="evidence">${esc(f.evidence)}</div>${f.cve ? `<div class="mono cve">${esc(f.cve)}</div>` : ''}</td>
      <td class="remediation">${esc(f.remediation || '-')}</td>
    </tr>`).join('')

  const hostFindingRows = (list) => list.map((f) => `
    <tr>
      <td>${severityBadge(f.severity)}</td>
      <td>${esc(f.item || '-')}<br/><span class="muted small mono">${esc(f.matched_version || '')}</span></td>
      <td><div class="find-title">${esc(f.title)}</div>${f.advisory ? `<div class="mono url">${esc(f.advisory)}</div>` : ''}</td>
      <td><div class="evidence">${esc(f.evidence || '-')}</div>${f.cve ? `<div class="mono cve">${esc(f.cve)}</div>` : ''}</td>
      <td class="remediation">${esc(f.remediation || '-')}</td>
    </tr>`).join('')

  const hostIndexRows = groups.map((group) => {
    const counts = countGroup(group)
    return `<tr>
      <td class="mono"><a class="host-link" href="#${group.slug}">${esc(group.key)}</a></td>
      <td>${esc(group.label || '-')}</td>
      <td class="num sev-critical-text">${counts.critical}</td>
      <td class="num sev-high-text">${counts.high}</td>
      <td class="num sev-medium-text">${counts.medium}</td>
      <td class="num sev-low-text">${counts.low}</td>
      <td class="num">${counts.info}</td>
      <td class="num total-num">${counts.total}</td>
      <td>${scanStatusBadge(group.scan)}</td>
      <td><a class="host-link small" href="#${group.slug}">查看</a></td>
    </tr>`
  }).join('')

  const hostMobileCards = groups.map((group) => {
    const counts = countGroup(group)
    return `<a class="host-mobile-card" href="#${group.slug}">
      <div class="host-mobile-top">
        <span class="mono host-mobile-ip">${esc(group.key)}</span>
        <span class="host-mobile-name">${esc(group.label || '-')}</span>
      </div>
      <div class="host-mobile-meta">严重 ${counts.critical} · 高危 ${counts.high} · 中危 ${counts.medium} · 低危 ${counts.low} · 信息 ${counts.info} · 合计 ${counts.total}</div>
      <div class="host-mobile-action">查看该主机漏洞 →</div>
    </a>`
  }).join('')

  const hostSections = groups.map((group) => {
    const counts = countGroup(group)
    const network = networkHostByKey.get(group.key)
    const scan = group.scan
    const scanReport = scan && scan.status === 'ok' ? (scan.report || {}) : null
    const services = (network && network.services || [])
      .map((s) => `${s.scheme || 'http'}://${group.key}:${s.port}${s.spring_boot ? ' [SpringBoot]' : ''}`)
    const openPorts = (network && network.open_ports || []).join(', ')
    const meta = []
    if (openPorts) meta.push('开放端口: ' + openPorts)
    if (services.length) meta.push('HTTP 服务: ' + services.join(' · '))
    if (scanReport) {
      meta.push('系统: ' + (scanReport.os || '未知'))
      meta.push('软件项: ' + (scanReport.inventory_count || 0))
      meta.push('规则: ' + (scanReport.rule_count || 0))
    } else if (scan && scan.status !== 'ok') {
      meta.push('主机软件扫描: ' + (scan.error || scan.status || '未执行'))
    }

    return `<section class="section host-section" id="${group.slug}">
      <div class="host-head">
        <div>
          <h3>${esc(hostTitle(group))}</h3>
          <div class="muted small">${meta.length ? meta.map((item) => esc(item)).join(' · ') : '暂无更多主机信息'}</div>
        </div>
        <a class="back-link" href="#host-index">↑ 返回主机清单</a>
      </div>
      <div class="sev-pills">${severityPills(counts)}</div>
      ${group.network.length ? `<h4>网络 / Web 漏洞（${group.network.length}）</h4>
      <div class="table-wrap"><table><thead><tr><th style="width:70px">级别</th><th style="width:110px">端口</th><th style="width:150px">类别/项</th><th>标题 / URL</th><th>证据</th><th>修复建议</th></tr></thead>
      <tbody>${networkFindingRows(group.network)}</tbody></table></div>` : ''}
      ${group.host.length ? `<h4>主机软件漏洞（${group.host.length}）</h4>
      <div class="table-wrap"><table><thead><tr><th style="width:70px">级别</th><th style="width:160px">产品 / 命中版本</th><th>漏洞</th><th>证据 / 影响版本</th><th>修复建议</th></tr></thead>
      <tbody>${hostFindingRows(group.host)}</tbody></table></div>` : ''}
      ${!group.network.length && !group.host.length ? '<div class="empty-host">该主机未发现漏洞</div>' : ''}
    </section>`
  }).join('')

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>ServerWatch 漏洞扫描报告 ${esc(stamp)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f4f6fa;color:#1f2937;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:1240px;margin:0 auto;padding:28px 20px 60px}
.hero{background:linear-gradient(135deg,#3b0d0d,#7f1d1d 55%,#111827);color:#fff;border-radius:16px;padding:28px 32px;box-shadow:0 10px 30px rgba(127,29,29,.2)}
.hero h1{margin:0 0 6px;font-size:24px;letter-spacing:.5px}
.hero p{margin:0;color:#fecaca;font-size:13px;line-height:1.8}
.summary{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;margin:22px 0 26px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:15px 16px;box-shadow:0 2px 8px rgba(15,23,42,.04)}
.card .num{font-size:26px;font-weight:700;line-height:1.2}
.card .label{color:#6b7280;font-size:12px;margin-top:2px}
.section{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:20px 22px;margin-bottom:18px;box-shadow:0 2px 10px rgba(15,23,42,.04)}
.section h3{margin:0 0 12px;font-size:16px}
.badge{display:inline-block;font-size:11px;padding:2px 8px;border-radius:999px;font-weight:700;white-space:nowrap}
.sev-critical{background:#7f1d1d;color:#fff}
.sev-high{background:#fee2e2;color:#991b1b}
.sev-medium{background:#fef3c7;color:#92400e}
.sev-low{background:#dbeafe;color:#1e40af}
.sev-info{background:#f1f5f9;color:#475569}
.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.muted{color:#6b7280}.small{font-size:12px}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th{text-align:left;color:#6b7280;font-weight:600;background:#f8fafc;border-bottom:1px solid #e5e7eb;padding:8px}
td{padding:8px;border-bottom:1px solid #f1f5f9;vertical-align:top}
.find-title{font-weight:600;color:#111827}
.url{margin-top:3px;color:#475569;word-break:break-all;font-size:11.5px}
.evidence{white-space:pre-wrap;word-break:break-all;font-size:11.5px;color:#334155;max-height:120px;overflow:auto;background:#f8fafc;border-radius:6px;padding:6px}
.cve{margin-top:4px;color:#b91c1c;font-size:11px}
.remediation{color:#475569;font-size:12px;max-width:280px}
.host-link{color:#b91c1c;font-weight:600;text-decoration:none;border-bottom:1px dashed rgba(185,28,28,.45)}
.host-link:hover{color:#7f1d1d;border-bottom-style:solid}
.host-index .num{text-align:center;font-variant-numeric:tabular-nums}
.sev-critical-text{color:#7f1d1d;font-weight:700}
.sev-high-text{color:#dc2626;font-weight:700}
.sev-medium-text{color:#d97706;font-weight:700}
.sev-low-text{color:#2563eb;font-weight:700}
.total-num{font-weight:700;color:#111827}
.host-section{scroll-margin-top:16px}
.host-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.host-head h3{margin:0 0 4px}
.back-link{display:inline-block;font-size:12px;color:#475569;text-decoration:none;border:1px solid #e5e7eb;background:#f8fafc;border-radius:6px;padding:4px 9px;white-space:nowrap}
.back-link:hover{background:#f1f5f9;color:#111827}
.sev-pills{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 4px}
.pill{display:inline-block;font-size:11px;padding:3px 9px;border-radius:999px;font-weight:600;white-space:nowrap}
.host-section h4{margin:18px 0 8px;font-size:13px;color:#374151}
.table-wrap{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}
.empty-host{padding:8px 0;color:#6b7280;font-size:12.5px}
.host-mobile-list{display:none}
.host-mobile-card{display:block;text-decoration:none;color:inherit;border:1px solid #e5e7eb;border-radius:10px;padding:10px 12px;margin-bottom:8px;background:#f8fafc}
.host-mobile-card:active{background:#f1f5f9}
.host-mobile-top{display:flex;justify-content:space-between;gap:8px;align-items:baseline}
.host-mobile-ip{font-size:14px;font-weight:700;color:#b91c1c}
.host-mobile-name{font-size:12px;color:#6b7280;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.host-mobile-meta{font-size:11.5px;color:#475569;margin-top:4px;line-height:1.7}
.host-mobile-action{margin-top:4px;font-size:11.5px;color:#b91c1c;font-weight:600}
.ok-banner{padding:14px 16px;border-radius:10px;background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;font-weight:600;margin-bottom:18px}
.warn-banner{padding:12px 16px;border-radius:10px;background:#fffbeb;color:#92400e;border:1px solid #fde68a;margin-bottom:16px;font-size:12.5px}
.foot{margin-top:30px;text-align:center;color:#94a3b8;font-size:12px}
@media (max-width:900px){.summary{grid-template-columns:repeat(3,1fr)}}
@media (max-width:700px){
  #host-index .table-wrap{display:none}
  .host-mobile-list{display:block}
  .host-head h3{font-size:15px}
  .host-head{gap:8px}
  .back-link{font-size:11.5px;padding:3px 8px}
  .host-section h4{font-size:12.5px}
}
@media print{body{background:#fff}.hero{box-shadow:none}.section{break-inside:avoid;box-shadow:none}.wrap{padding:0}}
</style></head><body><div class="wrap">
<div class="hero">
  <h1>ServerWatch 漏洞扫描报告</h1>
  <p>生成时间 ${esc(stamp)} · 触发方式 ${triggerType === 'scheduled' ? '每日定时扫描' : '手动扫描'} · 目标 ${esc((options.targets || []).join(', '))}<br/>
  端口 ${esc(options.ports)} · 用时 ${esc(report.duration_sec != null ? report.duration_sec + 's' : '-')} · 扫描器 ${esc((report.tool || 'sbscan') + ' ' + (report.version || ''))}</p>
</div>
<div class="summary">
  <div class="card"><div class="num">${summary.hosts_scanned || 0}</div><div class="label">扫描主机</div></div>
  <div class="card"><div class="num">${summary.open_ports || 0}</div><div class="label">开放端口</div></div>
  <div class="card"><div class="num" style="color:#7f1d1d">${critical}</div><div class="label">严重</div></div>
  <div class="card"><div class="num" style="color:#dc2626">${high}</div><div class="label">高危</div></div>
  <div class="card"><div class="num" style="color:#d97706">${medium}</div><div class="label">中危</div></div>
  <div class="card"><div class="num" style="color:#2563eb">${low}</div><div class="label">低危</div></div>
</div>
${totalFindings === 0 ? '<div class="ok-banner">未发现高置信度的 Swagger / Actuator 未授权或主机软件漏洞。</div>' : ''}
<div class="section" id="host-index">
  <h3>主机清单 <span class="muted small">（点击 IP 查看该主机的漏洞清单；按风险降序）</span></h3>
  <div class="muted small" style="margin-bottom:10px">共 ${groups.length} 台主机 · 网络/Web ${findings.length} 条 · 主机软件 ${hostFindings.length} 条 · 主机软件扫描 成功 ${hostOkCount} / 失败 ${hostFailedCount} / 跳过 ${hostSkippedCount}（规则 ${hostRuleCount} 条）</div>
  <div class="host-mobile-list">${hostMobileCards || '<div class="muted">无</div>'}</div>
  <div class="table-wrap">
  <table class="host-index"><thead><tr><th>主机 IP</th><th>节点名</th><th>严重</th><th>高危</th><th>中危</th><th>低危</th><th>信息</th><th>合计</th><th>主机软件扫描</th><th></th></tr></thead>
  <tbody>${hostIndexRows || '<tr><td colspan="10" class="muted">无</td></tr>'}</tbody></table>
  </div>
</div>
${hostSections}
<div class="section">
  <h3>扫描信息</h3>
  <div class="muted small">扫描器路径: <span class="mono">${esc(scannerPath)}</span> · HTTP 服务 ${summary.http_services || 0} · Spring Boot 服务 ${summary.spring_boot_services || 0} · 信息级 ${info} 条
  <br/>主机软件漏洞检测: ${options.hostScan ? '已启用' : '未启用'} · 节点扫描 ${hostScans.length} 台（成功 ${hostOkCount} / 失败 ${hostFailedCount} / 跳过 ${hostSkippedCount}）· 主机软件发现 ${hostFindings.length} 条
  ${report.firewall ? '<br/>防火墙: ' + esc(report.firewall.line || '') : ''}
  ${report.host_scan ? '<br/>面板本机主机软件扫描: 已启用' : ''}</div>
</div>
<div class="foot">由 ServerWatch + sbscan 自动生成 · ${esc(stamp)}</div>
</div></body></html>`
}

async function generateReport(reportId, filename, options) {
  const jsonPath = path.join(VULN_DIR, `.scan-${reportId}.json`)
  try {
    fs.mkdirSync(VULN_DIR, { recursive: true })

    const args = [
      '-t', options.targets.join(','),
      '-p', options.ports,
      '-o', jsonPath,
      '--silent',
      '--no-color'
    ]
    if (options.only) args.push('--only', String(options.only))
    if (options.prefix) args.push('--prefix', String(options.prefix))
    if (options.hostHeader) args.push('--host-header', String(options.hostHeader))
    if (options.noDiscover) args.push('--no-discover')
    if (!options.hostScan) args.push('--no-host-scan')

    const targetCount = options.targets.length
    const timeoutMs = Math.min(MAX_SCAN_MS, Math.max(5 * 60 * 1000, targetCount * 2 * 60 * 1000))
    const result = await runScanner(options.bin, args, timeoutMs)

    if (!fs.existsSync(jsonPath)) {
      const tail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-6).join(' | ')
      throw new Error(`扫描器未生成报告（退出码 ${result.code}）${tail ? ': ' + tail : ''}`)
    }

    let raw
    try {
      raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
    } catch (e) {
      throw new Error('扫描报告 JSON 解析失败: ' + e.message)
    }

    const findings = flattenFindings(raw)
    const summary = raw.summary || {}
    const hostScans = []
    const hostFindings = []

    // 面板本机目标：sbscan 会自动附带 host_scan，直接并入报告
    if (raw.host_scan) {
      const localTarget = (options.targets || []).find((t) => /^(127\.0\.0\.1|localhost|::1)$/i.test(targetHostOnly(t)))
      const localIp = localTarget ? targetHostOnly(localTarget) : '127.0.0.1'
      hostScans.push({
        host: localIp,
        label: raw.host_scan.hostname || '本机',
        status: 'ok',
        transport: 'local',
        error: '',
        report: raw.host_scan
      })
      hostFindings.push(...flattenHostFindings(raw.host_scan, raw.host_scan.hostname || '本机', localIp))
    }

    // 其余目标：在匹配到的节点本机执行 sbscan --host-scan
    const remoteHost = await collectHostScans(reportId, options.targets, options.nodes || [], options)
    if (remoteHost.enabled) {
      hostScans.push(...remoteHost.entries)
      hostFindings.push(...remoteHost.findings)
    }

    const hostSummary = aggregateHostSummary(hostScans, hostFindings)
    const combined = {
      critical: (summary.critical || 0) + hostSummary.critical,
      high: (summary.high || 0) + hostSummary.high,
      medium: (summary.medium || 0) + hostSummary.medium,
      low: (summary.low || 0) + hostSummary.low,
      info: (summary.info || 0) + hostSummary.info
    }
    const hostOkCount = hostScans.filter((s) => s.status === 'ok').length
    const hostFailedCount = hostScans.filter((s) => s.status && s.status !== 'ok' && s.status !== 'skipped').length
    const hostSkippedCount = hostScans.filter((s) => s.status === 'skipped').length
    const hostRuleCount = (hostScans.find((s) => s.status === 'ok' && s.report && s.report.rule_count) || {}).report?.rule_count || 0

    const createdAt = Date.now()
    const html = renderHtml({
      report: raw,
      findings,
      hostScans,
      hostFindings,
      options,
      triggerType: options.triggerType,
      createdAt,
      scannerPath: options.bin
    })

    fs.writeFileSync(path.join(VULN_DIR, filename), html, 'utf8')

    const smallSummary = {
      tool: raw.tool || 'sbscan',
      scanner_version: raw.version || '',
      target: options.targets.join(','),
      ports: options.ports,
      duration_sec: raw.duration_sec || 0,
      hosts_scanned: summary.hosts_scanned || 0,
      open_ports: summary.open_ports || 0,
      http_services: summary.http_services || 0,
      spring_boot_services: summary.spring_boot_services || 0,
      protected_endpoints: summary.protected_endpoints || 0,
      critical: combined.critical,
      high: combined.high,
      medium: combined.medium,
      low: combined.low,
      info: combined.info,
      network_findings: findings.length,
      host_findings: hostFindings.length,
      total_findings: findings.length + hostFindings.length,
      host_scan: {
        enabled: Boolean(options.hostScan),
        nodes: hostScans.length,
        ok: hostOkCount,
        failed: hostFailedCount,
        skipped: hostSkippedCount,
        matched: remoteHost.matched || 0,
        candidates: remoteHost.candidates || 0,
        rules: hostRuleCount,
        critical: hostSummary.critical,
        high: hostSummary.high,
        medium: hostSummary.medium,
        low: hostSummary.low,
        info: hostSummary.info
      }
    }

    await vulnService.finish(reportId, {
      status: 'ready',
      totalHosts: summary.hosts_scanned || 0,
      critical: combined.critical,
      high: combined.high,
      medium: combined.medium,
      low: combined.low,
      info: combined.info,
      summary: smallSummary,
      error: ''
    })
  } catch (e) {
    await vulnService.finish(reportId, {
      status: 'error',
      totalHosts: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0,
      summary: {},
      error: e.message || '漏洞扫描失败'
    })
  } finally {
    try { fs.unlinkSync(jsonPath) } catch (e) {}
  }
}

async function startJob(triggerType, options = {}) {
  if (runningJob) return { id: runningJob.id, running: true }

  const cfg = config.data().vulnscan || {}
  const bin = resolveBinary()
  if (!bin) {
    throw new Error('未找到 sbscan 扫描器：请将 sbscan 二进制放到服务器（如 /root/sbscan）并在漏洞扫描页填写路径')
  }

  const allNodes = await nodeService.getNodesWithoutHistory()
  const nodes = allNodes.filter((n) => n.installed)
  const targets = normalizeTargets(options.targets, nodes)
  if (!targets.length) {
    throw new Error('没有可扫描的目标：请填写 IP/网段，或先接入至少一个节点')
  }
  const ports = normalizePorts(options.ports || cfg.default_ports)
  const scanOnly = sanitizeScanArg(options.only)
  const scanPrefix = sanitizeScanArg(options.prefix)
  const scanHostHeader = sanitizeScanArg(options.host_header || options.hostHeader)
  const hostScan = options.host_scan === undefined
    ? cfg.host_scan !== false
    : (options.host_scan === true || options.host_scan === 'true' || options.host_scan === 1 || options.host_scan === '1')

  const now = new Date()
  const stamp = now.getFullYear() +
    String(now.getMonth() + 1).padStart(2, '0') +
    String(now.getDate()).padStart(2, '0') + '-' +
    String(now.getHours()).padStart(2, '0') +
    String(now.getMinutes()).padStart(2, '0') +
    String(now.getSeconds()).padStart(2, '0')
  const filename = `vuln-${stamp}-${crypto.randomBytes(3).toString('hex')}.html`

  const id = await vulnService.create({
    filename,
    triggerType,
    target: targets.join(',')
  })

  const holder = { id }
  runningJob = holder

  generateReport(id, filename, {
    bin, targets, ports,
    only: scanOnly,
    prefix: scanPrefix,
    hostHeader: scanHostHeader,
    noDiscover: Boolean(options.no_discover || options.noDiscover),
    hostScan,
    nodes: allNodes,
    triggerType
  }).catch(() => {}).finally(() => { runningJob = null })

  return { id, running: false }
}

async function tickSchedule() {
  const cfg = config.data().vulnscan || {}
  if (!cfg.enabled || !cfg.time) return
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(cfg.time))
  if (!m) return
  const h = parseInt(m[1], 10)
  const min = parseInt(m[2], 10)
  if (h > 23 || min > 59) return
  const now = new Date()
  const scheduled = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min, 0, 0).getTime()
  if (Date.now() < scheduled) return
  if (runningJob) return
  if (await vulnService.hasScheduledSince(scheduled)) return
  try {
    await startJob('scheduled', { targets: cfg.targets || [] })
  } catch (e) {
    console.error('[Vulnscan Scheduler]', e.message)
  }
}

function publicSettings() {
  const cfg = config.data().vulnscan || {}
  const resolved = resolveBinary()
  return {
    enabled: Boolean(cfg.enabled),
    time: cfg.time || '04:00',
    binary_path: cfg.binary_path || '',
    default_ports: cfg.default_ports || DEFAULT_PORTS,
    targets: Array.isArray(cfg.targets) ? cfg.targets : [],
    host_scan: cfg.host_scan !== false,
    host_binary_amd64: cfg.host_binary_amd64 || '',
    host_binary_arm64: cfg.host_binary_arm64 || '',
    resolved_binary: resolved,
    binary_found: Boolean(resolved)
  }
}

module.exports = {
  tickSchedule,
  startJob,

  async overview(ctx) {
    const reports = await vulnService.list(MAX_LIST)
    const nodes = await nodeService.getNodesWithoutHistory()
    const now = Date.now()
    const servers = nodes
      .filter((n) => String(n.ip || '').trim())
      .map((n) => ({
        id: n.index_id || n.id,
        label: n.label || n.hostname || n.ip,
        ip: n.ip,
        online: now - n.time_response < 30000,
        installed: Boolean(n.installed)
      }))
    ctx.body = {
      status: 0,
      message: '',
      data: {
        settings: publicSettings(),
        running: runningJob ? { id: runningJob.id } : null,
        reports,
        servers
      }
    }
  },

  async run(ctx) {
    if (runningJob) {
      ctx.body = { status: 0, message: '漏洞扫描进行中', data: { id: runningJob.id, running: true } }
      return
    }
    const body = ctx.request.body || {}
    try {
      const job = await startJob('manual', {
        targets: body.targets,
        ports: body.ports,
        only: body.only,
        prefix: body.prefix,
        host_header: body.host_header,
        no_discover: body.no_discover,
        host_scan: body.host_scan
      })
      ctx.body = { status: 0, message: '', data: { id: job.id, running: true } }
    } catch (e) {
      ctx.status = 400
      ctx.body = { status: 400, message: e.message }
    }
  },

  async settings(ctx) {
    const body = ctx.request.body || {}
    const old = config.data().vulnscan || {}
    const enabled = body.enabled === undefined ? Boolean(old.enabled) : (body.enabled === true || body.enabled === 'true' || body.enabled === 1)
    const time = String(body.time !== undefined ? body.time : (old.time || '04:00')).trim()
    if (!/^\d{1,2}:\d{2}$/.test(time)) {
      ctx.status = 400
      ctx.body = { status: 400, message: '时间格式应为 HH:MM' }
      return
    }
    const [h, m] = time.split(':').map(Number)
    if (h > 23 || m > 59) {
      ctx.status = 400
      ctx.body = { status: 400, message: '时间超出有效范围' }
      return
    }

    const ports = String(body.default_ports !== undefined ? body.default_ports : (old.default_ports || DEFAULT_PORTS)).trim()
    if (!/^(auto|ss|all|[\d,\-]+)$/.test(ports)) {
      ctx.status = 400
      ctx.body = { status: 400, message: '端口格式无效' }
      return
    }

    const binaryPath = String(body.binary_path !== undefined ? body.binary_path : (old.binary_path || '')).trim()
    if (binaryPath) {
      try {
        const st = fs.statSync(binaryPath)
        if (!st.isFile()) throw new Error('not file')
      } catch (e) {
        ctx.status = 400
        ctx.body = { status: 400, message: '扫描器路径不存在或不是文件: ' + binaryPath }
        return
      }
    }

    let targets
    try {
      targets = parseTargetList(body.targets !== undefined ? body.targets : (old.targets || []))
    } catch (e) {
      ctx.status = 400
      ctx.body = { status: 400, message: e.message }
      return
    }

    const hostScan = body.host_scan === undefined
      ? old.host_scan !== false
      : (body.host_scan === true || body.host_scan === 'true' || body.host_scan === 1 || body.host_scan === '1')
    const hostBinaryAmd64 = String(body.host_binary_amd64 !== undefined ? body.host_binary_amd64 : (old.host_binary_amd64 || '')).trim()
    const hostBinaryArm64 = String(body.host_binary_arm64 !== undefined ? body.host_binary_arm64 : (old.host_binary_arm64 || '')).trim()
    for (const [name, file] of [['amd64', hostBinaryAmd64], ['arm64', hostBinaryArm64]]) {
      if (!file) continue
      try {
        const st = fs.statSync(file)
        if (!st.isFile()) throw new Error('not file')
      } catch (e) {
        ctx.status = 400
        ctx.body = { status: 400, message: `${name} 节点扫描器路径不存在或不是文件: ${file}` }
        return
      }
    }

    const current = Object.assign({}, config.data(), {
      vulnscan: {
        enabled,
        time: String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0'),
        binary_path: binaryPath,
        default_ports: ports,
        targets,
        host_scan: hostScan,
        host_binary_amd64: hostBinaryAmd64,
        host_binary_arm64: hostBinaryArm64
      }
    })
    await config.save(current)
    ctx.body = { status: 0, message: '', data: publicSettings() }
  },

  async download(ctx) {
    const report = await vulnService.get(ctx.params.id)
    if (!report || !report.filename) {
      ctx.status = 404
      ctx.body = { status: 404, message: '报告不存在' }
      return
    }
    const filePath = path.resolve(VULN_DIR, report.filename)
    if (!filePath.startsWith(VULN_DIR + path.sep) || !fs.existsSync(filePath)) {
      ctx.status = 404
      ctx.body = { status: 404, message: '报告文件不存在或已删除' }
      return
    }
    ctx.type = 'text/html; charset=utf-8'
    ctx.set('Content-Disposition', 'inline; filename="' + encodeURIComponent(report.filename) + '"')
    ctx.body = fs.createReadStream(filePath)
  },

  async downloadAll(ctx) {
    const reports = await vulnService.list(MAX_LIST)
    const entries = []
    for (const report of reports) {
      if (report.status !== 'ready' || !report.filename) continue
      const filePath = path.resolve(VULN_DIR, report.filename)
      if (filePath.startsWith(VULN_DIR + path.sep) && fs.existsSync(filePath)) {
        entries.push({ report, filePath })
      }
    }
    if (!entries.length) {
      ctx.status = 404
      ctx.body = { status: 404, message: '暂无可下载的漏洞扫描报告' }
      return
    }

    const zip = new AdmZip()
    for (const entry of entries) zip.addLocalFile(entry.filePath, '', entry.report.filename)
    const manifest = entries.map((entry) => {
      const time = new Date(entry.report.created_at).toLocaleString('zh-CN', { hour12: false })
      const trigger = entry.report.trigger_type === 'scheduled' ? '每日定时' : '手动触发'
      return `${time}\t${trigger}\t${entry.report.target}\t${entry.report.total_hosts}\t严重${entry.report.critical}/高危${entry.report.high}/中危${entry.report.medium}/低危${entry.report.low}\t${entry.report.filename}`
    })
    zip.addFile('vuln-reports-index.txt', Buffer.from(
      '生成时间\t触发方式\t目标\t主机数\t统计\t报告文件\n' + manifest.join('\n'),
      'utf8'
    ))

    const now = new Date()
    const stamp = now.getFullYear() +
      String(now.getMonth() + 1).padStart(2, '0') +
      String(now.getDate()).padStart(2, '0') + '-' +
      String(now.getHours()).padStart(2, '0') +
      String(now.getMinutes()).padStart(2, '0')
    ctx.type = 'application/zip'
    ctx.set('Content-Disposition', 'attachment; filename="serverwatch-vuln-reports-' + stamp + '.zip"')
    ctx.body = zip.toBuffer()
  },

  async remove(ctx) {
    const report = await vulnService.remove(ctx.params.id)
    if (report && report.filename) {
      const filePath = path.resolve(VULN_DIR, report.filename)
      if (filePath.startsWith(VULN_DIR + path.sep)) {
        try { fs.unlinkSync(filePath) } catch (e) {}
      }
    }
    ctx.body = { status: 0, message: '已删除', data: null }
  },

  async recover() {
    await vulnService.markStaleRunning()
  }
}
