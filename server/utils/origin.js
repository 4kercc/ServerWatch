const os = require('os')
const config = require('../config')

// Host 头白名单：主机名只允许字母/数字/点/下划线/连字符或 IPv6 括号形式，可选端口。
// Host 头会被原样拼进下发给管理员/探针的 Shell 脚本与安装命令，
// 必须严格校验，防止 `Host: 127.0.0.1"; evil #` 一类的头部注入变成命令注入。
const HOST_PART_RE = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:\d{1,5})?$/

function localIpv4() {
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const item of list || []) {
        if (item.family === 'IPv4' && !item.internal && /^\d+\./.test(item.address)) return item.address
      }
    }
  } catch (e) {}
  return '127.0.0.1'
}

function shq(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "'\\''") + "'"
}

function safeOrigin(ctx) {
  const cfg = config.data()
  const raw = String((ctx && ctx.origin) || '')
  const m = /^(https?):\/\/(.+)$/.exec(raw)
  if (m && HOST_PART_RE.test(m[2]) && m[2].length <= 255) {
    return m[1] + '://' + m[2]
  }
  // 异常 Host 回退：优先配置域名，其次本机 IPv4 + 配置端口
  const scheme = cfg.ssl ? 'https' : 'http'
  const port = parseInt(cfg.port, 10) || 51221
  if (cfg.domain) {
    return scheme + '://' + String(cfg.domain).replace(/[^A-Za-z0-9._-]/g, '') + ':' + port
  }
  return scheme + '://' + localIpv4() + ':' + port
}

module.exports = { safeOrigin, shq, localIpv4 }
