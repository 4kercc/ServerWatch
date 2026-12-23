const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const readline = require('readline')
const { execSync } = require('child_process')
const vault = require('./vault')
const pki = require('./pki')

// 本机 root 离线管理工具：不联网、不读取浏览器会话、不向控制台打印明文凭据
function dataDir() {
  return path.resolve(process.env.SERVERWATCH_DATA_DIR || '/var/lib/serverwatch')
}

function secretsDir() {
  return path.resolve(process.env.SERVERWATCH_SECRETS_DIR || '/etc/serverwatch')
}

function atomicWriteJson(target, obj) {
  vault.writePrivateFile(target, JSON.stringify(obj, null, 2))
}

function readStdinPassword() {
  return new Promise((resolve, reject) => {
    // 支持管道输入（安全自动化）和交互式隐藏输入
    if (!process.stdin.isTTY) {
      let buf = ''
      process.stdin.setEncoding('utf8')
      process.stdin.on('data', (c) => { buf += c })
      process.stdin.on('end', () => resolve(buf.replace(/\r?\n$/, '')))
      process.stdin.on('error', reject)
      return
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr })
    process.stderr.write('请输入新的管理员密码（至少12位，输入不回显）: ')
    // 关闭回显
    const stdin = process.stdin
    if (stdin.setRawMode) {
      stdin.setRawMode(true)
      let pass = ''
      const onData = (ch) => {
        const s = ch.toString('utf8')
        if (s === '\r' || s === '\n') {
          stdin.setRawMode(false)
          stdin.removeListener('data', onData)
          rl.close()
          process.stderr.write('\n')
          resolve(pass)
        } else if (s === '\u0003') {
          process.exit(130)
        } else if (s === '\u007f' || s === '\b') {
          pass = pass.slice(0, -1)
        } else {
          pass += s
        }
      }
      stdin.on('data', onData)
      return
    }
    rl.question('', (ans) => { rl.close(); resolve(ans) })
  })
}

// 从旧数据目录迁移 config.json / serverwatch.db / 报告 / 包库 到新 DATA_DIR
function migrateData(oldDir) {
  const src = path.resolve(oldDir)
  const dst = dataDir()
  if (!fs.existsSync(src) || src === dst) throw new Error('旧目录不存在或与目标目录相同')

  fs.mkdirSync(dst, { recursive: true, mode: 0o700 })
  // 必须服务停止后执行，防止内存 SQLite 未落盘或覆盖冲突
  const marker = path.join(src, 'serverwatch.pid')
  if (fs.existsSync(marker)) {
    const oldPid = parseInt(fs.readFileSync(marker, 'utf8'), 10)
    if (oldPid && oldPid !== process.pid) {
      try { process.kill(oldPid, 0); throw new Error(`检测到旧进程仍在运行 (PID ${oldPid})，请先停止服务再迁移`) } catch (e) {
        if (e.message.includes('请先停止')) throw e
      }
    }
  }

  const copied = []
  for (const name of ['config.json', 'serverwatch.db']) {
    const from = path.join(src, name)
    if (fs.existsSync(from)) {
      const to = path.join(dst, name)
      if (fs.existsSync(to)) {
        fs.copyFileSync(to, path.join(dst, name + '.pre-migrate.bak'))
      }
      // 二进制原子拷贝 + fsync
      const tmp = to + '.migrating'
      fs.copyFileSync(from, tmp)
      const fd = fs.openSync(tmp, 'r+')
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.renameSync(tmp, to)
      fs.chmodSync(to, 0o600)
      copied.push(name)
    }
  }

  for (const sub of ['reports', 'vuln_reports', 'packages']) {
    const from = path.join(src, sub)
    if (fs.existsSync(from) && fs.statSync(from).isDirectory()) {
      fs.cpSync(from, path.join(dst, sub), { recursive: true })
      copied.push(sub + '/')
    }
  }

  // 旧配置可能有明文密码或弱 JWT，迁移时转换；旧备份目录保护
  const cfgPath = path.join(dst, 'config.json')
  if (fs.existsSync(cfgPath)) {
    const c = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    if (c.password) {
      c.password_hash = ['scrypt', 'v1', '32768', '8', '1', crypto.randomBytes(16).toString('base64')]
      const salt = crypto.randomBytes(16)
      const derived = crypto.scryptSync(String(c.password), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 })
      c.password_hash = ['scrypt', 'v1', '32768', '8', '1', salt.toString('base64'), derived.toString('base64')].join('$')
      delete c.password
    }
    c.jwt_secret = crypto.randomBytes(32).toString('hex')
    c.security_epoch = (parseInt(c.security_epoch, 10) || 0) + 1
    c.mcp_key = crypto.randomBytes(32).toString('hex')
    c.discover_key = crypto.randomBytes(16).toString('hex')
    c.guest_mode = false
    c.ssl = true
    if (!c.public_url || !String(c.public_url).startsWith('https://')) c.public_url = ''
    c.security_policy = { agent_readonly: false, allow_agent_pty: false, mcp_readonly: true, terminal_allow_ssh: true, force_https: true }
    atomicWriteJson(cfgPath, c)
  }
  fs.chmodSync(dst, 0o700)
  return { copied, from: src, to: dst }
}

