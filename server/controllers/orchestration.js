const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const yaml = require('js-yaml')
const nodeService = require('../models/node')
const taskService = require('../models/task')
const orchModel = require('../models/orchestration')
const sqlite = require('../utils/db/sqlite')
const { createSshSession } = require('../utils/ssh')
const commandGuard = require('../utils/command_guard')
const { safeOrigin, shq } = require('../utils/origin')

const PKG_DIR = orchModel.PKG_DIR
const TMP_UPLOAD_DIR = path.join(PKG_DIR, '.uploads')
const MAX_PACKAGE_BYTES = 5 * 1024 * 1024 * 1024
const MAX_CHUNK_BYTES = 32 * 1024 * 1024
const MAX_STEPS = 100
const MAX_GROUPS = 50
const MAX_PLAYBOOK_CHARS = 200 * 1024
const MAX_STEP_OUT = 8000
const MAX_RUN_NODES = 500
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const runningJobs = new Map()
const pendingPkgUploads = new Map()

const TEMPLATES = [
  {
    id: "rpm_batch",
    name: "RPM 包批量安装",
    description: "适合 nginx / redis / mysql 等已做成 rpm 包的部署：下发 .rpm 到 /tmp 并 rpm -Uvh 安装，失败即停止",
    yaml: `name: RPM 包批量安装
tasks:
  - name: 安装 Nginx RPM
    targets: "10.0.0.11,10.0.0.12"
    steps:
      - name: 下发 Nginx RPM
        copy: nginx.rpm
        dest: /tmp/nginx.rpm
        mode: 0644
      - name: rpm 安装
        run: rpm -Uvh --force /tmp/nginx.rpm
  - name: 安装 Redis RPM
    targets: "10.0.0.21,10.0.0.22"
    steps:
      - name: 下发 Redis RPM
        copy: redis.rpm
        dest: /tmp/redis.rpm
        mode: 0644
      - name: rpm 安装
        run: rpm -Uvh --force /tmp/redis.rpm
`
  },
  {
    id: "runself",
    name: "makeself .run 一键安装",
    description: "适合预先用 makeself 打包好的 .run 自解压安装包：赋 0755 执行权限直接运行",
    yaml: `name: makeself .run 安装
tasks:
  - name: 下发并执行安装器
    targets: "192.168.1.10-192.168.1.20"
    steps:
      - name: 下发 .run 安装包
        copy: app.run
        dest: /tmp/app.run
        mode: 0755
      - name: 赋权并执行安装
        run: |
          chmod +x /tmp/app.run
          /tmp/app.run
          __rc=$?
          echo "安装完成 exit=$__rc"
          exit $__rc
`
  },
  {
    id: "cmd_result",
    name: "仅执行命令并取返回值",
    description: "不推送文件，直接在目标机执行命令（如检测版本、重启服务）并获取标准输出",
    yaml: `name: 批量执行命令
tasks:
  - name: 查询程序版本
    targets: ""
    steps:
      - run: |
          which nginx >/dev/null 2>&1 && nginx -v 2>&1 || echo "nginx 未安装"
`
  },
  {
    id: "check",
    name: "安装后自动检测与返回状态",
    description: "rpm/run 安装后执行版本检测与服务状态检查，方便从返回值确认部署结果",
    yaml: `name: 安装并校验结果
tasks:
  - name: 安装并校验
    targets: "10.0.0.11"
    steps:
      - copy: pkg.rpm
        dest: /tmp/pkg.rpm
      - name: 安装 RPM
        run: rpm -Uvh /tmp/pkg.rpm || rpm -ivh /tmp/pkg.rpm
      - name: 校验安装结果
        run: |
          rpm -qa | grep -E "nginx|mysql|redis" || true
          systemctl is-active nginx 2>/dev/null || true
`
  }
];
const DEFAULT_PLAYBOOK_YAML = `name: 多组件批量部署示例
# 在 targets 中填写 IP / 网段(CIDR) / IP 段，空格或逗号分隔
# 留空 targets 的子任务视为"兜底任务"，用于处理未匹配到其他子任务的 IP（也可在 targets 写 *）
# 可选 match_by: "ip"（默认，按目标 IP 匹配）或 "label"（按节点名称匹配）
# 一个 IP 匹配到多个子任务时，按子任务顺序依次执行其中的 steps
vars:
  pkg_dir: /opt/apps
tasks:
  - name: 安装 Nginx
    targets: "192.168.1.11,192.168.1.12"
    steps:
      - package: nginx
      - service: restart nginx
  - name: 安装 Redis
    targets: "192.168.1.21-192.168.1.22"
    steps:
      - package: redis-server
      - service: enable redis-server
  - name: 下发并安装 MySQL
    targets: "192.168.1.31"
    vars:
      version: "8.0.36"
    steps:
      - name: 下发 MySQL 安装包
        copy: mysql-{{version}}.tar.gz
        dest: /tmp/mysql.tar.gz
      - name: 解压并安装
        run: |
          mkdir -p {{pkg_dir}}
          tar -xzf /tmp/mysql.tar.gz -C {{pkg_dir}}
`

function shqLocal(value) {
  return shq(value)
}

function parseJsonSafe(value, fallback) {
  try { return typeof value === 'string' ? JSON.parse(value) : (value || fallback) } catch (e) { return fallback }
}

// ============ 变量替换 ============
function renderTemplate(input, vars) {
  const ctx = vars || {}
  if (Array.isArray(input)) return input.map((v) => renderTemplate(v, ctx))
  if (input && typeof input === 'object') {
    const out = {}
    for (const k of Object.keys(input)) out[k] = renderTemplate(input[k], ctx)
    return out
  }
  if (typeof input !== 'string') return input
  return input.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\}\}/g, (m, key) => {
    const val = ctx[key]
    return val === undefined || val === null ? m : String(val)
  })
}

// ============ IP / CIDR / 范围匹配 ============
function ipv4ToInt(ip) {
  const parts = String(ip || '').trim().split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null
    const v = parseInt(p, 10)
    if (v > 255) return null
    n = n * 256 + v
  }
  return n >>> 0
}

