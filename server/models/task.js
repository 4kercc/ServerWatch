const fs = require('fs')
const path = require('path')
const sqlite = require('../utils/db/sqlite')

const RUNNING_STALE_MS = 120 * 1000 // 探针执行中的任务超过该时长未回传则重新排队
const MAX_ATTEMPTS = 2
const TASK_FILE_DIR = path.resolve(process.cwd(), 'task_files')
const UPLOAD_TMP_DIR = path.join(TASK_FILE_DIR, '.uploads')

function parseRow(row) {
  if (!row) return null
  let payload = {}
  try {
    payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload || {})
  } catch (e) {
    payload = {}
  }
  return {
    id: row.id,
    batch_id: row.batch_id || '',
    node_id: row.node_id,
    type: row.type,
    payload,
    status: row.status || 'pending',
    output: row.output || '',
    error: row.error || '',
    attempts: row.attempts || 0,
    created_at: row.created_at || 0,
    started_at: row.started_at || 0,
    finished_at: row.finished_at || 0
  }
}

function agentRemoteExecAllowed() {
  // Agent 任务通道默认开放（与 SSH 等价），由 security_policy.agent_readonly 控制；所有命令入口统一过高危拦截
  try {
    const cfg = require('../config').data() || {}
    return !(cfg.security_policy && cfg.security_policy.agent_readonly === true)
  } catch (e) {
    return true
  }
}

