// 探针一键迁移：SSH 批量下发新版探针 + 限时回连自动迁移窗口
const fs = require('fs')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const querystring = require('querystring')
const nodeService = require('../models/node')
const config = require('../config')
const pki = require('../utils/pki')
const { uploadToNode, execOnNode } = require('../utils/ssh')
const { safeOrigin } = require('../utils/origin')
const commandGuard = require('../utils/command_guard')
const staticData = require('../static_assets')

function getShellContent(name) {
  if (staticData && staticData.shellScripts && staticData.shellScripts[name]) {
    return String(staticData.shellScripts[name]).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  }
  const candidates = [path.join(__dirname, '../shell', name), path.resolve(process.cwd(), 'shell', name)]
  for (const p of candidates) {
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  }
  return ''
}

function shq(v) {
  return "'" + String(v == null ? '' : v).replace(/'/g, "'\\''") + "'"
}

function hash256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

// 迁移窗口状态（仅内存保存，进程重启或到期自动失效）
const win = {
  active: false,
  startedAt: 0,
  expiresAt: 0,
  endpoint: '',
  agentUser: 'monitor',
  sudoMode: true,
  legacyKeys: [],
  pendingByNode: new Map(), // nodeId -> { script, createdAt }
  seenByIp: new Map(), // ip -> { lastSeen, channel, migrated }
  results: [] // 最近迁移记录 { ip, node_id, ok, message, at }
}

let legacyHttpServer = null
let legacyHttpPort = 0
let sweepTimer = null

function recordResult(entry) {
  win.results.unshift(Object.assign({ at: Date.now() }, entry))
  if (win.results.length > 300) win.results.length = 300
}

function ensureSweepTimer() {
  if (sweepTimer) return
  sweepTimer = setInterval(() => {
    if (win.active && Date.now() >= win.expiresAt) {
      stopWindow().catch(() => {})
    }
  }, 5000).unref()
}

function isMigrationWindowActive() {
  if (win.active && Date.now() >= win.expiresAt) {
    stopWindow().catch(() => {})
    return false
  }
  return win.active
}

function acceptLegacyDiscoverKey(key) {
  return win.legacyKeys.includes(String(key || ''))
}

function noteLegacyContact(channel, ip) {
  if (!ip) return false
  const cur = win.seenByIp.get(ip) || { lastSeen: 0, channel, migrated: false }
  cur.lastSeen = Date.now()
  cur.channel = channel
  win.seenByIp.set(ip, cur)
  return true
}

// 构建自包含迁移脚本：内嵌 CA 证书、CA SHA256 指纹、agent.sh/install.sh 内容及其 SHA256
// 探针端必须先核验 CA 指纹与脚本 SHA256，全部一致才执行安装；不使用 -k，不信任未核验内容。
function buildSelfContainedMigrateScript({ nodeId, endpoint, agentUser, sudoMode }) {
  const pubCa = pki.caPaths().publicCa
  const caPem = fs.readFileSync(pubCa, 'utf8')
  const caFp = hash256(fs.readFileSync(pubCa))
  const installSh = getShellContent('install.sh')
  const agentSh = getShellContent('agent.sh')
  const installB64 = Buffer.from(installSh, 'utf8').toString('base64')
  const agentB64 = Buffer.from(agentSh, 'utf8').toString('base64')
  const installSha = hash256(Buffer.from(installSh, 'utf8'))
  const agentSha = hash256(Buffer.from(agentSh, 'utf8'))
  const runAsUser = agentUser === 'root' ? 'root' : (agentUser || 'monitor')

  return [
    '#SERVERWATCH-TASK',
    '(',
    'set -u',
    'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH',
    'STAGE=$(mktemp -d /tmp/sw-migrate.XXXXXX) || exit 1',
    'chmod 700 "$STAGE"',
    'cleanup() { rm -rf "$STAGE"; }',
    'trap cleanup EXIT',
    'cat > "$STAGE/serverwatch-ca.pem" <<\'__SW_CA_PEM__\'',
    caPem.trimEnd(),
    '__SW_CA_PEM__',
    `printf '%s' ${shq(installB64)} | base64 -d > "$STAGE/install.sh"`,
    `printf '%s' ${shq(agentB64)} | base64 -d > "$STAGE/agent.sh"`,
    'chmod 700 "$STAGE/install.sh" "$STAGE/agent.sh"',
    'CA_ACT=$(sha256sum "$STAGE/serverwatch-ca.pem" | awk \'{print $1}\')',
    `if [ "$CA_ACT" != ${shq(caFp)} ]; then echo "MIGRATE_ABORT: CA SHA256 不匹配 ($CA_ACT)"; exit 1; fi`,
    `if [ "$(sha256sum "$STAGE/install.sh" | awk '{print $1}')" != ${shq(installSha)} ]; then echo "MIGRATE_ABORT: install.sh SHA256 不匹配"; exit 1; fi`,
    `if [ "$(sha256sum "$STAGE/agent.sh" | awk '{print $1}')" != ${shq(agentSha)} ]; then echo "MIGRATE_ABORT: agent.sh SHA256 不匹配"; exit 1; fi`,
    // 若当前非 root，尝试 sudo -n 提权安装
    'if [ "$(id -u)" = "0" ]; then SUDO_RUN=""; elif sudo -n true 2>/dev/null; then SUDO_RUN="sudo -n"; else echo "MIGRATE_ABORT: 需要 root 或免密 sudo 权限执行迁移"; exit 1; fi',
    `$SUDO_RUN env SW_SUDO="" bash "$STAGE/install.sh" --endpoint ${shq(endpoint)} --ca-file "$STAGE/serverwatch-ca.pem" --ca-sha256 ${shq(caFp)} --token ${shq(nodeId)} --user ${shq(runAsUser)} ${sudoMode ? '--sudo' : ''}`,
    'RC=$?',
    'if [ "$RC" != "0" ]; then echo "MIGRATE_ABORT: install.sh 退出码 $RC"; exit $RC; fi',
    'echo "MIGRATE_OK node=' + nodeId + '"',
    ') 2>&1'
  ].join('\n')
}

// 为节点登记一次待下发的回连迁移脚本（下一次心跳返回）
function queueMigrationForNode(nodeId, opts = {}) {
  const endpoint = (opts.endpoint || config.data().public_url || '').replace(/\/+$/, '')
  const agentUser = opts.agentUser || win.agentUser || 'monitor'
  const sudoMode = opts.sudoMode !== undefined ? Boolean(opts.sudoMode) : Boolean(win.sudoMode)
  const script = buildSelfContainedMigrateScript({ nodeId, endpoint, agentUser, sudoMode })
  win.pendingByNode.set(String(nodeId), { script, createdAt: Date.now() })
}

// 探针心跳时检查是否有针对该节点（或窗口内按来源 IP 匹配）的迁移脚本
function takeMigrationForUpdate(token, srcIp) {
  if (!win.active) return null
  if (win.pendingByNode.has(String(token))) {
    const item = win.pendingByNode.get(String(token))
    win.pendingByNode.delete(String(token))
    const entry = win.seenByIp.get(srcIp)
    if (entry) entry.migrated = true
    recordResult({ ip: srcIp || '', node_id: String(token), ok: true, message: '已通过心跳下发迁移脚本' })
    return item.script
  }
  // 按 IP 匹配：窗口内可为未匹配正式 token 的旧节点下发（例如节点重建 token 或刚切换 push token）
  if (srcIp && win.autoMigrateByIp !== false) {
    for (const [nid, item] of win.pendingByNode.entries()) {
      if (item.targetIp && item.targetIp === srcIp) {
        win.pendingByNode.delete(nid)
        recordResult({ ip: srcIp, node_id: nid, ok: true, message: '已按来源 IP 匹配下发迁移脚本' })
        return item.script
      }
    }
  }
  return null
}

function startWindow(opts = {}) {
  const minutes = Math.max(1, Math.min(60, parseInt(opts.minutes, 10) || 15))
  const cfg = config.data()
  const endpoint = String(opts.endpoint || cfg.public_url || '').trim().replace(/\/+$/, '')
  if (!/^https:\/\//.test(endpoint)) throw new Error('主控接入地址必须是 https://')

  win.active = true
  win.startedAt = Date.now()
  win.expiresAt = Date.now() + minutes * 60 * 1000
  win.endpoint = endpoint
  win.agentUser = opts.agentUser === 'root' ? 'root' : 'monitor'
  win.sudoMode = opts.sudoMode !== undefined ? Boolean(opts.sudoMode) : true
  win.autoMigrateByIp = opts.autoMigrateByIp !== false
  const keys = Array.isArray(opts.legacy_discover_keys)
    ? opts.legacy_discover_keys
    : String(opts.legacy_discover_keys || '').split(/[\s,，]+/)
  win.legacyKeys = keys.map((k) => String(k).trim()).filter((k) => k.length >= 6)
  ensureSweepTimer()

  const port = parseInt(opts.legacy_http_port, 10) || 0
  if (port > 0 && port < 65536) startLegacyHttp(port).catch((e) => recordResult({ ok: false, message: '旧 HTTP 监听启动失败: ' + e.message }))
  else stopLegacyHttp()
}

async function handleLegacyHttpRequest(req, res) {

  try {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.statusCode = 410
      res.end('legacy self-update disabled\n')
      return
    }
    if (req.method !== 'POST') { res.statusCode = 405; res.end('method not allowed'); return }
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > 1024 * 1024) { req.destroy(); return }
    }
    const form = querystring.parse(body)
    const remoteIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '')
    if (u.pathname === '/client/update') {
      const token = String(form.token || '').trim()
      if (!token || !(await nodeService.hasNode(token))) {
        res.statusCode = 403; res.end('miss token'); return
      }
      if (form.data) {
        const service = require('./../models/node')
        const fields = ['uptime','sessions','processes','processes_array','file_handles','file_handles_limit','os_kernel','os_name','os_arch','cpu_name','cpu_cores','cpu_freq','ram_total','ram_usage','swap_total','swap_usage','disk_array','disk_total','disk_usage','connections','nic','ipv4','ipv6','rx','tx','rx_gap','tx_gap','load','load_cpu','load_io','hostname']
        const ds = String(form.data).split(' ')
        const snapshot = {}
        ds.forEach((v, i) => { if (fields[i]) snapshot[fields[i]] = v ? Buffer.from(v, 'base64').toString('utf8') : '' })
        snapshot.agent_version = parseInt(form.ver, 10) || 0
        service.record(token, snapshot).catch(() => {})
      }
      noteLegacyContact('legacy_http_update', remoteIp)
      const script = takeMigrationForUpdate(token, remoteIp)
      res.statusCode = 200
      res.end(script || 'success')
      return
    }
    const pushMatch = u.pathname.match(/^\/client\/push\/([^/]+)$/)
    if (pushMatch) {
      const key = decodeURIComponent(pushMatch[1])
      const cfg = config.data()
      const curKey = String(cfg.discover_key || '')
      const keyOk = (curKey && key === curKey) || win.legacyKeys.includes(key)
      if (!win.active || !keyOk) { res.statusCode = 403; res.end('invalid key'); return }
      noteLegacyContact('legacy_http_push', remoteIp)
      const existing = await nodeService.findAnyByIp(remoteIp)
      if (existing) {
        win.pendingByNode.set(String(existing.id), win.pendingByNode.get(String(existing.id)) || {
          script: buildSelfContainedMigrateScript({ nodeId: existing.id, endpoint: win.endpoint, agentUser: win.agentUser, sudoMode: win.sudoMode }),
          createdAt: Date.now(),
          targetIp: remoteIp
        })
        res.statusCode = 200
        res.end('TOKEN ' + existing.id)
        return
      }
      res.statusCode = 200; res.end('OK'); return
    }
    res.statusCode = 404; res.end('not found')
  } catch (e) {
    res.statusCode = 500; res.end('error')
  }
}

