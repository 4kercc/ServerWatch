const sqlite = require('../utils/db/sqlite')

function parseRow(row) {
  if (!row) return null
  let summary = {}
  try {
    summary = typeof row.summary === 'string' ? JSON.parse(row.summary) : (row.summary || {})
  } catch (e) {
    summary = {}
  }
  return {
    id: row.id,
    filename: row.filename || '',
    created_at: row.created_at || 0,
    trigger_type: row.trigger_type || 'manual',
    status: row.status || 'running',
    total: row.total || 0,
    ok_count: row.ok_count || 0,
    warn_count: row.warn_count || 0,
    fail_count: row.fail_count || 0,
    summary,
    error: row.error || ''
  }
}

module.exports = {
  async create({ filename, triggerType }) {
    await sqlite.init()
    sqlite.execute(
      'INSERT INTO inspection_reports (filename, created_at, trigger_type, status) VALUES (?, ?, ?, ?)',
      [String(filename || ''), Date.now(), String(triggerType || 'manual'), 'running']
    )
    const row = sqlite.queryOne('SELECT last_insert_rowid() as id')
    return row ? row.id : 0
  },

  async finish(id, { status, total, okCount, warnCount, failCount, summary, error }) {
    await sqlite.init()
    sqlite.execute(
      `UPDATE inspection_reports SET status = ?, total = ?, ok_count = ?, warn_count = ?, fail_count = ?, summary = ?, error = ?
       WHERE id = ?`,
      [
        String(status || 'ready'),
        parseInt(total, 10) || 0,
        parseInt(okCount, 10) || 0,
        parseInt(warnCount, 10) || 0,
        parseInt(failCount, 10) || 0,
        JSON.stringify(summary || {}),
        String(error || ''),
        parseInt(id, 10) || 0
      ]
    )
  },

  async get(id) {
    await sqlite.init()
    return parseRow(sqlite.queryOne('SELECT * FROM inspection_reports WHERE id = ?', [parseInt(id, 10) || 0]))
  },

  async list(limit = 30) {
    await sqlite.init()
    const rows = sqlite.queryAll('SELECT * FROM inspection_reports ORDER BY created_at DESC LIMIT ?', [parseInt(limit, 10) || 30])
    return rows.map(parseRow)
  },

  async remove(id) {
    await sqlite.init()
    const report = parseRow(sqlite.queryOne('SELECT * FROM inspection_reports WHERE id = ?', [parseInt(id, 10) || 0]))
    if (!report) return null
    sqlite.execute('DELETE FROM inspection_reports WHERE id = ?', [report.id])
    return report
  },

  async hasScheduledSince(timestamp) {
    await sqlite.init()
    const row = sqlite.queryOne(
      "SELECT id FROM inspection_reports WHERE trigger_type = 'scheduled' AND created_at >= ? LIMIT 1",
      [parseInt(timestamp, 10) || 0]
    )
    return Boolean(row)
  },

  // 服务器重启后，将残留的 running 报告标记为失败，避免前端一直转圈
  async markStaleRunning() {
    await sqlite.init()
    sqlite.execute(
      "UPDATE inspection_reports SET status = 'error', error = '服务重启导致巡检中断' WHERE status = 'running'"
    )
  },

  async cleanupOld(keep = 30) {
    await sqlite.init()
    const rows = sqlite.queryAll('SELECT * FROM inspection_reports ORDER BY created_at DESC')
    const stale = rows.slice(Math.max(0, parseInt(keep, 10) || 30))
    return stale.map(parseRow)
  }
}