module.exports = {
  agentRemoteExecAllowed,

  // 服务启动监听前执行：清理上次进程退出前未完成的历史任务（只删临时任务文件，绝不删除 packages/ 包库原件）
  async quarantine() {
    await sqlite.init()
    const now = Date.now()
    sqlite.execute(
      "UPDATE node_tasks SET status = 'cancelled', error = '主控重启，启动前未完成的历史任务已清理（请重新下发）', finished_at = ? WHERE status IN ('pending', 'running')",
      [now]
    )
    // 仅清理临时 task_files 目录下的文件，包库文件保留
    const files = sqlite.queryAll('SELECT token, path FROM task_files')
    for (const f of files) {
      try {
        if (f.path && path.resolve(f.path).startsWith(path.resolve(TASK_FILE_DIR) + path.sep)) fs.unlinkSync(f.path)
      } catch (e) {}
    }
    sqlite.execute('DELETE FROM task_files')
    await sqlite.flushSync()
  },
  async createTask({ batchId, nodeId, type, payload }) {
    if (!agentRemoteExecAllowed()) return 0
    // 纵深防御：命令未经过控制器高危守卫确认标记时，入库前再做一次规则扫描，命中即拒绝入队
    if (type === 'exec' || type === 'upload') {
      const cmd = payload && payload.command ? String(payload.command) : ''
      if (cmd && !(payload && payload.guard_verified === true)) {
        const commandGuard = require('../utils/command_guard')
        const check = commandGuard.inspectCommand(cmd)
        if (check.blocked) {
          throw new Error('Agent 命令命中高危拦截规则，未通过二次确认，已拒绝入队: ' + (check.reasons || []).join(', '))
        }
      }
    }
    await sqlite.init()
    sqlite.execute(
      'INSERT INTO node_tasks (batch_id, node_id, type, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [String(batchId || ''), String(nodeId), String(type), JSON.stringify(payload || {}), 'pending', Date.now()]
    )
    const row = sqlite.queryOne('SELECT last_insert_rowid() as id')
    return row ? row.id : 0
  },

  // 原子领取该节点最早的一条待执行任务 (同时把超时未回传的 running 任务重新排队)
  async takePendingTask(nodeId) {
    if (!agentRemoteExecAllowed()) return null
    await sqlite.init()
    const now = Date.now()

    const stale = sqlite.queryAll(
      "SELECT id, attempts, type FROM node_tasks WHERE node_id = ? AND status = 'running' AND started_at > 0 AND started_at < ?",
      [String(nodeId), now - 24 * 3600 * 1000]
    )
    for (const t of stale) {
      // 文件任务可能传输数 GB，允许更长的执行窗口
      const limit = t.type === 'upload' ? 6 * 3600 * 1000 : RUNNING_STALE_MS
      const row = sqlite.queryOne('SELECT started_at FROM node_tasks WHERE id = ?', [t.id])
      if (!row || now - row.started_at < limit) continue
      if ((t.attempts || 0) >= MAX_ATTEMPTS) {
        sqlite.execute(
          "UPDATE node_tasks SET status = 'error', error = ?, finished_at = ? WHERE id = ?",
          ['探针执行中断或超时（已重试 ' + MAX_ATTEMPTS + ' 次）', now, t.id]
        )
      } else {
        sqlite.execute("UPDATE node_tasks SET status = 'pending', started_at = 0 WHERE id = ?", [t.id])
      }
    }

    const row = sqlite.queryOne(
      "SELECT * FROM node_tasks WHERE node_id = ? AND status = 'pending' ORDER BY id ASC LIMIT 1",
      [String(nodeId)]
    )
    if (!row) return null

    sqlite.execute(
      "UPDATE node_tasks SET status = 'running', started_at = ?, attempts = attempts + 1 WHERE id = ?",
      [now, row.id]
    )
    row.status = 'running'
    row.started_at = now
    row.attempts = (row.attempts || 0) + 1
    return parseRow(row)
  },

  async getTask(id) {
    await sqlite.init()
    return parseRow(sqlite.queryOne('SELECT * FROM node_tasks WHERE id = ?', [parseInt(id, 10) || 0]))
  },

  async getTasksByBatch(batchId) {
    await sqlite.init()
    return sqlite.queryAll('SELECT * FROM node_tasks WHERE batch_id = ? ORDER BY id ASC', [String(batchId || '')]).map(parseRow)
  },

  async completeTask(id, status, output, error) {
    await sqlite.init()
    const now = Date.now()
    sqlite.execute(
      `UPDATE node_tasks SET status = ?, output = ?, error = ?, finished_at = ?
       WHERE id = ? AND status IN ('pending', 'running')`,
      [String(status), String(output || ''), String(error || ''), now, parseInt(id, 10) || 0]
    )
    return true
  },

  async cancelBatch(batchId) {
    await sqlite.init()
    sqlite.execute(
      `UPDATE node_tasks SET status = 'cancelled', error = '任务已被手动中断', finished_at = ?
       WHERE batch_id = ? AND status IN ('pending', 'running')`,
      [Date.now(), String(batchId || '')]
    )
  },

  async createFile({ token, filename, filePath, size, batchId }) {
    if (!agentRemoteExecAllowed()) return
    await sqlite.init()
    sqlite.execute(
      'INSERT OR REPLACE INTO task_files (token, filename, path, size, batch_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [String(token), String(filename || ''), String(filePath), parseInt(size, 10) || 0, String(batchId || ''), Date.now()]
    )
  },

  async getFile(token) {
    if (!agentRemoteExecAllowed()) return null
    await sqlite.init()
    const row = sqlite.queryOne('SELECT * FROM task_files WHERE token = ?', [String(token || '')])
    if (!row) return null
    return {
      token: row.token,
      filename: row.filename || '',
      path: row.path || '',
      size: row.size || 0,
      batch_id: row.batch_id || '',
      created_at: row.created_at || 0
    }
  },

  // 任务文件使用完毕后立即清理，避免 5GB/多节点场景长期占用磁盘
  async removeFile(token) {
    await sqlite.init()
    const row = sqlite.queryOne('SELECT path FROM task_files WHERE token = ?', [String(token || '')])
    sqlite.execute('DELETE FROM task_files WHERE token = ?', [String(token || '')])
    if (row && row.path) {
      try { fs.unlinkSync(row.path) } catch (e) {}
    }
  },

  // 清理过期任务与临时文件 (默认保留 24 小时，便于排查)
  async cleanup(ttlMs = 24 * 3600 * 1000) {
    await sqlite.init()
    const now = Date.now()
    const cutoff = now - ttlMs

    // 超过 24 小时仍未领取/仍未回传的任务标记失败，避免服务器重启后执行陈旧命令
    sqlite.execute(
      "UPDATE node_tasks SET status = 'error', error = '任务已过期（超过 24 小时未完成）', finished_at = ? WHERE status IN ('pending', 'running') AND created_at < ?",
      [now, cutoff]
    )
    sqlite.execute("DELETE FROM node_tasks WHERE finished_at > 0 AND finished_at < ?", [cutoff])

    const files = sqlite.queryAll('SELECT token, path FROM task_files WHERE created_at < ?', [cutoff])
    for (const f of files) {
      try { if (f.path && path.resolve(f.path).startsWith(path.resolve(TASK_FILE_DIR) + path.sep)) fs.unlinkSync(f.path) } catch (e) {}
    }
    sqlite.execute('DELETE FROM task_files WHERE created_at < ?', [cutoff])

    // 清理未完成分片上传残留的 .part 文件
    try {
      if (fs.existsSync(UPLOAD_TMP_DIR)) {
        for (const name of fs.readdirSync(UPLOAD_TMP_DIR)) {
          const p = path.join(UPLOAD_TMP_DIR, name)
          try {
            if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p)
          } catch (e) {}
        }
      }
    } catch (e) {}

    return files.length
  }
}
