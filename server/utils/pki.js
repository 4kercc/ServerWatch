const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const net = require('net')
const { execFileSync } = require('child_process')
const { writePrivateFile } = require('./vault')

// 私有 CA 与 IP SAN 证书管理：仅本地离线 OpenSSL，不访问外部网络

function pkiDir() {
  if (process.env.SERVERWATCH_PKI_DIR) return path.resolve(process.env.SERVERWATCH_PKI_DIR)
  const base = process.env.SERVERWATCH_SECRETS_DIR || (process.platform === 'win32' ? path.resolve(process.cwd(), 'secrets') : '/etc/serverwatch')
  return path.resolve(base, 'tls')
}

function caPrivateDir() {
  if (process.env.SERVERWATCH_CA_PRIVATE_DIR) return path.resolve(process.env.SERVERWATCH_CA_PRIVATE_DIR)
  const base = process.env.SERVERWATCH_SECRETS_DIR || (process.platform === 'win32' ? path.resolve(process.cwd(), 'secrets') : '/etc/serverwatch')
  return path.resolve(base, 'ca-private')
}

function runOpenSsl(args) {
  try {
    return execFileSync('openssl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 })
  } catch (e) {
    const msg = (e.stderr && e.stderr.toString()) || e.message
    throw new Error('OpenSSL 执行失败: ' + msg.trim().split('\n').slice(-4).join(' | '))
  }
}

function writeAtomic(filePath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: mode === 0o600 ? 0o700 : 0o755 })
  if (mode === 0o600) {
    writePrivateFile(filePath, content)
    return
  }
  const tmp = filePath + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(tmp, content, { mode })
  fs.renameSync(tmp, filePath)
  try { fs.chmodSync(filePath, mode) } catch (e) {}
}

function normalizeIps(ips) {
  const set = new Set(['127.0.0.1'])
  for (const item of ips || []) {
    const v = String(item || '').trim()
    if (!v) continue
    if (!net.isIP(v)) throw new Error('证书地址必须是合法 IP: ' + v)
    set.add(v)
  }
  return [...set]
}

function caPaths() {
  return {
    caKey: path.join(caPrivateDir(), 'ca.key'),
    caCert: path.join(pkiDir(), 'ca.pem'),
    certKey: path.join(pkiDir(), 'key.pem'),
    certPem: path.join(pkiDir(), 'cert.pem'),
    publicCa: path.join(pkiDir(), 'ca.pem')
  }
}

function ensureCa({ forceNew = false, days = 3650 } = {}) {
  fs.mkdirSync(caPrivateDir(), { recursive: true, mode: 0o700 })
  try { fs.chmodSync(caPrivateDir(), 0o700) } catch (e) {}
  const p = caPaths()
  const hasCert = fs.existsSync(p.caCert)
  const hasKey = fs.existsSync(p.caKey)
  if (hasCert && hasKey && !forceNew) return { created: false }
  if ((hasCert && !hasKey) || (!hasCert && hasKey)) {
    throw new Error('CA 公钥/私钥不完整，拒绝自动重建覆盖，请先由管理员处理或指定全新 CA 目录')
  }
  if (hasCert && forceNew) {
    // 轮换 CA 前做受限权限备份
    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const backupDir = path.join(caPrivateDir(), 'backup-' + ts)
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 })
    fs.copyFileSync(p.caKey, path.join(backupDir, 'ca.key'))
    fs.copyFileSync(p.caCert, path.join(backupDir, 'ca.pem'))
    try { fs.chmodSync(path.join(backupDir, 'ca.key'), 0o600) } catch (e) {}
  }
  const tmpDir = fs.mkdtempSync(path.join(caPrivateDir(), '.ca-gen-'))
  try {
    fs.chmodSync(tmpDir, 0o700)
    runOpenSsl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-out', path.join(tmpDir, 'ca.key')])
    runOpenSsl([
      'req', '-x509', '-new', '-key', path.join(tmpDir, 'ca.key'),
      '-sha256', '-days', String(days),
      '-subj', '/CN=ServerWatch Internal CA/O=ServerWatch',
      '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-out', path.join(tmpDir, 'ca.pem')
    ])
    writePrivateFile(p.caKey, fs.readFileSync(path.join(tmpDir, 'ca.key')))
    writeAtomic(p.caCert, fs.readFileSync(path.join(tmpDir, 'ca.pem')), 0o644)
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (e) {}
  }
  return { created: true }
}