function matchIpSelector(selector, value) {
  const sel = String(selector || '').trim()
  const v = String(value || '').trim()
  if (!sel || !v) return false

  // 通配符 * 匹配所有
  if (sel === '*') return true

  // 支持 re:正则 显式正则匹配
  if (sel.startsWith('re:')) {
    try { return new RegExp(sel.slice(3)).test(v) } catch (e) { return false }
  }

  // CIDR
  if (sel.includes('/')) {
    const [base, bitsText] = sel.split('/')
    const bits = parseInt(bitsText, 10)
    const b = ipv4ToInt(base)
    const ip = ipv4ToInt(v)
    if (b == null || ip == null || !(bits >= 0 && bits <= 32)) return false
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (b & mask) === (ip & mask)
  }

  // 完整 IP 段 start-end 或简写 192.168.1.10-20
  const rangeM = /^(\d+\.\d+\.\d+\.\d+)\s*-\s*(\d+|[\d.]+)$/.exec(sel)
  if (rangeM) {
    const start = ipv4ToInt(rangeM[1])
    let endStr = rangeM[2]
    if (/^\d+$/.test(endStr)) {
      const prefix = rangeM[1].split('.').slice(0, 3).join('.')
      endStr = prefix + '.' + endStr
    }
    const end = ipv4ToInt(endStr)
    const ip = ipv4ToInt(v)
    if (start == null || end == null || ip == null) return false
    return ip >= Math.min(start, end) && ip <= Math.max(start, end)
  }

  // 星号通配（如 192.168.1.*）
  if (sel.includes('*')) {
    const regex = new RegExp('^' + sel.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
    return regex.test(v)
  }

  // 精确 IP 或名称
  return sel.toLowerCase() === v.toLowerCase()
}

function selectorMatches(taskSelectors, targetValue, byLabel) {
  for (const sel of taskSelectors || []) {
    if (byLabel) {
      if (sel === '*') return true
      if (sel.includes('*')) {
        const regex = new RegExp('^' + sel.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
        if (regex.test(targetValue)) return true
      } else if (sel.toLowerCase() === String(targetValue || '').toLowerCase()) {
        return true
      }
    } else if (matchIpSelector(sel, targetValue)) {
      return true
    }
  }
  return false
}

// ============ 步骤归一化 ============
const KNOWN_STEP_KEYS = ['run', 'shell', 'copy', 'package', 'service', 'wait']

function normalizeSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) throw new Error('steps 必须是数组')
  if (rawSteps.length > MAX_STEPS) throw new Error(`单个任务最多 ${MAX_STEPS} 个步骤`)
  return rawSteps.map((raw, idx) => {
    if (typeof raw === 'string') return { name: raw.slice(0, 40), type: 'run', cmd: raw, timeout: 600, ignore_error: false }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`第 ${idx + 1} 个步骤格式无效`)
    }
    const opts = Object.assign({}, raw)
    const stepName = opts.name ? String(opts.name).slice(0, 80) : ''
    delete opts.name
    const typeKey = KNOWN_STEP_KEYS.find((k) => opts[k] !== undefined && opts[k] !== null)
    if (!typeKey) throw new Error(`第 ${idx + 1} 个步骤未指定操作类型（run/shell/copy/package/service/wait）`)

    const timeoutRaw = parseInt(opts.timeout, 10) || (typeKey === 'copy' ? 1800 : 600)
    const timeout = Math.max(1, Math.min(3600, timeoutRaw))
    const ignoreError = opts.ignore_error === true || opts.ignore_error === 'true' || opts.ignore_error === 1
    delete opts.ignore_error
    delete opts.timeout

    let step
    if (typeKey === 'run' || typeKey === 'shell') {
      const cmd = typeof opts[typeKey] === 'string' ? opts[typeKey] : String(opts[typeKey])
      if (!cmd.trim()) throw new Error(`第 ${idx + 1} 个步骤命令不能为空`)
      step = { type: 'run', cmd }
    } else if (typeKey === 'copy') {
      const src = typeof opts.copy === 'string' ? opts.copy : (opts.copy && opts.copy.src)
      const dest = (typeof opts.copy === 'object' && opts.copy.dest) || opts.dest || ''
      if (!src) throw new Error(`第 ${idx + 1} 个步骤 copy 缺少包名 src`)
      if (!dest) throw new Error(`第 ${idx + 1} 个步骤 copy 缺少远端目标路径 dest`)
      const destPosix = path.posix.normalize(String(dest))
      if (destPosix.split('/').includes('..')) throw new Error(`第 ${idx + 1} 个步骤 dest 不允许包含 ..`)
      const modeRaw = typeof opts.mode === 'number' ? (/[89]/.test(String(opts.mode)) ? opts.mode : parseInt(String(opts.mode), 8)) : parseInt(String(opts.mode || '644').replace(/^0+/, '') || '0', 8)
      const mode = Number.isFinite(modeRaw) && modeRaw >= 0 && modeRaw <= 0o777 ? modeRaw : 0o644
      delete opts.dest
      delete opts.mode
      step = { type: 'copy', src: String(src), dest: destPosix, mode }
    } else if (typeKey === 'package') {
      const val = opts.package
      const pkgs = Array.isArray(val) ? val.map(String) : String(val).split(/[\s,]+/).filter(Boolean)
      if (!pkgs.length) throw new Error(`第 ${idx + 1} 个步骤 package 不能为空`)
      for (const p of pkgs) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._+\-:]*$/.test(p)) throw new Error(`软件包名无效: ${p}`)
      }
      step = { type: 'package', packages: pkgs }
    } else if (typeKey === 'service') {
      let serviceName = ''
      let state = ''
      const val = opts.service
      if (typeof val === 'string') {
        const parts = val.trim().split(/\s+/)
        if (parts.length === 1) { serviceName = parts[0]; state = 'restarted' }
        else { state = parts[0]; serviceName = parts.slice(1).join(' ') }
      } else if (val && typeof val === 'object') {
        serviceName = String(val.name || '')
        state = String(val.state || 'restarted')
      }
      if (opts.state) { state = String(opts.state); delete opts.state }
      if (!serviceName) throw new Error(`第 ${idx + 1} 个步骤 service 缺少服务名`)
      const actionMap = {
        started: 'start', start: 'start',
        stopped: 'stop', stop: 'stop',
        restarted: 'restart', restart: 'restart',
        reloaded: 'reload', reload: 'reload',
        enabled: 'enable', enable: 'enable',
        disabled: 'disable', disable: 'disable',
        'daemon-reload': 'daemon-reload'
      }
      const action = actionMap[state]
      if (!action) throw new Error(`service 状态不支持: ${state}`)
      if (action !== 'daemon-reload' && !/^[a-zA-Z0-9@._-]+$/.test(serviceName)) {
        throw new Error(`服务名无效: ${serviceName}`)
      }
      step = { type: 'service', action, service: serviceName }
    } else if (typeKey === 'wait') {
      const secs = typeof opts.wait === 'number' ? opts.wait : parseInt(opts.wait, 10) || 0
      step = { type: 'wait', seconds: Math.max(0, Math.min(600, secs)) }
    }

    step.name = stepName || defaultStepName(step)
    step.timeout = timeout
    step.ignore_error = ignoreError
    return step
  })
}

function defaultStepName(step) {
  if (step.type === 'run') return String(step.cmd).trim().split(/\r?\n/)[0].slice(0, 50) || '执行命令'
  if (step.type === 'copy') return `下发 ${step.src}`
  if (step.type === 'package') return `安装软件包 ${step.packages.join(' ')}`
  if (step.type === 'service') return `服务 ${step.action} ${step.service}`
  if (step.type === 'wait') return `等待 ${step.seconds}s`
  return step.type
}

function normalizeTargetsValue(targets) {
  if (Array.isArray(targets)) return targets.map((s) => String(s || '').trim()).filter(Boolean)
  if (typeof targets === 'string') return targets.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
  return []
}

// 解析 YAML/JSON 编排文档为标准多任务结构
function parsePlaybookContent(format, content, extraName) {
  const text = String(content || '').trim()
  if (!text) throw new Error('编排内容不能为空')
  if (text.length > MAX_PLAYBOOK_CHARS) throw new Error('编排内容不能超过 200KB')

  let doc
  try {
    doc = (format === 'json') ? JSON.parse(text) : yaml.load(text)
  } catch (e) {
    throw new Error((format === 'json' ? 'JSON' : 'YAML') + ' 解析失败: ' + e.message)
  }
  if (!doc || typeof doc !== 'object') throw new Error('编排文档必须是对象')

  let rawTasks = doc.tasks || doc.plays || doc.groups
  if (!rawTasks && Array.isArray(doc.steps)) {
    // 兼容单任务写法：没有 tasks，直接顶层 steps
    rawTasks = [{ name: doc.name || extraName || '默认任务', targets: doc.targets || '*', steps: doc.steps }]
  }
  if (!Array.isArray(rawTasks) || !rawTasks.length) throw new Error('编排至少需要一个任务（tasks 数组）')
  if (rawTasks.length > MAX_GROUPS) throw new Error(`子任务数量不能超过 ${MAX_GROUPS}`)

  const globalVars = (doc.vars && typeof doc.vars === 'object') ? doc.vars : {}
  const tasks = rawTasks.map((t, idx) => {
    if (!t || typeof t !== 'object') throw new Error(`第 ${idx + 1} 个子任务格式无效`)
    const targets = normalizeTargetsValue(t.targets || t.hosts || '')
    return {
      id: String(t.id || idx + 1),
      name: String(t.name || `子任务 ${idx + 1}`).slice(0, 80),
      targets,
      match_by: (t.match_by || 'ip') === 'label' ? 'label' : 'ip',
      vars: Object.assign({}, globalVars, (t.vars && typeof t.vars === 'object') ? t.vars : {}),
      stop_on_error: t.stop_on_error !== false,
      steps: normalizeSteps(t.steps || [])
    }
  })

  return {
    name: String(extraName || doc.name || '未命名编排').trim() || '未命名编排',
    description: String(doc.description || '').slice(0, 300),
    vars: globalVars,
    tasks
  }
}