function startLegacyHttp(port) {
  return new Promise((resolve, reject) => {
    if (legacyHttpServer && legacyHttpPort === port) return resolve()
    stopLegacyHttp()
    const srv = http.createServer(handleLegacyHttpRequest)
    srv.once('error', reject)
    srv.listen(port, '0.0.0.0', () => {
      legacyHttpServer = srv
      legacyHttpPort = port
      resolve()
    })
  })
}

function stopLegacyHttp() {
  if (legacyHttpServer) {
    try { legacyHttpServer.close() } catch (e) {}
  }
  legacyHttpServer = null
  legacyHttpPort = 0
}

async function stopWindow() {
  win.active = false
  win.pendingByNode.clear()
  win.legacyKeys = []
  stopLegacyHttp()
}

function statusData() {
  return {
    active: isMigrationWindowActive(),
    started_at: win.startedAt,
    expires_at: win.expiresAt,
    endpoint: win.endpoint || config.data().public_url || '',
    agent_user: win.agentUser,
    sudo_mode: win.sudoMode,
    legacy_key_count: win.legacyKeys.length,
    legacy_http_port: legacyHttpPort,
    pending_count: win.pendingByNode.size,
    seen: Array.from(win.seenByIp.entries()).map(([ip, v]) => ({ ip, last_seen: v.lastSeen, channel: v.channel, migrated: Boolean(v.migrated) })).slice(-200),
    results: win.results.slice(0, 100)
  }
}

