const router = require('koa-router')()

const account = require('../controllers/account')
const node = require('../controllers/node')
const discover = require('../controllers/discover')
const batch = require('../controllers/batch')
const inspection = require('../controllers/inspection')
const terminal = require('../utils/terminal')
const clientService = require('../controllers/client')
const home = require('./home')
const client = require('./client')
const authorize = require('../middleware/koa-auth')

// 1. 公开认证与公共信息接口
router.get('/api/info', account.publicInfo)
router.post('/api/signin', account.signin)

// 2. 访客可见接口 (内置 optional 鉴权，支持无 Token 浏览脱敏看板)
router.get('/api/nodes', authorize.optional, node.list)
router.get('/api/node/:id', authorize.optional, node.query)
router.get('/api/node/:id/latest', authorize.optional, node.queryLatest)

// 3. 受保护的管理操作接口 (必须 Token 严格鉴权)
router.get('/api/node/:id/base', authorize.check, node.queryBase)
router.post('/api/node/create', authorize.check, node.create)
router.post('/api/node/batch-create', authorize.check, node.batchCreate)
router.post('/api/node/:id', authorize.check, node.update)
router.post('/api/node/:id/remove', authorize.check, node.remove)
router.get('/api/node/:id/remove', authorize.check, node.remove)
router.get('/api/setting', authorize.check, account.setting)
router.post('/api/setting', authorize.check, account.update)
router.post('/api/notify/test-tg', authorize.check, account.testTelegram)
router.post('/api/notify/test-email', authorize.check, account.testEmail)

// 3.1 自动发现中心 (管理员专属：嗅探节点列表 / 认领 / 忽略 / 封禁 / 解封 / 密钥重置)
router.get('/api/discover', authorize.check, discover.info)
router.post('/api/discover/claim', authorize.check, discover.claim)
router.post('/api/discover/claim-all', authorize.check, discover.claimAll)
router.post('/api/discover/remove', authorize.check, discover.remove)
router.post('/api/discover/ban', authorize.check, discover.ban)
router.post('/api/discover/unban', authorize.check, discover.unban)
router.post('/api/discover/regenerate', authorize.check, discover.regenerate)

// 3.2 嗅探推送通道公开别名 (免 JWT，凭嗅探密钥鉴权，语义对齐 /api/server/push/<key>)
router.post('/api/server/push/:key', clientService.push)

// 3.3 SSH 批量命令 / 文件下发中心 (管理员专属：并发执行 / SFTP 上传 / SSE 流式实时回传)
router.post('/api/batch/exec', authorize.check, batch.exec)
router.post('/api/batch/exec/stream', authorize.check, batch.execStream)
router.post('/api/batch/upload', authorize.check, batch.upload)
router.post('/api/batch/upload/stream', authorize.check, batch.uploadStream)
// 大文件分片上传 (最大 5GB)：初始化 -> 顺序分片 -> 完成登记
router.post('/api/batch/file/init', authorize.check, batch.fileInit)
router.post('/api/batch/file/chunk', authorize.check, batch.fileChunk)
router.post('/api/batch/file/finish', authorize.check, batch.fileFinish)

// 3.4 巡检报告 (管理员专属：一键巡检 / 每日定时 / 在线查看与下载)
router.get('/api/inspection/overview', authorize.check, inspection.overview)
router.post('/api/inspection/run', authorize.check, inspection.run)
router.post('/api/inspection/schedule', authorize.check, inspection.schedule)
router.post('/api/inspection/ignore', authorize.check, inspection.ignore)
router.get('/api/inspection/report/:id/download', authorize.check, inspection.download)
router.get('/api/inspection/reports/download-all', authorize.check, inspection.downloadAll)
router.delete('/api/inspection/report/:id', authorize.check, inspection.remove)

// 3.5 Web 终端 (管理员专属：SSH 交互终端 / 探针命令控制台)
router.post('/api/terminal/ticket', authorize.check, terminal.createTicket)

// 3.6 漏洞扫描 (管理员专属：sbscan 在线扫描 / 每日定时 / HTML 报告)
const vulnscan = require('../controllers/vulnscan')
router.get('/api/vulnscan/overview', authorize.check, vulnscan.overview)
router.post('/api/vulnscan/run', authorize.check, vulnscan.run)
router.post('/api/vulnscan/settings', authorize.check, vulnscan.settings)
router.get('/api/vulnscan/report/:id/download', authorize.check, vulnscan.download)
router.get('/api/vulnscan/reports/download-all', authorize.check, vulnscan.downloadAll)
router.delete('/api/vulnscan/report/:id', authorize.check, vulnscan.remove)

// 3.7 标准 MCP 服务 (供其他 Agent 调用，使用 mcp_key 鉴权)
const mcp = require('../controllers/mcp')
router.post('/mcp', mcp.handler)
router.post('/api/mcp', mcp.handler)

// 4. 探针客户端路由
router.use('/client', client.routes(), client.allowedMethods())

// 5. 首页与 SPA 前端路由分发
router.use(home.routes(), home.allowedMethods())

module.exports = router
