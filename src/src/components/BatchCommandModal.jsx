import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  X, Terminal, Play, Square, CheckCircle2, XCircle, Clock, Loader2,
  Download, Search, ShieldCheck, ShieldAlert, Server as ServerIcon,
  UploadCloud, FileUp, FileText, Trash2, Bot, KeyRound
} from 'lucide-react'

const PRESETS = [
  { label: '🐧 查看内核版本 (uname -r)', value: 'uname -r' },
  { label: '🖥️ 查看操作系统发行版本', value: 'cat /etc/os-release || cat /etc/redhat-release' },
  { label: '💻 查看 CPU 硬件型号', value: "lscpu | grep 'Model name' || grep 'model name' /proc/cpuinfo | head -n 1" },
  { label: '💾 查看磁盘使用率 (df -h)', value: 'df -h' },
  { label: '🧠 查看内存使用情况 (free -h)', value: 'free -h' },
  { label: '⏱️ 查看运行时间与平均负载 (uptime)', value: 'uptime' },
  { label: '🔌 查看系统监听端口 (ss/netstat)', value: 'ss -tuln || netstat -tuln' },
  { label: '🚨 查看启动失败的系统服务', value: 'systemctl --failed --no-pager' }
]

const CMD_TIMEOUT_OPTIONS = [
  { label: '∞ 无限 (适合安装/长耗时任务)', value: 0 },
  { label: '3 秒 (极速)', value: 3 },
  { label: '5 秒 (推荐)', value: 5 },
  { label: '10 秒 (复杂命令)', value: 10 },
  { label: '20 秒 (长耗时)', value: 20 },
  { label: '60 秒', value: 60 }
]

const UPLOAD_TIMEOUT_OPTIONS = [
  { label: '60 秒 (小文件)', value: 60 },
  { label: '300 秒 (中等文件)', value: 300 },
  { label: '900 秒 (较大文件)', value: 900 },
  { label: '1800 秒 (推荐，GB 级)', value: 1800 },
  { label: '3600 秒', value: 3600 },
  { label: '∞ 无限 (超大文件)', value: 0 }
]

const FILE_MODES = [
  { label: '0644 普通文件 (默认)', value: '0644' },
  { label: '0755 可执行脚本', value: '0755' },
  { label: '0600 敏感配置 (仅所有者)', value: '0600' },
  { label: '0640 组内可读', value: '0640' }
]

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024 // 5GB

