const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFileSync } = require('child_process')

// 隔离临时环境：独立 DATA / SECRETS / PKI / CA 目录，不触碰工作区真实配置与数据库
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-sec-test-'))
const DATA_DIR = path.join(TMP, 'data')
const SEC_DIR = path.join(TMP, 'etc')
const PKI_DIR = path.join(SEC_DIR, 'tls')
const CA_DIR = path.join(SEC_DIR, 'ca-private')

process.env.SERVERWATCH_DATA_DIR = DATA_DIR
process.env.SERVERWATCH_SECRETS_DIR = SEC_DIR
process.env.SERVERWATCH_MASTER_KEY_FILE = path.join(SEC_DIR, 'master.key')
process.env.SERVERWATCH_PKI_DIR = PKI_DIR
process.env.SERVERWATCH_CA_PRIVATE_DIR = CA_DIR
process.env.NODE_ENV = 'test'

fs.mkdirSync(DATA_DIR, { recursive: true })

const vault = require('../utils/vault')
const pki = require('../utils/pki')
const sqlite = require('../utils/db/sqlite')
const nodeModel = require('../models/node')
const taskService = require('../models/task')
const commandGuard = require('../utils/command_guard')
const mcp = require('../controllers/mcp')
const terminal = require('../utils/terminal')
const auth = require('../middleware/koa-auth')

const SERVER_IP = '127.0.0.1'

test('密码 scrypt 哈希与常数时间校验', async () => {
  const pass = 'S3cur3!Passw0rd-Test'
  const h = await vault.hashPassword(pass)
  assert.ok(h.startsWith('scrypt$v1$'))
  assert.equal(await vault.verifyPassword(pass, h), true)
  assert.equal(await vault.verifyPassword('wrong-password-123', h), false)
  await assert.rejects(() => vault.hashPassword('short'), /12/)
})

test('本地私有 CA 与 IP SAN 证书签发与严格校验', () => {
  const info = pki.issueServerCert({ ips: ['127.0.0.1', '10.10.10.10'] })
  assert.equal(info.ok, true, info.errors.join('; '))
  const check1 = pki.verifyServerCert({ expectedIps: ['10.10.10.10', '127.0.0.1'] })
  assert.equal(check1.ok, true, check1.errors.join('; '))
  // 未列入 SAN 的 IP 必须校验失败
  const checkBad = pki.verifyServerCert({ expectedIps: ['172.16.0.99'] })
  assert.equal(checkBad.ok, false)
  assert.ok(checkBad.errors.some((e) => e.includes('172.16.0.99')))
  // 未授信 CA 的客户端必须拒绝连接（用 Node https 实测自签无效 CA 被拒）
  assert.ok(fs.existsSync(path.join(CA_DIR, 'ca.key')))
})

test('HTTPS 服务端强制 TLS 且拒绝 HTTP 连接，客户端严格 CA+IP 校验', async () => {
  const https = require('https')
  const http = require('http')
  const pkiOpts = pki.tlsOptions()
  const srv = https.createServer(pkiOpts, (req, res) => { res.end('ok') })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const caPem = fs.readFileSync(pki.caPaths().publicCa)

  try {
    // 正确 CA 验证通过
    await new Promise((resolve, reject) => {
      https.get({ hostname: '127.0.0.1', port, path: '/', ca: caPem, minVersion: 'TLSv1.2', rejectUnauthorized: true }, (res) => {
        res.resume(); resolve()
      }).on('error', reject)
    })
    // 不带 CA 的客户端必须报错（自签名不受信）
    await assert.rejects(new Promise((resolve, reject) => {
      https.get({ hostname: '127.0.0.1', port, path: '/', rejectUnauthorized: true }, (res) => {
        res.resume(); resolve()
      }).on('error', reject)
    }), /self signed|unable to verify|self-signed/i)
    // 明文 HTTP 请求打到 HTTPS 端口必须失败
    await assert.rejects(new Promise((resolve, reject) => {
      const r = http.get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, (res) => { res.resume(); resolve() })
      r.on('error', reject)
      r.on('timeout', () => { r.destroy(new Error('timeout')); })
    }))
  } finally {
    srv.close()
  }
})

vault.loadMasterKey({ create: true })

