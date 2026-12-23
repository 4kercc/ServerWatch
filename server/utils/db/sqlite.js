const initSqlJs = require('sql.js')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const staticData = require('../../static_assets')
const vault = require('../vault')

const dbPath = path.join(path.resolve(process.env.SERVERWATCH_DATA_DIR || process.cwd()), 'serverwatch.db')

let SQL = null
let db = null
let isDirty = false
let saveTimer = null

function atomicWriteDb(file, buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex')
  const fd = fs.openSync(tmp, 'w', 0o600)
  try { fs.writeFileSync(fd, buffer); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try { fs.chmodSync(tmp, 0o600) } catch (e) {}
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch (e) {}
}

function scheduleSave() {
  isDirty = true
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    if (isDirty && db) {
      try {
        atomicWriteDb(dbPath, Buffer.from(db.export()))
        isDirty = false
      } catch (err) {
        console.error('[SQLite] 原子落盘失败:', err.message)
      }
    }
  }, 1000)
}

function flushSync() {
  if (isDirty && db) {
    atomicWriteDb(dbPath, Buffer.from(db.export()))
    isDirty = false
  }
}

// 退出进程时同步落盘
process.on('exit', flushSync)
process.on('SIGINT', () => { flushSync(); process.exit(0) })
process.on('SIGTERM', () => { flushSync(); process.exit(0) })

// 辅助方法：将 SQL 执行结果转换为对象数组
function queryAll(sql, params = []) {
  if (!db) return []
  const stmt = db.prepare(sql)
  if (params && params.length > 0) {
    stmt.bind(params)
  }
  const results = []
  while (stmt.step()) {
    results.push(stmt.getAsObject())
  }
  stmt.free()
  return results
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params)
  return rows.length > 0 ? rows[0] : null
}

function execute(sql, params = []) {
  if (!db) return
  if (params && params.length > 0) {
    const stmt = db.prepare(sql)
    stmt.run(params)
    stmt.free()
  } else {
    db.run(sql)
  }
  scheduleSave()
}

// 同步/异步初始化方法
let initPromise = null
async function init() {
  if (db) return db
  if (initPromise) return initPromise
  initPromise = initInternal().catch((err) => { initPromise = null; throw err })
  return initPromise
}