// ============ 接口 ============

async function overview(ctx) {
  ctx.body = { status: 0, message: '', data: statusData() }
}

async function openWindow(ctx) {
  const body = ctx.request.body || {}
  try {
    startWindow(body)
    ctx.body = { status: 0, message: '迁移窗口已开启', data: statusData() }
  } catch (e) {
    ctx.status = 400
    ctx.body = { status: 400, message: e.message }
  }
}

async function closeWindow(ctx) {
  await stopWindow()
  ctx.body = { status: 0, message: '迁移窗口已关闭', data: statusData() }
}

// SSH 一键推送安装/升级新版探针：自动附带 CA、CA 指纹、HTTPS 接入地址、节点专属 Token
// 支持统一临时 SSH 密码（不写入节点凭据库）或使用节点已保存凭据
async function sshUpgrade(ctx) {
  const body = ctx.request.body || {}
  const ids = Array.isArray(body.ids) ? body.ids : []
  const rawIps = Array.isArray(body.ips)
    ? body.ips
    : String(body.ips || '').split(/[\s,，]+/).filter(Boolean)
  if (!ids.length && !rawIps.length) {
    ctx.status = 400
    ctx.body = { status: 400, message: '请选择目标节点或输入目标 IP' }
    return
  }
  if (ids.length + rawIps.length > 300) {
    ctx.status = 400
    ctx.body = { status: 400, message: '单次最多迁移 300 台' }
    return
  }

  const endpoint = String(body.endpoint || config.data().public_url || '').trim().replace(/\/+$/, '')
  if (!/^https:\/\//.test(endpoint)) {
    ctx.status = 400
    ctx.body = { status: 400, message: '主控 HTTPS 接入地址无效: ' + endpoint }
    return
  }

  const agentUser = String(body.agent_user || 'monitor').trim() || 'monitor'
  const sudoMode = body.sudo !== false
  const sharedPort = Math.max(1, Math.min(65535, parseInt(body.ssh_port, 10) || 22))
  const sharedUser = String(body.ssh_user || 'root').trim() || 'root'
  const sharedPass = String(body.ssh_password || '')
  const sharedKey = String(body.ssh_key || '')

  // 解析目标节点：优先匹配库中已有节点（含嗅探待认领），没有记录的 IP 自动创建正式节点并分配 Token
  const targets = []
  const seenIp = new Set()
  for (const id of ids) {
    const n = await nodeService.getNodeMetaById(id)
    if (n && n.ip && !seenIp.has(n.ip)) { seenIp.add(n.ip); targets.push({ node: n }) }
  }
  for (const raw of rawIps.map((x) => String(x).trim()).filter(Boolean)) {
    if (seenIp.has(raw)) continue
    if (!/^[\w.:-]{2,64}$/.test(raw)) continue
    seenIp.add(raw)
    let n = await nodeService.findAnyByIp(raw)
    if (!n) {
      const newId = crypto.randomBytes(6).toString('base64url')
      await nodeService.createNode({
        id: newId,
        label: raw,
        ip: raw,
        location: '',
        isp: '',
        remark: '探针一键升级添加',
        ssh_port: sharedPort,
        ssh_user: sharedUser,
        ssh_password: sharedPass,
        ssh_key: sharedKey,
        online: false,
        installed: false,
        discovered: false,
        time_response: 0,
        update_interval: 5,
        record_interval: 60,
        record_limit: 1440,
        history: [],
        snapshot: {}
      })
      n = await nodeService.getNodeMetaById(newId)
    }
    targets.push({ node: n, usedSharedForCreate: true })
  }

  if (!targets.length) {
    ctx.status = 412
    ctx.body = { status: 412, message: '没有可迁移的目标节点' }
    return
  }

  const pubCa = pki.caPaths().publicCa
  if (!fs.existsSync(pubCa)) {
    ctx.status = 500
    ctx.body = { status: 500, message: '主控 CA 公证书不存在，请先执行 setup-tls' }
    return
  }
  const caBuf = fs.readFileSync(pubCa)
  const caFp = hash256(caBuf)
  const installBuf = Buffer.from(getShellContent('install.sh'), 'utf8')
  const agentBuf = Buffer.from(getShellContent('agent.sh'), 'utf8')

  const results = []
  let index = 0
  const worker = async () => {
    while (index < targets.length) {
      const cur = index++
      const { node } = targets[cur]
      const ip = node.ip
      const started = Date.now()
      let creds = node.getPlainSshAuth ? nodeService.getPlainSshAuth(node) : { ssh_password: '', ssh_key: '' }
      let sshPort = parseInt(node.ssh_port, 10) || sharedPort
      let sshUser = node.ssh_user || sharedUser

      // 显式传入统一密码/端口/用户时：对无凭据节点或 force_shared_ssh=true 时覆盖
      if (body.force_shared_ssh || (!creds.ssh_password && !creds.ssh_key)) {
        if (sharedPass || sharedKey) {
          creds = { ssh_password: sharedPass, ssh_key: sharedKey }
          sshPort = sharedPort
          sshUser = sharedUser
        } else if (body.force_shared_ssh) {
          sshPort = sharedPort
          sshUser = sharedUser
        }
      }
      const sshNode = {
        id: node.id,
        ip,
        ssh_port: sshPort,
        ssh_user: sshUser,
        ssh_password: creds.ssh_password,
        ssh_key: creds.ssh_key
      }
      if (!creds.ssh_password && !creds.ssh_key) {
        results.push({ ip, label: node.label, status: 'error', error: '未提供 SSH 凭据（节点未保存凭据且未填写统一 SSH 密码）', duration_ms: 0 })
        continue
      }

      const stage = '/tmp/.sw-agent-' + crypto.randomBytes(6).toString('hex')
      const upOpts = { remoteDir: stage, mode: 0o700 }
      try {
        for (const f of [
          { filename: 'install.sh', data: installBuf },
          { filename: 'agent.sh', data: agentBuf },
          { filename: 'serverwatch-ca.pem', data: caBuf }
        ]) {
          const u = await uploadToNode(sshNode, Object.assign({}, upOpts, f), 30).promise
          if (u.status !== 'success') throw new Error('上传 ' + f.filename + ' 失败: ' + (u.error || u.output))
        }

        const extraFlags = [
          `--endpoint ${shq(endpoint)}`,
          `--ca-file ${shq(stage + '/serverwatch-ca.pem')}`,
          `--ca-sha256 ${shq(caFp)}`,
          `--token ${shq(String(node.id))}`,
          `--user ${shq(agentUser)}`,
          `--agent-script ${shq(stage + '/agent.sh')}`
        ]
        if (sudoMode) extraFlags.push('--sudo')

        const installCmd = [
          'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH',
          'if [ "$(id -u)" = "0" ]; then SUDO_RUN=""; elif sudo -n true 2>/dev/null; then SUDO_RUN="sudo -n"; else echo "当前 SSH 用户非 root 且无免密 sudo，无法安装探针" >&2; exit 1; fi',
          `$SUDO_RUN bash ${shq(stage + '/install.sh')} ${extraFlags.join(' ')}`,
          'RC=$?',
          `$SUDO_RUN rm -rf ${shq(stage)}`,
          'exit $RC'
        ].join('\n')

        // 迁移命令同样过高危命令守卫（自定义黑名单/白名单同样生效）
        const cmdGuard = commandGuard.inspectCommand(installCmd)
        if (cmdGuard.blocked) {
          results.push({ ip, label: node.label, status: 'error', error: '迁移安装命令命中高危规则: ' + cmdGuard.reasons.join(', ') })
          continue
        }

        const r = await execOnNode(sshNode, installCmd, 120).promise
        if (r.status === 'success') {
          // 安装成功：若为嗅探待认领节点则自动转为正式纳管节点
          if (node.discovered) {
            await nodeService.updateNodeById(node.id, {
              discovered: false,
              push_source: false,
              installed: true,
              online: true,
              remark: (node.remark && node.remark !== '嗅探自动发现') ? node.remark : '嗅探升级托管',
              update_interval: 5
            })
          } else if (!node.installed) {
            await nodeService.updateNodeById(node.id, { installed: true, online: true })
          }
          // 若填了统一 SSH 密码且节点原本没有保存 SSH 凭据，把本次有效凭据加密保存到节点，方便后续 SSH 使用（仅非空且未保存时）
          if (!node.ssh_password && !node.ssh_key && sharedPass) {
            await nodeService.updateNodeById(node.id, {
              ssh_port: sshPort,
              ssh_user: sshUser,
              ssh_password: sharedPass
            })
          }
          results.push({
            ip,
            label: node.label,
            status: 'success',
            output: (r.output || '').split('\n').slice(-5).join('\n'),
            duration_ms: Date.now() - started
          })
        } else {
          try { await execOnNode(sshNode, `rm -rf ${shq(stage)}`, 15).promise } catch (e) {}
          results.push({ ip, label: node.label, status: r.status || 'error', error: r.error || r.output || '安装失败', output: r.output || '', duration_ms: Date.now() - started })
        }
      } catch (e) {
        try { await execOnNode(sshNode, `rm -rf ${shq(stage)}`, 15).promise } catch (e2) {}
        results.push({ ip, label: node.label, status: 'error', error: e.message || '迁移异常', duration_ms: Date.now() - started })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, targets.length) }, worker))

  const success = results.filter((r) => r.status === 'success').length
  ctx.body = {
    status: 0,
    message: `探针升级完成：成功 ${success}/${results.length} 台`,
    data: { total: results.length, success, error: results.length - success, results }
  }
}