test('SSH 凭据落盘加密、模型更新不重复加密、连接侧正确解密', async () => {
  // 用内存 sqlite 初始化数据库结构（空库首次启动）
  await sqlite.init()
  const nid = 'test-node-' + crypto.randomBytes(4).toString('hex')
  await nodeModel.createNode({
    id: nid, label: 'synthetic', ip: '10.1.2.3',
    ssh_user: 'root', ssh_port: 22,
    ssh_password: 'PlainSshPass#9988',
    ssh_key: '-----BEGIN OPENSSH PRIVATE KEY-----\nfakesynthetic\n-----END OPENSSH PRIVATE KEY-----\n'
  })
  const row = sqlite.queryOne('SELECT ssh_password, ssh_key FROM nodes WHERE id = ?', [nid])
  assert.ok(vault.isEncrypted(row.ssh_password), '密码必须以 enc:v1: 加密存储')
  assert.ok(vault.isEncrypted(row.ssh_key), '私钥必须以 enc:v1: 加密存储')
  assert.ok(!row.ssh_password.includes('PlainSshPass'))
  sqlite.flushSync()
  assert.ok(!fs.readFileSync(path.join(DATA_DIR, 'serverwatch.db')).toString('latin1').includes('PlainSshPass'), '磁盘数据库文件中不得出现明文密码')

  // 再次更新其他字段不应破坏密文
  await nodeModel.updateNodeById(nid, { label: 'renamed' })
  const row2 = sqlite.queryOne('SELECT ssh_password FROM nodes WHERE id = ?', [nid])
  assert.equal(vault.decryptSecret(row2.ssh_password, 'node:' + nid + ':ssh_password'), 'PlainSshPass#9988')

  // 列表对外返回时脱敏
  const listCtx = { authData: { account: 'admin', exp: Math.floor(Date.now() / 1000) + 60 }, body: null }
  const controller = require('../controllers/node')
  await controller.list(listCtx)
  assert.ok(Array.isArray(listCtx.body.data))
  for (const n of listCtx.body.data) {
    assert.equal('ssh_password' in n, false)
    assert.equal('ssh_key' in n, false)
  }
})

test('12 小时 JWT 会话、改密与密钥轮换立即撤销旧会话，URL 参数密钥无效', async () => {
  const jwt = require('jsonwebtoken')
  config_init_for_auth()
  const token = auth.create({ account: 'admin' })
  const decoded = jwt.decode(token)
  assert.equal(decoded.exp - decoded.iat, 12 * 3600, '会话必须为 12 小时绝对有效期')

  let passed = false
  auth.check({ get: (k) => (k === 'authorization' ? 'Bearer ' + token : ''), request: { header: { authorization: 'Bearer ' + token } }, status: 0 }, () => { passed = true })
  assert.equal(passed, true)

  // 通过 query.key 传 token 不被接受
  let queryOk = false
  const qctx = { get: () => '', request: { header: {} }, query: { key: token }, status: 0, set() {} }
  auth.check(qctx, () => { queryOk = true })
  assert.equal(queryOk, false)
  assert.equal(qctx.status, 401)

  // 密钥轮换后旧 token 立即无效
  const oldCfg = require('../config').data()
  await require('../config').patch({ jwt_secret: crypto.randomBytes(32).toString('hex'), security_epoch: (oldCfg.security_epoch || 1) + 1 })
  const after = { get: (k) => (k === 'authorization' ? 'Bearer ' + token : ''), request: { header: { authorization: 'Bearer ' + token } }, status: 0, set() {} }
  auth.check(after, () => { throw new Error('旧 JWT 不应通过') })
  assert.equal(after.status, 401)
})

function config_init_for_auth() {
  const cfgPath = path.join(DATA_DIR, 'config.json')
  if (!fs.existsSync(cfgPath)) {
    const cfgMod = require('../config')
    const fakeApp = { callback: () => (ctx) => { ctx.body = 'ok' } }
    cfgMod.init(fakeApp)
    // 注意：init 已写入初始 scrypt 哈希，但 launcher 延迟到 start()，不开启端口
  }
}

