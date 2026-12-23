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

test('端到端隔离 HTTPS 服务：严格 CA 验证、12h 会话、Agent 任务下发与高危拦截、PTY 关闭、历史任务隔离', async () => {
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

    // 3. 明文 HTTP 请求打到 51221 端口绝不返回任何管理数据（仅分流器回 404/410）
    const plainHttp = await new Promise((resolve, reject) => {
      const r = http.get({ host: '127.0.0.1', port, path: '/api/info', timeout: 3000 }, (res) => {
        const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString('utf8') }))
      })
      r.on('error', reject)
      r.on('timeout', () => r.destroy(new Error('plain http timeout')))
    })
    assert.ok(plainHttp.status === 404 || plainHttp.status === 410, '明文 HTTP 不得返回管理数据: ' + JSON.stringify(plainHttp))
    assert.ok(!plainHttp.body.includes('version'), '明文 HTTP 响应不得包含公开信息内容')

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
      installed: true, online: true, time_response: Date.now(), ssh_password: 'EncTestPass!123',
      snapshot: { agent_version: 4 }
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
    assert.equal(hb.text.trim(), 'success', '队列为空时心跳返回 success')

    // 6b. 全流程 Agent 下发闭环：异步发起批量下发 → 模拟探针心跳领取脚本 → 回传结果 → 批量接口返回 success
    const batchPromise = req({
      method: 'POST', path: '/api/batch/exec',
      body: JSON.stringify({ ids: ['e2e-node-token'], command: 'echo agent_channel_ok', transport: 'agent', timeout: 30 }),
      headers: { 'Content-Type': 'application/json', Authorization: jwt }
    })
    let hb2 = null
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 200))
      const h = await req({
        method: 'POST', path: '/client/update',
        body: 'token=e2e-node-token&data=MTAw&ver=4',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      })
      if (h.text.startsWith('#SERVERWATCH-TASK')) { hb2 = h; break }
    }
    assert.ok(hb2, '有任务时心跳应返回任务脚本')
    assert.ok(hb2.text.includes('--cacert'), '任务脚本必须使用 --cacert 校验专用 CA')
    assert.ok(!hb2.text.includes('-k ') && !hb2.text.includes('--no-check-certificate'), '任务脚本禁止使用跳过证书校验参数')

    // 解析脚本中的 task_id 并模拟执行成功回传
    const mId = hb2.text.match(/__SW_TASK_ID=([0-9]+)/); const taskId = mId ? parseInt(mId[1], 10) : 0; assert.ok(taskId > 0)
    const outB64 = Buffer.from('agent_channel_ok').toString('base64')
    const resPost = await req({
      method: 'POST', path: '/client/task/e2e-node-token/result',
      body: 'task_id=' + taskId + '&status=success&rc=0&output_b64=' + encodeURIComponent(outB64),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    })
    assert.equal(resPost.status, 200, resPost.text)
    const bExec = await batchPromise
    assert.equal(bExec.status, 200, bExec.text)
    const bJ = JSON.parse(bExec.text)
    assert.equal(bJ.data.results[0].transport, 'agent')
    assert.equal(bJ.data.results[0].status, 'success', JSON.stringify(bJ.data.results[0]))
    assert.ok(bJ.data.results[0].output.includes('agent_channel_ok'))

    // 6c. 高危命令未经二次确认直接拒绝（409）
    const h1 = await req({
      method: 'POST', path: '/api/batch/exec',
      body: JSON.stringify({ ids: ['e2e-node-token'], command: 'rm -rf /tmp/highrisk_demo', transport: 'agent', timeout: 5 }),
      headers: { 'Content-Type': 'application/json', Authorization: jwt }
    })
    assert.equal(h1.status, 409, 'Agent 通道高危命令必须触发 409 二次确认')

    // 队列已空时心跳恢复 success
    const hb3 = await req({
      method: 'POST', path: '/client/update',
      body: 'token=e2e-node-token&data=MTAw&ver=4',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    })
    assert.equal(hb3.text.trim(), 'success')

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
    // 10. 迁移窗口与首字节分流：窗口关闭时明文 HTTP 打 /api/info 只返回受控文本（不泄露管理数据），窗口开启时旧探针可收到迁移脚本
    const authH = { 'Content-Type': 'application/json', Authorization: jwt }
    await req({ method: 'POST', path: '/api/agent-migrate/window/close', body: '{}', headers: authH })
    const httpClosed = await new Promise((resolve, reject) => {
      const r = http.get({ host: '127.0.0.1', port, path: '/api/info', timeout: 3000 }, (res) => {
        const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString('utf8') }))
      })
      r.on('error', reject)
    })
    assert.ok(httpClosed.status === 404 || httpClosed.status === 410, '窗口关闭时明文 HTTP 请求不应返回管理数据: ' + JSON.stringify(httpClosed))

    const openR = await req({ method: 'POST', path: '/api/agent-migrate/window/open', body: JSON.stringify({ minutes: 5, agent_user: 'monitor', sudo: true }), headers: authH })
    assert.equal(openR.status, 200, openR.text)
    // 先通过正常 HTTPS 下发一个 Agent 任务，再验证旧探针走 HTTP 打 51221 时优先收到迁移脚本
    const migQueue = await req({
      method: 'POST', path: '/api/agent-migrate/pull-queue',
      body: JSON.stringify({ ids: ['e2e-node-token'], endpoint: config.data().public_url }),
      headers: { 'Content-Type': 'application/json', Authorization: jwt }
    })
    assert.equal(migQueue.status, 200, migQueue.text)

    const legacyResp = await new Promise((resolve, reject) => {
      const payload = 'token=e2e-node-token&data=MTAw&ver=3'
      const r = http.request({ host: '127.0.0.1', port, path: '/client/update', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(payload) }, timeout: 4000 }, (res) => {
        const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString('utf8') }))
      })
      r.on('error', reject)
      r.write(payload); r.end()
    })
    assert.equal(legacyResp.status, 200, JSON.stringify(legacyResp))
    assert.ok(legacyResp.body.startsWith('#SERVERWATCH-TASK'), '旧探针通过原 HTTP 端口回连应收到迁移脚本: ' + legacyResp.body.slice(0, 100))
    assert.ok(legacyResp.body.includes('sha256sum') && legacyResp.body.includes('MIGRATE_ABORT'), '迁移脚本必须含 SHA256 自校验与失败中止')
    assert.ok(!legacyResp.body.includes(' -k ') && !legacyResp.body.includes('--no-check-certificate'), '迁移脚本禁止跳过证书验证')

    // 明文 HTTP 请求管理 API 在窗口开启时同样不返回任何数据
    const httpApi = await new Promise((resolve, reject) => {
      const r = http.get({ host: '127.0.0.1', port, path: '/api/nodes', timeout: 3000 }, (res) => {
        const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString('utf8') }))
      })
      r.on('error', reject)
    })
    assert.ok(httpApi.status === 410 || httpApi.status === 404)
    await req({ method: 'POST', path: '/api/agent-migrate/window/close', body: '{}', headers: authH })

  } finally {
    require('../config').close()
  }
})
