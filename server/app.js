// 显式指定全局 Promise，消除 any-promise 动态扫描
require('any-promise/register')('global.Promise', { Promise: global.Promise })

const Koa = require('koa')
const json = require('koa-json')
const bodyparser = require('koa-bodyparser')
const path = require('path')
const serviceManager = require('./utils/service')
const config = require('./config')
const routers = require('./routers/index')
const staticData = require('./static_assets')
const staticAssets = staticData.assets || {}

const rawArgs = process.argv.slice(2)
const isDaemon = process.env.SERVERWATCH_DAEMON === '1' || rawArgs.includes('--daemon') || rawArgs.includes('-d')
const args = rawArgs.filter(a => !a.startsWith('--') && !a.startsWith('-'))
const command = args[0] ? args[0].toLowerCase() : ''

async function bootstrapWeb() {
  const app = new Koa()

  // 安全响应头（严格策略，禁止跨域凭证与危险来源嵌入）
  app.use(async (ctx, next) => {
    ctx.set('X-Content-Type-Options', 'nosniff')
    ctx.set('X-Frame-Options', 'DENY')
    ctx.set('Referrer-Policy', 'no-referrer')
    ctx.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=()')
    ctx.set('Cross-Origin-Resource-Policy', 'same-origin')
    await next()
  })

  app.use(async (ctx, next) => {
    try {
      await next()
    } catch (err) {
      // 仅记录错误类型和消息，绝不打印请求体、密码、私钥或 Authorization 头
      const status = Number.isInteger(err.status) ? err.status : 500
      ctx.status = status
      ctx.body = { status, message: status < 500 ? (err.message || '请求错误') : '服务器内部处理错误' }
      if (status >= 500) console.error('[Server Error]', err.message)
    }
  })

  // 内网同源访问：不开启 CORS（拒绝任何第三方跨站脚本调用管理接口）
  app.use(bodyparser({
    enableTypes: ['json', 'form', 'text'],
    jsonLimit: '16mb',
    formLimit: '16mb',
    textLimit: '16mb'
  }))

  app.use(json())

  // 禁止将带凭据的 URL 写入访问日志，限制日志中间件不记录敏感内容
  app.use(async (ctx, next) => {
    const start = Date.now()
    try { await next() } finally {
      // 只记录路径前缀（剥离查询参数）与方法/耗时
      const cleanPath = String(ctx.path || '').slice(0, 120)
      if (ctx.path.startsWith('/client') || ctx.status >= 400) {
        console.log(`${new Date().toISOString()} ${ctx.method} ${cleanPath} -> ${ctx.status} (${Date.now() - start}ms)`)
      }
    }
  })

  // 静态资源内嵌
  app.use(async (ctx, next) => {
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') return next()
    const asset = staticAssets[ctx.path]
    if (asset) {
      ctx.type = asset.type
      ctx.set('Cache-Control', ctx.path === '/index.html' || ctx.path === '/' ? 'no-store' : 'public, max-age=3600, immutable')
      ctx.body = asset.base64 ? Buffer.from(asset.content, 'base64') : asset.content
      return
    }
    await next()
  })

  // 先完成配置迁移、加密主密钥准备与数据库迁移，最后才开放端口
  config.init(app)

  const sqlite = require('./utils/db/sqlite')
  await sqlite.init()

  const taskService = require('./models/task')
  if (typeof taskService.quarantine === 'function') {
    await taskService.quarantine()
  } else {
    await taskService.cleanup()
  }

  app.use(routers.routes()).use(routers.allowedMethods())

  // 启动前清理中断的报告与运行记录，默认任务关闭，杜绝旧任务复活
  const inspectionService = require('./controllers/inspection')
  inspectionService.recover().catch(() => {})
  const vulnscanService = require('./controllers/vulnscan')
  vulnscanService.recover().catch(() => {})
  require('./controllers/orchestration').recover().catch(() => {})

  // 最后启动 HTTPS 监听（证书错误会在此直接抛出并拒绝启动）
  config.start()

  // 周期性维护（仅内存与数据库只读告警维护，无远程命令触发）
  const discoverService = require('./controllers/discover')
  discoverService.sweepExpired()
  setInterval(() => discoverService.sweepExpired().catch(() => {}), 10 * 60 * 1000).unref()

  const notifyService = require('./utils/notify')
  setInterval(() => {
    notifyService.checkNodesAlert().catch(() => {})
  }, 10000).unref()

  setInterval(() => {
    taskService.cleanup().catch(() => {})
  }, 60 * 60 * 1000).unref()

  setInterval(() => {
    inspectionService.tickSchedule().catch(() => {})
  }, 30 * 1000).unref()

  setInterval(() => {
    vulnscanService.tickSchedule().catch(() => {})
  }, 30 * 1000).unref()

  return app
}

if (command === 'help' || command === '-h' || command === '--help') {
  serviceManager.help()
  process.exit(0)
} else if (['install-service', 'enable', 'disable'].includes(command)) {
  if (command === 'install-service') serviceManager.installSystemd()
  else if (command === 'enable') serviceManager.enable()
  else serviceManager.disable()
  process.exit(0)
} else if (['setup-tls', 'setup-ca-bundle', 'reset-admin-password', 'rotate-secrets', 'migrate-data', 'print-mcp-key', 'set-public-url'].includes(command)) {
  require('./utils/local_admin').runLocalCommand(command, args.slice(1)).then((code) => {
    process.exit(code == null ? 0 : code)
  }).catch((e) => {
    console.error('[-] 管理命令失败:', e.message)
    process.exit(1)
  })
} else if (!isDaemon && ['start', 'stop', 'restart', 'status', 'help'].includes(command)) {
  serviceManager[command === 'start' || command === 'stop' || command === 'restart' ? command : 'help']()
  if (command === 'status') serviceManager.status()
  process.exit(0)
} else if (require.main === module || typeof process.pkg !== 'undefined') {
  // 正常 Web 运行（仅直接执行时自动启动；作为模块 require 时不自动监听）
  bootstrapWeb().catch((e) => {
    console.error('[-] ServerWatch 启动失败（已拒绝降级为不安全模式）:', e.message)
    process.exit(1)
  })
}

module.exports = { bootstrapWeb }
