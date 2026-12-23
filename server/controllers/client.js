const service = require('./../models/node')
const taskService = require('./../models/task')
const config = require('./../config')
const fs = require('fs')
const crypto = require('crypto')
const _ = require('../utils/_')
const format = require('../utils/format')
const { safeOrigin } = require('../utils/origin')
const path = require('path')
const shortid = require('shortid')
const staticData = require('../static_assets')

// 嗅探安装阶段缓存的地理位置元数据 (install.sh 一次性上报，按 IP 供 push 通道预填充位置/运营商)
const pendingMeta = {}

// 与 /client/update 一致的数据字段顺序 (末位追加 hostname，向后兼容旧探针)
const dataFields = ['uptime','sessions','processes','processes_array','file_handles','file_handles_limit','os_kernel','os_name','os_arch','cpu_name','cpu_cores','cpu_freq','ram_total','ram_usage','swap_total','swap_usage','disk_array','disk_total','disk_usage','connections','nic','ipv4','ipv6','rx','tx','rx_gap','tx_gap','load','load_cpu','load_io','hostname']

// 解析探针源 IP：优先本机直连 socket IP (防伪造 X-Forwarded-For 污染分流)，
// 仅当来源为内网/回环地址 (判定经过反代) 时才采信 X-Forwarded-For / X-Real-IP
function getSourceIp(ctx) {
  const raw = (ctx.ip || ctx.request.ip || '').replace(/^::ffff:/, '')
  const isPrivate = /^127\.|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^::1$|^localhost$/.test(raw)
  if (isPrivate) {
    const fwd = (ctx.get('x-forwarded-for') || ctx.request.headers['x-real-ip'] || '').split(',')[0].trim().replace(/^::ffff:/, '')
    if (fwd) return fwd
  }
  return raw
}

// 将探针上报的 base64 字段串解析为快照对象
function parseSnapshot(data) {
  const ds = String(data).split(' ')
  const snapshot = {}
  for (let i = 0; i < ds.length; i++) {
    if (dataFields[i]) {
      snapshot[dataFields[i]] = ds[i] ? _.base64(ds[i]) : ''
    }
  }
  format.parseInt(snapshot, ['cpu_cores','ram_total','ram_usage','swap_total','swap_usage','disk_total','disk_usage','rx','tx','rx_gap','tx_gap','sessions','file_handles','file_handles_limit','connections','processes'])
  snapshot.timestamp = Date.now()
  return snapshot
}

const createInterval = (v)=>{
  if(/\*/.test(v)){
    return '("'+v+'")'
  }else{
    const step = parseInt(v) || 5
    const count = Math.floor(60 / step)
    const items = []
    for (let j = 0; j < count; j++) {
      items.push(`* * * * * sleep ${j * step};`)
    }
    return '("' + items.join('" "') + '")'
  }
}

function getShellContent(name) {
  let content = ''
  if (staticData && staticData.shellScripts && staticData.shellScripts[name]) {
    content = staticData.shellScripts[name]
  } else {
    const searchPaths = [
      path.join(__dirname, '../shell', name),
      path.resolve(process.cwd(), 'shell', name)
    ]
    for (const p of searchPaths) {
      if (fs.existsSync(p)) {
        content = fs.readFileSync(p, 'utf8')
        break
      }
    }
  }
  // 确保输出至 Linux 客户端执行的脚本 100% 过滤掉 Windows \r 回车符
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

// Shell 单引号安全转义
function shq(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "'\\''") + "'"
}

