const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// 凭据安全模块：scrypt 密码散列 + AES-256-GCM 对称加密 (主密钥与数据库/配置分离存放)
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, keylen: 32, maxmem: 128 * 1024 * 1024 }
const ENC_PREFIX = 'enc:v1:'

let cachedKey = null
let cachedKeyPath = ''

function secretsDir() {
  if (process.env.SERVERWATCH_SECRETS_DIR) return path.resolve(process.env.SERVERWATCH_SECRETS_DIR)
  if (process.platform === 'win32') return path.resolve(process.cwd(), 'secrets')
  return '/etc/serverwatch'
}

function masterKeyFile() {
  return process.env.SERVERWATCH_MASTER_KEY_FILE || path.join(secretsDir(), 'master.key')
}

function scryptAsync(password, salt, params = SCRYPT_PARAMS) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, params.keylen || 32, params, (err, derived) => {
      if (err) reject(err)
      else resolve(derived)
    })
  })
}

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 12) {
    throw new Error('密码长度至少为 12 位')
  }
  if (password.length > 256) throw new Error('密码过长')
  const salt = crypto.randomBytes(16)
  const derived = await scryptAsync(password, salt, SCRYPT_PARAMS)
  return [
    'scrypt', 'v1',
    String(SCRYPT_PARAMS.N), String(SCRYPT_PARAMS.r), String(SCRYPT_PARAMS.p),
    salt.toString('base64'), derived.toString('base64')
  ].join('$')
}

async function verifyPassword(password, encoded) {
  try {
    const parts = String(encoded || '').split('$')
    if (parts.length !== 7 || parts[0] !== 'scrypt' || parts[1] !== 'v1') return false
    const N = parseInt(parts[2], 10)
    const r = parseInt(parts[3], 10)
    const p = parseInt(parts[4], 10)
    if (!Number.isInteger(N) || N < 4096 || N > 1048576 || !Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) {
      return false
    }
    const salt = Buffer.from(parts[5], 'base64')
    const expected = Buffer.from(parts[6], 'base64')
    if (salt.length !== 16 || expected.length !== 32) return false
    const derived = await scryptAsync(String(password || ''), salt, { N, r, p, keylen: expected.length, maxmem: 256 * 1024 * 1024 })
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected)
  } catch (e) {
    return false
  }
}

function secureRandomPassword(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url')
}

function randomKeyHex(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex')
}

function writePrivateFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = filePath + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex')
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try { fs.chmodSync(tmp, 0o600) } catch (e) {}
  fs.renameSync(tmp, filePath)
  try { fs.chmodSync(filePath, 0o600) } catch (e) {}
}

function loadMasterKey({ create = false } = {}) {
  const file = masterKeyFile()
  if (!create && cachedKey && cachedKeyPath === file) return cachedKey
  if (process.env.SERVERWATCH_MASTER_KEY_HEX) {
    const k = Buffer.from(process.env.SERVERWATCH_MASTER_KEY_HEX, 'hex')
    if (k.length !== 32) throw new Error('SERVERWATCH_MASTER_KEY_HEX 必须为 64 位十六进制')
    cachedKey = k
    cachedKeyPath = 'env'
    return k
  }
  if (fs.existsSync(file)) {
    const st = fs.lstatSync(file)
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('主密钥文件类型异常: ' + file)
    const raw = fs.readFileSync(file)
    const key = raw.length === 32 ? raw : Buffer.from(raw.toString('utf8').trim(), 'hex')
    if (key.length !== 32) throw new Error('主密钥长度无效（需 32 字节）')
    cachedKey = key
    cachedKeyPath = file
    return key
  }
  if (!create) throw new Error('主密钥不存在: ' + file + '，拒绝在未初始化密钥的情况下读取凭据')
  const key = crypto.randomBytes(32)
  writePrivateFile(file, key)
  cachedKey = key
  cachedKeyPath = file
  return key
}

function clearKeyCache() {
  cachedKey = null
  cachedKeyPath = ''
}

function aadFor(aad) {
  return Buffer.from(String(aad || 'default'), 'utf8')
}

function encryptSecret(plain, aad) {
  if (plain === null || plain === undefined || plain === '') return ''
  const str = String(plain)
  if (str.startsWith(ENC_PREFIX)) return str
  const key = loadMasterKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aadFor(aad))
  const enc = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return ENC_PREFIX + iv.toString('base64url') + ':' + tag.toString('base64url') + ':' + enc.toString('base64url')
}

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX)
}

function decryptSecret(value, aad) {
  if (!value) return ''
  if (!isEncrypted(value)) return String(value)
  const key = loadMasterKey({ create: false })
  const rest = value.slice(ENC_PREFIX.length)
  const parts = rest.split(':')
  if (parts.length !== 3) throw new Error('加密凭据格式损坏')
  const iv = Buffer.from(parts[0], 'base64url')
  const tag = Buffer.from(parts[1], 'base64url')
  const data = Buffer.from(parts[2], 'base64url')
  if (iv.length !== 12 || tag.length !== 16) throw new Error('加密凭据参数无效')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(aadFor(aad))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}

// 解密 AAD 兼容策略：历史密文绑定 node.id，模型 id 不变；测试旧 AAD 场景可指定旧值
function decryptWithFallback(value, aad, fallbackAad) {
  if (!isEncrypted(value)) return String(value || '')
  try {
    return decryptSecret(value, aad)
  } catch (err) {
    if (fallbackAad && fallbackAad !== aad) return decryptSecret(value, fallbackAad)
    throw err
  }
}

function fingerprintOf(value) {
  if (!value) return ''
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

module.exports = {
  hashPassword,
  verifyPassword,
  secureRandomPassword,
  randomKeyHex,
  writePrivateFile,
  loadMasterKey,
  clearKeyCache,
  encryptSecret,
  decryptSecret,
  decryptWithFallback,
  isEncrypted,
  fingerprintOf,
  ENC_PREFIX,
  masterKeyFile
}
