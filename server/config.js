const fs = require('fs')
const os = require('os')
const crypto = require('crypto')
const path = require('path')
const https = require('https')
const vault = require('./utils/vault')
const pki = require('./utils/pki')

// 运行数据目录：支持 SERVERWATCH_DATA_DIR 指定；默认工作目录，保持旧测试兼容
const DATA_DIR = path.resolve(process.env.SERVERWATCH_DATA_DIR || process.cwd())
const config_path = path.join(DATA_DIR, 'config.json')
const TOKEN_TTL_SECONDS = 12 * 60 * 60 // 12 小时登录绝对有效期

function generateRandomString(len = 32) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len)
}

function scryptHashSync(password) {
  const salt = crypto.randomBytes(16)
  const derived = crypto.scryptSync(String(password), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 })
  return ['scrypt', 'v1', '32768', '8', '1', salt.toString('base64'), derived.toString('base64')].join('$')
}

function defaultAlert() {
  return {
    fail_count: 3, offline_duration: 100, silence_duration: 1440,
    tg_enabled: false, tg_token: '', tg_chat_id: '',
    smtp_enabled: false, smtp_host: '', smtp_port: 465, smtp_user: '', smtp_pass: '', smtp_to: ''
  }
}

function defaultVulnscan() {
  return {
    enabled: false, time: '04:00', binary_path: '',
    default_ports: '80,443,8080,8081,8082,8443,9000,9090,9091,10000,7001,7002,8000,8888',
    targets: [], host_scan: true, host_binary_amd64: '', host_binary_arm64: ''
  }
}

var cfg = {
  username: 'admin',
  password_hash: '',
  password_must_change: false,
  jwt_secret: crypto.randomBytes(32).toString('hex'),
  security_epoch: 1,
  discover_key: generateRandomString(16),
  port: 51221,
  public_url: '',
  domain: '',
  ssl: true,
  guest_mode: false,
  inspection: { enabled: false, time: '03:00', ignore_units: [] },
  vulnscan: defaultVulnscan(),
  mcp_key: crypto.randomBytes(32).toString('hex'),
  alert: defaultAlert()
}

var app, handler

function getIpv4() {
  const ifaces = os.networkInterfaces()
  for (const dev of Object.keys(ifaces)) {
    for (const details of ifaces[dev] || []) {
      if (details.family === 'IPv4' && !details.internal && /^\d+\./.test(details.address)) return details.address
    }
  }
  return '127.0.0.1'
}

function atomicWriteJson(target, obj) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  const tmp = target + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex')
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(obj, null, 2), 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try { fs.chmodSync(tmp, 0o600) } catch (e) {}
  fs.renameSync(tmp, target)
  try { fs.chmodSync(target, 0o600) } catch (e) {}
}

function mergeDefaults(input) {
  const out = Object.assign({}, cfg, input)
  out.jwt_secret = input.jwt_secret || crypto.randomBytes(32).toString('hex')
  out.security_epoch = Number.isInteger(input.security_epoch) ? input.security_epoch : 1
  out.discover_key = input.discover_key || generateRandomString(16)
  out.mcp_key = input.mcp_key || crypto.randomBytes(32).toString('hex')
  out.guest_mode = typeof input.guest_mode === 'undefined' ? false : Boolean(input.guest_mode)
  out.ssl = true
  out.port = process.env.SERVERWATCH_PORT !== undefined ? parseInt(process.env.SERVERWATCH_PORT, 10) : (Number.isInteger(input.port) && input.port >= 0 ? input.port : 51221)
  out.inspection = Object.assign({ enabled: false, time: '03:00', ignore_units: [] }, input.inspection || {})
  if (!Array.isArray(out.inspection.ignore_units)) out.inspection.ignore_units = []
  out.vulnscan = Object.assign(defaultVulnscan(), input.vulnscan || {})
  if (!Array.isArray(out.vulnscan.targets)) out.vulnscan.targets = []
  out.vulnscan.enabled = false // 第一阶段默认禁用自动漏洞扫描
  out.alert = Object.assign(defaultAlert(), input.alert || {})
  return out
}

