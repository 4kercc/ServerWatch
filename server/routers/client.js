/*
 * client 脚本
 */
const router = require('koa-router')()

const service = require('./../controllers/client')

const routers = router
    .get('/install/:id' , service.install)
    .get('/uninstall/:id' , service.uninstall)
    .get('/remove/:id' , service.remove)
    .get('/agent/:id' , service.agent)
    .post('/agent/:id' , service.agent)
    .post('/update' , service.update)
    .post('/push/:key' , service.push)
    // 探针任务通道：结果回传与文件拉取
    .post('/task/:token/result' , service.taskResult)
    .get('/taskfile/:token' , service.taskFile)

module.exports = routers