async function initInternal() {
  const sqlConfig = {}
  if (staticData && staticData.wasmBinaryBase64) {
    sqlConfig.wasmBinary = Buffer.from(staticData.wasmBinaryBase64, 'base64')
  }
  SQL = await initSqlJs(sqlConfig)
  if (fs.existsSync(dbPath)) {
    let buf
    try { buf = fs.readFileSync(dbPath) } catch (e) { throw new Error('无法读取数据库文件，拒绝以空库覆盖:' + e.message) }
    if (buf.length < 16 || buf.toString('ascii', 0, 15) !== 'SQLite format 3') {
      throw new Error('数据库文件头非法或已损坏，拒绝以空库覆盖:' + dbPath)
    }
    try {
      db = new SQL.Database(buf)
      db.exec('SELECT count(*) FROM sqlite_master')
    } catch (e) {
      throw new Error('数据库加载失败，拒绝以空库覆盖:' + e.message)
    }
  } else {
    db = new SQL.Database()
  }
  // 初始化基础表结构
  db.run(`
    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      ip TEXT DEFAULT '',
      location TEXT DEFAULT '',
      isp TEXT DEFAULT '',
      remark TEXT DEFAULT '',
      installed INTEGER DEFAULT 0,
      online INTEGER DEFAULT 0,
      time_response INTEGER DEFAULT 0,
      time_record INTEGER DEFAULT 0,
      update_interval INTEGER DEFAULT 5,
      record_interval INTEGER DEFAULT 60,
      record_limit INTEGER DEFAULT 1440,
      recordable INTEGER DEFAULT 1,
      discovered INTEGER DEFAULT 0,
      push_source INTEGER DEFAULT 0,
      sync_token INTEGER DEFAULT 0,
      hostname TEXT DEFAULT '',
      snapshot TEXT DEFAULT '{}',
      created_at INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS node_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      data TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS banned_ips (
      ip TEXT PRIMARY KEY,
      reason TEXT DEFAULT '',
      created_at INTEGER DEFAULT 0
    );

    -- 探针任务通道：服务端通过探针心跳响应下发任务，探针执行后回传结果
    CREATE TABLE IF NOT EXISTS node_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT DEFAULT '',
      node_id TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT DEFAULT '{}',
      status TEXT DEFAULT 'pending',
      output TEXT DEFAULT '',
      error TEXT DEFAULT '',
      attempts INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT 0,
      started_at INTEGER DEFAULT 0,
      finished_at INTEGER DEFAULT 0
    );

    -- 探针文件下发任务对应的临时文件元数据 (探针凭 token 拉取)
    CREATE TABLE IF NOT EXISTS task_files (
      token TEXT PRIMARY KEY,
      filename TEXT DEFAULT '',
      path TEXT DEFAULT '',
      size INTEGER DEFAULT 0,
      batch_id TEXT DEFAULT '',
      created_at INTEGER DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_node_tasks_node_status ON node_tasks(node_id, status);
    CREATE INDEX IF NOT EXISTS idx_node_tasks_batch ON node_tasks(batch_id);

    -- 巡检报告：一键/定时生成，HTML 文件落盘，元数据入库
    CREATE TABLE IF NOT EXISTS inspection_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT DEFAULT '',
      created_at INTEGER DEFAULT 0,
      trigger_type TEXT DEFAULT 'manual',
      status TEXT DEFAULT 'running',
      total INTEGER DEFAULT 0,
      ok_count INTEGER DEFAULT 0,
      warn_count INTEGER DEFAULT 0,
      fail_count INTEGER DEFAULT 0,
      summary TEXT DEFAULT '{}',
      error TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_inspection_created ON inspection_reports(created_at DESC);

    -- 漏洞扫描报告：调用 sbscan 生成 JSON，再渲染为 HTML 落盘
    CREATE TABLE IF NOT EXISTS vuln_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT DEFAULT '',
      created_at INTEGER DEFAULT 0,
      trigger_type TEXT DEFAULT 'manual',
      status TEXT DEFAULT 'running',
      target TEXT DEFAULT '',
      total_hosts INTEGER DEFAULT 0,
      critical INTEGER DEFAULT 0,
      high INTEGER DEFAULT 0,
      medium INTEGER DEFAULT 0,
      low INTEGER DEFAULT 0,
      info INTEGER DEFAULT 0,
      summary TEXT DEFAULT '{}',
      error TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_vuln_created ON vuln_reports(created_at DESC);

    -- 任务编排：主控包库 + 多子任务编排模板 + 执行记录（按 IP 自动分派子任务）
    CREATE TABLE IF NOT EXISTS orch_packages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      size INTEGER DEFAULT 0,
      sha256 TEXT DEFAULT '',
      created_at INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS orch_playbooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      format TEXT DEFAULT 'yaml',
      content TEXT DEFAULT '',
      created_at INTEGER DEFAULT 0,
      updated_at INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS orch_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playbook_id INTEGER DEFAULT 0,
      name TEXT DEFAULT '',
      status TEXT DEFAULT 'running',
      mode TEXT DEFAULT 'parallel',
      total INTEGER DEFAULT 0,
      success INTEGER DEFAULT 0,
      failed INTEGER DEFAULT 0,
      nodes_json TEXT DEFAULT '[]',
      options_json TEXT DEFAULT '{}',
      created_at INTEGER DEFAULT 0,
      finished_at INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_orch_runs_created ON orch_runs(created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_node_history_node_time ON node_history(node_id, timestamp);
  `)

  // 为旧表平滑升级添加 index_id 列 (若不存在)
  try {
    db.run(`ALTER TABLE nodes ADD COLUMN index_id INTEGER;`)
  } catch(e) {}

  // 自动发现体系平滑升级列：
  // discovered  = 1 表示嗅探推送发现、待管理员认领的节点
  // push_source = 1 表示该节点由嗅探推送通道持续供数 (按 IP 分流)
  // sync_token  = 1 表示认领时开启了"密钥自动同步"，推送响应将下发正式 Token 供探针自动切换
  try { db.run(`ALTER TABLE nodes ADD COLUMN discovered INTEGER DEFAULT 0;`) } catch(e) {}
  try { db.run(`ALTER TABLE nodes ADD COLUMN push_source INTEGER DEFAULT 0;`) } catch(e) {}
  try { db.run(`ALTER TABLE nodes ADD COLUMN sync_token INTEGER DEFAULT 0;`) } catch(e) {}
  try { db.run(`ALTER TABLE nodes ADD COLUMN hostname TEXT DEFAULT '';`) } catch(e) {}

  // SSH 批量命令下发凭据平滑升级列 (仅管理员接口可读写，列表接口绝不返回密码/私钥)：
  // ssh_port     INTEGER 默认 22
  // ssh_user     TEXT    默认 root
  // ssh_password TEXT    登录密码 (与私钥二选一)
  // ssh_key      TEXT    OpenSSH/PEM 私钥内容
  try { db.run(`ALTER TABLE nodes ADD COLUMN ssh_port INTEGER DEFAULT 22;`) } catch(e) {}
  try { db.run(`ALTER TABLE nodes ADD COLUMN ssh_user TEXT DEFAULT 'root';`) } catch(e) {}
  try { db.run(`ALTER TABLE nodes ADD COLUMN ssh_password TEXT DEFAULT '';`) } catch(e) {}
  try { db.run(`ALTER TABLE nodes ADD COLUMN ssh_key TEXT DEFAULT '';`) } catch(e) {}

  // 创建 index_id 索引
  try {
    db.run(`CREATE INDEX IF NOT EXISTS idx_nodes_index_id ON nodes(index_id);`)
  } catch(e) {}

  // 创建 IP 路由索引 (嗅探推送按 IP 分流高频查询)
  try {
    db.run(`CREATE INDEX IF NOT EXISTS idx_nodes_ip ON nodes(ip);`)
  } catch(e) {}

  // 为缺少 index_id 的历史节点初始化顺序序号 (1, 2, 3...)
  try {
    const existing = queryAll('SELECT id, created_at FROM nodes ORDER BY created_at ASC')
    let seq = 1
    for (const item of existing) {
      db.run('UPDATE nodes SET index_id = ? WHERE id = ? AND (index_id IS NULL OR index_id = 0)', [seq++, item.id])
    }
  } catch(e) {}

  // 修复并确保所有节点的 recordable 默认全部开启 (recordable = 1)
  try {
    db.run(`UPDATE nodes SET recordable = 1 WHERE recordable IS NULL OR recordable = 0;`)
  } catch(e) {}

  // SSH 凭据静态加密迁移：先备份原库（受限权限），迁移后用 VACUUM 清理空闲页明文
  try {
    const encRows = queryAll("SELECT id, ssh_password, ssh_key FROM nodes WHERE (ssh_password != '' AND ssh_password NOT LIKE 'enc:v1:%') OR (ssh_key != '' AND ssh_key NOT LIKE 'enc:v1:%')")
    if (encRows.length) {
      const bdir = path.join(path.dirname(dbPath), '.secure-backups', 'pre-enc-' + new Date().toISOString().replace(/[:.]/g, '-'))
      fs.mkdirSync(bdir, { recursive: true, mode: 0o700 })
      try { fs.chmodSync(bdir, 0o700) } catch (e) {}
      atomicWriteDb(path.join(bdir, 'legacy-plain.db'), Buffer.from(db.export()))
      for (const row of encRows) {
        const ep = row.ssh_password && !String(row.ssh_password).startsWith('enc:v1:') ? vault.encryptSecret(row.ssh_password, 'node:' + row.id + ':ssh_password') : (row.ssh_password || '')
        const ek = row.ssh_key && !String(row.ssh_key).startsWith('enc:v1:') ? vault.encryptSecret(row.ssh_key, 'node:' + row.id + ':ssh_key') : (row.ssh_key || '')
        db.run('UPDATE nodes SET ssh_password = ?, ssh_key = ? WHERE id = ?', [ep, ek, row.id])
      }
      try { db.run('VACUUM') } catch (e) {}
      atomicWriteDb(dbPath, Buffer.from(db.export()))
      isDirty = false
    }
  } catch (e) {
    throw new Error('SSH 凭据加密迁移失败，拒绝继续启动:' + e.message)
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
  if (isDirty) flushSync()
  try { fs.chmodSync(dbPath, 0o600) } catch (e) {}
  return db
}

module.exports = {
  init,
  queryAll,
  queryOne,
  execute,
  flushSync
}
