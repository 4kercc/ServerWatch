const { Client } = require('ssh2')
const path = require('path')
const fs = require('fs')
const vault = require('./vault')

// 仅在建立连接前一刻解密凭据；若值是密文但无法解密，直接报错，禁止把密文当作密码发送
function resolvePlainAuth(node) {
  const out = { ssh_password: '', ssh_key: '' }
  const decrypt = (val, field) => {
    if (!val) return ''
    const v = String(val)
    if (!vault.isEncrypted(v)) return v
    try { return vault.decryptSecret(v, 'node:' + (node.id || node.node_id || '') + ':' + field) }
    catch (e) { throw new Error('SSH 凭据解密失败（主密钥不匹配或数据损坏）') }
  }
  out.ssh_password = decrypt(node.ssh_password, 'ssh_password')
  out.ssh_key = decrypt(node.ssh_key, 'ssh_key')
  return out
}

// 单机输出上限，防止恶意/异常命令把内存打爆
const MAX_OUTPUT_CHARS = 256 * 1024

/**
 * 在单台目标机上执行 Shell 命令
 * @param {Object} node     节点元信息 (ip / ssh_port / ssh_user / ssh_password / ssh_key)
 * @param {String} command  要执行的 Shell 命令
 * @param {Number} timeoutSec 命令执行超时秒数，0 表示不限制
 * @returns {{ promise: Promise<Object>, cancel: Function }}
 */
function execOnNode(node, command, timeoutSec = 10) {
  let client = null
  let stream = null
  let timer = null
  let finished = false
  let cancelFn = () => {}

  const promise = new Promise((resolve) => {
    const startedAt = Date.now()
    let output = ''
    let truncated = false

    const finish = (status, error) => {
      if (finished) return
      finished = true
      if (timer) { clearTimeout(timer); timer = null }
      try { if (stream) stream.close() } catch (e) {}
      try { if (client) client.end() } catch (e) {}
      resolve({
        status,
        output: output.trim(),
        error: error || '',
        duration_ms: Date.now() - startedAt
      })
    }

    cancelFn = (reason) => finish('cancelled', reason || '任务已被手动中断')

    const append = (chunk) => {
      if (truncated) return
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      if (output.length + text.length > MAX_OUTPUT_CHARS) {
        output += text.slice(0, Math.max(0, MAX_OUTPUT_CHARS - output.length))
        output += '\n...[输出超过 256KB 已截断]'
        truncated = true
      } else {
        output += text
      }
    }

    const host = (node.ip || '').trim()
    if (!host) return finish('error', '节点尚未获取 IP，无法 SSH 连接')
    const auth = resolvePlainAuth(node)
    if (!auth.ssh_password && !auth.ssh_key) {
      return finish('error', '未配置 SSH 凭据，请先在该节点的编辑页填写密码或私钥')
    }

    const conn = {
      host,
      port: node.ssh_port || 22,
      username: node.ssh_user || 'root',
      readyTimeout: 12000,
      keepaliveInterval: 5000,
      keepaliveCountMax: 2
    }
    if (auth.ssh_password) {
      conn.password = auth.ssh_password
    } else {
      conn.privateKey = auth.ssh_key
    }

    client = new Client()

    client.on('ready', () => {
      if (finished) return
      client.exec(command, (err, s) => {
        if (finished) return
        if (err) return finish('error', '命令执行失败: ' + err.message)
        stream = s

        if (timeoutSec > 0) {
          timer = setTimeout(() => {
            finish('timeout', `命令执行超时 (${timeoutSec}s)`)
          }, timeoutSec * 1000)
        }

        s.on('data', append)
        if (s.stderr) s.stderr.on('data', append)
        s.on('error', (e) => finish('error', '命令流异常: ' + e.message))
        s.on('close', (code, signal) => {
          if (finished) return
          if (code === 0 && !signal) {
            finish('success', '')
          } else {
            finish('error', `命令退出码 ${code}${signal ? ' (' + signal + ')' : ''}`)
          }
        })
      })
    })

    client.on('error', (err) => {
      finish('error', 'SSH 连接失败: ' + err.message)
    })

    client.on('close', () => {
      // 连接被对端关闭且命令尚未正常结束时，给出明确提示
      if (!finished) finish('error', 'SSH 连接已断开')
    })

    try {
      client.connect(conn)
    } catch (e) {
      finish('error', 'SSH 连接异常: ' + e.message)
    }
  })

  return {
    promise,
    cancel: (reason) => cancelFn(reason)
  }
}