test('设置接口不返回任何密码、哈希或密钥', async () => {
  config_init_for_auth()
  const accountCtl = require('../controllers/account')
  const ctx = { authData: { account: 'admin' }, set() {}, body: null }
  await accountCtl.setting(ctx)
  const serialized = JSON.stringify(ctx.body)
  for (const key of ["password_hash", "jwt_secret", "mcp_key", "discover_key", "smtp_pass", "tg_token", "password"]) {
    assert.ok(!serialized.includes('"' + key + '":'), '响应中不应包含敏感键名: ' + key)
  }
  assert.equal(ctx.body.data.password_configured, true)
})

test('Agent 任务队列默认开放下发，高危命令未经确认纵深拦截，策略开关可切只读', async () => {
  // 1. 普通命令正常入队与领取
  const tid = await taskService.createTask({ batchId: 'b1', nodeId: 'node-agent-1', type: 'exec', payload: { command: 'echo hello' } })
  assert.ok(tid > 0, '默认策略下 Agent 普通命令必须能入队')
  const t = await taskService.takePendingTask('node-agent-1')
  assert.ok(t && t.id === tid, '必须能领取到刚入队的任务')

  // 2. 未标记守卫确认的 rm -rf 必须在模型层被拒绝入队（纵深防御）
  await assert.rejects(
    taskService.createTask({ batchId: 'b1', nodeId: 'node-agent-1', type: 'exec', payload: { command: 'rm -rf /' } }),
    /高危拦截/
  )

  // 3. 标记 guard_verified（即控制器已通过 command_guard 二次确认）的命令可入队
  const tid2 = await taskService.createTask({ batchId: 'b1', nodeId: 'node-agent-1', type: 'exec', payload: { command: 'rm -rf /tmp/confirmed-target', guard_verified: true } })
  assert.ok(tid2 > 0)
  await taskService.completeTask(tid2, 'cancelled', '', 'test cleanup')

  // 4. 显式设置 security_policy.agent_readonly = true 时恢复只读
  await require('../config').patch({ security_policy: { agent_readonly: true } })
  const tid0 = await taskService.createTask({ batchId: 'b1', nodeId: 'node-agent-1', type: 'exec', payload: { command: 'echo readonly-test' } })
  assert.equal(tid0, 0)
  assert.equal(await taskService.takePendingTask('node-agent-1'), null)
  await require('../config').patch({ security_policy: { agent_readonly: false } })
})

test('MCP 只开放只读白名单，写操作工具被拒绝', async () => {
  const mcpKey = require('../config').data().mcp_key
  const call = async (body) => {
    const ctx = {
      get: (k) => (k.toLowerCase() === 'authorization' ? 'Bearer ' + mcpKey : ''),
      query: {},
      request: { body },
      set() {},
      status: 200,
      body: null
    }
    await mcp.handler(ctx)
    return ctx.body
  }
  const list = await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const names = list.result.tools.map((t) => t.name)
  assert.deepEqual(names.sort(), ['get_node', 'get_report', 'list_inspection_reports', 'list_nodes', 'list_vulnerability_reports'].sort())
  for (const forbidden of ['exec_command', 'batch_exec', 'run_inspection', 'run_vulnerability_scan']) {
    const res = await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: forbidden, arguments: { command: 'id' } } })
    assert.ok(!res.result || res.result.isError === true || res.error, '禁用工具必须被拒绝: ' + forbidden)
  }
})

test('高危确认令牌绑定命令、范围与操作者，一次性消费', () => {
  const tok = commandGuard.issueChallenge({
    account: 'admin', scopeHash: 'scope-A', action: 'exec', contentHash: commandGuard.hashText('rm -rf /tmp/a')
  }).token
  // 范围不同拒绝且消费
  assert.equal(commandGuard.consumeChallenge(tok, { account: 'admin', scopeHash: 'scope-B', action: 'exec', contentHash: commandGuard.hashText('rm -rf /tmp/a') }), false)
  // 再次使用相同范围也已被消费
  assert.equal(commandGuard.consumeChallenge(tok, { account: 'admin', scopeHash: 'scope-A', action: 'exec', contentHash: commandGuard.hashText('rm -rf /tmp/a') }), false)

  const tok2 = commandGuard.issueChallenge({ account: 'admin', scopeHash: 'scope-A', action: 'exec', contentHash: commandGuard.hashText('shutdown now') }).token
  assert.equal(commandGuard.consumeChallenge(tok2, { account: 'admin', scopeHash: 'scope-A', action: 'exec', contentHash: commandGuard.hashText('reboot now') }), false, '换命令不得复用令牌')
})