// 给定一组服务器（IP 列表或节点对象）与子任务，计算 IP -> 子任务 的分派
// 构建步骤对应的 Shell 脚本（在目标机执行）
function buildStepScript(step, vars, pkgRelRemotePath, sudoPrefix) {
  const ctx = vars || {}
  const sudo = sudoPrefix || ''

  if (step.type === 'run') {
    const body = String(renderTemplate(step.cmd, ctx))
    const b64 = Buffer.from(body, 'utf8').toString('base64')
    return "(echo " + b64 + " | base64 -d | " + (sudo || '') + "bash)"
  }

  if (step.type === 'copy') {
    return null // copy 由传输层执行
  }

  if (step.type === 'package') {
    const pkgs = step.packages.join(' ')
    return buildSudoScript(pkgLines(pkgs), sudo)
  }

  if (step.type === 'service') {
    return buildSudoScript(['set -e', `systemctl ${step.action} ${shqLocal(step.service)}`], sudo)
  }

  if (step.type === 'wait') {
    return `sleep ${step.seconds}`
  }

  throw new Error('不支持的步骤类型: ' + step.type)
}

function pkgLines(pkgs) {
  return [
    'set -e',
    'if command -v apt-get >/dev/null 2>&1; then export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y ' + pkgs + ';',
    'elif command -v dnf >/dev/null 2>&1; then dnf install -y ' + pkgs + ';',
    'elif command -v yum >/dev/null 2>&1; then yum install -y ' + pkgs + ';',
    'elif command -v apk >/dev/null 2>&1; then apk add --no-cache ' + pkgs + ';',
    'else echo 未识别包管理器 >&2; exit 1; fi'
  ]
}

function buildSudoScript(lines, sudo) {
  const b64 = Buffer.from(lines.join('\n'), 'utf8').toString('base64')
  return `echo ${b64} | base64 -d | ${sudo || ''}bash`
}

// ============ 探针任务执行 ============
function registerAgentFileRecord(localPath, filename, size) {
  const token = crypto.randomBytes(16).toString('hex')
  return sqlite.init().then(() => {
    sqlite.execute(
      'INSERT OR REPLACE INTO task_files (token, filename, path, size, batch_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [token, filename, localPath, size, 'orch', Date.now()]
    )
    // 注意：包文件属于包库，绝不能调用 taskService.removeFile（会物理删除包），只删映射记录
    return {
      token,
      release: async () => {
        try { sqlite.execute('DELETE FROM task_files WHERE token = ?', [token]) } catch (e) {}
      }
    }
  })
}

async function runAgentTask(ctxOrigin, node, type, payload, timeoutSec, signal) {
  const taskId = await taskService.createTask({
    batchId: 'orch_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'),
    nodeId: node.id,
    type,
    payload
  })
  if (!taskId) return { status: 'error', output: '', error: '任务入队失败' }

  const deadline = Date.now() + (timeoutSec + 150) * 1000
  while (Date.now() < deadline) {
    if (signal.cancelled) {
      try { await taskService.completeTask(taskId, 'cancelled', '', '任务已被手动中断') } catch (e) {}
      return { status: 'cancelled', output: '', error: '任务已被手动中断' }
    }
    await sleep(1500)
    const task = await taskService.getTask(taskId)
    if (!task) break
    if (['success', 'error', 'timeout', 'cancelled'].includes(task.status)) {
      return { status: task.status, output: task.output || '', error: task.error || '', duration_ms: (task.finished_at || Date.now()) - (task.started_at || task.created_at) }
    }
  }
  try { await taskService.completeTask(taskId, 'timeout', '', '等待探针执行超时') } catch (e) {}
  return { status: 'timeout', output: '', error: '等待探针执行超时' }
}

function shortOutput(text, limit = MAX_STEP_OUT) {
  const s = String(text || '')
  return s.length > limit ? s.slice(0, limit) + '\n...[输出过长已截断]' : s
}

function useSudoForSsh(node, become) {
  if (become === 'never' || become === false) return false
  if (become === 'always' || become === true) return true
  return (node.ssh_user || 'root') !== 'root' // auto
}

function getAgentCapability(node) {
  const ver = parseInt((node.snapshot || {}).agent_version, 10) || 0
  return {
    hasAgent: Boolean(node.installed) && ver >= 2,
    ver,
    sudo: parseInt((node.snapshot || {}).agent_sudo, 10) === 1
  }
}

// 获取包文件与在目标机上的存放位置
async function resolveCopyPayload(step, vars, expectedSha256) {
  const srcName = path.basename(String(renderTemplate(step.src, vars) || '').trim())
  if (!srcName || srcName === '..' || !srcName.length) throw new Error('copy 源包名无效')
  const pkg = await orchModel.findPackageByName(srcName)
  if (!pkg) throw new Error('主控包库中找不到安装包: ' + srcName + '（请先上传到「主控包库」）')
  const filePath = orchModel.pkgPath(pkg.stored_name)
  if (!fs.existsSync(filePath)) throw new Error('主控包文件不存在: ' + srcName)
  if (expectedSha256 && pkg.sha256 !== expectedSha256) throw new Error('安装包 ' + srcName + ' 的摘要已变化（与批准时不一致），已拒绝执行，请重新确认')
  const destDir = path.posix.dirname(step.dest)
  const destFile = path.posix.basename(step.dest)
  return { pkg, filePath, destDir, destFile }
}

