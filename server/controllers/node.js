const service = require('./../models/node')
const config = require('./../config')
const shortid = require('shortid')
const _ = require('../utils/_')
const { safeOrigin, shq } = require('../utils/origin')

const getShell = () => {
  return '[只读模式] 请下载受控离线探针安装包：调用 /api/agent/install-package/<节点ID> 获取 ZIP，按包内 README 执行。'
}

// 访客模式敏感信息脱敏过滤器 (隐藏 IP 末位、掩盖进程详情、彻底抹除未安装脚本信息、隐藏底层对接 Token)
function sanitizeForGuest(nodeItem) {
  const clone = JSON.parse(JSON.stringify(nodeItem))
  // 将暴露给前端的 ID 替换为纯数字 index_id，保护真实的对接 token
  if (clone.index_id) {
    clone.id = clone.index_id
  }
  // 脱敏 IP (例: 192.168.1.100 -> 192.168.*.*)
  if (clone.ip && typeof clone.ip === 'string') {
    const parts = clone.ip.split('.')
    if (parts.length === 4) {
      clone.ip = `${parts[0]}.${parts[1]}.*.*`
    }
  }
  if (clone.snapshot) {
    if (clone.snapshot.ipv4) {
      const p = clone.snapshot.ipv4.split('.')
      if (p.length === 4) clone.snapshot.ipv4 = `${p[0]}.${p[1]}.*.*`
    }
    if (clone.snapshot.ipv6) clone.snapshot.ipv6 = '******'
    // 访客模式彻底移除服务器具体活跃进程列表，保障私密安全
    clone.snapshot.processes_array = ''
  }
  // 彻底移除一键安装命令
  delete clone.script
  delete clone.install_script
  delete clone.uninstall_script
  // 访客模式彻底隐藏 SSH 远程管理凭据与端口信息
  delete clone.ssh_port
  delete clone.ssh_user
  delete clone.ssh_password
  delete clone.ssh_key
  return clone
}