// 同步初始化：所有迁移（密码 scrypt、jwt_secret 轮换、加密主密钥就绪）完成后才启动 HTTPS
function init(instance) {
  app = instance
  const existed = fs.existsSync(config_path)
  let raw = {}
  if (existed) {
    try {
      raw = JSON.parse(fs.readFileSync(config_path, 'utf8'))
    } catch (e) {
      throw new Error('配置文件 config.json 解析失败，拒绝以空配置覆盖启动: ' + e.message)
    }
  }

  const initialPassword = secureInitialPassword()
  let isNewInstall = false
  let legacyPlainPassword = ''

  cfg = mergeDefaults(raw)
  if (!raw.password_hash) {
    legacyPlainPassword = typeof raw.password === 'string' ? raw.password : ''
    if (legacyPlainPassword) {
      cfg.password_hash = scryptHashSync(legacyPlainPassword)
      cfg.password_must_change = false
    } else {
      cfg.password_hash = scryptHashSync(initialPassword)
      cfg.password_must_change = true
      isNewInstall = true
    }
  } else if (!String(cfg.password_hash).startsWith('scrypt$')) {
    throw new Error('password_hash 格式不受支持，拒绝启动')
  }

  // 移除所有遗留明文字段
  delete cfg.password
  cfg.guest_mode = raw.guest_mode === undefined ? false : Boolean(raw.guest_mode)

  // 升级安全代次：轮换签名密钥，使历史泄露的 JWT 立即失效
  const currentJwt = String(raw.jwt_secret || '')
  const rotatedJwt = !currentJwt || currentJwt.length < 64 || !raw.security_epoch
  if (rotatedJwt) {
    cfg.jwt_secret = crypto.randomBytes(32).toString('hex')
    cfg.security_epoch = (parseInt(raw.security_epoch, 10) || 0) + 1
  }

  if (legacyPlainPassword) {
    // 旧密码哈希迁移保留原密码可用，但记录迁移
    cfg.password_hash = scryptHashSync(legacyPlainPassword)
  }

  // 安全策略：Agent 任务通道开放（配 command_guard 高危拦截），MCP 保持只读、Agent PTY 默认关闭、强制 HTTPS
  cfg.security_policy = Object.assign({
    agent_readonly: false,
    allow_agent_pty: false,
    mcp_readonly: true,
    terminal_allow_ssh: true,
    force_https: true
  }, cfg.security_policy || {})
  if (cfg.security_policy.agent_readonly === undefined || cfg.security_policy.agent_readonly === null) {
    cfg.security_policy.agent_readonly = false
  }
  cfg.security_policy.agent_readonly = cfg.security_policy.agent_readonly === true
  cfg.security_policy.allow_agent_pty = false
  cfg.security_policy.mcp_readonly = true
  cfg.security_policy.terminal_allow_ssh = true
  cfg.security_policy.force_https = true

  // 首次或没有可信 public_url 时自动生成；强制 HTTPS
  if (!cfg.public_url || !/^https:\/\//.test(String(cfg.public_url))) {
    const ip = getIpv4()
    cfg.public_url = 'https://' + ip + ':' + cfg.port
  } else {
    cfg.public_url = String(cfg.public_url).replace(/\/+$/, '')
  }

  // 主密钥就绪检查（不主动写明文，仅确保可创建/加载）
  vault.loadMasterKey({ create: true })
  atomicWriteJson(config_path, cfg)

  if (isNewInstall && process.env.SERVERWATCH_INITIAL_CRED_FILE) {
    vault.writePrivateFile(process.env.SERVERWATCH_INITIAL_CRED_FILE, `username=${cfg.username}\npassword=${initialPassword}\n`)
  }

  cfg.__isNewInstall = isNewInstall
}

function start() {
  launcher(cfg, Boolean(cfg.__isNewInstall))
  delete cfg.__isNewInstall
}

function secureInitialPassword() {
  return crypto.randomBytes(24).toString('base64url')
}