// 对单台机器执行一批子任务，把各步骤追加到 runNode.steps 中（复用同一个 sshSession 由调用方管理）
async function executeStepsOnSession(ctxInfo, steps, taskVars, taskName, runNode) {
  const {
    job,
    persist,
    sshSession,
    transport,
    node,
    signal,
    become,
    agentCap
  } = ctxInfo

  // 清理已有 skipped（如上一轮中断），然后构建当前队列
  const baseLen = runNode.steps.length
  const queue = []
  for (const s of steps || []) queue.push({ taskName: taskName || (s.name || s.type), step: s, vars: taskVars || {} })
  for (let i = 0; i < queue.length; i++) {
    runNode.steps.push({
      index: baseLen + i + 1,
      task: queue[i].taskName,
      name: queue[i].step.name,
      type: queue[i].step.type,
      status: 'pending',
      started_at: 0,
      finished_at: 0,
      duration_ms: 0,
      output: '',
      error: ''
    })
  }
  await persist()

  let anyFailure = false
  for (let qi = 0; qi < queue.length; qi++) {
    if (signal.cancelled) {
      runNode.steps.slice(baseLen + qi).forEach((s) => { if (s.status === 'pending') s.status = 'skipped' })
      await persist()
      return { status: 'cancelled', error: '任务已被手动中断' }
    }

    const item = queue[qi]
    const step = item.step
    const resultItem = runNode.steps[baseLen + qi]
    resultItem.status = 'running'
    resultItem.started_at = Date.now()
    await persist()

    let stepRes = { status: 'error', error: '未知错误', output: '' }
    try {
      if (step.type === 'copy') {
        const { pkg, filePath, destDir, destFile } = await resolveCopyPayload(step, item.vars)
        if (transport === 'ssh') {
          const h = sshSession.upload({ localPath: filePath, filename: destFile, remoteDir: destDir, mode: step.mode, size: pkg.size }, step.timeout)
          signal.currentCancel = h.cancel
          const r = await h.promise
          signal.currentCancel = null
          if (r.status !== 'success') {
            stepRes = { status: r.status === 'timeout' ? 'timeout' : 'error', error: r.error || r.output || '上传失败' }
          } else {
            const chk = await sshSession.exec(`test -f ${shqLocal(step.dest)} && wc -c < ${shqLocal(step.dest)}`, 30).promise
            const bytes = parseInt(String(chk.output || '').trim(), 10)
            if (chk.status !== 'success' || bytes !== pkg.size) {
              stepRes = { status: 'error', error: `远端文件大小校验失败: 期望 ${pkg.size}，实际 ${bytes}` }
            } else {
              resultItem.output = `${r.output}（SHA256: ${(pkg.sha256 || '').slice(0, 12)}…）`
              stepRes = { status: 'success' }
            }
          }
        } else {
          const mapped = await registerAgentFileRecord(filePath, destFile, pkg.size)
          try {
            const r = await runAgentTask(job.origin, node, 'upload', {
              filename: destFile,
              remoteDir: destDir,
              mode: step.mode,
              size: pkg.size,
              fileToken: mapped.token
            }, Math.min(3600, step.timeout), signal)
            if (r.status !== 'success') stepRes = { status: r.status === 'timeout' ? 'timeout' : 'error', error: r.error || r.output || '上传失败' }
            else { resultItem.output = r.output || `已下发 ${pkg.size} 字节 → ${step.dest}`; stepRes = { status: 'success' } }
          } finally {
            await mapped.release()
          }
        }
      } else {
        let sudoPrefix = ''
        if (step.type !== 'wait') {
          if (transport === 'ssh') {
            sudoPrefix = useSudoForSsh(node, become) ? 'sudo -n ' : ''
          } else {
            // 探针任务本身已支持 SW_SUDO 配置（安装时开启 sudo 则由探针脚本自行加 sudo），不重复注入
            if (become === 'always' && !agentCap.sudo) sudoPrefix = 'sudo -n '
          }
        }
        const script = buildStepScript(step, item.vars, null, sudoPrefix)
        if (transport === 'ssh') {
          const h = sshSession.exec(script, step.timeout)
          signal.currentCancel = h.cancel
          const r = await h.promise
          signal.currentCancel = null
          resultItem.output = shortOutput(r.output)
          if (r.status === 'timeout') stepRes = { status: 'timeout', error: r.error || '执行超时' }
          else if (r.status !== 'success') stepRes = { status: 'error', error: r.error || '执行失败' }
          else stepRes = { status: 'success' }
        } else {
          const r = await runAgentTask(job.origin, node, 'exec', { command: script, timeout: step.timeout, guard_verified: true }, step.timeout, signal)
          resultItem.output = shortOutput(r.output)
          if (r.status !== 'success') stepRes = { status: r.status === 'cancelled' ? 'cancelled' : (r.status === 'timeout' ? 'timeout' : 'error'), error: r.error || '执行失败' }
          else stepRes = { status: 'success' }
        }
      }
    } catch (e) {
      stepRes = { status: 'error', error: e.message || '执行异常' }
    }

    resultItem.finished_at = Date.now()
    resultItem.duration_ms = resultItem.finished_at - resultItem.started_at

    if (stepRes.status !== 'success') {
      resultItem.error = shortOutput(stepRes.error || '', 2000)
      if (item.step.ignore_error && stepRes.status !== 'cancelled') {
        resultItem.status = 'ignored_error'
        await persist()
        continue
      }
      anyFailure = true
      resultItem.status = stepRes.status === 'cancelled' ? 'cancelled' : (stepRes.status === 'timeout' ? 'timeout' : 'error')
      runNode.error = (runNode.error ? runNode.error + '\n' : '') + `「${item.taskName}」步骤「${step.name}」失败: ${resultItem.error}`
      runNode.steps.slice(baseLen + qi + 1).forEach((s) => { if (s.status === 'pending') s.status = 'skipped' })
      await persist()
      return { status: resultItem.status, error: resultItem.error }
    }

    resultItem.status = 'success'
    await persist()
  }
  return { status: anyFailure ? 'error' : 'success' }
}

// 在 runNode.steps 末尾追加并执行指定子任务的步骤（复用单次 SSH 会话）
async function runTaskStepsWithSession(ctxInfo, tasksToRun, runNode) {
  const job = ctxInfo.job
  const signal = job.signal
  const become = job.options.become || 'auto'
  const transportMode = job.options.transport || 'auto'
  const node = ctxInfo.node
  const sshCreds = Boolean(node.ssh_password || node.ssh_key)
  const agentCap = getAgentCapability(node)

  let transport = 'ssh'
  if (transportMode === 'ssh') {
    if (!sshCreds) return { status: 'error', error: '该节点未配置 SSH 凭据（当前为仅 SSH 模式）' }
    transport = 'ssh'
  } else if (transportMode === 'agent') {
    if (!agentCap.hasAgent) return { status: 'error', error: '该节点探针版本过低或未安装（不支持任务通道）' }
    transport = 'agent'
  } else {
    transport = sshCreds ? 'ssh' : (agentCap.hasAgent ? 'agent' : 'none')
    if (transport === 'none') return { status: 'error', error: '既无 SSH 凭据也无新版探针任务通道' }
  }
  runNode.transport = transport
  runNode.status = 'running'

  let sshSession = null
  const persist = async () => {
    runNode.duration_ms = runNode.finished_at ? (runNode.finished_at - runNode.started_at) : (Date.now() - (runNode.started_at || Date.now()))
    await orchModel.updateRun(job.id, { status: 'running', nodes: job.nodes })
  }

  try {
    if (transport === 'ssh') {
      sshSession = createSshSession(node)
      const ok = await sshSession.ready
      if (!ok) return { status: 'error', error: 'SSH 连接失败（请检查地址、端口与凭据）' }
      signal.sessions.add(sshSession)
    }

    const info = { job, persist, sshSession, transport, node, signal, become, agentCap }
    for (const task of tasksToRun) {
      if (signal.cancelled) return { status: 'cancelled', error: '任务已被手动中断' }
      const r = await executeStepsOnSession(info, task.steps, task.vars || {}, task.name, runNode)
      if (r.status !== 'success') return r
    }
    return { status: 'success' }
  } catch (e) {
    return { status: 'error', error: e.message || '执行异常' }
  } finally {
    if (sshSession) {
      signal.sessions.delete(sshSession)
      sshSession.close()
    }
  }
}