async function runLocalCommand(cmd, args) {
  if (cmd === 'setup-tls') {
    vault.loadMasterKey({ create: true })
    const ips = args.filter((a) => !a.startsWith('--'))
    const info = pki.issueServerCert({ ips })
    console.log('证书签发并校验通过。')
    console.log('证书路径:', info.certPath)
    console.log('CA 公证书路径:', info.caPath)
    console.log('证书有效期至:', info.validTo)
    console.log('SAN 列表:', info.sans)
    console.log('CA 文件 SHA256:', info.caFingerprintSha256)
    console.log('服务器证书指纹 SHA256:', info.fingerprintSha256)
    return 0
  }

  if (cmd === 'setup-ca-bundle') {
    const outDir = path.resolve(args[0] || path.join(secretsDir(), 'agent-bundle'))
    const p = pki.caPaths()
    if (!fs.existsSync(p.publicCa)) throw new Error('CA 尚未签发，请先执行 setup-tls <IP>')
    fs.mkdirSync(outDir, { recursive: true, mode: 0o755 })
    const caDst = path.join(outDir, 'serverwatch-ca.pem')
    fs.copyFileSync(p.publicCa, caDst)
    fs.chmodSync(caDst, 0o644)
    const fp = pki.sha256OfFile(caDst)
    fs.writeFileSync(path.join(outDir, 'ca-fingerprint.txt'), `CA_FILE=serverwatch-ca.pem\nCA_PEM_SHA256=${fp}\n`, { mode: 0o644 })
    console.log('CA 信任包已导出到:', outDir)
    console.log('CA_PEM_SHA256=' + fp)
    console.log('请通过独立可信渠道（如内网配置管理/堡垒机）核对该指纹。')
    return 0
  }

  if (cmd === 'reset-admin-password') {
    const pass = await readStdinPassword()
    const cfgFile = path.join(dataDir(), 'config.json')
    const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
    const hash = await vault.hashPassword(pass)
    c.password_hash = hash
    delete c.password
    c.password_must_change = false
    c.jwt_secret = crypto.randomBytes(32).toString('hex')
    c.security_epoch = (parseInt(c.security_epoch, 10) || 0) + 1
    atomicWriteJson(cfgFile, c)
    // 修正属主，保证非 root 服务账号可读
    const uidName = process.env.SERVERWATCH_SERVICE_USER || 'serverwatch'
    try { execSync(`chown ${uidName}:${uidName} "${cfgFile}"`, { stdio: 'ignore' }) } catch (e) {}
    console.log('管理员密码已安全散列存储，旧会话已全部撤销。')
    return 0
  }

  if (cmd === 'print-mcp-key') {
    const c = JSON.parse(fs.readFileSync(path.join(dataDir(), 'config.json'), 'utf8'))
    process.stdout.write(String(c.mcp_key || '') + String.fromCharCode(10))
    return 0
  }

  if (cmd === 'rotate-secrets') {
    const cfgFile = path.join(dataDir(), 'config.json')
    const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
    c.jwt_secret = crypto.randomBytes(32).toString('hex')
    c.security_epoch = (parseInt(c.security_epoch, 10) || 0) + 1
    c.mcp_key = crypto.randomBytes(32).toString('hex')
    c.discover_key = crypto.randomBytes(16).toString('hex')
    atomicWriteJson(cfgFile, c)
    const uidName = process.env.SERVERWATCH_SERVICE_USER || 'serverwatch'
    try { execSync(`chown ${uidName}:${uidName} "${cfgFile}"`, { stdio: 'ignore' }) } catch (e) {}
    console.log('JWT / MCP / 自动发现密钥已全部轮换，旧令牌已失效（未打印明文）。')
    return 0
  }

  if (cmd === 'set-public-url') {
    const url = String(args[0] || '').trim().replace(/\/+$/, '')
    if (!url.startsWith('https://')) throw new Error('public_url 必须是 https:// 地址')
    const cfgFile = path.join(dataDir(), 'config.json')
    const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
    c.public_url = url
    atomicWriteJson(cfgFile, c)
    const uidName = process.env.SERVERWATCH_SERVICE_USER || 'serverwatch'
    try { execSync(`chown ${uidName}:${uidName} "${cfgFile}"`, { stdio: 'ignore' }) } catch (e) {}
    console.log('public_url 已更新为:', url)
    return 0
  }

  if (cmd === 'migrate-data') {
    const oldDir = args[0]
    const pubUrl = args.includes('--public-url') ? args[args.indexOf('--public-url') + 1] : ''
    const res = migrateData(oldDir)
    if (pubUrl) {
      if (!/^https:\/\//.test(pubUrl)) throw new Error('--public-url 必须是 https://')
      const cfgFile = path.join(res.to, 'config.json')
      const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
      c.public_url = pubUrl.replace(/\/+$/, '')
      atomicWriteJson(cfgFile, c)
    }
    const uidName = process.env.SERVERWATCH_SERVICE_USER || 'serverwatch'
    try { execSync(`chown -R ${uidName}:${uidName} "${res.to}"`, { stdio: 'ignore' }) } catch (e) {}
    console.log('数据迁移完成:', res.copied.join(', '), '->', res.to)
    return 0
  }

  return null
}

module.exports = { runLocalCommand, migrateData }
