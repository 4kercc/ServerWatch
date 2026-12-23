const fs = require('fs')
const path = require('path')
const sqlite = require('../utils/db/sqlite')

const PKG_DIR = path.resolve(process.cwd(), 'packages')

function parseJson(value, fallback) {
  try {
    return typeof value === 'string' ? JSON.parse(value) : (value || fallback)
  } catch (e) {
    return fallback
  }
}

function mapPackage(row) {
  if (!row) return null
  return {
    id: row.id,
    filename: row.filename || '',
    stored_name: row.stored_name || '',
    size: parseInt(row.size, 10) || 0,
    sha256: row.sha256 || '',
    created_at: row.created_at || 0
  }
}

function mapPlaybook(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name || '',
    description: row.description || '',
    format: row.format || 'yaml',
    content: row.content || '',
    created_at: row.created_at || 0,
    updated_at: row.updated_at || 0
  }
}

function mapRun(row) {
  if (!row) return null
  const nodes = parseJson(row.nodes_json, [])
  return {
    id: row.id,
    playbook_id: row.playbook_id || 0,
    name: row.name || '',
    status: row.status || 'running',
    mode: row.mode || 'parallel',
    total: parseInt(row.total, 10) || 0,
    success: parseInt(row.success, 10) || 0,
    failed: parseInt(row.failed, 10) || 0,
    nodes,
    options: parseJson(row.options_json, {}),
    created_at: row.created_at || 0,
    finished_at: row.finished_at || 0
  }
}

module.exports = {
  PKG_DIR,

  pkgPath(storedName) {
    return path.join(PKG_DIR, path.basename(String(storedName || '')))
  },

  async listPackages() {
    await sqlite.init()
    return sqlite.queryAll('SELECT * FROM orch_packages ORDER BY created_at DESC').map(mapPackage)
  },

  async getPackage(id) {
    await sqlite.init()
    return mapPackage(sqlite.queryOne('SELECT * FROM orch_packages WHERE id = ?', [parseInt(id, 10) || 0]))
  },

  async findPackageByName(name) {
    await sqlite.init()
    const clean = path.basename(String(name || '').trim())
    return mapPackage(sqlite.queryOne(
      'SELECT * FROM orch_packages WHERE filename = ? OR stored_name = ? ORDER BY created_at DESC LIMIT 1',
      [clean, clean]
    ))
  },

  async createPackage({ filename, storedName, size, sha256 }) {
    await sqlite.init()
    fs.mkdirSync(PKG_DIR, { recursive: true })
    sqlite.execute(
      'INSERT INTO orch_packages (filename, stored_name, size, sha256, created_at) VALUES (?, ?, ?, ?, ?)',
      [filename, storedName, size || 0, sha256 || '', Date.now()]
    )
    const row = sqlite.queryOne('SELECT last_insert_rowid() as id')
    return this.getPackage(row ? row.id : 0)
  },

  async removePackage(id) {
    const pkg = await this.getPackage(id)
    if (!pkg) return null
    sqlite.execute('DELETE FROM orch_packages WHERE id = ?', [pkg.id])
    try { fs.unlinkSync(this.pkgPath(pkg.stored_name)) } catch (e) {}
    return pkg
  },

  async listPlaybooks() {
    await sqlite.init()
    return sqlite.queryAll('SELECT * FROM orch_playbooks ORDER BY updated_at DESC, id DESC').map(mapPlaybook)
  },

  async getPlaybook(id) {
    await sqlite.init()
    return mapPlaybook(sqlite.queryOne('SELECT * FROM orch_playbooks WHERE id = ?', [parseInt(id, 10) || 0]))
  },

  async savePlaybook({ id, name, description, format, content }) {
    await sqlite.init()
    const now = Date.now()
    const pid = parseInt(id, 10) || 0
    if (pid > 0) {
      sqlite.execute(
        'UPDATE orch_playbooks SET name = ?, description = ?, format = ?, content = ?, updated_at = ? WHERE id = ?',
        [name, description || '', format || 'yaml', content || '', now, pid]
      )
      return this.getPlaybook(pid)
    }
    sqlite.execute(
      'INSERT INTO orch_playbooks (name, description, format, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [name, description || '', format || 'yaml', content || '', now, now]
    )
    const row = sqlite.queryOne('SELECT last_insert_rowid() as id')
    return this.getPlaybook(row ? row.id : 0)
  },

  async removePlaybook(id) {
    await sqlite.init()
    sqlite.execute('DELETE FROM orch_playbooks WHERE id = ?', [parseInt(id, 10) || 0])
  },

  async listRuns(limit = 100) {
    await sqlite.init()
    const lim = Math.max(1, Math.min(500, parseInt(limit, 10) || 100))
    return sqlite.queryAll(`SELECT * FROM orch_runs ORDER BY id DESC LIMIT ${lim}`).map(mapRun)
  },

  async getRun(id) {
    await sqlite.init()
    return mapRun(sqlite.queryOne('SELECT * FROM orch_runs WHERE id = ?', [parseInt(id, 10) || 0]))
  },

  async createRun({ playbookId, name, mode, nodes, options }) {
    await sqlite.init()
    const now = Date.now()
    sqlite.execute(
      `INSERT INTO orch_runs (playbook_id, name, status, mode, total, success, failed, nodes_json, options_json, created_at, finished_at)
       VALUES (?, ?, 'running', ?, ?, 0, 0, ?, ?, ?, 0)`,
      [playbookId || 0, name || '', mode || 'parallel', nodes.length, JSON.stringify(nodes), JSON.stringify(options || {}), now]
    )
    const row = sqlite.queryOne('SELECT last_insert_rowid() as id')
    return row ? row.id : 0
  },

  async updateRun(id, patch = {}) {
    await sqlite.init()
    const cur = await this.getRun(id)
    if (!cur) return
    const next = Object.assign({}, cur, patch)
    let success = 0
    let failed = 0
    for (const n of next.nodes || []) {
      if (n.status === 'success') success++
      else if (['error', 'timeout', 'cancelled'].includes(n.status)) failed++
    }
    sqlite.execute(
      `UPDATE orch_runs SET status = ?, total = ?, success = ?, failed = ?, nodes_json = ?, finished_at = ? WHERE id = ?`,
      [
        next.status || 'running',
        next.total || (next.nodes || []).length,
        success,
        failed,
        JSON.stringify(next.nodes || []),
        next.finished_at || 0,
        parseInt(id, 10) || 0
      ]
    )
  },

  async markStaleRunning() {
    await sqlite.init()
    sqlite.execute(
      `UPDATE orch_runs SET status = 'cancelled', finished_at = ? WHERE status = 'running'`,
      [Date.now()]
    )
  },

  async removeRun(id) {
    await sqlite.init()
    sqlite.execute('DELETE FROM orch_runs WHERE id = ?', [parseInt(id, 10) || 0])
  }
}
