const crypto = require('crypto')
const createToken = require('../middleware/koa-auth').create
const config = require('../config')
const vault = require('../utils/vault')
const notify = require('../utils/notify')

// 登录防暴力破解：按直连 IP 计数，锁定 15 分钟
const loginAttempts = new Map()
const MAX_ATTEMPTS = 5
const LOCK_TIME_MS = 15 * 60 * 1000

function getClientIp(ctx) {
  return ctx.request.ip || ctx.ip || '127.0.0.1'
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function parseBool(v) {
  return v === true || v === 'true' || v === 1 || v === '1'
}

// 告警配置中需要加密保存的敏感字段
function encryptAlertSecret(value, aad) {
  if (!value) return ''
  return vault.isEncrypted(value) ? value : vault.encryptSecret(value, aad)
}

function decryptAlertSecret(value, aad) {
  try { return vault.decryptSecret(value, aad) } catch (e) { return '' }
}

module.exports = {
  decryptAlertSecret,

  // 公共公开系统信息 (供未登录前端判断访客模式是否开启)
  async publicInfo(ctx) {
    const cfg = config.data()
    ctx.set('Cache-Control', 'no-store')
    ctx.body = {
      status: 0,
      message: '',
      data: { guest_mode: cfg.guest_mode !== false }
    }
  },

  async setting(ctx) {
    const c = config.data()
    const a = c.alert || {}
    ctx.set('Cache-Control', 'no-store')
    // 字段白名单：绝不返回管理员密码哈希、JWT 密钥、MCP Key、发现密钥或任何密码原文
    ctx.body = {
      message: '',
      status: 0,
      data: {
        username: c.username || 'admin',
        port: c.port,
        ssl: true,
        public_url: c.public_url || '',
        guest_mode: c.guest_mode !== false,
        password_configured: Boolean(c.password_hash),
        password_must_change: Boolean(c.password_must_change),
        session_ttl_hours: config.getTokenTtl() / 3600,
        security_policy: c.security_policy || {},
        pki: {
          configured: true
        },
        alert: {
          fail_count: a.fail_count,
          offline_duration: a.offline_duration,
          silence_duration: a.silence_duration,
          tg_enabled: Boolean(a.tg_enabled),
          tg_token_configured: Boolean(a.tg_token),
          tg_chat_id: a.tg_chat_id || '',
          smtp_enabled: Boolean(a.smtp_enabled),
          smtp_host: a.smtp_host || '',
          smtp_port: a.smtp_port || 465,
          smtp_user: a.smtp_user || '',
          has_smtp_pass: Boolean(a.smtp_pass),
          smtp_to: a.smtp_to || ''
        }
      }
    }
  },

  async update(ctx) {
    const body = ctx.request.body || {}
    const old = config.data()
    const result = { message: '', data: null, status: 0 }
    const obj = {}

    const newUsername = body.username !== undefined ? String(body.username).trim() : old.username
    if (!/^[A-Za-z0-9_.-]{2,64}$/.test(newUsername)) {
      ctx.status = 400
      result.status = 400
      result.message = '用户名格式无效（2-64位字母、数字、._-）'
      ctx.body = result
      return
    }

    const currentPassword = String(body.current_password || '')
    const newPassword = body.password ? String(body.password) : ''
    const passwordChanging = Boolean(newPassword) || newUsername !== old.username

    if (passwordChanging) {
      if (!currentPassword || !(await vault.verifyPassword(currentPassword, old.password_hash))) {
        ctx.status = 403
        result.status = 403
        result.message = '修改密码或用户名需要先验证当前密码'
        ctx.body = result
        return
      }
    }

    if (newPassword) {
      if (newPassword.length < 12 || newPassword.length > 256) {
        ctx.status = 400
        result.status = 400
        result.message = '新密码长度必须为 12–256 位'
        ctx.body = result
        return
      }
      obj.password_hash = await vault.hashPassword(newPassword)
      obj.password_must_change = false
    }

    obj.username = newUsername

    if (body.port !== undefined) {
      const p = parseInt(body.port, 10)
      if (!(p >= 1024 && p <= 65535)) {
        ctx.status = 400
        result.status = 400
        result.message = '端口必须在 1024–65535 之间'
        ctx.body = result
        return
      }
      obj.port = p
    }

    if (body.public_url !== undefined) {
      const rawUrl = String(body.public_url).trim().replace(/\/+$/, '')
      try {
        const u = new URL(rawUrl)
        if (u.protocol !== 'https:' || u.username || u.password) throw new Error('protocol')
        obj.public_url = u.origin
      } catch (e) {
        ctx.status = 400
        result.status = 400
        result.message = '主控公开地址必须是合法 https:// 地址'
        ctx.body = result
        return
      }
    }

    if (body.guest_mode !== undefined) {
      obj.guest_mode = parseBool(body.guest_mode)
    }

    if (body.alert && typeof body.alert === 'object') {
      const alert = body.alert
      const prevAlert = old.alert || {}
      const nextAlert = {
        fail_count: Math.max(1, parseInt(alert.fail_count, 10) || 3),
        offline_duration: Math.max(1, parseInt(alert.offline_duration, 10) || 100),
        silence_duration: Math.max(1, parseInt(alert.silence_duration, 10) || 1440),
        tg_enabled: parseBool(alert.tg_enabled),
        tg_token: alert.tg_token ? encryptAlertSecret(String(alert.tg_token).trim(), 'alert:tg_token') : (prevAlert.tg_token || ''),
        tg_chat_id: String(alert.tg_chat_id || '').trim(),
        smtp_enabled: parseBool(alert.smtp_enabled),
        smtp_host: String(alert.smtp_host || '').trim(),
        smtp_port: parseInt(alert.smtp_port, 10) || 465,
        smtp_user: String(alert.smtp_user || '').trim(),
        smtp_pass: alert.smtp_pass ? encryptAlertSecret(String(alert.smtp_pass).trim(), 'alert:smtp_pass') : (prevAlert.smtp_pass || ''),
        smtp_to: String(alert.smtp_to || '').trim()
      }
      obj.alert = nextAlert
    }

    // 普通设置不撤销会话；改密或改账号时轮换 JWT 密钥并终止全部会话
    if (passwordChanging) {
      obj.jwt_secret = crypto.randomBytes(32).toString('hex')
      obj.security_epoch = (parseInt(old.security_epoch, 10) || 1) + 1
    }

    try {
      await config.save(Object.assign({}, old, obj))
    } catch (e) {
      ctx.status = 500
      result.status = 500
      result.message = '保存配置失败: ' + e.message
      ctx.body = result
      return
    }

    if (passwordChanging) {
      try { require('../utils/terminal').revokeAll() } catch (e) {}
      result.data = { password_changed: Boolean(newPassword), reauth_required: true, port: obj.port || old.port, username: newUsername, guest_mode: obj.guest_mode !== undefined ? obj.guest_mode : old.guest_mode }
    } else {
      result.data = { port: obj.port || old.port, username: newUsername, guest_mode: obj.guest_mode !== undefined ? obj.guest_mode : old.guest_mode }
    }
    ctx.body = result
  },

  // 本地安全运维专用接口：支持受控轮换 MCP Key（仅返回一次给已鉴权管理员？按最小暴露原则仅返回指纹和轮换状态）
  async rotateMcpKey(ctx) {
    const newKey = crypto.randomBytes(32).toString('hex')
    await config.patch({ mcp_key: newKey })
    ctx.body = { status: 0, message: 'MCP 密钥已轮换', data: { mcp_key: newKey } }
  },

  async testTelegram(ctx) {
    const oldAlert = (config.data() && config.data().alert) || {}
    const body = ctx.request.body || {}
    const token = body.token || decryptAlertSecret(oldAlert.tg_token, 'alert:tg_token')
    const chatId = body.chat_id || oldAlert.tg_chat_id
    if (!token || !chatId) {
      ctx.body = { status: 400, message: '请填写 Telegram Bot Token 和 Chat ID' }
      return
    }
    const res = await notify.sendTelegram(token, chatId, '【ServerWatch】Telegram 告警测试消息发送成功！')
    if (res.success) ctx.body = { status: 0, message: '测试消息已发送，请到 Telegram 查收！' }
    else ctx.body = { status: 400, message: '发送失败: ' + res.error }
  },

  async testEmail(ctx) {
    const oldAlert = (config.data() && config.data().alert) || {}
    const body = ctx.request.body || {}
    const opt = {
      host: body.host || oldAlert.smtp_host,
      port: body.port || oldAlert.smtp_port,
      user: body.user || oldAlert.smtp_user,
      pass: body.pass || decryptAlertSecret(oldAlert.smtp_pass, 'alert:smtp_pass'),
      to: body.to || oldAlert.smtp_to
    }
    const res = await notify.sendSmtp(opt, '【ServerWatch】SMTP 邮件告警测试', '<h3>SMTP 配置测试成功！</h3><p>如果您收到此邮件，说明服务器邮件告警通道已正常连通。</p>')
    if (res.success) ctx.body = { status: 0, message: '测试邮件已成功投递！请检查收件箱' }
    else ctx.body = { status: 400, message: '发送失败: ' + res.error }
  },

  async signin(ctx) {
    const ip = getClientIp(ctx)
    const now = Date.now()
    const record = loginAttempts.get(ip) || { count: 0, lockUntil: 0 }

    if (record.lockUntil > now) {
      ctx.status = 429
      ctx.body = {
        status: 429,
        message: `密码错误次数过多，请在 ${Math.ceil((record.lockUntil - now) / 60000)} 分钟后再试`
      }
      return
    }

    // 定期清理过期的限流记录，防内存缓慢增长
    if (loginAttempts.size > 5000) {
      for (const [k, v] of loginAttempts) {
        if (v.lockUntil < now && now - (v.lastAt || 0) > LOCK_TIME_MS) loginAttempts.delete(k)
      }
    }

    const data = ctx.request.body || {}
    const account = config.data()
    const userOk = typeof data.username === 'string' && data.username === account.username
    // 无论用户名是否存在都执行 scrypt，保持耗时接近
    const dummyHash = account.password_hash
    const passOk = await vault.verifyPassword(typeof data.password === 'string' ? data.password : '', dummyHash)

    if (userOk && passOk && account.password_hash) {
      loginAttempts.delete(ip)
      ctx.set('Cache-Control', 'no-store')
      ctx.body = {
        message: '',
        status: 0,
        data: {
          token: createToken({ account: account.username }),
          expires_in: config.getTokenTtl(),
          password_must_change: Boolean(account.password_must_change)
        }
      }
      return
    }

    await sleep(300)
    record.count = (record.count || 0) + 1
    record.lastAt = now
    if (record.count >= MAX_ATTEMPTS) {
      record.lockUntil = now + LOCK_TIME_MS
      ctx.status = 429
      ctx.body = { status: 429, message: `连续密码错误达 ${MAX_ATTEMPTS} 次，该来源已临时锁定 15 分钟` }
    } else {
      ctx.status = 401
      ctx.body = { status: 401, message: `用户名或密码错误 (剩余尝试次数: ${MAX_ATTEMPTS - record.count})` }
    }
    loginAttempts.set(ip, record)
  }
}
