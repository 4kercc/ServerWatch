const os = require('os')
const config = require('../config')

// 统一回连地址：仅来自服务端可信配置 public_url（强制 https），不使用未信任的请求 Host 头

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
  if (cfg.public_url && /^https:\/\//.test(String(cfg.public_url))) {
    try {
      const u = new URL(String(cfg.public_url))
      if (u.protocol === 'https:' && !u.username && !u.password) {
        return u.origin
      }
    } catch (e) {}
  }
  // 尚未配置 public_url 时仅在本机内部使用（公网回连必须显式配置 public_url 与签发证书）
  return 'https://127.0.0.1:' + (parseInt(cfg.port, 10) || 51221)
}

module.exports = { safeOrigin, shq, localIpv4 }