// 手动指定某些在线节点，在下次心跳时自动完成自包含迁移（无需 SSH）
async function queuePullMigration(ctx) {
  const body = ctx.request.body || {}
  const ids = Array.isArray(body.ids) ? body.ids : []
  const ips = Array.isArray(body.ips) ? body.ips : String(body.ips || '').split(/[\s,，]+/).filter(Boolean)
  if (!win.active) {
    startWindow(body)
  }
  const endpoint = String(body.endpoint || win.endpoint || config.data().public_url || '').replace(/\/+$/, '')
  const agentUser = body.agent_user === 'root' ? 'root' : 'monitor'
  const sudoMode = body.sudo !== false
  let queued = 0
  const queuedItems = []
  for (const id of ids) {
    const n = await nodeService.getNodeMetaById(id)
    if (!n) continue
    const script = buildSelfContainedMigrateScript({ nodeId: n.id, endpoint, agentUser, sudoMode })
    win.pendingByNode.set(String(n.id), { script, createdAt: Date.now(), targetIp: n.ip || '' })
    queued++
    queuedItems.push(n.ip)
  }
  for (const ip of ips) {
    const clean = String(ip).trim()
    if (!clean) continue
    const n = await nodeService.findAnyByIp(clean)
    if (n) {
      const script = buildSelfContainedMigrateScript({ nodeId: n.id, endpoint, agentUser, sudoMode })
      win.pendingByNode.set(String(n.id), { script, createdAt: Date.now(), targetIp: clean })
      queued++
      queuedItems.push(clean)
    }
  }
  ctx.body = { status: 0, message: `已加入心跳自动迁移队列 ${queued} 台（探针下次心跳即自动升级）`, data: { queued, ips: queuedItems } }
}

