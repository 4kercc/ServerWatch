const jwt = require('jsonwebtoken')
const config = require('../config')
const fs = require('fs')
const path = require('path')

// 支持本机 root 外部轮换密钥文件后立即撤销内存中的旧会话（缓存最多 5 秒，兼顾性能与即时性）
let lastCfgCheck = 0
function currentJwtSecretAndEpoch() {
  const now = Date.now()
  if (now - lastCfgCheck > 5000) {
    lastCfgCheck = now
    try {
      const dir = process.env.SERVERWATCH_DATA_DIR || process.cwd()
      const p = path.join(dir, 'config.json')
      if (fs.existsSync(p)) {
        const mtime = fs.statSync(p).mtimeMs
        if (mtime > (global.__swCfgMtime || 0)) {
          global.__swCfgMtime = mtime
          const diskCfg = JSON.parse(fs.readFileSync(p, 'utf8'))
          if (diskCfg && diskCfg.jwt_secret && Number(diskCfg.security_epoch || 1) !== Number(config.data().security_epoch || 1)) {
            config.data().jwt_secret = diskCfg.jwt_secret
            config.data().security_epoch = Number(diskCfg.security_epoch || 1)
            try { require('../utils/terminal').revokeAll() } catch (e) {}
          }
        }
      }
    } catch (e) {}
  }
  return config.getJwtSecret()
}

const TOKEN_TTL = 12 * 60 * 60 // 12 小时绝对有效期

function extractBearer(ctx) {
  // 仅接受 Authorization 头（支持直接 token 或 Bearer），拒绝 URL 查询参数携带令牌
  const raw = ctx.get('authorization') || ctx.request.header['authorization'] || ''
  const token = String(raw).replace(/^Bearer\s+/i, '').trim()
  return token || null
}

function verifyToken(token) {
  if (!token) return null
  try {
    const cfg = config.data()
    const payload = jwt.verify(token, currentJwtSecretAndEpoch(), {
      algorithms: ['HS256'],
      issuer: 'serverwatch',
      audience: 'serverwatch-admin'
    })
    if (!payload || !payload.exp || payload.exp <= Math.floor(Date.now() / 1000)) return null
    if (!payload.jti || !payload.epoch) return null
    if (payload.account !== cfg.username) return null
    if (Number(payload.epoch) !== Number(cfg.security_epoch || 1)) return null
    return payload
  } catch (e) {
    return null
  }
}

function reject(ctx, message) {
  ctx.status = 401
  ctx.set('Cache-Control', 'no-store')
  ctx.type = 'application/json'
  ctx.body = { status: 401, message: message || '未登录或登录已过期', data: null }
}

const auth = {
  check(ctx, next) {
    const token = extractBearer(ctx)
    const data = verifyToken(token)
    if (!data) {
      reject(ctx, token ? '登录状态无效或已过期' : '请先登录管理员账号')
      return
    }
    ctx.authData = data
    return next()
  },

  optional(ctx, next) {
    const data = verifyToken(extractBearer(ctx))
    if (data) ctx.authData = data
    return next()
  },

  create(cnt) {
    const payload = {
      account: cnt.account,
      jti: require('crypto').randomBytes(16).toString('hex'),
      epoch: config.data().security_epoch || 1
    }
    return jwt.sign(payload, config.getJwtSecret(), {
      algorithm: 'HS256',
      expiresIn: TOKEN_TTL,
      issuer: 'serverwatch',
      audience: 'serverwatch-admin'
    })
  }
}

module.exports = auth