// 递归创建远端目录 (已存在则跳过)
function ensureRemoteDir(sftp, dir, cb) {
  const parts = String(dir || '/').split('/').filter(Boolean)
  let current = ''
  const step = (i) => {
    if (i >= parts.length) return cb(null)
    current += '/' + parts[i]
    sftp.stat(current, (err) => {
      if (!err) return step(i + 1)
      sftp.mkdir(current, { mode: 0o755 }, (mkdirErr) => {
        // 并发创建时可能已被其他进程建好，忽略已存在错误
        if (mkdirErr && !/exist/i.test(mkdirErr.message)) return cb(mkdirErr)
        step(i + 1)
      })
    })
  }
  step(0)
}

/**
 * 通过 SFTP 向单台目标机上传文件
 * @param {Object} node     节点元信息 (ip / ssh_port / ssh_user / ssh_password / ssh_key)
 * @param {Object} options  { filename, data(Buffer), remoteDir, mode }
 * @param {Number} timeoutSec 传输超时秒数，0 表示不限制
 * @returns {{ promise: Promise<Object>, cancel: Function }}
 */
function uploadToNode(node, options, timeoutSec = 30) {
  let client = null
  let timer = null
  let finished = false
  let cancelFn = () => {}

  const filename = String((options && options.filename) || '')
  const data = (options && options.data) || Buffer.alloc(0)
  const localPath = String((options && options.localPath) || '')
  const remoteDir = path.posix.normalize(String((options && options.remoteDir) || '/tmp'))
  const mode = Number.isInteger(options && options.mode) ? options.mode : 0o644
  let expectedSize = parseInt(options && options.size, 10) || data.length

  const promise = new Promise((resolve) => {
    const startedAt = Date.now()

    const finish = (status, output, error) => {
      if (finished) return
      finished = true
      if (timer) { clearTimeout(timer); timer = null }
      try { if (client) client.end() } catch (e) {}
      resolve({
        status,
        output: output || '',
        error: error || '',
        duration_ms: Date.now() - startedAt,
        bytes: expectedSize
      })
    }

    cancelFn = (reason) => finish('cancelled', '', reason || '任务已被手动中断')

    const host = (node.ip || '').trim()
    if (!host) return finish('error', '', '节点尚未获取 IP，无法 SSH 连接')
    if (!node.ssh_password && !node.ssh_key) {
      return finish('error', '', '未配置 SSH 凭据，请先在该节点的编辑页填写密码或私钥')
    }
    if (!filename) return finish('error', '', '缺少目标文件名')
    if (!data.length && !localPath) return finish('error', '', '文件内容为空')
    if (localPath) {
      try {
        const st = fs.statSync(localPath)
        if (!st.size) return finish('error', '', '文件内容为空')
        expectedSize = st.size
      } catch (e) {
        return finish('error', '', '读取本地文件失败: ' + e.message)
      }
    }

    const conn = {
      host,
      port: node.ssh_port || 22,
      username: node.ssh_user || 'root',
      readyTimeout: 12000,
      keepaliveInterval: 5000,
      keepaliveCountMax: 2
    }
    const auth = resolvePlainAuth(node)
    if (auth.ssh_password) {
      conn.password = auth.ssh_password
    } else {
      conn.privateKey = auth.ssh_key
    }

    client = new Client()

    client.on('ready', () => {
      if (finished) return
      client.sftp((err, sftp) => {
        if (finished) return
        if (err) return finish('error', '', 'SFTP 初始化失败: ' + err.message)

        if (timeoutSec > 0) {
          timer = setTimeout(() => finish('timeout', '', `文件传输超时 (${timeoutSec}s)`), timeoutSec * 1000)
        }

        ensureRemoteDir(sftp, remoteDir, (dirErr) => {
          if (finished) return
          if (dirErr) return finish('error', '', '创建远端目录失败: ' + dirErr.message)

          const remotePath = path.posix.join(remoteDir, filename)

          // 回读远端文件大小，确保传输完整
          const verify = () => {
            if (finished) return
            sftp.stat(remotePath, (statErr, stats) => {
              if (finished) return
              if (statErr) return finish('error', '', '上传后无法读取远端文件状态: ' + statErr.message)
              if (stats.size !== expectedSize || expectedSize <= 0) {
                return finish('error', '', `文件大小校验失败: 本地 ${expectedSize} 字节 / 远端 ${stats.size} 字节`)
              }
              finish('success', `已上传 ${expectedSize} 字节 → ${remotePath} (${mode.toString(8).padStart(4, '0')})`)
            })
          }

          // 大文件走 fastPut 流式传输，避免把 5GB 文件读入内存
          if (localPath) {
            sftp.fastPut(localPath, remotePath, {
              mode,
              concurrency: 16,
              chunkSize: 32768
            }, (putErr) => {
              if (finished) return
              if (putErr) return finish('error', '', '写入远端文件失败: ' + putErr.message)
              verify()
            })
            return
          }

          let writeStream
          try {
            writeStream = sftp.createWriteStream(remotePath, { mode })
          } catch (e) {
            return finish('error', '', '创建远端文件失败: ' + e.message)
          }

          writeStream.on('error', (e) => finish('error', '', '写入远端文件失败: ' + e.message))
          writeStream.on('close', verify)
          writeStream.end(data)
        })
      })
    })

    client.on('error', (err) => {
      finish('error', '', 'SSH 连接失败: ' + err.message)
    })

    client.on('close', () => {
      if (!finished) finish('error', '', 'SSH 连接已断开')
    })

    try {
      client.connect(conn)
    } catch (e) {
      finish('error', '', 'SSH 连接异常: ' + e.message)
    }
  })

  return {
    promise,
    cancel: (reason) => cancelFn(reason)
  }
}



