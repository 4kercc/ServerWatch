const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const AdmZip = require('adm-zip')
const config = require('../config')
const nodeService = require('../models/node')
const taskService = require('../models/task')
const reportService = require('../models/inspection')
const { execOnNode } = require('../utils/ssh')

const REPORTS_DIR = path.resolve(process.cwd(), 'reports')
const CONCURRENCY = 6
const MAX_LIST = 5000 // 报告永久保存，列表接口最多返回 5000 条
const NODE_TIMEOUT_SEC = 90

// 容器/精简内核环境下常见的无害失败单元：
// proc-sys-fs-binfmt_misc.mount 等由 systemd 自动生成，LXC/OpenVZ 或内核未启用
// binfmt_misc 时会失败，但不影响服务器正常运行，不计入巡检告警。
const BENIGN_FAILED_UNITS = new Set([
  'proc-sys-fs-binfmt_misc.mount',
  'proc-sys-fs-binfmt_misc.automount',
  'sys-kernel-config.mount',
  'sys-kernel-debug.mount',
  'dev-hugepages.mount',
  'dev-mqueue.mount',
  'systemd-binfmt.service'
])

function splitFailedUnits(units) {
  const all = Array.isArray(units) ? units : []
  return {
    actionable: all.filter((u) => !BENIGN_FAILED_UNITS.has(u)),
    ignored: all.filter((u) => BENIGN_FAILED_UNITS.has(u))
  }
}