async function runJob(job, playbook, selectedServers, assignment) {
  const signal = job.signal
  const ipToNode = new Map(selectedServers.map((n) => [n.ip, n]))
  const assignmentByIp = new Map((assignment.assignments || []).map((a) => [a.ip, a]))

  job.nodes = (assignment.assignments || [])
    .filter((a) => a.task_ids.length > 0)
    .map((a) => {
      const src = ipToNode.get(a.ip) || { ip: a.ip, label: a.label }
      return {
        ip: a.ip,
        label: src.label || src.hostname || a.label || a.ip,
        node_id: src.id || null,
        transport: '',
        status: 'pending',
        tasks: a.matched_tasks.map((t) => t.name),
        steps: [],
        error: '',
        started_at: Date.now(),
        finished_at: 0,
        duration_ms: 0
      }
    })
  job.status = 'running'
  job._failedNodes = new Set()
  await orchModel.updateRun(job.id, { status: 'running', nodes: job.nodes })

  try {
    if (job.mode === 'serial') {
      // 按子任务串行：第 1 个子任务的所有匹配 IP 跑完 → 第 2 个子任务...
      for (const task of playbook.tasks) {
        if (signal.cancelled) break
        const ips = job.nodes
          .filter((n) => {
            if (job._failedNodes.has(n.ip)) return false
            const a = assignmentByIp.get(n.ip)
            return a && a.task_ids.includes(task.id)
          })
          .map((n) => n.ip)
        if (!ips.length) continue

        await runIpBatch(ips, async (ip) => {
          const rn = job.nodes.find((n) => n.ip === ip)
          if (!rn) return
          const proxyJob = { id: job.id, origin: job.origin, options: job.options, signal, nodes: job.nodes }
          const res = await runTaskStepsWithSession({ node: ipToNode.get(ip) || { ip, label: ip }, job: proxyJob }, [task], rn)
          if (res.status !== 'success') {
            rn.status = res.status
            if (res.error) rn.error = res.error
            if (task.stop_on_error !== false) job._failedNodes.add(ip)
          }
          await orchModel.updateRun(job.id, { status: 'running', nodes: job.nodes })
        }, job)
      }

      for (const rn of job.nodes) {
        if (job._failedNodes.has(rn.ip)) {
          if (rn.status !== 'cancelled' && rn.status !== 'timeout') rn.status = 'error'
        } else if (signal.cancelled) {
          rn.status = 'cancelled'
        } else {
          rn.status = 'success'
        }
        rn.finished_at = Date.now()
        rn.duration_ms = rn.finished_at - rn.started_at
      }
    } else {
      // parallel：每台 IP 并行执行它命中的所有子任务（一台内部子任务顺序执行）
      const taskMap = new Map(playbook.tasks.map((t) => [t.id, t]))
      const ips = job.nodes.map((n) => n.ip)
      await runIpBatch(ips, async (ip) => {
        const rn = job.nodes.find((n) => n.ip === ip)
        if (!rn) return
        const a = assignmentByIp.get(ip)
        const tasks = (a ? a.task_ids : []).map((id) => taskMap.get(id)).filter(Boolean)
        const proxyJob = { id: job.id, origin: job.origin, options: job.options, signal, nodes: job.nodes }
        const res = await runTaskStepsWithSession({ node: ipToNode.get(ip) || { ip, label: ip }, job: proxyJob }, tasks, rn)
        rn.status = res.status
        if (res.error) rn.error = res.error
        rn.finished_at = Date.now()
        rn.duration_ms = rn.finished_at - rn.started_at
        await orchModel.updateRun(job.id, { status: 'running', nodes: job.nodes })
      }, job)
    }

    for (const rn of job.nodes) {
      if (rn.status === 'pending' || rn.status === 'running' || !rn.status) rn.status = signal.cancelled ? 'cancelled' : 'success'
      if (!rn.finished_at) { rn.finished_at = Date.now(); rn.duration_ms = rn.finished_at - (rn.started_at || rn.finished_at) }
    }

    const finalStatus = signal.cancelled
      ? 'cancelled'
      : (job.nodes.some((n) => ['error', 'timeout', 'cancelled'].includes(n.status)) ? 'partial' : 'success')
    job.status = finalStatus
    job.finished_at = Date.now()
    await orchModel.updateRun(job.id, { status: finalStatus, nodes: job.nodes, finished_at: job.finished_at })
  } catch (e) {
    console.error('[Orchestration Run Error]', e)
    job.status = 'error'
    job.finished_at = Date.now()
    await orchModel.updateRun(job.id, { status: 'error', nodes: job.nodes, finished_at: job.finished_at })
  } finally {
    runningJobs.delete(job.id)
  }
}

async function runIpBatch(ips, worker, job) {
  const limit = Math.max(1, Math.min(64, parseInt(job.options.concurrency, 10) || 8))
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, ips.length) }, async () => {
    while (cursor < ips.length) {
      const idx = cursor++
      await worker(ips[idx], idx)
    }
  })
  await Promise.all(runners)
}

// 生成 IP -> 子任务 分派（子任务 targets 为空或 "*" 视为兜底，只接收未匹配任何具体子任务的 IP）

// 统一解析候选服务器池：preview 与 run 共用，保证预览结果 == 实际执行目标
// 规则：
// 1) 用户显式给定 targetIps（IP 或 清单内节点 label）时，候选池 = 这些 IP（或命中的清单节点）
// 2) 用户未给定 targetIps 时，候选池 = 子任务 targets 在清单中匹配到的所有服务器 IP
//    （若所有子任务 targets 均为空/通配，则候选池 = 全部清单 IP）
function resolveCandidateServers(tasks, allServers, targetIps) {
  const byIp = new Map()
  const servers = allServers || []
  for (const s of servers) {
    if (!s.ip) continue
    if (!byIp.has(s.ip)) byIp.set(s.ip, s)
  }

  const explicit = normalizeTargetsValue(targetIps)
  const pool = []
  const seen = new Set()
  const addIp = (ip, label) => {
    if (!ip || seen.has(ip)) return
    seen.add(ip)
    pool.push(byIp.get(ip) || { ip, label: label || ip, external: !byIp.has(ip) })
  }

  if (explicit.length) {
    for (const item of explicit) {
      if (item === "*") {
        for (const s of servers) addIp(s.ip, s.label)
      } else if (item.includes("/") || item.includes("*")) {
        for (const s of servers) {
          if (matchIpSelector(item, s.ip)) addIp(s.ip, s.label)
        }
      } else if (matchIpSelector(item, item) && item.includes(".")) {
        // 具体 IP 或 IP 范围
        const hit = [...byIp.values()].filter((s) => matchIpSelector(item, s.ip))
        if (hit.length) hit.forEach((s) => addIp(s.ip, s.label))
        else addIp(item, item)
      } else {
        // 可能是节点名称
        const byLabel = servers.filter((s) => s.label === item)
        if (byLabel.length) byLabel.forEach((s) => addIp(s.ip, s.label))
        else addIp(item, item)
      }
    }
    return pool
  }

  // 未显式给候选 IP：从子任务 targets 推导候选 IP
  for (const t of tasks) {
    for (const sel of t.targets || []) {
      if (sel === "*") {
        for (const s of servers) addIp(s.ip, s.label)
        continue
      }
      if (t.match_by === "label") {
        for (const s of servers) {
          if (selectorMatches([sel], s.label, true)) addIp(s.ip, s.label)
        }
        continue
      }
      const hits = [...byIp.values()].filter((s) => matchIpSelector(sel, s.ip))
      if (hits.length) hits.forEach((s) => addIp(s.ip, s.label))
      else if (ipv4ToInt(sel) !== null) addIp(sel, sel)
    }
  }
  return pool
}