function issueServerCert({ ips = [], days = 825, force = false } = {}) {
  const cleanIps = normalizeIps(ips)
  ensureCa()
  const p = caPaths()
  fs.mkdirSync(pkiDir(), { recursive: true, mode: 0o755 })
  const tmpDir = fs.mkdtempSync(path.join(pkiDir(), '.cert-gen-'))
  try {
    fs.chmodSync(tmpDir, 0o700)
    const extFile = path.join(tmpDir, 'san.ext')
    const sanLine = cleanIps.map((ip) => 'IP:' + ip).join(',')
    fs.writeFileSync(extFile, [
      'basicConstraints=CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      'subjectAltName=' + sanLine,
      'authorityKeyIdentifier=keyid,issuer'
    ].join('\n'), { mode: 0o600 })

    runOpenSsl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-out', path.join(tmpDir, 'key.pem')])
    runOpenSsl([
      'req', '-new', '-key', path.join(tmpDir, 'key.pem'),
      '-subj', '/CN=ServerWatch Server/O=ServerWatch',
      '-out', path.join(tmpDir, 'server.csr')
    ])
    runOpenSsl([
      'x509', '-req', '-in', path.join(tmpDir, 'server.csr'),
      '-CA', p.caCert, '-CAkey', p.caKey, '-CAcreateserial',
      '-days', String(days), '-sha256',
      '-extfile', extFile,
      '-out', path.join(tmpDir, 'cert.pem')
    ])
    writePrivateFile(p.certKey, fs.readFileSync(path.join(tmpDir, 'key.pem')))
    writeAtomic(p.certPem, fs.readFileSync(path.join(tmpDir, 'cert.pem')), 0o644)
    writeAtomic(p.publicCa, fs.readFileSync(p.caCert), 0o644)
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (e) {}
  }
  const info = verifyServerCert({ expectedIps: cleanIps })
  if (!info.ok) throw new Error('签发后证书校验未通过: ' + info.errors.join('; '))
  return info
}

function sha256OfFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function verifyServerCert({ expectedIps = [] } = {}) {
  const p = caPaths()
  const errors = []
  const result = { ok: false, certPath: p.certPem, keyPath: p.certKey, caPath: p.caCert, errors }

  if (!fs.existsSync(p.certPem) || !fs.existsSync(p.certKey) || !fs.existsSync(p.caCert)) {
    errors.push('服务器证书、私钥或 CA 证书不存在')
    return result
  }

  try {
    if (process.platform !== 'win32') {
      const keyMode = fs.statSync(p.certKey).mode & 0o077
      if ((keyMode & 0o007) !== 0 || (keyMode & 0o020) !== 0) errors.push('服务器私钥权限过宽（禁止其他用户读取或组写入，应为 0600 或 0640 root:服务组）')
    }
    const certPem = fs.readFileSync(p.certPem)
    const keyPem = fs.readFileSync(p.certKey)
    const caPem = fs.readFileSync(p.caCert)
    const x509 = new crypto.X509Certificate(certPem)
    const caX509 = new crypto.X509Certificate(caPem)
    const privKey = crypto.createPrivateKey(keyPem)

    const pubDer = crypto.createPublicKey(privKey).export({ type: 'spki', format: 'der' })
    const certPubDer = x509.publicKey.export({ type: 'spki', format: 'der' })
    if (!pubDer.equals(certPubDer)) errors.push('服务器私钥与证书不匹配')

    if (!x509.verify(caX509.publicKey)) errors.push('服务器证书并非由该私有 CA 签发')
    if (!x509.checkPrivateKey || true) {
      runOpenSsl(['verify', '-CAfile', p.caCert, p.certPem])
    }

    const validFrom = new Date(x509.validFrom).getTime()
    const validTo = new Date(x509.validTo).getTime()
    if (validFrom > Date.now() + 5 * 60 * 1000) errors.push('证书生效时间异常')
    if (!(validTo > Date.now() + 24 * 3600 * 1000)) errors.push('证书已过期或将在 24 小时内过期')

    for (const ip of normalizeIps(expectedIps)) {
      let matched = false
      try { matched = Boolean(x509.checkIP(ip)) } catch (e) { matched = false }
      if (!matched) errors.push('证书 SAN 不包含 IP: ' + ip)
    }

    result.fingerprintSha256 = x509.fingerprint256.replace(/:/g, '').toLowerCase()
    result.caFingerprintSha256 = sha256OfFile(p.publicCa)
    result.validTo = x509.validTo
    result.sans = x509.subjectAltName || ''
  } catch (e) {
    errors.push('证书校验异常: ' + e.message)
  }

  result.ok = errors.length === 0
  return result
}

function tlsOptions() {
  const p = caPaths()
  return {
    key: fs.readFileSync(p.certKey),
    cert: fs.readFileSync(p.certPem),
    minVersion: 'TLSv1.2',
    requestCert: false,
    rejectUnauthorized: false
  }
}

module.exports = {
  pkiDir,
  caPrivateDir,
  caPaths,
  ensureCa,
  issueServerCert,
  verifyServerCert,
  tlsOptions,
  sha256OfFile
}