function launcher(current, isNew = false) {
  const check = pki.verifyServerCert({ expectedIps: getCertExpectedIps(current) })
  if (!check.ok) {
    throw new Error('HTTPS 证书校验失败，拒绝启动（不降级 HTTP）: ' + check.errors.join('; '))
  }
  const server = https.createServer(pki.tlsOptions(), app.callback())
  server.requestTimeout = 120000
  server.headersTimeout = 65000
  server.listen(current.port)
  current.port = server.listening && server.address() && typeof server.address() === 'object' ? server.address().port : current.port
  handler = server
  server.on('listening', () => { if (server.address() && typeof server.address() === 'object') current.port = server.address().port })
  server.on('listening', () => {})

  require('./utils/terminal').attach(server)
  require('./controllers/agentmigrate').attachPortDispatcher(server)

  const u = new URL(current.public_url)
  console.log(new Date().toISOString())
  console.log(`[+] ServerWatch HTTPS 服务已启动: ${current.public_url} (TLS >= 1.2, 监听端口 ${current.port})`)
  if (isNew && process.env.SERVERWATCH_INITIAL_CRED_FILE) {
    console.log('[+] 初始随机凭据已写入管理员专用受限文件: ' + process.env.SERVERWATCH_INITIAL_CRED_FILE)
  }
}

function getCertExpectedIps(current) {
  try {
    const u = new URL(current.public_url)
    const host = u.hostname
    if (/^d+.d+.d+.d+$/.test(host)) return [host]
    return [] // 域名访问时由 openssl verify 校验证书链
  } catch (e) { return [] }
}

function data() {
  return cfg
}

function isGuestMode() {
  return cfg.guest_mode !== false
}

function getJwtSecret() {
  if (!cfg.jwt_secret || cfg.jwt_secret.length < 64) {
    throw new Error('JWT 签名密钥未正确初始化')
  }
  return cfg.jwt_secret
}

function getTokenTtl() {
  return TOKEN_TTL_SECONDS
}

async function patch(obj) {
  const next = Object.assign({}, cfg, obj)
  return save(next)
}

async function save(d) {
  // 保留必需安全字段，防部分旧调用覆盖密钥
  const merged = Object.assign({}, cfg, d || {})
  if (!merged.jwt_secret) merged.jwt_secret = cfg.jwt_secret
  if (!merged.mcp_key) merged.mcp_key = cfg.mcp_key
  if (!merged.discover_key) merged.discover_key = cfg.discover_key
  if (!merged.password_hash) merged.password_hash = cfg.password_hash
  delete merged.password
  merged.ssl = true
  merged.security_policy = Object.assign({}, cfg.security_policy, d && d.security_policy ? d.security_policy : {}, {
    allow_agent_pty: false, mcp_readonly: true, terminal_allow_ssh: true, force_https: true
  })
  merged.security_policy.agent_readonly = merged.security_policy.agent_readonly === true
  merged.vulnscan = Object.assign({}, cfg.vulnscan, merged.vulnscan || {})

  const changedJwt = merged.jwt_secret !== cfg.jwt_secret
  atomicWriteJson(config_path, merged) // 写失败会直接抛异常，绝不先改内存报成功
  cfg = merged
  if (changedJwt) {
    try { require('./utils/terminal').revokeAll() } catch (e) {}
  }
  return true
}

// 本地 CLI 重置/设置管理员密码：写入 scrypt 哈希、轮换 JWT 并关闭全部会话
async function setAdminPassword(newPassword) {
  if (typeof newPassword !== 'string' || newPassword.length < 12) {
    throw new Error('新密码长度至少 12 位')
  }
  const hash = await vault.hashPassword(newPassword)
  return save(Object.assign({}, cfg, {
    password_hash: hash,
    password_must_change: false,
    jwt_secret: crypto.randomBytes(32).toString('hex'),
    security_epoch: (parseInt(cfg.security_epoch, 10) || 0) + 1
  }))
}

module.exports = {
  init, data, save, patch, launcher, getJwtSecret, isGuestMode,
  getTokenTtl, setAdminPassword, hashPasswordSync: scryptHashSync, getIpv4, start,
  close() { if (handler) try { handler.close() } catch (e) {} }
}
