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
    target: row.target || '',
    total_hosts: row.total_hosts || 0,
    critical: row.critical || 0,
    high: row.high || 0,
    medium: row.medium || 0,
    low: row.low || 0,
    info: row.info || 0,
    summary,
    error: row.error || ''
  }
}

module.exports = {
  async create({ filename, triggerType, target }) {
    await sqlite.init()
    sqlite.execute(
      'INSERT INTO vuln_reports (filename, created_at, trigger_type, status, target) VALUES (?, ?, ?, ?, ?)',
      [String(filename || ''), Date.now(), String(triggerType || 'manual'), 'running', String(target || '')]
    )
    const row = sqlite.queryOne('SELECT last_insert_rowid() as id')
    return row ? row.id : 0
  },

  async finish(id, { status, totalHosts, critical, high, medium, low, info, summary, error }) {
    await sqlite.init()
    sqlite.execute(
      `UPDATE vuln_reports SET status = ?, total_hosts = ?, critical = ?, high = ?, medium = ?, low = ?, info = ?, summary = ?, error = ?
       WHERE id = ?`,
      [
        String(status || 'ready'),
        parseInt(totalHosts, 10) || 0,
        parseInt(critical, 10) || 0,
        parseInt(high, 10) || 0,
        parseInt(medium, 10) || 0,
        parseInt(low, 10) || 0,
        parseInt(info, 10) || 0,
        JSON.stringify(summary || {}),
        String(error || ''),
        parseInt(id, 10) || 0
      ]
    )
  },

  async get(id) {
    await sqlite.init()
    return parseRow(sqlite.queryOne('SELECT * FROM vuln_reports WHERE id = ?', [parseInt(id, 10) || 0]))
  },

  async list(limit = 5000) {
    await sqlite.init()
    const rows = sqlite.queryAll('SELECT * FROM vuln_reports ORDER BY created_at DESC LIMIT ?', [parseInt(limit, 10) || 5000])
    return rows.map(parseRow)
  },

  async remove(id) {
    await sqlite.init()
    const report = parseRow(sqlite.queryOne('SELECT * FROM vuln_reports WHERE id = ?', [parseInt(id, 10) || 0]))
    if (!report) return null
    sqlite.execute('DELETE FROM vuln_reports WHERE id = ?', [report.id])
    return report
  },

  async hasScheduledSince(timestamp) {
    await sqlite.init()
    const row = sqlite.queryOne(
      "SELECT id FROM vuln_reports WHERE trigger_type = 'scheduled' AND created_at >= ? LIMIT 1",
      [parseInt(timestamp, 10) || 0]
    )
    return Boolean(row)
  },

  async markStaleRunning() {
    await sqlite.init()
    sqlite.execute(
      "UPDATE vuln_reports SET status = 'error', error = '服务重启导致扫描中断' WHERE status = 'running'"
    )
  }
}
