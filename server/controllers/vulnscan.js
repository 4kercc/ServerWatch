const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawn } = require('child_process')
const AdmZip = require('adm-zip')
const config = require('../config')
const nodeService = require('../models/node')
const vulnService = require('../models/vuln')

const VULN_DIR = path.resolve(process.cwd(), 'vuln_reports')
const MAX_LIST = 5000
const MAX_TARGETS = 256
const MAX_SCAN_MS = 60 * 60 * 1000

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

function parseTargetList(input) {
  let list = []
  if (Array.isArray(input)) list = input
  else if (typeof input === 'string') list = input.split(/[\s,]+/)
  list = list.map((s) => String(s || '').trim()).filter(Boolean)
  if (list.length > MAX_TARGETS) {
    throw new Error(`单次最多 ${MAX_TARGETS} 个目标（CIDR/网段算 1 个）`)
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

function renderHtml({ report, findings, options, triggerType, createdAt, scannerPath }) {
  const summary = report.summary || {}
  const date = new Date(createdAt)
  const stamp = date.toLocaleString('zh-CN', { hour12: false })
  const critical = summary.critical || 0
  const high = summary.high || 0
  const medium = summary.medium || 0
  const low = summary.low || 0
  const info = summary.info || 0
  const totalFindings = summary.total_findings || findings.length

  const hostRows = (report.hosts || []).map((host) => {
    const services = host.services || []
    const svcText = services.map((s) => `${s.scheme || 'http'}://${host.host}:${s.port}${s.spring_boot ? ' [SpringBoot]' : ''}`).join('<br/>') || '-'
    const count = services.reduce((acc, s) => acc + ((s.findings || []).length), 0)
    return `<tr><td class="mono">${esc(host.host)}</td><td class="mono">${(host.open_ports || []).join(', ') || '-'}</td><td>${svcText}</td><td>${count}</td></tr>`
  }).join('')

  const findingRows = findings.map((f) => `
    <tr>
      <td>${severityBadge(f.severity)}</td>
      <td class="mono">${esc(f.host)}:${esc(f.port)}</td>
      <td>${esc(f.category)} / ${esc(f.item)}</td>
      <td><div class="find-title">${esc(f.title)}</div><div class="mono url">${esc(f.url)}</div></td>
      <td><div class="evidence">${esc(f.evidence)}</div>${f.cve ? `<div class="mono cve">${esc(f.cve)}</div>` : ''}</td>
      <td class="remediation">${esc(f.remediation || '-')}</td>
    </tr>`).join('')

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
.ok-banner{padding:14px 16px;border-radius:10px;background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;font-weight:600;margin-bottom:18px}
.warn-banner{padding:12px 16px;border-radius:10px;background:#fffbeb;color:#92400e;border:1px solid #fde68a;margin-bottom:16px;font-size:12.5px}
.foot{margin-top:30px;text-align:center;color:#94a3b8;font-size:12px}
@media (max-width:900px){.summary{grid-template-columns:repeat(3,1fr)}}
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
<div class="section">
  <h3>主机 / 服务概览</h3>
  <table><thead><tr><th>主机</th><th>开放端口</th><th>HTTP 服务</th><th>发现数</th></tr></thead><tbody>${hostRows || '<tr><td colspan="4" class="muted">无</td></tr>'}</tbody></table>
</div>
<div class="section">
  <h3>漏洞明细 <span class="muted small">（${totalFindings} 条，已按严重级别排序；受保护端点 ${summary.protected_endpoints || 0} 个未计入）</span></h3>
  <table><thead><tr><th style="width:70px">级别</th><th style="width:130px">主机/端口</th><th style="width:150px">类别/项</th><th>标题 / URL</th><th>证据</th><th>修复建议</th></tr></thead>
  <tbody>${findingRows || '<tr><td colspan="6" class="muted">无</td></tr>'}</tbody></table>
</div>
<div class="section">
  <h3>扫描信息</h3>
  <div class="muted small">扫描器路径: <span class="mono">${esc(scannerPath)}</span> · HTTP 服务 ${summary.http_services || 0} · Spring Boot 服务 ${summary.spring_boot_services || 0} · 信息级 ${info} 条
  ${report.firewall ? '<br/>防火墙: ' + esc(report.firewall.line || '') : ''}
  ${report.host_scan ? '<br/>主机软件扫描: 已启用' : ''}</div>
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
    const createdAt = Date.now()
    const html = renderHtml({
      report: raw,
      findings,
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
      critical: summary.critical || 0,
      high: summary.high || 0,
      medium: summary.medium || 0,
      low: summary.low || 0,
      info: summary.info || 0,
      total_findings: summary.total_findings || findings.length
    }

    await vulnService.finish(reportId, {
      status: 'ready',
      totalHosts: summary.hosts_scanned || 0,
      critical: summary.critical || 0,
      high: summary.high || 0,
      medium: summary.medium || 0,
      low: summary.low || 0,
      info: summary.info || 0,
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

  const nodes = (await nodeService.getNodesWithoutHistory()).filter((n) => n.installed)
  const targets = normalizeTargets(options.targets, nodes)
  if (!targets.length) {
    throw new Error('没有可扫描的目标：请填写 IP/网段，或先接入至少一个节点')
  }
  const ports = normalizePorts(options.ports || cfg.default_ports)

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
    only: options.only,
    prefix: options.prefix,
    hostHeader: options.host_header || options.hostHeader,
    noDiscover: Boolean(options.no_discover || options.noDiscover),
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
        no_discover: body.no_discover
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

    const current = Object.assign({}, config.data(), {
      vulnscan: {
        enabled,
        time: String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0'),
        binary_path: binaryPath,
        default_ports: ports,
        targets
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
      try { fs.unlinkSync(path.join(VULN_DIR, report.filename)) } catch (e) {}
    }
    ctx.body = { status: 0, message: '已删除', data: null }
  },

  async recover() {
    await vulnService.markStaleRunning()
  }
}
