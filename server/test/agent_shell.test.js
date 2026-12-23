const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync, execSync } = require('child_process')

test('只读探针脚本安全约束静态核验：无 eval、无自更新、无公网查询、强制 HTTPS 与专用 CA', () => {
  const dir = path.resolve(__dirname, '../shell')
  const agent = fs.readFileSync(path.join(dir, 'agent.sh'), 'utf8')
  const install = fs.readFileSync(path.join(dir, 'install.sh'), 'utf8')
  const uninstall = fs.readFileSync(path.join(dir, 'uninstall.sh'), 'utf8')

  assert.ok(!agent.includes('eval '), 'agent.sh 不得包含 eval')
  assert.ok(!agent.includes('curl') || !agent.match(/curl[^\n]*-k\b/), 'agent.sh curl 禁止 -k')
  assert.ok(agent.includes('--cacert "$CA_FILE"'), 'agent.sh 必须指定 --cacert 专用 CA')
  assert.ok(!agent.includes('8.8.8.8') && !agent.includes('ipip.net') && !agent.includes('ipinfo.io'), 'agent.sh 不得外联公网')
  assert.ok(!agent.includes('self_update'), 'agent.sh 不得执行未验证自更新')

  assert.ok(install.includes('sha256sum "$CA_SRC"'), 'install.sh 必须核验 CA SHA256 指纹')
  assert.ok(!install.includes('--sudo') && !install.includes('NOPASSWD'), 'install.sh 不得配置 sudo')
  assert.ok(!install.includes('curl') || !install.match(/curl[^\n]*-k\b/), 'install.sh curl 禁止 -k')
  assert.ok(!uninstall.includes('userdel') && !uninstall.includes('/client/remove'), 'uninstall.sh 不得删除账户或远程自删')
})