// 主控 51221 端口首字节分流：0x16 为 TLS ClientHello 交给原 HTTPS 处理；明文 HTTP 仅在迁移窗口开启时交由迁移处理器
function attachPortDispatcher(httpsServer) {
  if (!httpsServer || httpsServer.__swMigDispatcherAttached) return
  httpsServer.__swMigDispatcherAttached = true
  const origListeners = httpsServer.listeners('connection')
  httpsServer.removeAllListeners('connection')
  const internalHttp = http.createServer(handleLegacyHttpRequest)

  httpsServer.on('connection', (socket) => {
    socket.pause()
    const onReadable = () => {
      const first = socket.read(1)
      if (!first) return
      socket.removeListener('readable', onReadable)
      socket.unshift(first)
      if (first[0] === 0x16) {
        for (const fn of origListeners) fn.call(httpsServer, socket)
      } else {
        internalHttp.emit('connection', socket)
      }
      socket.resume()
    }
    socket.on('readable', onReadable)
    socket.on('error', () => {})
  })
}

module.exports = {
  attachPortDispatcher,
  overview,
  openWindow,
  closeWindow,
  sshUpgrade,
  queuePullMigration,
  isMigrationWindowActive,
  acceptLegacyDiscoverKey,
  noteLegacyContact,
  takeMigrationForUpdate,
  queueMigrationForNode,
  buildSelfContainedMigrateScript,
  stopWindow
}