// 用户自定义忽略规则：支持精确 unit 名与 * 通配符（如 *.mount、apt-daily*.service）
function matchUnitPattern(unit, pattern) {
  const p = String(pattern || '').trim()
  if (!p) return false
  if (!p.includes('*')) return unit === p
  const regex = new RegExp('^' + p.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
  return regex.test(unit)
}

function isUserIgnored(unit, patterns) {
  if (!Array.isArray(patterns) || !patterns.length) return false
  return patterns.some((p) => matchUnitPattern(unit, p))
}

let runningJob = null
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ============ 巡检采集脚本 (在目标机执行，输出 @@SECTION 分节文本) ============
const INSPECT_SCRIPT = `LANG=C; export LANG
echo "@@BASIC"
echo "hostname=$(hostname 2>/dev/null | tr '|' '/' | tr '\\n' ' ')"
os_name=""
if [ -f /etc/os-release ]; then . /etc/os-release; os_name="$PRETTY_NAME"; fi
if [ -z "$os_name" ]; then os_name="$(uname -s)"; fi
echo "os=$(echo "$os_name" | tr '|' '/' | tr '\\n' ' ')"
echo "kernel=$(uname -r | tr '|' '/')"
echo "arch=$(uname -m)"
echo "uptime=$(awk '{print int($1)}' /proc/uptime 2>/dev/null)"
echo "datetime=$(date '+%Y-%m-%d %H:%M:%S')"
echo "@@CPU"
cores=$(nproc 2>/dev/null)
if [ -z "$cores" ]; then cores=$(grep -c '^processor' /proc/cpuinfo 2>/dev/null); fi
if [ -z "$cores" ]; then cores=0; fi
echo "cores=$cores"
set -- $(cat /proc/loadavg 2>/dev/null)
echo "load1=$1"
echo "load5=$2"
echo "load15=$3"
read cpu u n s i w irq sirq st g gn < /proc/stat
t1=$((u+n+s+i+w+irq+sirq+st)); i1=$i
sleep 1
read cpu u n s i w irq sirq st g gn < /proc/stat
t2=$((u+n+s+i+w+irq+sirq+st)); i2=$i
dt=$((t2-t1)); di=$((i2-i1))
if [ "$dt" -gt 0 ]; then echo "usage=$(( (dt-di)*100/dt ))"; else echo "usage=0"; fi
echo "@@MEM"
awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}/SwapTotal/{st=$2}/SwapFree/{sf=$2}END{used=t-a; pct=(t>0)?int(used*100/t):0; spct=(st>0)?int((st-sf)*100/st):0; printf "total_kb=%d\\navail_kb=%d\\nused_pct=%d\\nswap_total_kb=%d\\nswap_used_pct=%d\\n", t,a,pct,st,spct}' /proc/meminfo 2>/dev/null
echo "@@DISK"
df -P -k -x tmpfs -x devtmpfs 2>/dev/null | awk 'NR>1 {mp=$6; if (mp=="/" || mp ~ /^\\/[A-Za-z0-9_.-]+$/) {gsub(/%/,"",$5); print $1"|"mp"|"$2"|"$3"|"$5}}' | head -30
echo "@@INODE"
df -P -i -x tmpfs -x devtmpfs 2>/dev/null | awk 'NR>1 {mp=$6; if (mp=="/" || mp ~ /^\\/[A-Za-z0-9_.-]+$/) {gsub(/%/,"",$5); print $1"|"mp"|"$2"|"$3"|"$5}}' | head -30
echo "@@PORTS"
if command -v ss >/dev/null 2>&1; then ss -tuln 2>/dev/null | awk 'NR>1 {print $1"|"$5}' | head -80
elif command -v netstat >/dev/null 2>&1; then netstat -tuln 2>/dev/null | awk 'NR>2 {print $1"|"$4}' | head -80
fi
echo "@@PROC"
if ps axo pid,user,pcpu,pmem,comm >/dev/null 2>&1; then
  ps axo pid,user,pcpu,pmem,comm --sort=-pcpu 2>/dev/null | head -6 | awk 'NR>1 {print $1"|"$2"|"$3"|"$4"|"$5}'
else
  ps aux 2>/dev/null | head -6 | awk 'NR>1 {print $2"|"$1"|"$3"|"$4"|"$11}'
fi
echo "@@SERVICES"
if command -v systemctl >/dev/null 2>&1; then
  echo "system_state=$(systemctl is-system-running 2>/dev/null | tr '|' '/')"
  systemctl --failed --no-legend --plain --no-pager 2>/dev/null | awk '{if ($1 != "") print "failed|"$1}' | head -20
fi
echo "@@TIME"
if command -v timedatectl >/dev/null 2>&1; then
  echo "ntp_sync=$(timedatectl show -p NTPSynchronized --value 2>/dev/null | tr '|' '/')"
  echo "timezone=$(timedatectl show -p Timezone --value 2>/dev/null | tr '|' '/')"
else
  echo "ntp_sync=unknown"
  echo "timezone=unknown"
fi
echo "@@SECURITY"
rl=$(grep -iE '^[[:space:]]*PermitRootLogin' /etc/ssh/sshd_config 2>/dev/null | tail -1 | awk '{print $2}')
if [ -z "$rl" ]; then rl="unknown"; fi
echo "root_login=$rl"
echo "uid0_users=$(awk -F: '$3==0{printf "%s,",$1}' /etc/passwd 2>/dev/null | sed 's/,$//')"
fw="none"
if command -v systemctl >/dev/null 2>&1; then
  for svc in firewalld ufw nftables; do
    if systemctl is-active --quiet $svc 2>/dev/null; then fw=$svc; break; fi
  done
fi
echo "firewall=$fw"
echo "@@END"
`

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function formatBytes(kb) {
  const n = (parseInt(kb, 10) || 0) * 1024
  if (n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return v.toFixed(v >= 100 || i === 0 ? 0 : 1) + ' ' + units[i]
}

function formatUptime(seconds) {
  let s = parseInt(seconds, 10) || 0
  const d = Math.floor(s / 86400); s %= 86400
  const h = Math.floor(s / 3600); s %= 3600
  const m = Math.floor(s / 60)
  if (d > 0) return d + ' 天 ' + h + ' 小时'
  if (h > 0) return h + ' 小时 ' + m + ' 分钟'
  return m + ' 分钟'
}

function parseOutput(raw) {
  const data = {
    basic: {}, cpu: {}, mem: {}, time: {}, security: {},
    disks: [], inodes: [], ports: [], procs: [], failedServices: [], systemState: ''
  }
  let section = ''
  const lines = String(raw || '').split(/\r?\n/)
  for (const line of lines) {
    if (line.startsWith('@@')) {
      section = line.slice(2).trim().toLowerCase()
      continue
    }
    if (!line.trim()) continue
    if (['basic', 'cpu', 'mem', 'time', 'security'].includes(section)) {
      const idx = line.indexOf('=')
      if (idx > 0) data[section][line.slice(0, idx)] = line.slice(idx + 1).trim()
    } else if (section === 'disk' || section === 'inode') {
      const p = line.split('|')
      if (p.length >= 5) {
        const item = { fs: p[0], mount: p[1], total_kb: parseInt(p[2], 10) || 0, used_kb: parseInt(p[3], 10) || 0, pct: parseInt(p[4], 10) || 0 }
        if (section === 'disk') data.disks.push(item)
        else data.inodes.push(item)
      }
    } else if (section === 'ports') {
      const p = line.split('|')
      data.ports.push({ proto: p[0] || '', addr: p[1] || '' })
    } else if (section === 'proc') {
      const p = line.split('|')
      data.procs.push({ pid: p[0], user: p[1], cpu: parseFloat(p[2]) || 0, mem: parseFloat(p[3]) || 0, cmd: p[4] })
    } else if (section === 'services') {
      if (line.startsWith('system_state=')) data.systemState = line.split('=')[1] || ''
      else if (line.startsWith('failed|')) data.failedServices.push(line.slice(7).trim())
    }
  }
  return data
}

function evaluate(data, ignorePatterns = []) {
  const warnings = []
  const mem = parseInt(data.mem.used_pct, 10) || 0
  const swap = parseInt(data.mem.swap_used_pct, 10) || 0
  const cores = parseInt(data.cpu.cores, 10) || 1
  const load1 = parseFloat(data.cpu.load1) || 0

  if (mem >= 90) warnings.push({ level: 'fail', text: '内存使用率 ' + mem + '%' })
  else if (mem >= 80) warnings.push({ level: 'warn', text: '内存使用率 ' + mem + '%' })

  if (swap >= 80) warnings.push({ level: 'warn', text: 'Swap 使用率 ' + swap + '%' })

  if (load1 > cores * 2) warnings.push({ level: 'fail', text: '1 分钟负载 ' + load1 + ' 超过核心数 ' + cores + ' 的 2 倍' })
  else if (load1 > cores) warnings.push({ level: 'warn', text: '1 分钟负载 ' + load1 + ' 超过核心数 ' + cores })

  for (const d of data.disks) {
    if (d.pct >= 90) warnings.push({ level: 'fail', text: '磁盘 ' + d.mount + ' 使用率 ' + d.pct + '%' })
    else if (d.pct >= 80) warnings.push({ level: 'warn', text: '磁盘 ' + d.mount + ' 使用率 ' + d.pct + '%' })
  }
  for (const i of data.inodes) {
    if (i.pct >= 90) warnings.push({ level: 'warn', text: 'inode ' + i.mount + ' 使用率 ' + i.pct + '%' })
  }

  const allFailed = Array.isArray(data.failedServices) ? data.failedServices : []
  const failedIgnoredBenign = allFailed.filter((u) => BENIGN_FAILED_UNITS.has(u))
  const failedIgnoredUser = allFailed.filter((u) => !BENIGN_FAILED_UNITS.has(u) && isUserIgnored(u, ignorePatterns))
  const failedActionable = allFailed.filter((u) => !BENIGN_FAILED_UNITS.has(u) && !isUserIgnored(u, ignorePatterns))
  if (failedActionable.length > 0) {
    warnings.push({ level: 'warn', text: failedActionable.length + ' 个 systemd 服务失败: ' + failedActionable.slice(0, 5).join(', ') })
  }
  if (data.time.ntp_sync === 'no') warnings.push({ level: 'warn', text: '系统时间未同步 (NTP)' })
  if (data.security.root_login === 'yes') warnings.push({ level: 'warn', text: 'SSH 允许 root 登录' })
  if (data.security.uid0_users && data.security.uid0_users !== 'root') {
    warnings.push({ level: 'warn', text: '存在非 root 的 UID 0 用户: ' + data.security.uid0_users })
  }

  const status = warnings.some(w => w.level === 'fail') ? 'fail' : (warnings.length ? 'warn' : 'ok')
  return { status, warnings, failedActionable, failedIgnoredBenign, failedIgnoredUser }
}

function detectCapability(node) {
  const hasSsh = Boolean(node.ssh_password || node.ssh_key)
  const ver = parseInt((node.snapshot || {}).agent_version, 10) || 0
  const hasAgent = Boolean(node.installed) && ver >= 2
  return { hasSsh, hasAgent, legacyAgent: Boolean(node.installed) && ver < 2 }
}

async function runAgentTask(node, command, timeoutSec) {
  const taskId = await taskService.createTask({
    batchId: 'inspect_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'),
    nodeId: node.id,
    type: 'exec',
    payload: { command, timeout: timeoutSec }
  })
  if (!taskId) return { status: 'error', error: '巡检任务入队失败' }
  const deadline = Date.now() + (timeoutSec + 120) * 1000
  while (Date.now() < deadline) {
    await sleep(1000)
    const task = await taskService.getTask(taskId)
    if (!task) return { status: 'error', error: '巡检任务丢失' }
    if (['success', 'error', 'timeout', 'cancelled'].includes(task.status)) return task
  }
  await taskService.completeTask(taskId, 'timeout', '', '等待探针执行超时')
  return { status: 'timeout', error: '等待探针执行超时（探针可能离线）' }
}

async function inspectNode(node, ignorePatterns = []) {
  const startedAt = Date.now()
  const cap = detectCapability(node)
  const b64 = Buffer.from(INSPECT_SCRIPT, 'utf8').toString('base64')
  const command = 'echo ' + b64 + ' | base64 -d | bash'

  let transport = 'none'
  let result = null
  try {
    if (cap.hasSsh) {
      transport = 'ssh'
      result = await execOnNode(node, command, NODE_TIMEOUT_SEC).promise
    } else if (cap.hasAgent) {
      transport = 'none'
      result = { status: 'skipped', output: '', error: 'Agent 已切换为只读监控模式，远程巡检需配置 SSH 凭据', duration_ms: 0 }
    } else {
      return {
        node,
        transport: 'none',
        status: 'fail',
        warnings: [{ level: 'fail', text: '无可用巡检通道：未配置 SSH 凭据，且探针版本过低或未安装' }],
        data: null,
        duration_ms: 0
      }
    }
  } catch (e) {
    return {
      node, transport, status: 'fail',
      warnings: [{ level: 'fail', text: '巡检执行异常: ' + e.message }],
      data: null, duration_ms: Date.now() - startedAt
    }
  }

  if (!result || result.status !== 'success') {
    return {
      node, transport, status: 'fail',
      warnings: [{ level: 'fail', text: '采集失败: ' + ((result && result.error) || '未知错误') }],
      data: null, duration_ms: Date.now() - startedAt
    }
  }

  const data = parseOutput(result.output)
  const evaluated = evaluate(data, ignorePatterns)
  return {
    node, transport, data,
    status: evaluated.status,
    warnings: evaluated.warnings,
    failedActionable: evaluated.failedActionable,
    failedIgnoredBenign: evaluated.failedIgnoredBenign,
    failedIgnoredUser: evaluated.failedIgnoredUser,
    duration_ms: Date.now() - startedAt
  }
}

async function runPool(items, worker) {
  let cursor = 0
  const runners = []
  for (let i = 0; i < Math.min(CONCURRENCY, items.length); i++) {
    runners.push((async () => {
      while (cursor < items.length) {
        const idx = cursor++
        await worker(items[idx], idx)
      }
    })())
  }
  await Promise.all(runners)
}

function statusBadge(status) {
  if (status === 'ok') return '<span class="badge ok">正常</span>'
  if (status === 'warn') return '<span class="badge warn">警告</span>'
  return '<span class="badge fail">异常</span>'
}

function pctBar(pct, level) {
  const p = Math.max(0, Math.min(100, parseInt(pct, 10) || 0))
  return '<div class="bar"><div class="bar-in ' + level + '" style="width:' + p + '%"></div></div>'
}

function levelFor(pct, warnAt, failAt) {
  if (pct >= failAt) return 'fail'
  if (pct >= warnAt) return 'warn'
  return 'ok'
}

function renderNodeCard(r) {
  const n = r.node
  const d = r.data || {}
  const warningsHtml = r.warnings.length
    ? '<ul class="warnings">' + r.warnings.map(w => '<li class="' + w.level + '">' + esc(w.text) + '</li>').join('') + '</ul>'
    : '<p class="muted">未发现异常项</p>'

  let metricsHtml = '<p class="muted">无法采集到指标数据</p>'
  if (d.basic && d.cpu && d.mem) {
    const memPct = parseInt(d.mem.used_pct, 10) || 0
    const swapPct = parseInt(d.mem.swap_used_pct, 10) || 0
    const cpuPct = parseInt(d.cpu.usage, 10) || 0
    metricsHtml = `
      <div class="metrics">
        <div class="metric"><div class="metric-top"><span>CPU 使用率</span><b>${cpuPct}%</b></div>${pctBar(cpuPct, levelFor(cpuPct, 70, 90))}</div>
        <div class="metric"><div class="metric-top"><span>内存使用率</span><b>${memPct}%</b></div>${pctBar(memPct, levelFor(memPct, 80, 90))}</div>
        <div class="metric"><div class="metric-top"><span>Swap 使用率</span><b>${swapPct}%</b></div>${pctBar(swapPct, levelFor(swapPct, 60, 80))}</div>
        <div class="metric"><div class="metric-top"><span>1 分钟负载</span><b>${esc(d.cpu.load1 || '-')}</b></div><div class="muted small">核心 ${esc(d.cpu.cores || '-')} · 5m ${esc(d.cpu.load5 || '-')} · 15m ${esc(d.cpu.load15 || '-')}</div></div>
      </div>`
  }

  let diskHtml = ''
  if (d.disks && d.disks.length) {
    diskHtml = `
      <h4>磁盘使用</h4>
      <table><thead><tr><th>挂载点</th><th>文件系统</th><th>已用 / 总量</th><th style="width:180px">使用率</th></tr></thead><tbody>
      ${d.disks.map(x => `<tr><td>${esc(x.mount)}</td><td class="mono">${esc(x.fs)}</td><td>${formatBytes(x.used_kb)} / ${formatBytes(x.total_kb)}</td><td>${pctBar(x.pct, levelFor(x.pct, 80, 90))}<span class="pct">${x.pct}%</span></td></tr>`).join('')}
      </tbody></table>`
  }

  let procHtml = ''
  if (d.procs && d.procs.length) {
    procHtml = `
      <h4>CPU 占用 Top 进程</h4>
      <table><thead><tr><th>PID</th><th>用户</th><th>CPU%</th><th>MEM%</th><th>进程</th></tr></thead><tbody>
      ${d.procs.slice(0, 5).map(p => `<tr><td class="mono">${esc(p.pid)}</td><td>${esc(p.user)}</td><td>${esc(p.cpu)}</td><td>${esc(p.mem)}</td><td class="mono">${esc(p.cmd)}</td></tr>`).join('')}
      </tbody></table>`
  }

  let portHtml = ''
  if (d.ports && d.ports.length) {
    portHtml = `<h4>监听端口 <span class="muted small">(共 ${d.ports.length} 个)</span></h4>
      <div class="ports">${d.ports.slice(0, 24).map(p => `<span class="port">${esc(p.proto)} ${esc(p.addr)}</span>`).join('')}${d.ports.length > 24 ? '<span class="muted small">…</span>' : ''}</div>`
  }

  const info = d.basic || {}
  const sec = d.security || {}
  const tm = d.time || {}

  const failedActionable = r.failedActionable || []
  const failedIgnoredBenign = r.failedIgnoredBenign || []
  const failedIgnoredUser = r.failedIgnoredUser || []
  return `
  <section class="node ${r.status}">
    <div class="node-head">
      <div>
        <h3>${esc(n.label || '未命名主机')} ${statusBadge(r.status)}</h3>
        <div class="muted small mono">${esc(n.ip || '-')} · ${esc(info.os || '未知系统')} · 内核 ${esc(info.kernel || '-')} · ${esc(info.arch || '')}</div>
      </div>
      <div class="node-meta">
        <span class="tag">${r.transport === 'ssh' ? 'SSH' : (r.transport === 'agent' ? 'AGENT' : '无通道')}</span>
        <span class="muted small">耗时 ${r.duration_ms} ms</span>
      </div>
    </div>
    <div class="muted small">主机名 ${esc(info.hostname || '-')} · 运行 ${formatUptime(info.uptime)} · 采集时间 ${esc(info.datetime || '-')} · 时区 ${esc(tm.timezone || '-')} · NTP ${esc(tm.ntp_sync || 'unknown')}</div>
    ${metricsHtml}
    ${warningsHtml}
    ${diskHtml}
    <div class="two-col">
      <div>${procHtml}</div>
      <div>${portHtml}</div>
    </div>
    <div class="sec-line muted small">
      防火墙: ${esc(sec.firewall || 'unknown')} · SSH root 登录: ${esc(sec.root_login || 'unknown')} · UID 0 用户: ${esc(sec.uid0_users || '-')}
      ${d.systemState ? ' · systemd 状态: ' + esc(d.systemState) : ''}
      ${failedActionable.length ? ' · 失败服务: ' + esc(failedActionable.join(', ')) : ''}
    </div>
    ${(failedIgnoredBenign.length || failedIgnoredUser.length) ? `
    <div class="ignored-note muted small">
      ${failedIgnoredUser.length ? `已按忽略清单忽略: ${esc(failedIgnoredUser.join(', '))}<br/>` : ''}
      ${failedIgnoredBenign.length ? `已忽略的系统级挂载/服务（通常无害）: ${esc(failedIgnoredBenign.join(', '))}` : ''}
      ${failedIgnoredBenign.includes('proc-sys-fs-binfmt_misc.mount') ? '<br/>binfmt_misc 挂载失败常见于 LXC/OpenVZ 容器或内核未启用 binfmt_misc，不影响常规监控；可在目标机执行 <code>systemctl reset-failed proc-sys-fs-binfmt_misc.mount</code> 清除当前失败状态。' : ''}
    </div>` : ''}
  </section>`
}

function renderHtml({ results, triggerType, createdAt, ignoreUnits = [] }) {
  const total = results.length
  const ok = results.filter(r => r.status === 'ok').length
  const warn = results.filter(r => r.status === 'warn').length
  const fail = results.filter(r => r.status === 'fail').length
  const date = new Date(createdAt)
  const stamp = date.toLocaleString('zh-CN', { hour12: false })

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>ServerWatch 巡检报告 ${esc(stamp)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f4f6fa;color:#1f2937;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:1180px;margin:0 auto;padding:28px 20px 60px}
.hero{background:linear-gradient(135deg,#0f172a,#1e3a5f);color:#fff;border-radius:16px;padding:28px 32px;box-shadow:0 10px 30px rgba(15,23,42,.18)}
.hero h1{margin:0 0 6px;font-size:24px;letter-spacing:.5px}
.hero p{margin:0;color:#cbd5e1;font-size:13px}
.summary{display:grid;grid-template-columns:repeat(5,1fr);gap:14px;margin:22px 0 26px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:16px 18px;box-shadow:0 2px 8px rgba(15,23,42,.04)}
.card .num{font-size:28px;font-weight:700;line-height:1.2}
.card .label{color:#6b7280;font-size:12px;margin-top:2px}
.node{background:#fff;border:1px solid #e5e7eb;border-left:5px solid #10b981;border-radius:12px;padding:20px 22px;margin-bottom:18px;box-shadow:0 2px 10px rgba(15,23,42,.04)}
.node.warn{border-left-color:#f59e0b}.node.fail{border-left-color:#ef4444}
.node-head{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;margin-bottom:4px}
.node-head h3{margin:0;font-size:17px}
.node-meta{text-align:right;white-space:nowrap}
.badge{display:inline-block;font-size:11px;padding:2px 9px;border-radius:999px;font-weight:600;vertical-align:middle;margin-left:6px}
.badge.ok{background:#d1fae5;color:#065f46}.badge.warn{background:#fef3c7;color:#92400e}.badge.fail{background:#fee2e2;color:#991b1b}
.tag{display:inline-block;font-size:10px;font-weight:700;letter-spacing:.5px;color:#475569;background:#f1f5f9;border:1px solid #e2e8f0;border-radius:5px;padding:1px 6px}
.muted{color:#6b7280}.small{font-size:12px}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:14px 0 6px}
.metric{background:#f8fafc;border:1px solid #eef2f7;border-radius:10px;padding:10px 12px}
.metric-top{display:flex;justify-content:space-between;font-size:12px;color:#475569;margin-bottom:6px}
.metric-top b{color:#111827}
.bar{height:6px;background:#e5e7eb;border-radius:999px;overflow:hidden;flex:1}
.bar-in{height:100%;border-radius:999px;background:#10b981}
.bar-in.warn{background:#f59e0b}.bar-in.fail{background:#ef4444}
td .bar{display:inline-block;width:120px;vertical-align:middle;margin-right:8px}
.pct{font-size:12px;color:#475569}
.warnings{margin:10px 0;padding-left:20px}
.warnings li{margin:2px 0;font-size:13px}
.warnings li.warn{color:#b45309}.warnings li.fail{color:#b91c1c}
h4{margin:16px 0 8px;font-size:13px;color:#374151;text-transform:none;letter-spacing:.3px}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th{text-align:left;color:#6b7280;font-weight:600;background:#f8fafc;border-bottom:1px solid #e5e7eb;padding:7px 8px}
td{padding:7px 8px;border-bottom:1px solid #f1f5f9}
.two-col{display:grid;grid-template-columns:1fr 1fr;gap:22px}
.ports{display:flex;flex-wrap:wrap;gap:6px}
.port{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;background:#f1f5f9;border:1px solid #e2e8f0;border-radius:6px;padding:2px 7px;color:#334155}
.sec-line{margin-top:12px;padding-top:10px;border-top:1px dashed #e5e7eb}
.ignored-note{margin-top:8px;padding-top:8px;border-top:1px dashed #e5e7eb;line-height:1.6}
.ignored-note code{background:#f1f5f9;padding:1px 4px;border-radius:4px;font-size:11.5px}
.foot{margin-top:30px;text-align:center;color:#94a3b8;font-size:12px}
@media (max-width:820px){.summary{grid-template-columns:repeat(2,1fr)}.metrics{grid-template-columns:repeat(2,1fr)}.two-col{grid-template-columns:1fr}.node-head{flex-direction:column}.node-meta{text-align:left}}
@media print{body{background:#fff}.hero{box-shadow:none}.node{break-inside:avoid;box-shadow:none}.wrap{padding:0}}
</style></head><body><div class="wrap">
<div class="hero">
  <h1>ServerWatch 服务器巡检报告</h1>
  <p>生成时间 ${esc(stamp)} · 触发方式 ${triggerType === 'scheduled' ? '每日定时巡检' : '手动一键巡检'} · 共 ${total} 台节点${ignoreUnits.length ? ' · 忽略清单 ' + ignoreUnits.length + ' 项' : ''}</p>
</div>
<div class="summary">
  <div class="card"><div class="num">${total}</div><div class="label">巡检节点</div></div>
  <div class="card"><div class="num" style="color:#059669">${ok}</div><div class="label">正常</div></div>
  <div class="card"><div class="num" style="color:#d97706">${warn}</div><div class="label">警告</div></div>
  <div class="card"><div class="num" style="color:#dc2626">${fail}</div><div class="label">异常</div></div>
  <div class="card"><div class="num">${total ? Math.round(((ok + warn) / total) * 100) : 0}%</div><div class="label">健康率</div></div>
</div>
${results.map(renderNodeCard).join('\n')}
<div class="foot">由 ServerWatch 自动生成 · ${esc(stamp)}</div>
</div></body></html>`
}

async function generateReport(reportId, triggerType, filename) {
  try {
    const all = await nodeService.getNodesWithoutHistory()
    const nodes = all.filter(n => n.installed && !n.discovered)
    const ignoreUnits = (config.data().inspection && Array.isArray(config.data().inspection.ignore_units))
      ? config.data().inspection.ignore_units
      : []
    const results = new Array(nodes.length)
    await runPool(nodes, async (node, idx) => {
      results[idx] = await inspectNode(node, ignoreUnits)
    })

    const okCount = results.filter(r => r.status === 'ok').length
    const warnCount = results.filter(r => r.status === 'warn').length
    const failCount = results.filter(r => r.status === 'fail').length
    const createdAt = Date.now()
    const html = renderHtml({ results, triggerType, createdAt, ignoreUnits })

    fs.mkdirSync(REPORTS_DIR, { recursive: true })
    fs.writeFileSync(path.join(REPORTS_DIR, filename), html, 'utf8')

    const summary = {
      total: results.length,
      ok: okCount,
      warn: warnCount,
      fail: failCount,
      nodes: results.map(r => ({
        id: r.node.index_id || r.node.id,
        label: r.node.label || '',
        ip: r.node.ip || '',
        status: r.status,
        transport: r.transport,
        warnings: r.warnings.map(w => w.text)
      }))
    }

    await reportService.finish(reportId, {
      status: 'ready', total: results.length,
      okCount, warnCount, failCount, summary, error: ''
    })
  } catch (e) {
    await reportService.finish(reportId, {
      status: 'error', total: 0, okCount: 0, warnCount: 0, failCount: 0,
      summary: {}, error: e.message || '巡检生成失败'
    })
  }
}

async function startJob(triggerType) {
  if (runningJob) return { id: runningJob.id, running: true }
  const now = new Date()
  const stamp = now.getFullYear() +
    String(now.getMonth() + 1).padStart(2, '0') +
    String(now.getDate()).padStart(2, '0') + '-' +
    String(now.getHours()).padStart(2, '0') +
    String(now.getMinutes()).padStart(2, '0') +
    String(now.getSeconds()).padStart(2, '0')
  const filename = 'inspection-' + stamp + '-' + crypto.randomBytes(3).toString('hex') + '.html'
  const holder = { id: 0 }
  runningJob = holder

  const id = await reportService.create({ filename, triggerType })
  holder.id = id

  generateReport(id, triggerType, filename)
    .catch(() => {})
    .finally(() => { runningJob = null })

  return { id, running: false }
}

async function tickSchedule() {
  const cfg = config.data().inspection || {}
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
  if (await reportService.hasScheduledSince(scheduled)) return
  await startJob('scheduled')
}

module.exports = {
  tickSchedule,
  startJob,

  async overview(ctx) {
    const cfg = config.data().inspection || { enabled: false, time: '03:00' }
    const ignoreUnits = Array.isArray(cfg.ignore_units) ? cfg.ignore_units : []
    const reports = await reportService.list(MAX_LIST)
    ctx.body = {
      status: 0,
      message: '',
      data: {
        schedule: { enabled: Boolean(cfg.enabled), time: cfg.time || '03:00', ignore_units: ignoreUnits },
        running: runningJob ? { id: runningJob.id } : null,
        reports
      }
    }
  },

  async run(ctx) {
    if (runningJob) {
      ctx.body = { status: 0, message: '巡检任务进行中', data: { id: runningJob.id, running: true } }
      return
    }
    const job = await startJob('manual')
    ctx.body = { status: 0, message: '', data: { id: job.id, running: true } }
  },

  async schedule(ctx) {
    const body = ctx.request.body || {}
    const enabled = body.enabled === true || body.enabled === 'true' || body.enabled === 1
    const time = String(body.time || '03:00').trim()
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
    const old = config.data().inspection || {}
    const current = Object.assign({}, config.data(), {
      inspection: {
        enabled,
        time: String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0'),
        ignore_units: Array.isArray(old.ignore_units) ? old.ignore_units : []
      }
    })
    await config.save(current)
    ctx.body = { status: 0, message: '', data: current.inspection }
  },

  // 保存巡检忽略服务清单（每行一个 unit，支持 * 通配符）
  async ignore(ctx) {
    const body = ctx.request.body || {}
    let units = Array.isArray(body.units) ? body.units : String(body.text || '').split(/\r?\n/)
    units = units
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .filter((s) => s.length <= 128)
    units = Array.from(new Set(units)).slice(0, 200)

    const old = config.data().inspection || {}
    const current = Object.assign({}, config.data(), {
      inspection: {
        enabled: Boolean(old.enabled),
        time: old.time || '03:00',
        ignore_units: units
      }
    })
    await config.save(current)

    ctx.body = {
      status: 0,
      message: `已保存 ${units.length} 条忽略规则`,
      data: { ignore_units: units }
    }
  },

  async download(ctx) {
    const report = await reportService.get(ctx.params.id)
    if (!report || !report.filename) {
      ctx.status = 404
      ctx.body = { status: 404, message: '报告不存在' }
      return
    }
    const filePath = path.resolve(REPORTS_DIR, report.filename)
    if (!filePath.startsWith(REPORTS_DIR + path.sep) || !fs.existsSync(filePath)) {
      ctx.status = 404
      ctx.body = { status: 404, message: '报告文件不存在或已过期' }
      return
    }
    ctx.type = 'text/html; charset=utf-8'
    ctx.set('Content-Disposition', 'inline; filename="' + encodeURIComponent(report.filename) + '"')
    ctx.body = fs.createReadStream(filePath)
  },

  // 一键下载全部巡检报告（打包为 zip，附带 reports-index.txt 清单）
  async downloadAll(ctx) {
    const reports = await reportService.list(MAX_LIST)
    const entries = []

    for (const report of reports) {
      if (report.status !== 'ready' || !report.filename) continue
      const filePath = path.resolve(REPORTS_DIR, report.filename)
      if (filePath.startsWith(REPORTS_DIR + path.sep) && fs.existsSync(filePath)) {
        entries.push({ report, filePath })
      }
    }

    if (!entries.length) {
      ctx.status = 404
      ctx.body = { status: 404, message: '暂无可下载的巡检报告' }
      return
    }

    const zip = new AdmZip()
    for (const entry of entries) {
      zip.addLocalFile(entry.filePath, '', entry.report.filename)
    }

    const manifestLines = entries.map((entry) => {
      const time = new Date(entry.report.created_at).toLocaleString('zh-CN', { hour12: false })
      const trigger = entry.report.trigger_type === 'scheduled' ? '每日定时' : '手动触发'
      return `${time}\t${trigger}\t${entry.report.total}\t${entry.report.filename}`
    })
    zip.addFile('reports-index.txt', Buffer.from(
      '生成时间\t触发方式\t节点数\t报告文件\n' + manifestLines.join('\n'),
      'utf8'
    ))

    const now = new Date()
    const stamp = now.getFullYear() +
      String(now.getMonth() + 1).padStart(2, '0') +
      String(now.getDate()).padStart(2, '0') + '-' +
      String(now.getHours()).padStart(2, '0') +
      String(now.getMinutes()).padStart(2, '0')

    ctx.type = 'application/zip'
    ctx.set('Content-Disposition', 'attachment; filename="serverwatch-inspection-reports-' + stamp + '.zip"')
    ctx.body = zip.toBuffer()
  },

  async remove(ctx) {
    const report = await reportService.remove(ctx.params.id)
    if (report && report.filename) {
      const filePath = path.resolve(REPORTS_DIR, report.filename)
      if (filePath.startsWith(REPORTS_DIR + path.sep)) {
        try { fs.unlinkSync(filePath) } catch (e) {}
      }
    }
    ctx.body = { status: 0, message: '已删除', data: null }
  },

  // 服务重启后清理中断的巡检任务
  async recover() {
    await reportService.markStaleRunning()
  }
}