function buildDispatchPlan(tasks, allServers, targetIps) {
  const pool = []
  const seen = new Set()
  const targetSet = new Set(normalizeTargetsValue(targetIps))

  for (const s of allServers || []) {
    if (!s.ip || seen.has(s.ip)) continue
    if (targetSet.size > 0 && !targetSet.has(s.ip)) continue
    seen.add(s.ip)
    pool.push(s)
  }
  for (const raw of targetSet) {
    if (!seen.has(raw) && ipv4ToInt(raw) !== null) {
      seen.add(raw)
      pool.push({ ip: raw, label: raw, unknown: true })
    }
  }

  const byIp = new Map()
  for (const srv of pool) {
    byIp.set(srv.ip, { ip: srv.ip, label: srv.label || srv.ip, node_id: srv.id || null, matched_tasks: [], task_ids: [] })
  }

  const nonFallbackSummary = []
  const fallbackList = []
  for (const t of tasks) {
    const isFallback = t.targets.length === 0 || (t.targets.length === 1 && t.targets[0] === '*')
    if (isFallback) {
      fallbackList.push(t)
      continue
    }
    const hits = []
    for (const srv of pool) {
      const val = t.match_by === 'label' ? (srv.label || srv.ip) : srv.ip
      if (selectorMatches(t.targets, val, t.match_by === 'label')) {
        const entry = byIp.get(srv.ip)
        if (entry) {
          entry.matched_tasks.push({ id: t.id, name: t.name, step_count: t.steps.length })
          entry.task_ids.push(t.id)
        }
        hits.push(srv.ip)
      }
    }
    nonFallbackSummary.push({ id: t.id, name: t.name, targets: t.targets, step_count: t.steps.length, matched_ips: hits })
  }

  const fallbackSummary = fallbackList.map((t) => {
    const hits = []
    for (const [ip, entry] of byIp.entries()) {
      if (entry.task_ids.length > 0) continue
      entry.matched_tasks.push({ id: t.id, name: t.name, step_count: t.steps.length })
      entry.task_ids.push(t.id)
      hits.push(ip)
    }
    return { id: t.id, name: t.name, targets: t.targets, step_count: t.steps.length, matched_ips: hits }
  })

  // 按原 tasks 顺序输出 task_summary
  const allSummaryMap = new Map([...nonFallbackSummary, ...fallbackSummary].map((s) => [s.id, s]))
  const task_summary = tasks.map((t) => allSummaryMap.get(t.id))
  const unassigned = [...byIp.values()].filter((r) => r.task_ids.length === 0).map((r) => r.ip)
  const assignments = [...byIp.values()].filter((r) => r.task_ids.length > 0)
  return { assignments, task_summary, unassigned, total_candidates: pool.length }
}
// ============ 包上传会话辅助 ============
function appendStreamToFile(stream, filePath, maxBytes) {
  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(filePath, { flags: 'a' })
    let received = 0
    let failed = false
    const fail = (err) => { if (failed) return; failed = true; try { ws.destroy() } catch (e) {}; reject(err) }
    ws.on('error', fail)
    ws.on('finish', () => { if (!failed) resolve(received) })
    stream.on('error', fail)
    stream.on('data', (chunk) => {
      received += chunk.length
      if (received > maxBytes) fail(new Error('分片数据超过大小限制'))
    })
    stream.pipe(ws)
  })
}

function publicPkgDir() {
  return PKG_DIR
}