module.exports = {

  async list(ctx) {
    let result = {
      status: 0,
      message: '',
      data: null,
    }

    // 若访客模式关闭且用户未登录，则直接返回 401 提示登录
    if (!ctx.authData && !config.isGuestMode()) {
      ctx.status = 401
      result.status = 401
      result.message = '访客模式已关闭，请先登录管理员账号'
      ctx.body = result
      return
    }

    let data = await service.getNodesWithoutHistory()
    let now = Date.now()
    data.forEach((i) => {
      i.online = now - i.time_response < 1000 * 30 
      // 统一把前端展示和跳转的公共 id 设置为 index_id (例如 1, 2, 3)
      if (i.index_id) {
        i.display_id = i.index_id
      }
    })
    
    // 如果是访客模式 (未登录)：
    // 1. 过滤掉所有未安装脚本的孤儿/占位节点 (防止被未登录访客看到或滥用)
    // 2. 对已安装节点的敏感信息进行脱敏，并使用 index_id 作为路由 id
    if (!ctx.authData) {
      data = data.filter(n => n.installed).map(sanitizeForGuest)
    } else {
      // 即使是管理员，也默认将对外展示/路由 ID 替换为 index_id
      data = data.map(n => {
        const item = Object.assign({}, n)
        item.route_id = n.index_id || n.id
        // 列表接口绝不返回密码/私钥明文，仅暴露"是否已配置凭据"供批量下发界面提示
        item.ssh_ready = Boolean(n.ssh_password || n.ssh_key)
        delete item.ssh_password
        delete item.ssh_key
        return item
      })
    }

    result.data = data
    result.isGuest = !ctx.authData
    ctx.body = result
  },

  async queryBase(ctx) {
    let result = {
      status: 0,
      message: '',
      data: null,
    }

    let id = ctx.params.id

    let data = await service.getNodeById(id)

    if (data) {
      result.data = {
        id: data.id,
        index_id: data.index_id || 1,
        label: data.label,
        installed: data.installed,
        update_interval: data.update_interval,
        record_interval: data.record_interval,
        record_limit: data.record_limit,
        recordable: data.recordable,
        remark: data.remark || '',
        ssh_port: data.ssh_port || 22,
        ssh_user: data.ssh_user || 'root',
        has_ssh_password: Boolean(data.ssh_password),
        has_ssh_key: Boolean(data.ssh_key),
        uninstall_script: getShell(safeOrigin(ctx) + '/client/uninstall/' + data.id),
        install_script: getShell(safeOrigin(ctx) + '/client/install/' + data.id)
      }
    } else {
      result.status = 412
      result.message = '没有匹配的数据'
    }
    
    ctx.body = result
  },

  async queryLatest(ctx) {
    if (!ctx.authData && !config.isGuestMode()) {
      ctx.status = 401
      ctx.body = { status: 401, message: '访客模式已关闭，请先登录管理员账号' }
      return
    }
    let result = {
      status: 0,
      message: '',
      data: null,
    }

    let id = ctx.params.id

    let data = await service.getNodeSnapshotById(id)

    if (data && !ctx.authData) {
      if (data.ipv4) {
        const p = data.ipv4.split('.')
        if (p.length === 4) data.ipv4 = `${p[0]}.${p[1]}.*.*`
      }
      data.ipv6 = '******'
      data.processes_array = ''
    }

    result.data = data
    
    ctx.body = result
  },

  async query(ctx) {
    let result = {
      status: 0,
      message: '',
      data: null,
    }

    // 若访客模式关闭且用户未登录，则直接返回 401 提示登录
    if (!ctx.authData && !config.isGuestMode()) {
      ctx.status = 401
      result.status = 401
      result.message = '访客模式已关闭，请先登录管理员账号'
      ctx.body = result
      return
    }

    let id = ctx.params.id
    let range = ctx.request.query.range || '6h'

    let data = await service.getNodeById(id, range)

    if (data) {
      // 未登录访客访问未安装的服务器：直接拒绝并提示无权限/需登录
      if (!ctx.authData && !data.installed) {
        result.status = 403
        result.message = '该节点尚未接入，请先以管理员身份登录'
        ctx.body = result
        return
      }

      if (!data.installed) {
        data.script = getShell(safeOrigin(ctx) + '/client/install/' + data.id)
        delete data.history
      }

      // 访客权限脱敏
      if (!ctx.authData) {
        data = sanitizeForGuest(data)
      } else {
        // 管理员模式带上真实安装脚本与对接信息
        data.script = getShell(safeOrigin(ctx) + '/client/install/' + data.id)
      }
      // 任何情况下详情接口都不返回 SSH 密码/私钥明文 (凭据仅服务端批量下发内部使用)
      delete data.ssh_password
      delete data.ssh_key
      result.data = data
      result.isGuest = !ctx.authData
    } else {
      result.status = 412
      result.message = '无数据'
    }

    ctx.body = result
  },

  async update(ctx) {
    let result = {
      status: 0,
      message: '成功',
      data: null,
    }
    let id = ctx.params.id

    if (await service.hasNode(id)) {
      let form = ctx.request.body

      form.recordable = form.recordable === '1' || form.recordable === 1 || form.recordable === true ? 1 : 0
      if (!form.recordable) {
        form.history = []
      }

      // SSH 凭据更新语义：留空 = 保持原值；勾选 clear_ssh_auth = 主动清空密码与私钥
      if (form.clear_ssh_auth) {
        form.ssh_password = ''
        form.ssh_key = ''
      } else {
        if (form.ssh_password === undefined || form.ssh_password === null || form.ssh_password === '') {
          delete form.ssh_password
        }
        if (form.ssh_key === undefined || form.ssh_key === null || form.ssh_key === '') {
          delete form.ssh_key
        }
      }
      delete form.clear_ssh_auth
      if (form.ssh_port !== undefined) {
        const p = parseInt(form.ssh_port)
        form.ssh_port = (p > 0 && p < 65536) ? p : 22
      }
      if (form.ssh_user !== undefined) {
        form.ssh_user = String(form.ssh_user).trim() || 'root'
      }

      await service.updateNodeById(id, form)
      ctx.body = result
    } else {
      result.message = '没有匹配的数据'
      result.status = 412
      ctx.body = result
    }
  },

  async create(ctx) {
    let result = {
      status: 0,
      message: '成功',
      data: null,
    }

    let form = ctx.request.body

    form.installed = false

    let data = {
      id: shortid.generate(),
      label: (form.label || form.ip || '').trim() || '未命名主机',
      ip: (form.ip || '').trim(),
      location: '',
      isp: '',
      remark: form.remark,
      ssh_port: (parseInt(form.ssh_port) > 0 && parseInt(form.ssh_port) < 65536) ? parseInt(form.ssh_port) : 22,
      ssh_user: String(form.ssh_user || '').trim() || 'root',
      ssh_password: form.ssh_password || '',
      ssh_key: form.ssh_key || '',
      online: false,
      installed: false,
      time_response: 0,
      time_record: 0,
      update_interval: form.update_interval || 5,
      record_interval: form.record_interval || 60,
      record_limit: form.record_limit || 1440,
      recordable: form.recordable === '0' || form.recordable === 0 || form.recordable === false ? 0 : 1,
      history: [],
      snapshot: {}
    }

    await service.createNode(data)

    result.data = {
      id: data.id,
      index_id: data.index_id
    }
    ctx.body = result
  },

  // 快速批量添加节点：每项 { ip, port, user, password, key, label }
  async batchCreate(ctx) {
    const result = { status: 0, message: '成功', data: null }
    const form = ctx.request.body || {}
    const list = Array.isArray(form.servers) ? form.servers : []

    if (!list.length) {
      result.status = 400
      result.message = '没有可添加的服务器'
      ctx.body = result
      return
    }
    if (list.length > 200) {
      result.status = 400
      result.message = '单次最多快速添加 200 台服务器'
      ctx.body = result
      return
    }

    const created = []
    const skipped = []

    for (const item of list) {
      const ip = String(item.ip || '').trim()
      if (!ip || /\s/.test(ip) || ip.length > 255) {
        skipped.push({ ip, reason: 'IP/域名无效' })
        continue
      }
      const exists = await service.findAnyByIp(ip)
      if (exists) {
        skipped.push({ ip, reason: exists.discovered ? '已存在于待认领列表' : 'IP 已存在' })
        continue
      }

      const port = parseInt(item.port, 10)
      const data = {
        id: shortid.generate(),
        label: String(item.label || ip).trim() || ip,
        ip,
        location: '',
        isp: '',
        remark: form.remark || '快速添加',
        ssh_port: (port > 0 && port < 65536) ? port : 22,
        ssh_user: String(item.user || '').trim() || 'root',
        ssh_password: String(item.password || ''),
        ssh_key: String(item.key || ''),
        online: false,
        installed: false,
        time_response: 0,
        time_record: 0,
        update_interval: form.update_interval || 5,
        record_interval: form.record_interval || 60,
        record_limit: form.record_limit || 1440,
        recordable: 1,
        history: [],
        snapshot: {}
      }

      await service.createNode(data)
      created.push({ id: data.id, index_id: data.index_id, ip, label: data.label })
    }

    result.message = `成功添加 ${created.length} 台` + (skipped.length ? `，跳过 ${skipped.length} 台` : '')
    result.data = { created, skipped, total: list.length }
    ctx.body = result
  },

  async remove(ctx) {
    let result = {
      status: 0,
      message: '成功',
      data: null,
    }

    let id = ctx.params.id

    let success = await service.removeNodeById(id)
    if (success) {
      result.status = 0
      result.message = '删除成功'
    } else {
      result.status = 412
      result.message = '删除失败'
    }

    ctx.body = result
  }
}