// base64 结果编码为 application/x-www-form-urlencoded 安全字符
function urlSafeBase64(text) {
  return Buffer.from(String(text || ''), 'utf8').toString('base64')
    .replace(/\+/g, '%2B')
    .replace(/\//g, '%2F')
    .replace(/=+$/g, '')
}

const MAX_TASK_OUTPUT_CHARS = 128 * 1024

/**
 * 为探针生成一条待执行任务的 Shell 脚本。
 * 探针在心跳响应中收到以 #SERVERWATCH-TASK 开头的脚本后，在关闭锁 fd 的子 shell 中执行，
 * 执行完成再 POST 回 /client/task/:token/result 上报结果。
 */
function buildTaskScript(ctx, token, task) {
  const host = safeOrigin(ctx)
  const resultUrl = host + '/client/task/' + encodeURIComponent(token) + '/result'
  const p = task.payload || {}
  const taskId = parseInt(task.id, 10) || 0

  const report = (statusExpr, outExpr, extra) => `
__SW_STATUS=${statusExpr}
__SW_OUT=$(printf '%s' ${outExpr} | head -c ${MAX_TASK_OUTPUT_CHARS})
__SW_OUT_B64=$(printf '%s' "$__SW_OUT" | base64 | tr -d '\\n' | sed 's/+/%2B/g; s/\\//%2F/g; s/=//g')
if command -v curl >/dev/null 2>&1; then
  curl -s --max-time 25 --cacert "\${SW_DIR:-$HOME/.serverwatch}/serverwatch-ca.pem" --tlsv1.2 -d "task_id=${taskId}&status=$__SW_STATUS&output_b64=$__SW_OUT_B64&rc=\${__SW_RC:-0}${extra || ''}" ${shq(resultUrl)} >/dev/null 2>&1
elif command -v wget >/dev/null 2>&1; then
  wget -q -O /dev/null -T 25 --ca-certificate="\${SW_DIR:-$HOME/.serverwatch}/serverwatch-ca.pem" --post-data "task_id=${taskId}&status=$__SW_STATUS&output_b64=$__SW_OUT_B64&rc=\${__SW_RC:-0}${extra || ''}" ${shq(resultUrl)} >/dev/null 2>&1
fi
`

  if (task.type === 'upload') {
    const dest = path.posix.join(p.remoteDir || '/tmp', p.filename || 'file')
    const mode = (parseInt(p.mode, 10) || 0o644).toString(8).padStart(4, '0')
    const fileUrl = host + '/client/taskfile/' + encodeURIComponent(p.fileToken || '')
    const postCmd = String(p.command || '').trim()
    const postCmdB64 = Buffer.from(postCmd, 'utf8').toString('base64')
    const postCmdTimeout = parseInt(p.commandTimeout, 10) || 0
    const postCmdTimeoutLine = postCmdTimeout > 0
      ? `      if command -v timeout >/dev/null 2>&1; then __SW_CTO="timeout ${postCmdTimeout}s"; fi`
      : ''
    // 上传成功后才执行后续部署命令；上传失败分支不会进入此段，实现自动跳过
    const postExecBlock = postCmd ? `
    __SW_CMD=$(printf '%s' "$__SW_CMD_B64" | base64 -d 2>/dev/null)
${postCmdTimeoutLine}
    __SW_COUT=$(\${SW_SUDO:-} \${__SW_CTO:-} bash -c "$__SW_CMD" 2>&1)
    __SW_RC=$?
    __SW_COUT=$(printf '%s' "$__SW_COUT" | head -c ${MAX_TASK_OUTPUT_CHARS})
    __SW_OUT="$__SW_OUT
[部署命令] $__SW_COUT"
    __SW_PHASE="exec"
    if [ "$__SW_RC" = "124" ]; then
      __SW_STATUS="timeout"
    elif [ "$__SW_RC" != "0" ]; then
      __SW_STATUS="error"
    fi` : ''

    return `#SERVERWATCH-TASK
__SW_TASK_ID=${taskId}
__SW_DEST=${shq(dest)}
__SW_URL=${shq(fileUrl)}
__SW_CMD_B64=${shq(postCmdB64)}
__SW_PHASE="upload"
__SW_TMP="$SW_DIR/.taskfile.${taskId}"
\${SW_SUDO:-} mkdir -p "$(dirname "$__SW_DEST")" 2>/dev/null
if command -v curl >/dev/null 2>&1; then
  curl -s -f --cacert "\${SW_DIR:-$HOME/.serverwatch}/serverwatch-ca.pem" --tlsv1.2 --max-time 7200 -o "$__SW_TMP" "$__SW_URL"; __SW_RC=$?
elif command -v wget >/dev/null 2>&1; then
  wget -q -O "$__SW_TMP" -T 7200 --ca-certificate="\${SW_DIR:-$HOME/.serverwatch}/serverwatch-ca.pem" "$__SW_URL"; __SW_RC=$?
else
  __SW_RC=127
fi
if [ "$__SW_RC" = "0" ] && [ -f "$__SW_TMP" ]; then
  __SW_SIZE=$(wc -c < "$__SW_TMP" | tr -d ' ')
  if \${SW_SUDO:-} mkdir -p "$(dirname "$__SW_DEST")" 2>/dev/null && \${SW_SUDO:-} mv -f "$__SW_TMP" "$__SW_DEST" 2>/dev/null; then
    \${SW_SUDO:-} chmod ${mode} "$__SW_DEST" 2>/dev/null
    __SW_STATUS="success"
    __SW_OUT="已上传 $__SW_SIZE 字节 → $__SW_DEST"${postExecBlock}
  else
    __SW_STATUS="error"
    __SW_OUT="写入目标路径失败: $__SW_DEST"
  fi
else
  __SW_SIZE=0
  __SW_STATUS="error"
  __SW_OUT="下载文件失败 (rc=$__SW_RC)"
fi
__SW_OUT_B64=$(printf '%s' "$__SW_OUT" | base64 | tr -d '\\n' | sed 's/+/%2B/g; s/\\//%2F/g; s/=//g')
if command -v curl >/dev/null 2>&1; then
  curl -s --max-time 25 --cacert "\${SW_DIR:-$HOME/.serverwatch}/serverwatch-ca.pem" --tlsv1.2 -d "task_id=${taskId}&status=$__SW_STATUS&output_b64=$__SW_OUT_B64&size=\${__SW_SIZE:-0}&phase=\${__SW_PHASE:-upload}&rc=\${__SW_RC:-0}" ${shq(resultUrl)} >/dev/null 2>&1
elif command -v wget >/dev/null 2>&1; then
  wget -q -O /dev/null -T 25 --ca-certificate="\${SW_DIR:-$HOME/.serverwatch}/serverwatch-ca.pem" --post-data "task_id=${taskId}&status=$__SW_STATUS&output_b64=$__SW_OUT_B64&size=\${__SW_SIZE:-0}&phase=\${__SW_PHASE:-upload}&rc=\${__SW_RC:-0}" ${shq(resultUrl)} >/dev/null 2>&1
fi
rm -f "$__SW_TMP" 2>/dev/null
`
  }

  const cmdB64 = Buffer.from(String(p.command || ''), 'utf8').toString('base64')
  const timeoutSec = parseInt(p.timeout, 10) || 0
  const timeoutPrefix = timeoutSec > 0
    ? `if command -v timeout >/dev/null 2>&1; then __SW_TO="timeout ${timeoutSec}s"; fi`
    : ''

  return `#SERVERWATCH-TASK
__SW_TASK_ID=${taskId}
${timeoutPrefix}
__SW_CMD=$(printf '%s' ${shq(cmdB64)} | base64 -d 2>/dev/null)
__SW_OUT=$(\${SW_SUDO:-} \${__SW_TO:-} bash -c "$__SW_CMD" 2>&1)
__SW_RC=$?
if [ "$__SW_RC" = "124" ]; then
  __SW_STATUS="timeout"
elif [ "$__SW_RC" = "0" ]; then
  __SW_STATUS="success"
else
  __SW_STATUS="error"
fi
${report('"$__SW_STATUS"', '"$__SW_OUT"')}
`
}

module.exports = {

  // 已停用的旧式一键管道安装：引导管理员下载受控离线安装包（需登录）
  async caBundle(ctx) {
    const pki = require('../utils/pki')
    const AdmZip = require('adm-zip')
    const fsx = require('fs')
    const p = pki.caPaths()
    if (!fsx.existsSync(p.publicCa)) { ctx.status = 404; ctx.body = { status: 404, message: 'CA 未配置' }; return }
    const zip = new AdmZip()
    zip.addFile('serverwatch-ca.pem', fsx.readFileSync(p.publicCa))
    zip.addFile('ca.sha256', Buffer.from(pki.sha256OfFile(p.publicCa) + String.fromCharCode(10)))
    zip.addFile('agent.sh', Buffer.from(getShellContent('agent.sh'), 'utf8'))
    zip.addFile('install.sh', Buffer.from(getShellContent('install.sh'), 'utf8'))
    ctx.type = 'application/zip'
    ctx.set('Cache-Control', 'no-store')
    ctx.set('Content-Disposition', 'attachment; filename="serverwatch-ca-and-installer.zip"')
    ctx.body = zip.toBuffer()
  },

  async install(ctx) {
    ctx.status = 410
    ctx.type = "text/plain; charset=utf-8"
    ctx.body = "ServerWatch 已停止明文管道安装。请管理员登录控制台下载离线安装包后通过受信渠道分发安装。" + String.fromCharCode(10)
  },

  async uninstall(ctx) {
    const sh = getShellContent('uninstall.sh')
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = sh
  },

  // 仅允许登录管理员下载离线安装包（ZIP：install.sh、agent.sh、CA 公证书、CA 指纹、安装说明）
  async installPackage(ctx) {
    const id = ctx.params.id
    const node = await service.getNodeById(id)
    if (!node) {
      ctx.status = 404
      ctx.body = { status: 404, message: '节点不存在，无法生成专属安装包' }
      return
    }
    const pki = require('../utils/pki')
    const fsx = require('fs')
    const pathx = require('path')
    const AdmZip = require('adm-zip')

    const p = pki.caPaths()
    const certCheck = pki.verifyServerCert({})
    if (!fsx.existsSync(p.publicCa) || !certCheck.ok) {
      ctx.status = 500
      ctx.body = { status: 500, message: '主控 CA 未就绪或证书校验未通过，请管理员先执行 setup-tls' }
      return
    }

    const caPem = fsx.readFileSync(p.publicCa)
    const caSha256 = pki.sha256OfFile(p.publicCa)
    const endpoint = safeOrigin(ctx)
    const zip = new AdmZip()
    zip.addFile('install.sh', Buffer.from(getShellContent('install.sh'), 'utf8'))
    zip.addFile('agent.sh', Buffer.from(getShellContent('agent.sh'), 'utf8'))
    zip.addFile('uninstall.sh', Buffer.from(getShellContent('uninstall.sh'), 'utf8'))
    zip.addFile('serverwatch-ca.pem', caPem)
    zip.addFile('ca.sha256', Buffer.from(caSha256 + String.fromCharCode(10)))
    // 包含节点专属令牌的本地参数文件（仅用于受控离线分发）
    zip.addFile('node-token.txt', Buffer.from(String(node.id) + String.fromCharCode(10)))
    zip.addFile('README.txt', Buffer.from([
      'ServerWatch 监控探针离线安装包（HTTPS 专用 CA + 高危命令拦截）',
      '',
      '主控地址: ' + endpoint,
      'CA SHA256 指纹: ' + caSha256,
      '',
      '安全要求：',
      '1. 本压缩包含节点专属上报令牌和主控 CA，请通过企业受信运维渠道（内网文件服务器/堡垒机/配置管理）分发到目标机，不要经外部聊天工具传输。',
      '2. 安装前请通过独立渠道核对该包 SHA256 与主控公布的指纹一致。',
      '3. 在目标机解压后以 root 执行：',
      '   bash install.sh --endpoint "' + endpoint + '" --ca-file ./serverwatch-ca.pem --ca-sha256 "' + caSha256 + '" --token "$(cat ./node-token.txt)"',
      '4. 该探针通过 HTTPS 专用 CA 上报监控指标，并支持一键命令/文件下发（受主控高危命令拦截保护）。',
      '5. 更新已有旧探针：使用面板「探针一键升级」或重新执行本包 install.sh 即可原子替换。',
      ''
    ].join(String.fromCharCode(10)), 'utf8'))

    ctx.type = 'application/zip'
    ctx.set('Cache-Control', 'no-store')
    ctx.set('Content-Disposition', 'attachment; filename="serverwatch-agent-' + String(node.index_id || 'pkg') + '.zip"')
    ctx.body = zip.toBuffer()
  },

  // 旧探针自更新请求：返回非脚本标记文本，阻止其无条件替换，提示改用受控离线安装包
  async agent(ctx) {
    // 如果是浏览器/管理员直接获取（Accept 含 zip 或查询 dl=1），重定向到受控包接口由路由鉴权处理
    ctx.status = 410
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = 'legacy self-update disabled; use one-click agent upgrade or offline package'
  },

  async update(ctx){
    let {token , data , ver , sudo} = ctx.request.body || {}

    let doc = await service.hasNode( token )
    if(doc){
      if (!data) {
        ctx.status = 400
        ctx.body = 'missing data'
        return
      }
      let snapshot = parseSnapshot(data)
      // 探针版本号 (新探针携带；旧探针缺省 0，用于判断是否支持任务通道)
      snapshot.agent_version = parseInt(ver, 10) || 0
      // sudo 任务模式：1 表示探针任务通过 sudo -n 以 root 执行
      snapshot.agent_sudo = parseInt(sudo, 10) === 1 ? 1 : 0
      await service.record(token , snapshot)

      ctx.type = 'text/plain; charset=utf-8'
      // 优先检查是否有「一键探针迁移」队列中的迁移脚本
      try {
        const agentMigrate = require('./agentmigrate')
        if (agentMigrate.isMigrationWindowActive()) {
          const migScript = agentMigrate.takeMigrationForUpdate(token, getSourceIp(ctx))
          if (migScript) { ctx.body = migScript; return }
        }
      } catch (e) {}
      const task = taskService.agentRemoteExecAllowed() ? await taskService.takePendingTask(token) : null
      if (task) {
        ctx.body = buildTaskScript(ctx, token, task)
      } else {
        ctx.body = 'success'
      }
    }else{
      ctx.body = 'miss token'
      ctx.status = 403
    }

  },

  // 探针回传任务执行结果
  async taskResult(ctx){
    const token = ctx.params.token
    const body = ctx.request.body || {}
    if (!(await service.hasNode(token))) {
      ctx.status = 403
      ctx.body = 'miss token'
      return
    }

    const taskId = parseInt(body.task_id, 10) || 0
    const task = await taskService.getTask(taskId)
    if (!task || task.node_id !== String(token)) {
      ctx.status = 404
      ctx.body = 'task not found'
      return
    }

    let status = ['success', 'error', 'timeout', 'cancelled'].includes(body.status) ? body.status : 'error'
    let output = ''
    try {
      output = body.output_b64 ? Buffer.from(String(body.output_b64), 'base64').toString('utf8') : String(body.output || '')
    } catch (e) {
      output = ''
    }
    output = output.slice(0, MAX_TASK_OUTPUT_CHARS)

    let error = ''
    const phase = body.phase === 'exec' ? 'exec' : (task.type === 'upload' ? 'upload' : 'exec')
    if (status === 'timeout') {
      error = phase === 'exec' ? '部署命令执行超时' : '文件上传超时'
    } else if (status === 'error') {
      if (phase === 'upload') {
        error = '文件上传失败'
      } else {
        const rc = parseInt(body.rc, 10)
        error = Number.isFinite(rc) && rc !== 0 ? ('命令退出码 ' + rc) : '命令执行失败'
      }
    }

    // 文件任务：校验探针实际写入的字节数与下发文件大小一致
    if (task.type === 'upload' && status === 'success') {
      const expected = parseInt(task.payload && task.payload.size, 10) || 0
      const actual = parseInt(body.size, 10) || 0
      if (expected > 0 && actual !== expected) {
        status = 'error'
        error = `文件大小校验失败: 期望 ${expected} 字节 / 实际 ${actual} 字节`
      }
    }

    await taskService.completeTask(taskId, status, output, error)
    ctx.body = 'OK'
  },

  // 探针拉取文件下发任务对应的临时文件
  async taskFile(ctx){
    const file = await taskService.getFile(ctx.params.token)
    if (!file || !file.path || !fs.existsSync(file.path)) {
      ctx.status = 404
      ctx.body = 'file not found'
      return
    }
    ctx.type = 'application/octet-stream'
    ctx.set('Content-Length', String(file.size || 0))
    ctx.set('Content-Disposition', 'attachment; filename="' + encodeURIComponent(file.filename || 'file') + '"')
    ctx.body = fs.createReadStream(file.path)
  },

  // ============ 自动嗅探推送通道 (零接触发现) ============
  // 携带全局嗅探密钥的免 Token 上报通道：服务端按源 IP 自动归档分流
  //  1. 全新服务器 → 自动登记为"待认领"嗅探节点
  //  2. 已待认领   → 仅刷新实时快照
  //  3. 已认领 (push_source=1) → 完整入库；若开启 sync_token 则下发正式 Token 供探针自动切换托管通道
  async push(ctx){
    const cfg = config.data()
    const key = ctx.params.key
    const expected = String(cfg.discover_key || '')

    // 常数时间比较，防时序侧信道
    const keyOk = expected.length > 0
      && expected.length === String(key || '').length
      && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(key || '')))
    let legacyWindowMode = false
    if (!keyOk) {
      const agentMigrate = require('./agentmigrate')
      if (agentMigrate.isMigrationWindowActive() && agentMigrate.acceptLegacyDiscoverKey(String(key || ''))) {
        legacyWindowMode = true
      } else {
        ctx.status = 403
        ctx.body = 'invalid key'
        return
      }
    }

    let { data } = ctx.request.body || {}
    if (!data) {
      ctx.status = 400
      ctx.body = 'missing data'
      return
    }

    const snapshot = parseSnapshot(data)

    // 源 IP 识别：socket 直连优先，内网来源 (反代) 时采信转发头，最后回退探针自报地址
    let srcIp = getSourceIp(ctx)
    if (!srcIp || srcIp === '::1') {
      srcIp = (snapshot.ipv4 || '').split(',')[0].trim()
    }

    if (!srcIp) {
      ctx.body = 'OK'
      return
    }

    // 已封禁来源 IP：拒绝通过嗅探通道再次注册或上报
    if (await service.isIpBanned(srcIp)) {
      ctx.status = 403
      ctx.body = 'banned'
      return
    }

    if (legacyWindowMode) {
      const agentMigrate = require('./agentmigrate')
      agentMigrate.noteLegacyContact('push', srcIp)
      const existing = await service.findAnyByIp(srcIp)
      if (existing) {
        ctx.body = 'TOKEN ' + existing.id
      } else {
        ctx.body = 'OK'
      }
      return
    }

    // 1. 已存在待认领嗅探节点：仅刷新快照
    const pending = await service.findDiscoveredPendingByIp(srcIp)
    if (pending) {
      await service.updateDiscoveredSnapshot(pending.id, snapshot)
      ctx.body = 'OK'
      return
    }

    // 2. 已认领的推送分流节点：完整入库 (按 record_interval 归档时序)
    const bound = await service.findPushBoundByIp(srcIp)
    if (bound) {
      service.record(bound.id, snapshot)
      // 开启密钥同步：下发正式专属 Token，探针将自动切换到托管上报通道
      ctx.body = bound.sync_token ? ('TOKEN ' + bound.id) : 'OK'
      return
    }

    // 3. 全新服务器：自动登记为待认领嗅探节点 (合并安装阶段缓存的地理位置元数据)
    const meta = pendingMeta[srcIp] || {}
    delete pendingMeta[srcIp]
    const curNow = Date.now()
    await service.createNode({
      id: shortid.generate(),
      label: snapshot.hostname || snapshot.os_name || ('待认领 ' + srcIp),
      ip: srcIp,
      hostname: snapshot.hostname || '',
      location: meta.location || '',
      isp: meta.isp || '',
      remark: '嗅探自动发现',
      discovered: true,
      online: true,
      installed: false,
      time_response: curNow,
      snapshot
    })
    ctx.body = 'OK'
  },

  // 探针卸载通知：仅将该节点标记为未安装与离线状态，杜绝通过该无认证接口恶意物理删除节点数据
  async remove(ctx){
    let id = ctx.params.id
    if (id && await service.hasNode(id)) {
      await service.updateNodeById(id, {
        installed: false,
        online: false
      })
      ctx.body = 'success'
    } else {
      ctx.status = 404
      ctx.body = 'node not found'
    }
  }
}