// ============ 路由处理函数 ============
module.exports = {
  parsePlaybookContent,
  buildDispatchPlan,
  buildStepScript,
  publicPkgDir,
  recover() { return orchModel.markStaleRunning() },

  async overview(ctx) {
    const playbooks = await orchModel.listPlaybooks()
    const packages = await orchModel.listPackages()
    const runs = await orchModel.listRuns(100)
    const nodes = (await nodeService.getNodesWithoutHistory())
      .filter((n) => String(n.ip || '').trim())
      .map((n) => ({
        id: n.index_id || n.id,
        label: n.label || n.hostname || n.ip,
        ip: n.ip,
        installed: Boolean(n.installed),
        ssh_ready: Boolean(n.ssh_password || n.ssh_key),
        agent_ready: getAgentCapability(n).hasAgent
      }))
    ctx.body = {
      status: 0,
      message: '',
      data: {
        playbooks,
        packages,
        runs: runs.map((r) => ({
          id: r.id, playbook_id: r.playbook_id, name: r.name, status: r.status, mode: r.mode,
          total: r.total, success: r.success, failed: r.failed, created_at: r.created_at, finished_at: r.finished_at
        })),
        nodes,
        package_dir: publicPkgDir(),
        running_ids: Array.from(runningJobs.keys()),
        default_yaml: DEFAULT_PLAYBOOK_YAML,
        templates: TEMPLATES
      }
    }
  },

  async detail(ctx) {
    const pb = await orchModel.getPlaybook(ctx.params.id)
    if (!pb) { ctx.status = 404; ctx.body = { status: 404, message: '编排不存在' }; return }
    ctx.body = { status: 0, message: '', data: pb }
  },

  async save(ctx) {
    const body = ctx.request.body || {}
    const format = body.format === 'json' ? 'json' : 'yaml'
    let content = String(body.content || '')
    let parsed
    try {
      parsed = parsePlaybookContent(format, content, body.name)
    } catch (e) {
      ctx.status = 400
      ctx.body = { status: 400, message: e.message }
      return
    }
    const name = String(body.name || parsed.name || '').trim() || parsed.name
    const id = parseInt(body.id, 10) || 0

    // 校验引用的包是否存在
    const packages = await orchModel.listPackages()
    const pkgNames = new Set(packages.map((p) => p.filename))
    for (const t of parsed.tasks) {
      for (const s of t.steps) {
        if (s.type !== 'copy') continue
        const rawSrc = String(s.src)
        if (rawSrc.includes('{{')) continue // 含变量时运行期再检查
        const base = path.basename(rawSrc.trim())
        if (!pkgNames.has(base)) {
          ctx.status = 400
          ctx.body = { status: 400, message: `子任务「${t.name}」引用的包「${base}」不在主控包库中，请先在上方上传该包` }
          return
        }
      }
    }

    // 若 YAML 未显式写顶层 name，将 name 回填到保存内容里保持一致
    if (body.name && format === 'yaml' && !/^name\s*:/m.test(content)) {
      content = `name: ${name}\n` + content
    }

    const pb = await orchModel.savePlaybook({
      id,
      name: parsed.name || name,
      description: body.description !== undefined ? String(body.description).slice(0, 300) : parsed.description,
      format,
      content
    })
    ctx.body = { status: 0, message: '', data: pb }
  },

  async remove(ctx) {
    await orchModel.removePlaybook(ctx.params.id)
    ctx.body = { status: 0, message: '', data: null }
  },

  async validate(ctx) {
    const body = ctx.request.body || {}
    try {
      const parsed = parsePlaybookContent(body.format === 'json' ? 'json' : 'yaml', body.content || '', body.name)
      ctx.body = { status: 0, message: '', data: parsed }
    } catch (e) {
      ctx.status = 400
      ctx.body = { status: 400, message: e.message }
    }
  },

  // 分派预览：根据目标服务器列表计算每个子任务对应哪些 IP
  async preview(ctx) {
    const body = ctx.request.body || {}
    let tasks
    if (Array.isArray(body.tasks)) {
      try {
        tasks = body.tasks.map((t, idx) => ({
          id: String(idx + 1),
          name: String(t.name || `子任务 ${idx + 1}`),
          targets: normalizeTargetsValue(t.targets || t.hosts || ''),
          match_by: t.match_by === 'label' ? 'label' : 'ip',
          steps: []
        }))
      } catch (e) { ctx.status = 400; ctx.body = { status: 400, message: e.message }; return }
    } else {
      try {
        const parsed = parsePlaybookContent(body.format === 'json' ? 'json' : 'yaml', body.content || '', body.name)
        tasks = parsed.tasks
      } catch (e) {
        ctx.status = 400
        ctx.body = { status: 400, message: e.message }
        return
      }
    }

    const all = await nodeService.getNodesWithoutHistory()
    const serverMap = new Map()
    for (const n of all) {
      if (!n.ip) continue
      serverMap.set(n.ip, { id: n.id, ip: n.ip, label: n.label || n.hostname || n.ip })
    }

    const pool = resolveCandidateServers(tasks, [...serverMap.values()], body.target_ips || body.targets || [])
    const plan = buildDispatchPlan(tasks, [...serverMap.values()], pool.map((p) => p.ip))
    ctx.body = { status: 0, message: '', data: plan }
  },

  // 启动任务编排（仅 SSH 通道；先解析最终分派与渲染变量，再按实际动作做风险确认）
  // 编排二次确认令牌签发：校验内容摘要与目标范围一致后才签发
  async issueConfirm(ctx) {
    const body = ctx.request.body || {}
    const manifestText = String(body.manifest_text || '')
    const targetIps = Array.isArray(body.target_ips) ? body.target_ips : []
    if (!manifestText || !targetIps.length) {
      ctx.status = 400
      ctx.body = { status: 400, message: '缺少确认所需的执行清单或目标列表' }
      return
    }
    const expectedScope = commandGuard.hashText('orchestration|' + [...new Set(targetIps.map(String))].sort().join(','))
    const expectedContent = commandGuard.hashText(manifestText)
    const expectedRisk = commandGuard.inspectCommand(
      manifestText.split('\n').map((line) => { try { const m = JSON.parse(line); return m.kind === 'run' ? m.text : '' } catch (e) { return '' } }).join('\n')
    )
    if (!expectedRisk.blocked) {
      ctx.status = 400
      ctx.body = { status: 400, message: '该编排清单未命中高危规则，无需签发确认令牌' }
      return
    }
    const token = commandGuard.issueChallenge({
      account: (ctx.authData && ctx.authData.account) || '',
      scopeHash: expectedScope,
      action: 'orchestration',
      contentHash: expectedContent
    }).token
    ctx.body = { status: 0, message: '', data: { confirm_token: token } }
  },

  async run(ctx) {
    const body = ctx.request.body || {}
    let playbook = null
    const pbId = parseInt(body.playbook_id, 10) || 0

    try {
      if (pbId) {
        const pb = await orchModel.getPlaybook(pbId)
        if (!pb) throw new Error('编排模板不存在')
        playbook = parsePlaybookContent(pb.format, pb.content, pb.name)
      } else {
        playbook = parsePlaybookContent(body.format === 'json' ? 'json' : 'yaml', body.content || '', body.name)
      }
    } catch (e) {
      ctx.status = 400
      ctx.body = { status: 400, message: e.message }
      return
    }

    const allNodes = await nodeService.getNodesWithoutHistory()
    const serverMap = new Map()
    for (const n of allNodes) {
      if (!n.ip) continue
      serverMap.set(n.ip, {
        id: n.id,
        ip: n.ip,
        label: n.label || n.hostname || n.ip,
        ssh_user: n.ssh_user || 'root',
        ssh_port: n.ssh_port || 22,
        ssh_password: n.ssh_password || '',
        ssh_key: n.ssh_key || '',
        installed: Boolean(n.installed),
        snapshot: n.snapshot || {}
      })
    }

    const opts = body.options || {}
    const mode = opts.mode === 'serial' ? 'serial' : 'parallel'
    const options = {
      mode,
      concurrency: Math.max(1, Math.min(64, parseInt(opts.concurrency, 10) || 8)),
      transport: ['auto', 'ssh', 'agent'].includes(opts.transport) ? opts.transport : 'auto',
      become: ['auto', 'always', 'never'].includes(opts.become) ? opts.become : 'auto'
    }

    const explicitTargetIps = body.target_ips || body.targets || []
    const pool = resolveCandidateServers(playbook.tasks, [...serverMap.values()], explicitTargetIps)
    const selectedForExec = new Map(pool.filter((p) => serverMap.has(p.ip)).map((p) => [p.ip, serverMap.get(p.ip)]))

    const plan = buildDispatchPlan(playbook.tasks, [...serverMap.values()], [...selectedForExec.keys()])
    const assignmentByIp = new Map((plan.assignments || []).map((a) => [a.ip, a]))

    // 为每台选中服务器构建实际将执行的动作清单（变量展开后），拒绝空匹配和未配置 SSH 凭据的目标
    const execManifest = []
    for (const srv of [...selectedForExec.values()]) {
      const a = assignmentByIp.get(srv.ip)
      if (!a || !a.task_ids.length) continue
      const tasksForIp = playbook.tasks.filter((t) => a.task_ids.includes(t.id))
      const ver = parseInt((srv.snapshot || {}).agent_version, 10) || 0
      const agentOk = Boolean(srv.installed) && ver >= 2
      const allowAgent = options.transport === 'agent' || options.transport === 'auto'
      if (!srv.ssh_password && !srv.ssh_key) {
        if (!allowAgent || !agentOk) {
          ctx.status = 400
          ctx.body = {
            status: 400,
            message: '服务器 ' + srv.ip + (options.transport === 'agent' ? ' 不支持探针任务通道（需新版探针 v2+）' : ' 未配置 SSH 凭据且探针不可用；可先通过「探针一键升级」升级探针')
          }
          return
        }
      }
      for (const t of tasksForIp) {
        const renderedVars = Object.assign({}, playbook.vars || {}, t.vars || {})
        for (const step of t.steps) {
          if (step.type === 'run') {
            execManifest.push({ ip: srv.ip, kind: 'run', text: String(renderTemplate(step.cmd, renderedVars)), become: options.become, channel: (!srv.ssh_password && !srv.ssh_key || options.transport === 'agent') ? 'agent' : 'ssh' })
          } else if (step.type === 'copy') {
            const rawSrc = String(renderTemplate(step.src, renderedVars))
            const pkg = await orchModel.findPackageByName(path.basename(rawSrc.trim()))
            execManifest.push({ ip: srv.ip, kind: 'copy', pkg: rawSrc, sha256: pkg ? pkg.sha256 : 'MISSING', dest: renderTemplate(step.dest, renderedVars), mode: step.mode, become: options.become })
          } else {
            execManifest.push({ ip: srv.ip, kind: step.type, detail: JSON.stringify({ pkgs: step.packages, svc: step.service, action: step.action, seconds: step.seconds }), become: options.become })
          }
        }
      }
    }

    if (!execManifest.length) {
      ctx.status = 400
      ctx.body = { status: 400, message: '没有匹配到可执行的目标服务器（候选为空或分派为空），已拒绝执行' }
      return
    }

    // 检查静态包是否存在（且每次运行固定包 SHA256）
    const pkgHashes = {}
    for (const entry of execManifest) {
      if (entry.kind !== 'copy') continue
      const pkg = await orchModel.findPackageByName(path.basename(entry.pkg.trim()))
      if (!pkg) {
        ctx.status = 400
        ctx.body = { status: 400, message: '主控包库缺少安装包: ' + entry.pkg + '，请先在包库上传或修正步骤' }
        return
      }
      pkgHashes[entry.pkg] = pkg.sha256
    }

    // 基于最终 manifest 绑定范围与内容计算确认摘要
    const sortedScope = [...new Set(execManifest.map((m) => m.ip))].sort()
    const scopeHash = commandGuard.hashText('orchestration|' + sortedScope.join(','))
    const manifestText = execManifest.map((m) => JSON.stringify(m)).join('\n')
    const contentHash = commandGuard.hashText(manifestText)

    // 风险判定：拼接所有命令文本与 copy 目标进行规则扫描
    const cmdTexts = execManifest.filter((m) => m.kind === 'run').map((m) => m.text)
    const riskCheck = commandGuard.inspectCommand(cmdTexts.join('\n'))

    // 要求：高风险命令 OR 大范围 copy/安装（>10台 且包含写入）需要确认
    const needRiskConfirm = riskCheck.blocked

    // 高风险命令若需要确认：检查是否携带有效的一次性挑战令牌
    if (needRiskConfirm) {
      const bodyToken = body.confirm_token
      const ok = commandGuard.consumeChallenge(bodyToken, {
        account: (ctx.authData && ctx.authData.account) || '',
        scopeHash,
        action: 'orchestration',
        contentHash
      })
      if (!ok) {
        ctx.status = 409
        ctx.body = {
          status: 409,
          message: '编排包含高危动作，需按最终目标范围二次确认后执行',
          data: {
            need_confirm: true,
            mode: riskCheck.mode,
            reasons: riskCheck.reasons,
            target_ips: sortedScope,
            preview: execManifest.slice(0, 30).map((m) => m.ip + ' :: ' + (m.text || m.dest || JSON.stringify(m))).join('\n').slice(0, 1500),
            manifest_text: manifestText.slice(0, 100000),
            content_hash: contentHash,
            scope_hash: scopeHash
          }
        }
        return
      }
    }

    // 生成固定的 packageHashes 注入 job（运行期校验包未被替换）
    options.pkg_hashes = pkgHashes
    const finalServers = sortedScope.map((ip) => serverMap.get(ip)).filter(Boolean)

    // 校验引用的静态包存在
    for (const t of playbook.tasks) {
      for (const s of t.steps) {
        if (s.type === 'copy' && !String(s.src).includes('{{')) {
          const srcBase = path.basename(s.src.trim())
          const pkg = await orchModel.findPackageByName(srcBase)
          if (!pkg) {
            ctx.status = 400
            ctx.body = { status: 400, message: `主控包库缺少安装包: ${srcBase}（子任务「${t.name}」需要）` }
            return
          }
        }
      }
    }

    const runId = await orchModel.createRun({
      playbookId: pbId,
      name: playbook.name,
      mode,
      nodes: finalServers.map((s) => ({ ip: s.ip, label: s.label, status: 'pending', steps: [] })),
      options
    })

    const signal = { cancelled: false, currentCancel: null, sessions: new Set() }
    const job = {
      id: runId,
      origin: safeOrigin(ctx),
      name: playbook.name,
      mode,
      options,
      status: 'running',
      signal,
      nodes: []
    }
    runningJobs.set(runId, job)
    setImmediate(() => { runJob(job, playbook, finalServers, plan).catch(() => { runningJobs.delete(runId) }) })

    ctx.body = { status: 0, message: '', data: { id: runId } }
  },

  async getRun(ctx) {
    const id = parseInt(ctx.params.id, 10) || 0
    const run = await orchModel.getRun(id)
    if (!run) { ctx.status = 404; ctx.body = { status: 404, message: '运行记录不存在' }; return }
    run.live = runningJobs.has(id)
    ctx.body = { status: 0, message: '', data: run }
  },

  async cancelRun(ctx) {
    const id = parseInt(ctx.params.id, 10) || 0
    const job = runningJobs.get(id)
    if (!job) {
      // 非内存运行中的记录直接标记取消
      await orchModel.updateRun(id, { status: 'cancelled', finished_at: Date.now() })
      ctx.body = { status: 0, message: '', data: { cancelled: true } }
      return
    }
    job.signal.cancelled = true
    if (job.signal.currentCancel) {
      try { job.signal.currentCancel('任务已被手动中断') } catch (e) {}
    }
    for (const s of job.signal.sessions || []) {
      try { s.close() } catch (e) {}
    }
    job.status = 'cancelled'
    ctx.body = { status: 0, message: '', data: { cancelled: true } }
  },

  async removeRun(ctx) {
    const id = parseInt(ctx.params.id, 10) || 0
    if (runningJobs.has(id)) runningJobs.get(id).signal.cancelled = true
    await orchModel.removeRun(id)
    ctx.body = { status: 0, message: '', data: null }
  },

  // 包库分片上传
  async pkgInit(ctx) {
    const body = ctx.request.body || {}
    const filename = path.basename(String(body.filename || '').replace(/\\/g, '/')).trim()
    const size = parseInt(body.size, 10) || 0
    if (!filename || filename.length > 255 || !/^[A-Za-z0-9._-]+$/.test(filename)) {
      ctx.status = 400
      ctx.body = { status: 400, message: '包文件名只能包含字母、数字、点、下划线、中划线' }
      return
    }
    if (size <= 0 || size > MAX_PACKAGE_BYTES) {
      ctx.status = 400
      ctx.body = { status: 400, message: '包大小需在 1 字节到 5GB 之间' }
      return
    }
    fs.mkdirSync(TMP_UPLOAD_DIR, { recursive: true })
    const token = crypto.randomBytes(16).toString('hex')
    const partPath = path.join(TMP_UPLOAD_DIR, token + '.part')
    fs.writeFileSync(partPath, Buffer.alloc(0))
    pendingPkgUploads.set(token, { filename, size, path: partPath, received: 0, createdAt: Date.now() })
    ctx.body = { status: 0, message: '', data: { token, chunk_size: MAX_CHUNK_BYTES, size } }
  },

  async pkgChunk(ctx) {
    const token = String(ctx.query.token || '')
    const state = pendingPkgUploads.get(token)
    if (!state) { ctx.status = 404; ctx.body = { status: 404, message: '上传会话不存在或已过期' }; return }

    const offset = parseInt(ctx.query.offset, 10) || 0
    if (offset !== state.received) {
      ctx.status = 409
      ctx.body = { status: 409, message: '分片顺序不一致', data: { expected: state.received } }
      return
    }
    const remain = state.size - state.received
    const maxAllowed = Math.min(MAX_CHUNK_BYTES, remain)
    try {
      const received = await appendStreamToFile(ctx.req, state.path, maxAllowed)
      if (state.received + received > state.size) throw new Error('超出声明大小')
      state.received += received
      ctx.body = { status: 0, message: '', data: { received: state.received, size: state.size } }
    } catch (e) {
      try { fs.truncateSync(state.path, state.received) } catch (err) {}
      ctx.status = 400
      ctx.body = { status: 400, message: e.message || '分片写入失败' }
    }
  },

  async pkgFinish(ctx) {
    const body = ctx.request.body || {}
    const token = String(body.token || '')
    const state = pendingPkgUploads.get(token)
    if (!state) { ctx.status = 404; ctx.body = { status: 404, message: '上传会话不存在或已过期' }; return }
    if (state.received !== state.size) {
      ctx.status = 400
      ctx.body = { status: 400, message: `文件未上传完整 (${state.received}/${state.size})` }
      return
    }

    const storedName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${state.filename}`
    const finalPath = path.join(PKG_DIR, storedName)
    try { fs.renameSync(state.path, finalPath) } catch (e) { fs.copyFileSync(state.path, finalPath); try { fs.unlinkSync(state.path) } catch (err) {} }

    // 计算 sha256
    const hash = crypto.createHash('sha256')
    const fd = fs.openSync(finalPath, 'r')
    const buf = Buffer.alloc(4 * 1024 * 1024)
    let pos = 0
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos)
      if (!n) break
      hash.update(buf.subarray(0, n))
      pos += n
    }
    fs.closeSync(fd)

    const pkg = await orchModel.createPackage({ filename: state.filename, storedName, size: state.size, sha256: hash.digest('hex') })
    pendingPkgUploads.delete(token)
    ctx.body = { status: 0, message: '', data: pkg }
  },

  async pkgRemove(ctx) {
    const id = parseInt(ctx.params.id, 10) || 0
    // 检查是否还有正在运行的任务引用此包
    await orchModel.removePackage(id)
    ctx.body = { status: 0, message: '', data: null }
  }
}