const STATUS_META = {
  pending: { text: '等待下发', cls: 'bg-muted text-muted-foreground border-border', icon: Clock },
  running: { text: '执行中', cls: 'bg-blue-500/10 text-blue-400 border-blue-500/30', icon: Loader2 },
  success: { text: '成功', cls: 'bg-emerald-500/10 text-emerald-500 border-emerald-500/30', icon: CheckCircle2 },
  error: { text: '失败', cls: 'bg-red-500/10 text-red-500 border-red-500/30', icon: XCircle },
  timeout: { text: '超时', cls: 'bg-amber-500/10 text-amber-500 border-amber-500/30', icon: Clock },
  cancelled: { text: '已中断', cls: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30', icon: Square }
}

function nodeKey(n) {
  return n.index_id || n.id
}

// IP 排序值：IPv4 转数字，空 IP 排最后，IPv6/域名按字符串比较
function ipSortValue(ip) {
  const s = String(ip || '').trim()
  if (!s) return null
  const parts = s.split('.')
  if (parts.length === 4 && parts.every(p => /^\d+$/.test(p))) {
    return parts.reduce((acc, p) => acc * 256 + (parseInt(p, 10) || 0), 0)
  }
  return s
}

// 节点可用通道：SSH 凭据 / 新版探针任务通道 (agent_version >= 2) / 旧版探针
function getCapability(n) {
  const hasSsh = Boolean(n.ssh_ready)
  const ver = parseInt((n.snapshot || {}).agent_version, 10) || 0
  const hasAgent = Boolean(n.installed) && ver >= 2
  const legacyAgent = Boolean(n.installed) && ver < 2
  const sudoMode = parseInt((n.snapshot || {}).agent_sudo, 10) === 1
  return { hasSsh, hasAgent, legacyAgent, ver, sudoMode }
}

function formatBytes(n) {
  if (!n) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

export default function BatchCommandModal({ open, onClose, nodes = [] }) {
  const [guardCfgOpen, setGuardCfgOpen] = useState(false)
  const [guardCfg, setGuardCfg] = useState({ enabled: true, mode: 'blacklist', black: [], white: [], builtin: [] })
  const [guardBlackText, setGuardBlackText] = useState('')
  const [guardWhiteText, setGuardWhiteText] = useState('')
  const [guardSaving, setGuardSaving] = useState(false)
  const [guardNotice, setGuardNotice] = useState('')
  const [confirmPrompt, setConfirmPrompt] = useState(null)

  const askConfirm = (data) => new Promise((resolve) => {
    setConfirmPrompt({ reasons: data.reasons || [], preview: data.preview || '', resolve })
  })

  const openGuardSettings = async () => {
    setGuardCfgOpen(true)
    setGuardNotice('')
    try {
      const r = await fetch('/api/batch/guard', { headers: { Authorization: localStorage.getItem('token') || '' } })
      const j = await r.json()
      if (j && j.data) {
        setGuardCfg(j.data)
        setGuardBlackText((j.data.black || []).join('\n'))
        setGuardWhiteText((j.data.white || []).join('\n'))
      }
    } catch (e) {}
  }

  const saveGuardSettings = async () => {
    setGuardSaving(true)
    try {
      const r = await fetch('/api/batch/guard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: localStorage.getItem('token') || '' },
        body: JSON.stringify({
          enabled: guardCfg.enabled,
          mode: guardCfg.mode,
          black: guardBlackText,
          white: guardWhiteText
        })
      })
      const j = await r.json()
      if (j && j.status === 0) setGuardNotice('拦截规则已保存并立即生效')
      else setGuardNotice(j.message || '保存失败')
    } catch (e) {
      setGuardNotice('保存失败')
    } finally {
      setGuardSaving(false)
    }
  }

  const [tab, setTab] = useState('command') // command | file
  const [transportMode, setTransportMode] = useState('auto') // auto | ssh | agent
  const [selected, setSelected] = useState(() => new Set())
  const [search, setSearch] = useState('')
  const [locationFilter, setLocationFilter] = useState('all')
  const [sortMode, setSortMode] = useState('ip_asc') // default | name_asc | ip_asc | ip_desc
  const [onlineOnly, setOnlineOnly] = useState(false)

  // 命令下发状态
  const [preset, setPreset] = useState('')
  const [timeoutSec, setTimeoutSec] = useState(5)
  const [command, setCommand] = useState('')

  // 文件下发状态
  const [file, setFile] = useState(null)
  const [remoteName, setRemoteName] = useState('')
  const [remoteDir, setRemoteDir] = useState('/tmp')
  const [fileMode, setFileMode] = useState('0644')
  const [uploadTimeout, setUploadTimeout] = useState(1800)
  const [postCommand, setPostCommand] = useState('')
  const [postCommandTimeout, setPostCommandTimeout] = useState(10)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [uploadStage, setUploadStage] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const [preparing, setPreparing] = useState(false)

  // 通用运行态
  const [running, setRunning] = useState(false)
  const [results, setResults] = useState([])
  const [summary, setSummary] = useState(null)
  const [resultSearch, setResultSearch] = useState('')
  const [error, setError] = useState('')
  const abortRef = useRef(null)
  const fileInputRef = useRef(null)

  useEffect(() => {
    if (open) {
      setError('')
      setResults([])
      setSummary(null)
      setResultSearch('')
    }
  }, [open])

  const switchTab = (next) => {
    if (running) return
    setTab(next)
    setError('')
    setResults([])
    setSummary(null)
    setResultSearch('')
  }

  const locations = useMemo(() => {
    const set = new Set()
    nodes.forEach(n => { if (n.location) set.add(n.location) })
    return Array.from(set).sort()
  }, [nodes])

  const filteredNodes = useMemo(() => {
    return nodes.filter(n => {
      if (locationFilter !== 'all' && (n.location || '') !== locationFilter) return false
      if (onlineOnly && !n.online) return false
      if (search) {
        const kw = search.toLowerCase()
        const hay = `${n.label || ''} ${n.ip || ''} ${n.location || ''} ${n.isp || ''}`.toLowerCase()
        if (!hay.includes(kw)) return false
      }
      return true
    })
  }, [nodes, locationFilter, onlineOnly, search])

  const sortedNodes = useMemo(() => {
    const list = [...filteredNodes]
    if (sortMode === 'default') return list
    if (sortMode === 'name_asc') {
      return list.sort((a, b) => String(a.label || '').localeCompare(String(b.label || ''), 'zh-CN'))
    }

    const dir = sortMode === 'ip_desc' ? -1 : 1
    return list.sort((a, b) => {
      const va = ipSortValue(a.ip)
      const vb = ipSortValue(b.ip)
      if (va === null && vb === null) return 0
      if (va === null) return 1
      if (vb === null) return -1
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir
      if (typeof va === 'number') return -1
      if (typeof vb === 'number') return 1
      return String(va).localeCompare(String(vb)) * dir
    })
  }, [filteredNodes, sortMode])

  const toggle = (key) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const selectAll = (checked) => {
    setSelected(prev => {
      const next = new Set(prev)
      filteredNodes.forEach(n => {
        const k = nodeKey(n)
        if (checked) next.add(k)
        else next.delete(k)
      })
      return next
    })
  }

  const selectOnline = () => {
    setSelected(prev => {
      const next = new Set(prev)
      filteredNodes.forEach(n => { if (n.online) next.add(nodeKey(n)) })
      return next
    })
  }

  const applyPreset = (value) => {
    setPreset(value)
    if (value) setCommand(value)
  }

  const pickFile = (f) => {
    if (!f) return
    if (f.size > MAX_UPLOAD_BYTES) {
      setError(`文件过大：${formatBytes(f.size)}，单个文件上限 ${formatBytes(MAX_UPLOAD_BYTES)}`)
      return
    }
    setError('')
    setFile(f)
    setRemoteName(f.name)
  }

  const close = () => {
    if (running && abortRef.current) {
      try { abortRef.current.abort() } catch (e) {}
    }
    onClose()
  }

  const stop = () => {
    if (abortRef.current) {
      try { abortRef.current.abort() } catch (e) {}
    }
    setRunning(false)
    setResults(prev => prev.map(r => r.status === 'pending' || r.status === 'running'
      ? { ...r, status: 'cancelled', error: '任务已被手动中断' }
      : r))
  }

  // 大文件分片上传：先传到服务端临时目录，再按 file_token 批量下发（支持 5GB）
  const uploadFileChunked = async (f) => {
    const token = localStorage.getItem('token')
    const auth = token ? { Authorization: token } : {}

    const initResp = await fetch('/api/batch/file/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ filename: remoteName || f.name, size: f.size })
    })
    const initJson = await initResp.json().catch(() => ({}))
    if (!initResp.ok) throw new Error(initJson.message || `初始化上传失败 (HTTP ${initResp.status})`)

    const uploadToken = initJson.data.token
    const chunkSize = initJson.data.chunk_size || 8 * 1024 * 1024
    let offset = 0

    while (offset < f.size) {
      const end = Math.min(offset + chunkSize, f.size)
      const blob = f.slice(offset, end)
      const resp = await fetch(`/api/batch/file/chunk?token=${encodeURIComponent(uploadToken)}&offset=${offset}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', ...auth },
        body: blob
      })
      const j = await resp.json().catch(() => ({}))
      if (!resp.ok) throw new Error(j.message || `分片上传失败 (HTTP ${resp.status})`)
      offset = j.data.received
      setUploadProgress(f.size ? Math.min(100, Math.round((offset / f.size) * 100)) : 100)
    }

    const finResp = await fetch('/api/batch/file/finish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ token: uploadToken })
    })
    const finJson = await finResp.json().catch(() => ({}))
    if (!finResp.ok) throw new Error(finJson.message || `完成上传失败 (HTTP ${finResp.status})`)
    return finJson.data.file_token
  }

  // 通用 SSE 流式消费：命令与文件下发共用
  const runStream = async (url, payload, targets, pendingText) => {
    setError('')
    const initial = targets.map(n => ({
      id: nodeKey(n),
      node_id: n.id,
      name: n.label || '未命名主机',
      ip: n.ip || '',
      location: n.location || '',
      status: 'pending',
      output: pendingText,
      error: '',
      duration_ms: 0,
      bytes: 0
    }))

    setResults(initial)
    setSummary({ total: targets.length, success: 0, error: 0 })
    setRunning(true)

    const controller = new AbortController()
    abortRef.current = controller

    let success = 0
    let failure = 0

    const upsert = (item) => {
      if (item.status === 'success') success++
      else failure++
      setResults(prev => {
        const idx = prev.findIndex(r => String(r.id) === String(item.id))
        if (idx === -1) return [...prev, item]
        const next = prev.slice()
        next[idx] = item
        return next
      })
      setSummary({ total: targets.length, success, error: failure })
    }

    try {
      const token = localStorage.getItem('token')
      let bodyObj = payload
      let confirmedOnce = false
      let resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: token } : {})
        },
        body: JSON.stringify(bodyObj),
        signal: controller.signal
      })

      if (resp.status === 401) {
        localStorage.removeItem('token')
        window.location.href = '/signin'
        return
      }

      while (resp.status === 409) {
        let err = null
        try { err = await resp.json() } catch (e) {}
        if (!err || !err.data || !err.data.need_confirm) throw new Error((err && err.message) || '请求冲突')
        if (confirmedOnce) throw new Error('二次确认后仍被拦截，请检查黑白名单规则')

        const ok = await askConfirm(err.data)
        if (!ok) {
          setRunning(false)
          setError('已取消下发（高危命令未获确认）')
          setResults(prev => prev.map(r => ({ ...r, status: 'cancelled', error: '用户取消二次确认' })))
          return
        }

        const cr = await fetch('/api/batch/guard/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: localStorage.getItem('token') || '' },
          body: JSON.stringify({
            command: err.data.command_full || (payload.command || postCommand || ''),
            target_ids: payload.ids,
            action: err.data.action || 'exec',
            scope_extra: err.data.scope_extra || ''
          })
        })
        const cj = await cr.json()
        if (!cj || !cj.data || !cj.data.confirm_token) throw new Error('签发确认令牌失败')
        bodyObj = { ...bodyObj, confirm_token: cj.data.confirm_token }
        confirmedOnce = true
        resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}) },
          body: JSON.stringify(bodyObj),
          signal: controller.signal
        })
      }

      if (!resp.ok) {
        let msg = `批量下发失败 (HTTP ${resp.status})`
        try {
          const err = await resp.json()
          if (err && err.message) msg = err.message
        } catch (e) {}
        throw new Error(msg)
      }

      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let currentEvent = null

      while (true) {
        const { done: streamDone, value } = await reader.read()
        if (streamDone) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop()

        for (const line of lines) {
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim()
          } else if (line.startsWith('data:') && currentEvent === 'item') {
            try {
              upsert(JSON.parse(line.slice(5).trim()))
            } catch (e) {
              console.error('解析 SSE item 失败:', e)
            }
          }
        }
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        setResults(prev => prev.map(r => r.status === 'pending' || r.status === 'running'
          ? { ...r, status: 'cancelled', error: '任务已被手动中断' }
          : r))
      } else {
        setError(err.message || '批量下发异常')
      }
    } finally {
      setRunning(false)
      abortRef.current = null
    }
  }

  const startCommand = async () => {
    if (selected.size === 0) { setError('请至少选择一台目标服务器'); return }
    const cmd = command.trim()
    if (!cmd) { setError('请输入要执行的 Shell 命令'); return }

    const targets = nodes.filter(n => selected.has(nodeKey(n)))
    await runStream(
      '/api/batch/exec/stream',
      { ids: targets.map(nodeKey), command: cmd, timeout: timeoutSec, transport: transportMode },
      targets,
      '⚡ 正在通过 SSH / 探针通道下发命令...'
    )
  }

  const startUpload = async () => {
    if (selected.size === 0) { setError('请至少选择一台目标服务器'); return }
    if (!file) { setError('请先选择要下发的文件'); return }
    const name = (remoteName || file.name).trim()
    if (!name) { setError('远端文件名不能为空'); return }
    if (!remoteDir.trim().startsWith('/')) { setError('远端目录必须是绝对路径，例如 /tmp'); return }
    if (file.size > MAX_UPLOAD_BYTES) { setError('文件超过 5GB 上限'); return }

    const targets = nodes.filter(n => selected.has(nodeKey(n)))
    setPreparing(true)
    setUploadProgress(0)
    setUploadStage('正在上传文件到服务端...')
    try {
      const fileToken = await uploadFileChunked(file)
      setUploadStage('文件已就绪，开始批量下发...')
      await runStream(
        '/api/batch/upload/stream',
        {
          ids: targets.map(nodeKey),
          filename: name,
          remote_dir: remoteDir.trim(),
          mode: fileMode,
          file_token: fileToken,
          timeout: uploadTimeout,
          command: postCommand.trim(),
          command_timeout: postCommandTimeout,
          transport: transportMode
        },
        targets,
        '📦 正在通过 SSH / 探针通道传输文件...'
      )
    } catch (e) {
      setError(e.message || '文件上传失败')
    } finally {
      setPreparing(false)
      setUploadStage('')
      setUploadProgress(0)
    }
  }

  const filteredResults = useMemo(() => {
    if (!resultSearch) return results
    const kw = resultSearch.toLowerCase()
    return results.filter(r =>
      `${r.name} ${r.ip} ${r.output} ${r.error}`.toLowerCase().includes(kw)
    )
  }, [results, resultSearch])

  const exportCsv = () => {
    const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`
    const rows = [['主机名称', 'IP', '地区', '状态', '耗时(ms)', '输出/错误']]
    results.forEach(r => {
      rows.push([r.name, r.ip, r.location, STATUS_META[r.status]?.text || r.status, r.duration_ms, [r.output, r.error].filter(Boolean).join('\n')])
    })
    const csv = '\ufeff' + rows.map(row => row.map(esc).join(',')).join('\r\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `batch-${tab}-${Date.now()}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  if (!open) return null

  const finished = summary ? summary.success + summary.error : 0
  const progressPct = summary && summary.total > 0 ? Math.round((finished / summary.total) * 100) : 0
  const busy = running || preparing

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={(e) => { if (e.target === e.currentTarget) close() }}
    >
      <div className="w-full max-w-5xl max-h-[92vh] flex flex-col bg-card border border-border rounded-xl shadow-2xl overflow-hidden">
        {/* 头部 */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-border bg-card flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center border border-primary/20">
              <Terminal className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-foreground tracking-tight">批量命令与文件下发中心</h2>
              <p className="text-xs text-muted-foreground">多主机高并发 SSH 执行 / SFTP 文件分发管道</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={openGuardSettings} className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20 text-xs font-semibold transition" title="配置高危命令黑白名单与拦截规则">
              <ShieldAlert className="h-3.5 w-3.5" /> 高危拦截
            </button>
            <button onClick={close} className="text-muted-foreground hover:text-foreground p-1.5 rounded-md hover:bg-muted transition-colors">
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* 主体 */}
        <div className="p-5 overflow-y-auto flex-1 space-y-4 bg-background">
          {/* 1. 目标服务器选择 */}
          <div className="bg-card p-4 rounded-lg border border-border shadow-sm space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
              <div className="flex items-center gap-2">
                <span className="font-medium text-foreground text-xs">🎯 选择目标服务器</span>
                <span className="text-xs font-mono px-2 py-0.5 rounded bg-muted text-foreground">已选 {selected.size} 台</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <select
                  value={sortMode}
                  onChange={(e) => setSortMode(e.target.value)}
                  className="text-xs border border-border rounded-md px-2 py-1 bg-card text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                  title="服务器列表排序"
                >
                  <option value="ip_asc">IP 升序</option>
                  <option value="ip_desc">IP 降序</option>
                  <option value="name_asc">名称升序</option>
                  <option value="default">默认顺序</option>
                </select>
                <select
                  value={locationFilter}
                  onChange={(e) => setLocationFilter(e.target.value)}
                  className="text-xs border border-border rounded-md px-2 py-1 bg-card text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                >
                  <option value="all">全部地区</option>
                  {locations.map(loc => <option key={loc} value={loc}>{loc}</option>)}
                </select>
                <button type="button" onClick={() => selectAll(true)} className="text-xs px-2.5 py-1 rounded-md bg-muted text-foreground hover:bg-muted/80 font-medium">全选</button>
                <button type="button" onClick={() => selectAll(false)} className="text-xs px-2.5 py-1 rounded-md border border-border bg-card hover:bg-muted text-foreground font-medium">全不选</button>
                <button type="button" onClick={selectOnline} className="text-xs px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-medium">仅选在线</button>
                <label className="flex items-center gap-1 text-xs text-muted-foreground cursor-pointer select-none">
                  <input type="checkbox" checked={onlineOnly} onChange={(e) => setOnlineOnly(e.target.checked)} className="accent-primary" />
                  只看在线
                </label>
              </div>
            </div>

            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="按名称 / IP / 地区快速过滤..."
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-background border border-border rounded-md focus:outline-none focus:ring-1 focus:ring-primary"
              />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-2 max-h-52 overflow-y-auto p-1.5 bg-muted/30 border border-border rounded-md">
              {filteredNodes.length === 0 && (
                <div className="col-span-full text-center text-xs text-muted-foreground py-4">没有匹配的服务器</div>
              )}
              {sortedNodes.map(n => {
                const key = nodeKey(n)
                const checked = selected.has(key)
                const cap = getCapability(n)
                return (
                  <label
                    key={key}
                    className={`flex items-center gap-1.5 px-2 py-1.5 rounded-md border text-xs cursor-pointer transition select-none ${
                      checked ? 'bg-primary/10 border-primary/40 text-foreground' : 'bg-card border-border text-muted-foreground hover:border-zinc-500'
                    }`}
                  >
                    <input type="checkbox" checked={checked} onChange={() => toggle(key)} className="accent-primary flex-shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium" title={n.label}>{n.label || '未命名主机'}</div>
                      <div className="truncate font-mono text-[10px] opacity-60" title={n.ip || '未上报 IP'}>
                        {n.ip || '未上报 IP'} <span className="opacity-60">· #{key}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      {cap.hasSsh && (
                        <ShieldCheck className="h-3 w-3 text-emerald-500" title="SSH 通道可用" />
                      )}
                      {cap.hasAgent && (
                        <Bot className={`h-3 w-3 ${cap.sudoMode ? 'text-amber-400' : 'text-blue-400'}`} title={`探针 v${cap.ver}${cap.sudoMode ? ' · sudo 任务通道（root）' : ' 任务通道'}可用`} />
                      )}
                      {!cap.hasSsh && !cap.hasAgent && (
                        <ShieldAlert className={`h-3 w-3 ${cap.legacyAgent ? 'text-amber-500' : 'text-red-400'}`} title={cap.legacyAgent ? '探针版本过低，请重新执行一键安装命令升级' : '无可用通道（未配置 SSH 且未安装探针）'} />
                      )}
                    </div>
                  </label>
                )
              })}
            </div>
          </div>

          {/* 2. 页签：命令 / 文件 */}
          <div className="flex bg-muted/60 p-1 rounded-lg border border-border text-xs font-medium w-full sm:w-fit">
            <button
              onClick={() => switchTab('command')}
              className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-md transition ${tab === 'command' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
            >
              <Terminal className="h-3.5 w-3.5" />
              命令下发
            </button>
            <button
              onClick={() => switchTab('file')}
              className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-md transition ${tab === 'file' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
            >
              <UploadCloud className="h-3.5 w-3.5" />
              文件下发
            </button>
          </div>

          {/* 3. 传输通道选择 */}
          <div className="flex flex-wrap items-center gap-2 text-xs bg-card border border-border rounded-lg px-3 py-2">
            <span className="text-muted-foreground font-medium">传输方式</span>
            <select
              value={transportMode}
              onChange={(e) => setTransportMode(e.target.value)}
              className="border border-border rounded-md px-2 py-1 bg-background text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
            >
              <option value="auto">自动（优先 SSH，无 SSH 走探针）</option>
              <option value="agent">仅探针（Agent 一键下发）</option>
              <option value="ssh">仅 SSH</option>
            </select>
            <span className="text-[11px] text-muted-foreground">
              探针通道与 SSH 等价，命令与文件上传均受右上角「高危命令拦截」保护；旧版探针可先在「自动发现中心 → 探针一键升级」迁移。
            </span>
          </div>

          {/* 4. 操作配置 */}
          {tab === 'command' ? (
            <div className="bg-card p-4 rounded-lg border border-border shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="block font-medium text-foreground text-xs">⚡ 快捷命令预设模板</label>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">超时限制:</span>
                  <select
                    value={timeoutSec}
                    onChange={(e) => setTimeoutSec(parseInt(e.target.value, 10))}
                    className="text-xs border border-border rounded-md px-2 py-1 bg-card text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                  >
                    {CMD_TIMEOUT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
              </div>

              <select
                value={preset}
                onChange={(e) => applyPreset(e.target.value)}
                className="w-full border border-border rounded-md p-2 text-xs bg-card text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
              >
                <option value="">-- 请选择预设 Shell 指令模板 --</option>
                {PRESETS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>

              <div className="space-y-1">
                <label className="block font-medium text-foreground text-xs">Shell 执行命令</label>
                <textarea
                  rows={3}
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="请输入在目标服务器上执行的 Linux Shell 命令，例如: uname -r"
                  className="w-full border border-border rounded-md p-2.5 font-mono text-xs bg-card text-foreground focus:outline-none focus:ring-1 focus:ring-primary resize-y"
                />
              </div>
            </div>
          ) : (
            <div className="bg-card p-4 rounded-lg border border-border shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="block font-medium text-foreground text-xs">📦 选择要批量下发的文件</label>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">传输超时:</span>
                  <select
                    value={uploadTimeout}
                    onChange={(e) => setUploadTimeout(parseInt(e.target.value, 10))}
                    className="text-xs border border-border rounded-md px-2 py-1 bg-card text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                  >
                    {UPLOAD_TIMEOUT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
              </div>

              <div
                onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => { e.preventDefault(); setDragOver(false); pickFile(e.dataTransfer.files && e.dataTransfer.files[0]) }}
                onClick={() => fileInputRef.current && fileInputRef.current.click()}
                className={`border-2 border-dashed rounded-lg px-4 py-6 text-center cursor-pointer transition ${
                  dragOver ? 'border-primary bg-primary/5' : 'border-border hover:border-zinc-500 bg-muted/20'
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => pickFile(e.target.files && e.target.files[0])}
                />
                {file ? (
                  <div className="flex items-center justify-center gap-3">
                    <FileText className="h-8 w-8 text-primary" />
                    <div className="text-left">
                      <div className="text-sm font-semibold text-foreground flex items-center gap-2">
                        {file.name}
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setFile(null); setRemoteName('') }}
                          className="p-0.5 rounded text-muted-foreground hover:text-red-500"
                          title="移除文件"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="text-xs text-muted-foreground font-mono">{formatBytes(file.size)} · 点击可重新选择</div>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <FileUp className="h-7 w-7 mx-auto text-muted-foreground" />
                    <div className="text-sm text-foreground">点击选择文件，或将文件拖拽到这里</div>
                    <div className="text-[11px] text-muted-foreground">单文件上限 5GB，大文件自动分片上传到服务端后并发下发</div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <span className="text-[11px] text-muted-foreground">远端目录 (绝对路径)</span>
                  <input
                    type="text"
                    value={remoteDir}
                    onChange={(e) => setRemoteDir(e.target.value)}
                    placeholder="/tmp"
                    className="w-full px-3 py-1.5 text-xs bg-background border border-border rounded-md font-mono focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                </div>
                <div className="space-y-1.5">
                  <span className="text-[11px] text-muted-foreground">远端文件名</span>
                  <input
                    type="text"
                    value={remoteName}
                    onChange={(e) => setRemoteName(e.target.value)}
                    placeholder="默认与本地文件同名"
                    className="w-full px-3 py-1.5 text-xs bg-background border border-border rounded-md font-mono focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                </div>
                <div className="space-y-1.5">
                  <span className="text-[11px] text-muted-foreground">文件权限</span>
                  <select
                    value={fileMode}
                    onChange={(e) => setFileMode(e.target.value)}
                    className="w-full px-3 py-1.5 text-xs bg-background border border-border rounded-md font-mono focus:outline-none focus:ring-1 focus:ring-primary"
                  >
                    {FILE_MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                  </select>
                </div>
              </div>

              {/* 上传进度 */}
              {preparing && uploadStage && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-foreground">{uploadStage}</span>
                    <span className="font-mono font-bold text-foreground">{uploadProgress}%</span>
                  </div>
                  <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                    <div className="h-full bg-primary transition-all duration-300" style={{ width: `${uploadProgress}%` }} />
                  </div>
                </div>
              )}

              {/* 上传后路径提示与 $file 变量 */}
              <div className="text-[11px] text-muted-foreground bg-muted/30 border border-border rounded-md px-3 py-2 leading-relaxed">
                上传后路径：
                <code className="font-mono text-foreground">
                  {`${(remoteDir || '/tmp').replace(/\/+$/, '')}/${(remoteName || file?.name || 'filename')}`}
                </code>
                <br />
                可在「上传成功后执行命令」中用 <code className="font-mono text-primary">$file</code> 引用该文件，例如：
                <code className="font-mono"> chmod +x $file &amp;&amp; bash $file</code>
              </div>

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-muted-foreground">上传成功后执行命令 (可选)</span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-muted-foreground">命令超时</span>
                    <select
                      value={postCommandTimeout}
                      onChange={(e) => setPostCommandTimeout(parseInt(e.target.value, 10))}
                      className="text-[11px] border border-border rounded px-1.5 py-0.5 bg-background text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                    >
                      <option value={0}>∞ 无限</option>
                      <option value={5}>5 秒</option>
                      <option value={10}>10 秒</option>
                      <option value={30}>30 秒</option>
                      <option value={60}>60 秒</option>
                      <option value={300}>300 秒</option>
                    </select>
                  </div>
                </div>
                <textarea
                  rows={2}
                  value={postCommand}
                  onChange={(e) => setPostCommand(e.target.value)}
                  placeholder="例如：chmod +x $file && bash $file"
                  className="w-full px-3 py-2 text-xs bg-background border border-border rounded-md font-mono focus:outline-none focus:ring-1 focus:ring-primary resize-y"
                />
                <p className="text-[11px] text-muted-foreground">
                  仅当文件上传成功后才执行该命令；若上传失败将自动跳过。命令中可使用 <code className="font-mono text-primary">$file</code> 表示上传后的完整路径。
                </p>
              </div>

              <p className="text-[11px] text-muted-foreground">
                远端目录不存在时会自动递归创建；同名文件将被覆盖；上传完成后会回读远端文件大小做完整性校验。
              </p>
            </div>
          )}

          {error && (
            <div className="text-xs text-red-500 bg-red-500/10 border border-red-500/20 rounded-md px-3 py-2">{error}</div>
          )}

          {/* 4. 执行控制 */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                onClick={tab === 'command' ? startCommand : startUpload}
                disabled={busy}
                className={`h-9 px-5 rounded-md font-medium text-xs shadow-sm flex items-center gap-1.5 transition ${
                  busy ? 'bg-muted text-muted-foreground cursor-not-allowed' : 'bg-primary text-primary-foreground hover:bg-primary/90'
                }`}
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : tab === 'command' ? <Play className="h-4 w-4" /> : <UploadCloud className="h-4 w-4" />}
                <span>{preparing ? '正在读取文件...' : running ? '并发下发中...' : tab === 'command' ? '开始批量下发' : '开始批量上传'}</span>
              </button>
              {running && (
                <button onClick={stop} className="h-9 px-4 rounded-md bg-red-600 hover:bg-red-700 text-white font-medium text-xs shadow-sm flex items-center gap-1.5">
                  <Square className="h-4 w-4" />
                  <span>中止下发</span>
                </button>
              )}
            </div>

            {summary && (
              <div className="flex items-center gap-3 text-xs">
                <div className="flex items-center gap-2">
                  <span className="text-muted-foreground font-medium">实时进度</span>
                  <div className="w-32 bg-muted rounded-full h-2 overflow-hidden border border-border">
                    <div className="bg-primary h-2 rounded-full transition-all duration-300" style={{ width: `${progressPct}%` }} />
                  </div>
                  <span className="font-mono font-bold text-foreground">{progressPct}%</span>
                </div>
                <span className="font-medium text-muted-foreground">总计: {summary.total}</span>
                <span className="font-medium text-emerald-500 bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">成功: {summary.success}</span>
                <span className="font-medium text-red-500 bg-red-500/10 px-2 py-0.5 rounded border border-red-500/20">失败: {summary.error}</span>
              </div>
            )}
          </div>

          {/* 5. 执行结果 */}
          {results.length > 0 && (
            <div className="space-y-3 pt-3 border-t border-border">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="relative flex-1 max-w-md">
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                  <input
                    type="text"
                    value={resultSearch}
                    onChange={(e) => setResultSearch(e.target.value)}
                    placeholder="快速搜索结果 (按 IP、名称、输出内容)..."
                    className="w-full pl-8 pr-3 py-1.5 text-xs bg-card border border-border rounded-md focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                </div>
                <button onClick={exportCsv} className="h-8 px-3 rounded-md bg-muted text-foreground hover:bg-muted/80 text-xs font-medium flex items-center gap-1">
                  <Download className="h-3.5 w-3.5" />
                  导出 CSV
                </button>
              </div>

              <div className="border border-border rounded-lg overflow-hidden max-h-96 overflow-y-auto bg-card">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-muted text-muted-foreground sticky top-0 font-medium">
                    <tr>
                      <th className="p-2.5 w-1/6 border-b border-border">服务器名称</th>
                      <th className="p-2.5 w-1/6 border-b border-border">IP 地址</th>
                      <th className="p-2.5 w-1/12 border-b border-border">地区</th>
                      <th className="p-2.5 w-1/12 border-b border-border">状态</th>
                      <th className="p-2.5 w-1/2 border-b border-border">命令输出 / 错误返回</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border bg-card">
                    {filteredResults.map(r => {
                      const meta = STATUS_META[r.status] || STATUS_META.pending
                      const Icon = meta.icon
                      return (
                        <tr key={r.id} className="align-top">
                          <td className="p-2.5 font-medium text-foreground">{r.name}</td>
                          <td className="p-2.5 font-mono text-muted-foreground">{r.ip || '-'}</td>
                          <td className="p-2.5 text-muted-foreground">{r.location || '-'}</td>
                          <td className="p-2.5">
                            <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-semibold ${meta.cls}`}>
                              <Icon className={`h-3 w-3 ${r.status === 'running' ? 'animate-spin' : ''}`} />
                              {meta.text}
                            </span>
                            {r.duration_ms > 0 && (
                              <div className="text-[10px] text-muted-foreground mt-1 font-mono">{r.duration_ms}ms</div>
                            )}
                            {r.transport === 'ssh' && (
                              <div className="text-[10px] text-emerald-500 mt-0.5 font-mono">SSH</div>
                            )}
                            {r.transport === 'agent' && (
                              <div className="text-[10px] text-blue-400 mt-0.5 font-mono">AGENT</div>
                            )}
                          </td>
                          <td className="p-2.5">
                            <pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-foreground/90 max-h-40 overflow-y-auto bg-muted/40 rounded p-2">
                              {r.output || (r.error ? '' : '无输出')}
                              {r.error ? `${r.output ? '\n' : ''}[错误] ${r.error}` : ''}
                            </pre>
                          </td>
                        </tr>
                      )
                    })}
                    {filteredResults.length === 0 && (
                      <tr>
                        <td colSpan={5} className="p-6 text-center text-muted-foreground">
                          <ServerIcon className="h-6 w-6 mx-auto mb-2 opacity-40" />
                          没有匹配的结果
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 高危命令拦截规则设置弹窗 */}
      {guardCfgOpen && (
        <div className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-card border border-border rounded-xl shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-border flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-amber-500" />
                <h3 className="text-sm font-semibold text-foreground">高危命令拦截与白/黑名单设置</h3>
              </div>
              <button onClick={() => setGuardCfgOpen(false)} className="p-1 text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>
            </div>
            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              <div className="flex flex-wrap items-center gap-5 p-3 rounded-lg bg-muted/40 border border-border/60">
                <label className="flex items-center gap-2 cursor-pointer text-foreground">
                  <input type="checkbox" checked={guardCfg.enabled} onChange={(e) => setGuardCfg({ ...guardCfg, enabled: e.target.checked })} className="accent-primary" />
                  启用高危命令拦截
                </label>
                <select value={guardCfg.mode} onChange={(e) => setGuardCfg({ ...guardCfg, mode: e.target.value })} className="px-2 py-1 bg-background border border-border rounded text-foreground">
                  <option value="blacklist">黑名单模式（命中规则需二次确认）</option>
                  <option value="whitelist">白名单模式（仅白名单命令免确认）</option>
                </select>
              </div>

              <div className="p-3 rounded-lg bg-muted/30 border border-border/60 space-y-1.5">
                <div className="font-medium text-foreground">内置危险命令规则</div>
                <div className="text-muted-foreground leading-relaxed">rm -rf、格式化 mkfs、裸写磁盘、shutdown/reboot/poweroff、fdisk/parted、kill -9 -1、DROP DATABASE/TABLE、iptables -F、chmod/chown -R 根目录等。命中后弹出二次确认框，确认才下发。</div>
              </div>

              {guardCfg.mode === 'blacklist' ? (
                <div className="space-y-1.5">
                  <label className="font-medium text-foreground">自定义黑名单（每行一条：关键词或 re:正则）</label>
                  <textarea rows={6} value={guardBlackText} onChange={(e) => setGuardBlackText(e.target.value)} placeholder={'docker rm -f\nsystemctl stop mysqld\nre:rm\\s+-rf\\s+/data'} className="w-full p-2.5 bg-[#0b1220] text-slate-100 font-mono border border-border rounded-md" />
                </div>
              ) : (
                <div className="space-y-1.5">
                  <label className="font-medium text-foreground">白名单（每行一条前缀/关键词或 re:正则，未命中白名单的命令都需二次确认）</label>
                  <textarea rows={8} value={guardWhiteText} onChange={(e) => setGuardWhiteText(e.target.value)} placeholder={'nginx -t\nsystemctl status\nls \nre:^echo\\s+'} className="w-full p-2.5 bg-[#0b1220] text-slate-100 font-mono border border-border rounded-md" />
                  <p className="text-muted-foreground">白名单模式按命令片段逐段匹配（管道或分号每一段都须命中白名单），否则需二次确认。</p>
                </div>
              )}

              {guardNotice && <div className="p-2 rounded bg-primary/10 text-primary">{guardNotice}</div>}
            </div>
            <div className="px-5 py-3 border-t border-border flex justify-end gap-2">
              <button onClick={() => setGuardCfgOpen(false)} className="px-4 py-1.5 rounded-md border border-border text-xs text-muted-foreground hover:text-foreground">关闭</button>
              <button onClick={saveGuardSettings} disabled={guardSaving} className="px-4 py-1.5 rounded-md bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 disabled:opacity-50">{guardSaving ? '保存中...' : '保存设置'}</button>
            </div>
          </div>
        </div>
      )}

      {/* 高危命令二次确认弹窗 */}
      {confirmPrompt && (
        <div className="fixed inset-0 z-[110] bg-black/80 flex items-center justify-center p-4">
          <div className="w-full max-w-xl bg-card border-2 border-red-500/50 rounded-xl shadow-2xl overflow-hidden">
            <div className="px-5 py-4 bg-red-500/10 border-b border-red-500/20 flex items-center gap-2.5">
              <ShieldAlert className="h-5 w-5 text-red-500" />
              <h3 className="text-base font-bold text-red-500">高危命令拦截 · 需二次确认</h3>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div className="text-foreground">本次下发命令命中了以下风险规则，为避免生产事故，请确认后再执行：</div>
              <ul className="space-y-1.5 p-3 rounded-lg bg-red-500/5 border border-red-500/20">
                {confirmPrompt.reasons.map((r, i) => <li key={i} className="text-red-400 font-mono">• {r}</li>)}
              </ul>
              {confirmPrompt.preview && (
                <div className="space-y-1">
                  <div className="text-muted-foreground font-medium">将下发的命令内容：</div>
                  <pre className="p-3 rounded-lg bg-[#0b1220] text-amber-200 font-mono text-xs max-h-40 overflow-auto whitespace-pre-wrap border border-border">{confirmPrompt.preview}</pre>
                </div>
              )}
            </div>
            <div className="px-5 py-3.5 border-t border-border flex justify-end gap-3">
              <button onClick={() => { confirmPrompt.resolve(false); setConfirmPrompt(null) }} className="px-4 py-2 rounded-md border border-border text-xs font-medium text-muted-foreground hover:text-foreground transition">取消下发（安全）</button>
              <button onClick={() => { confirmPrompt.resolve(true); setConfirmPrompt(null) }} className="px-4 py-2 rounded-md bg-red-600 text-white text-xs font-bold hover:bg-red-700 transition">我已确认风险，强制下发</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
