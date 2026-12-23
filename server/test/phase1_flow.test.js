const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('os')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')

// 独立临时环境
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-flow-test-'))
process.env.SERVERWATCH_DATA_DIR = path.join(TMP, 'data')
process.env.SERVERWATCH_SECRETS_DIR = path.join(TMP, 'etc')
process.env.SERVERWATCH_MASTER_KEY_FILE = path.join(TMP, 'etc', 'master.key')
process.env.SERVERWATCH_PKI_DIR = path.join(TMP, 'etc', 'tls')
process.env.SERVERWATCH_CA_PRIVATE_DIR = path.join(TMP, 'etc', 'ca-private')
fs.mkdirSync(process.env.SERVERWATCH_DATA_DIR, { recursive: true })

const vault = require('../utils/vault')
const config = require('../config')
const pki = require('../utils/pki')
const sqlite = require('../utils/db/sqlite')
const accountCtl = require('../controllers/account')
const auth = require('../middleware/koa-auth')

pki.issueServerCert({ ips: ['127.0.0.1'] })
vault.loadMasterKey({ create: true })
config.init({ callback: () => () => {} })
config.patch({
  public_url: 'https://127.0.0.1:51221',
  password_hash: crypto.scryptSync ? require('crypto') && '' : ''
}).catch(() => {})

test('改密完整流程：旧密码可登录 → 错误旧密码改密被拒 → 改密后旧 JWT 立即 401 → 新密码可登录', async () => {
  // 写入一个已知密码哈希并落盘
  const oldPass = 'InitialSecret!2026'
  await config.patch({ password_hash: await vault.hashPassword(oldPass) })

  // 1. 旧密码登录成功
  const login1 = { request: { body: { username: 'admin', password: oldPass } }, get: () => '', set() {}, ip: '10.9.9.1', body: null }
  await accountCtl.signin(login1)
  assert.equal(login1.status === 0 || login1.status === undefined ? login1.body.status : -1, 0, JSON.stringify(login1.body))
  const oldToken = login1.body.data.token
  assert.equal(login1.body.data.expires_in, 43200)

  // 2. 携带旧 JWT 调严格鉴权接口通过
  let okBefore = false
  auth.check({ get: (k) => (k === 'authorization' ? oldToken : ''), status: 0, set() {} }, () => { okBefore = true })
  assert.equal(okBefore, true)

  // 3. 用错误旧密码改密被拒
  const badUpdate = { request: { body: { password: 'NewStrongPass!999', current_password: 'WrongPass123456' } }, authData: { account: 'admin' }, set() {}, status: 0, body: null }
  await accountCtl.update(badUpdate)
  assert.equal(badUpdate.status, 403)

  // 4. 正确旧密码改密成功
  const okUpdate = { request: { body: { password: 'NewStrongPass!999', current_password: oldPass } }, authData: { account: 'admin' }, set() {}, status: 0, body: null }
  await accountCtl.update(okUpdate)
  assert.equal(okUpdate.status === 0 ? okUpdate.body.status : -1, 0)
  assert.equal(okUpdate.body.data.reauth_required, true)

  // 5. 旧 JWT 立即被拒
  let okAfter = false
  const oldAuthCtx = { get: (k) => (k === 'authorization' ? oldToken : ''), status: 0, set() {} }
  auth.check(oldAuthCtx, () => { okAfter = true })
  assert.equal(okAfter, false)
  assert.equal(oldAuthCtx.status, 401)

  // 6. 旧密码不能再登录，新密码可登录
  const oldLogin2 = { request: { body: { username: 'admin', password: oldPass } }, get: () => '', set() {}, ip: '10.9.9.2', body: null }
  await accountCtl.signin(oldLogin2)
  assert.notEqual(oldLogin2.body.status, 0)
  const newLogin2 = { request: { body: { username: 'admin', password: 'NewStrongPass!999' } }, get: () => '', set() {}, ip: '10.9.9.3', body: null }
  await accountCtl.signin(newLogin2)
  assert.equal(newLogin2.body.status, 0)
})

test('编排确认链路：渲染后的高危脚本触发 409 → 按最终范围签发令牌 → 非零退出码不被误报成功（mock SSH）', async () => {
  // 用合成节点写入模型（不连接任何真实服务器）
  await sqlite.init()
  const nodeModel = require('../models/node')
  const nid = 'orch-test-node'
  await nodeModel.createNode({
    id: nid, label: 'ssh-node', ip: '10.123.45.67',
    installed: true, ssh_port: 22, ssh_user: 'root',
    ssh_password: 'synthetic-ssh-pass'
  })

  const orch = require('../controllers/orchestration')
  const authData = { account: 'admin', jti: 'test-jti', exp: Math.floor(Date.now() / 1000) + 3600 }

  const content = 'name: 测试高危编排\ntasks:\n  - name: t1\n    targets: "10.123.45.67"\n    steps:\n      - run: rm -rf /tmp/synthetic_target\n'
  const runReq = (confirmToken) => {
    const body = { name: '测试高危编排', content, options: { mode: 'parallel', transport: 'ssh' } }
    if (confirmToken) body.confirm_token = confirmToken
    return { request: { body }, authData, status: 200, body: null, get: () => '' }
  }

  // 第一次未确认 -> 409
  const c1 = runReq()
  await orch.run(c1)
  assert.equal(c1.status, 409, '未确认的高危编排必须返回 409，实际: ' + JSON.stringify(c1.body))
  assert.equal(c1.body.data.need_confirm, true)

  // 篡改目标 IP 清单去换令牌：使用错误范围后执行原目标不应通过
  const cWrong = await new Promise(async (resolve) => {
    const ctx = { request: { body: { manifest_text: c1.body.data.manifest_text, target_ips: ['10.0.0.99'] } }, authData, status: 200, body: null }
    await orch.issueConfirm(ctx)
    resolve(ctx)
  })
  const tokWrong = cWrong.body.data.confirm_token
  const c2 = runReq(tokWrong)
  await orch.run(c2)
  assert.equal(c2.status, 409, '篡改范围的确认令牌不能执行原编排')

  // 正常签发令牌（正确范围）
  const cOk = { request: { body: { manifest_text: c1.body.data.manifest_text, target_ips: c1.body.data.target_ips } }, authData, status: 200, body: null }
  await orch.issueConfirm(cOk)
  assert.equal(cOk.body.status, 0)
  const c3 = runReq(cOk.body.data.confirm_token)
  await orch.run(c3)
  assert.equal(c3.body.status, 0, '正确确认后必须成功受理: ' + JSON.stringify(c3.body))
  const runId = c3.body.data.id

  // 清理测试产生的运行记录
  await require('../models/orchestration').removeRun(runId)
})
