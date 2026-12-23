const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

test('探针脚本安全约束：无裸 eval、无自更新、无公网查询、强制 HTTPS + 专用 CA，任务在隔离子 shell 执行并关闭锁 fd', () => {
  const dir = path.resolve(__dirname, '../shell')
  const agent = fs.readFileSync(path.join(dir, 'agent.sh'), 'utf8')
  const install = fs.readFileSync(path.join(dir, 'install.sh'), 'utf8')
  const uninstall = fs.readFileSync(path.join(dir, 'uninstall.sh'), 'utf8')

  assert.ok(!agent.includes('eval '), 'agent.sh 不得包含 eval')
  assert.ok(!agent.includes('curl -') || !/curl[^\n]{0,60}\s-k(\s|$)/.test(agent), 'agent.sh curl 禁止 -k')
  assert.ok(agent.includes('--cacert "$CA_FILE"'), 'agent.sh 必须指定 --cacert 专用 CA')
  assert.ok(!agent.includes('8.8.8.8') && !agent.includes('ipip.net') && !agent.includes('ipinfo.io'), 'agent.sh 不得外联公网')
  assert.ok(!agent.includes('self_update'), 'agent.sh 不得执行未验证自更新')
  assert.ok(agent.includes('export SW_DIR'), 'agent.sh 必须 export SW_DIR 供任务子进程定位 CA 证书')
  assert.ok(agent.includes('9>&- 8>&- 7>&-'), 'agent.sh 执行任务时必须关闭 flock fd，避免后台子进程死锁心跳')

  assert.ok(install.includes('sha256sum "$CA_SRC"'), 'install.sh 必须核验 CA SHA256 指纹')
  assert.ok(!/curl[^\n]{0,60}\s-k(\s|$)/.test(install), 'install.sh curl 禁止 -k')
  assert.ok(!uninstall.includes('userdel') && !uninstall.includes('/client/remove'), 'uninstall.sh 不得删除账户或远程自删')
})