module.exports = { execOnNode, uploadToNode }

/**
 * 在已建立的 SSH client 上执行命令（供编排任务单连接复用）
 */
function execOnClient(client, command, timeoutSec = 0) {
  let stream = null
  let timer = null
  let finished = false
  let cancelFn = () => {}

  const promise = new Promise((resolve) => {
    const startedAt = Date.now()
    let output = ''
    let truncated = false

    const finish = (status, error) => {
      if (finished) return
      finished = true
      if (timer) { clearTimeout(timer); timer = null }
      try { if (stream) stream.close() } catch (e) {}
      resolve({ status, output: output.trim(), error: error || '', duration_ms: Date.now() - startedAt })
    }

    cancelFn = (reason) => finish('cancelled', reason || '任务已被手动中断')

    const append = (chunk) => {
      if (truncated) return
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      if (output.length + text.length > MAX_OUTPUT_CHARS) {
        output += text.slice(0, Math.max(0, MAX_OUTPUT_CHARS - output.length)) + '\n...[输出已截断]'
        truncated = true
      } else {
        output += text
      }
    }

    try {
      client.exec(command, (err, s) => {
        if (finished) return
        if (err) return finish('error', '命令执行失败: ' + err.message)
        stream = s
        if (timeoutSec > 0) {
          timer = setTimeout(() => finish('timeout', `命令执行超时 (${timeoutSec}s)`), timeoutSec * 1000)
        }
        s.on('data', append)
        if (s.stderr) s.stderr.on('data', append)
        s.on('error', (e) => finish('error', '命令流异常: ' + e.message))
        s.on('close', (code, signal) => {
          if (finished) return
          if (code === 0 && !signal) finish('success', '')
          else finish('error', `命令退出码 ${code}${signal ? ' (' + signal + ')' : ''}`)
        })
      })
    } catch (e) {
      finish('error', '命令执行异常: ' + e.message)
    }
  })

  return { promise, cancel: (r) => cancelFn(r) }
}

/**
 * 在已建立的 SSH client 上通过 SFTP 上传本地文件（供编排任务复用连接）
 */
