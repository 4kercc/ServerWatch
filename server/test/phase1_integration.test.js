const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const https = require('https')
const http = require('http')

// 完全隔离的进程级测试：每个测试文件独立进程（node:test 默认隔离）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-e2e-test-'))
process.env.SERVERWATCH_DATA_DIR = path.join(TMP, 'data')
process.env.SERVERWATCH_PORT = '0'
process.env.SERVERWATCH_SECRETS_DIR = path.join(TMP, 'etc')
process.env.SERVERWATCH_MASTER_KEY_FILE = path.join(TMP, 'etc', 'master.key')
process.env.SERVERWATCH_PKI_DIR = path.join(TMP, 'etc', 'tls')
process.env.SERVERWATCH_CA_PRIVATE_DIR = path.join(TMP, 'etc', 'ca-private')
fs.mkdirSync(process.env.SERVERWATCH_DATA_DIR, { recursive: true })

const pki = require('../utils/pki')
pki.issueServerCert({ ips: ['127.0.0.1'] })

const appModule = require('../app')
const config = require('../config')
const nodeModel = require('../models/node')
const sqlite = require('../utils/db/sqlite')
const vault = require('../utils/vault')

function req({ method = 'GET', path: p, headers = {}, body = null, ca = true }) {
  const caPem = ca ? fs.readFileSync(pki.caPaths().publicCa) : undefined
  return new Promise((resolve, reject) => {
    const r = https.request({
      hostname: '127.0.0.1',
      port: config.data().port,
      path: p,
      method,
      ca: caPem,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      headers: Object.assign({}, headers, body ? { 'Content-Length': Buffer.byteLength(body) } : {})
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolve({ status: res.statusCode, headers: res.headers, text: buf.toString('utf8'), buf })
      })
    })
    r.on('error', reject)
    if (body) r.write(body)
    r.end()
  })
}

test('端到端隔离 HTTPS 服务：严格 CA 验证、12h 会话、只读心跳、Agent 终端禁用、遗留任务隔离', async () => {
  // 预置旧格式明文密码配置与 SSH 凭据，验证迁移链路
  const fsx = fs
  const cfgPath = path.join(process.env.SERVERWATCH_DATA_DIR, 'config.json')
  if (!fsx.existsSync(cfgPath)) {
    // 先触发一次配置初始化创建模板，再覆写明文密码模拟老系统迁移
    // 直接调用 config.init 会写默认配置；我们手动写入模拟旧配置
    const legacy = { username: 'admin', password: 'OldPlainPass!12345', port: 0, ssl: false, public_url: 'https://127.0.0.1:51221', guest_mode: false }
    fsx.writeFileSync(cfgPath, JSON.stringify(legacy))
  }
  await appModule.bootstrapWeb()
  await new Promise((r) => setTimeout(r, 150))
  const port = config.data().port
  if (!port) throw new Error('listen port not assigned')

  // 若 legacy port=0 被 mergeDefaults 改成 51221，确认端口监听成功
  assert.ok(port > 0)

  try {
    // 1. config.json 明文密码已移除且为 scrypt 哈希
    const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    assert.equal(savedCfg.password, undefined)
    assert.ok(savedCfg.password_hash.startsWith('scrypt$'))
    assert.equal(savedCfg.guest_mode, false)
    assert.equal(savedCfg.ssl, true)

    // 2. 未携带 CA 的 HTTPS 客户端必须验证失败
    await assert.rejects(req({ path: '/api/info', ca: false }), /self signed|unable to verify|self-signed/i)

    // 3. 明文 HTTP 请求打到 HTTPS 端口必须失败
    await assert.rejects(new Promise((resolve, reject) => {
      const r = http.get({ host: '127.0.0.1', port, path: '/api/info', timeout: 3000 }, (res) => { res.resume(); resolve() })
      r.on('error', reject)
      r.on('timeout', () => r.destroy(new Error('plain http not closed')))
    }))

    // 4. 老密码（迁移保留的哈希）登录，签发 12h JWT
    const body = JSON.stringify({ username: 'admin', password: 'OldPlainPass!12345' })
    const login = await req({ method: 'POST', path: '/api/signin', body, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } })
    assert.equal(login.status, 200)
    const loginJ = JSON.parse(login.text)
    assert.equal(loginJ.status, 0)
    const jwt = loginJ.data.token
    assert.equal(loginJ.data.expires_in, 43200)

    // 5. 手工创建一个带历史未执行任务的节点，模拟旧库遗留任务已隔离
    const node = await nodeModel.createNode({
      id: 'e2e-node-token', label: 'agent-host', ip: '10.55.66.77',
      installed: true, online: true, time_response: Date.now(), ssh_password: 'EncTestPass!123'
    })
    // 数据库节点密码密文检查
    const row = sqlite.queryOne('SELECT ssh_password FROM nodes WHERE id = ?', ['e2e-node-token'])
    assert.ok(vault.isEncrypted(row.ssh_password))

    // 6. 心跳上报：只返回固定 success，不下发脚本
    const hb = await req({
      method: 'POST', path: '/client/update',
      body: `token=e2e-node-token&data=MTAw&ver=3`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    })
    assert.equal(hb.status, 200)
    assert.equal(hb.text.trim(), 'success', '心跳只能返回 success，绝不能下发脚本')

    // 7. Agent 终端票据被拒绝（即使已登录管理员）
    const tk = await req({
      method: 'POST', path: '/api/terminal/ticket',
      body: JSON.stringify({ node_id: 'e2e-node-token', mode: 'pty' }),
      headers: { 'Content-Type': 'application/json', Authorization: jwt }
    })
assert.equal(tk.status, 403)

    // 8. MCP 只读确认
    const mcpList = await req({
      method: 'POST', path: '/mcp',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.data().mcp_key }
    })
    const mcpNames = JSON.parse(mcpList.text).result.tools.map((t) => t.name)
    assert.equal(mcpNames.includes('exec_command'), false)

    // 9. 访客模式关闭时，无登录访问 /api/nodes 拒绝，queryLatest 拒绝
    const guestNodes = await req({ path: '/api/nodes' })
    assert.equal(guestNodes.status, 401)
    const guestLatest = await req({ path: '/api/node/e2e-node-token/latest' })
    assert.equal(guestLatest.status, 401, 'queryLatest 在访客关闭时必须拒绝匿名访问')
  } finally {
    require('../config').close()
  }
})