function uploadOnClient(client, options, timeoutSec = 600) {
  let sftp = null
  let timer = null
  let finished = false
  let cancelFn = () => {}

  const localPath = String(options.localPath || '')
  const remoteDir = path.posix.normalize(String(options.remoteDir || '/tmp'))
  const filename = path.posix.basename(String(options.filename || path.posix.basename(localPath)))
  const mode = Number.isInteger(options.mode) ? options.mode : 0o644
  let expectedSize = parseInt(options.size, 10) || 0

  const promise = new Promise((resolve) => {
    const startedAt = Date.now()
    const finish = (status, output, error) => {
      if (finished) return
      finished = true
      if (timer) { clearTimeout(timer); timer = null }
      try { if (sftp) sftp.end() } catch (e) {}
      resolve({ status, output: output || '', error: error || '', duration_ms: Date.now() - startedAt, bytes: expectedSize })
    }
    cancelFn = (reason) => finish('cancelled', '', reason || '任务已被手动中断')

    try {
      const st = fs.statSync(localPath)
      expectedSize = st.size
    } catch (e) {
      return finish('error', '', '读取本地包文件失败: ' + e.message)
    }

    if (timeoutSec > 0) timer = setTimeout(() => finish('timeout', '', `文件传输超时 (${timeoutSec}s)`), timeoutSec * 1000)

    try {
      client.sftp((err, s) => {
        if (finished) return
        if (err) return finish('error', '', 'SFTP 初始化失败: ' + err.message)
        sftp = s
        ensureRemoteDir(sftp, remoteDir, (dirErr) => {
          if (finished) return
          if (dirErr) return finish('error', '', '创建远端目录失败: ' + dirErr.message)
          const remotePath = path.posix.join(remoteDir, filename)
          sftp.fastPut(localPath, remotePath, { mode, concurrency: 16, chunkSize: 32768 }, (putErr) => {
            if (finished) return
            if (putErr) return finish('error', '', '写入远端文件失败: ' + putErr.message)
            sftp.chmod(remotePath, mode, () => {
              if (finished) return
              sftp.stat(remotePath, (statErr, stats) => {
                if (finished) return
                if (statErr || stats.size !== expectedSize) return finish('error', '', '远端文件大小校验失败')
                finish('success', `已上传 ${expectedSize} 字节 → ${remotePath}`)
              })
            })
          })
        })
      })
    } catch (e) {
      finish('error', '', 'SFTP 异常: ' + e.message)
    }
  })

  return { promise, cancel: (r) => cancelFn(r) }
}

/**
 * 单台机器长连接会话：整个编排（多步骤、多次上传+命令）复用一个 SSH 连接
 */
function createSshSession(node) {
  const client = new Client()
  let connected = false
  let closed = false

  const ready = new Promise((resolve) => {
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!ok) connected = false
      resolve(ok)
    }

    const timer = setTimeout(() => done(false), 15000)
    client.once('ready', () => { connected = true; done(true) })
    client.once('error', () => done(false))
    client.once('close', () => { connected = false; done(false) })

    try {
      const conn = {
        host: (node.ip || '').trim(),
        port: node.ssh_port || 22,
        username: node.ssh_user || 'root',
        readyTimeout: 12000,
        keepaliveInterval: 5000,
        keepaliveCountMax: 2
      }
      if (!conn.host) return done(false)
      const auth = resolvePlainAuth(node)
      if (auth.ssh_password) conn.password = auth.ssh_password
      else conn.privateKey = auth.ssh_key
      client.connect(conn)
    } catch (e) {
      done(false)
    }
  })

  return {
    client,
    get connected() { return connected && !closed },
    ready,
    exec(command, timeoutSec = 0) {
      return execOnClient(client, command, timeoutSec)
    },
    upload(options, timeoutSec = 600) {
      return uploadOnClient(client, options, timeoutSec)
    },
    close() {
      closed = true
      try { client.end() } catch (e) {}
    }
  }
}

module.exports = { execOnNode, uploadToNode, createSshSession, execOnClient, uploadOnClient }
