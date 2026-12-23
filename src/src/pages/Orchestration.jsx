import React, { useEffect, useRef, useState } from 'react'
import http from '../lib/http'
import TargetSelector from '../components/TargetSelector'
import {
  Network, Play, Save, Plus, Trash2, Upload, FileArchive, FolderGit2,
  AlertTriangle, CheckCircle2, XCircle, Loader2, RefreshCw, ChevronDown,
  ChevronRight, Eye, Ban, FileCode, ArrowUp, ArrowDown, Package, Server
} from 'lucide-react'

const CHUNK_SIZE = 4 * 1024 * 1024

function formatBytes(b) {
  const n = Number(b) || 0
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB'
  return n + ' B'
}

function formatTime(ts) {
  return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '-'
}

// 简单生成子任务 YAML 片段（由表单转换）
function buildYamlFromForm(meta, tasks) {
  const lines = []
  lines.push(`name: ${(meta.name || '未命名编排').trim()}`)
  if (meta.description) lines.push(`description: ${meta.description}`)
  lines.push('tasks:')
  for (const t of tasks) {
    const targets = (t.targets || '').trim().replace(/"/g, '\\"')
    lines.push(`  - name: ${String(t.name || '子任务').replace(/"/g, '\\"')}`)
    lines.push(`    targets: "${targets}"`)
    if (t.match_by === 'label') lines.push('    match_by: label')
    lines.push('    steps:')
    for (const s of t.steps || []) {
      const q = (v) => JSON.stringify(String(v == null ? "" : v))
      if (s.type === "run") {
        lines.push(s.name ? "      - name: " + q(s.name) : "      -")
        const script = String(s.cmd || "").replace(/\s+$/, "")
        if (script.includes("\n")) {
          lines.push("        run: |")
          for (const ln of script.split("\n")) lines.push("          " + ln)
        } else {
          lines.push("        run: " + q(script))
        }
        if (Number(s.timeout)) lines.push("        timeout: " + Number(s.timeout))
      } else if (s.type === "package") {
        lines.push("      - package: " + q((s.pkgs || "").trim() || "curl"))
      } else if (s.type === "copy") {
        lines.push(s.name ? "      - name: " + q(s.name) : "      -")
        lines.push("        copy: " + q((s.src || "").trim()))
        lines.push("        dest: " + q((s.dest || "/tmp/pkg.tar.gz").trim()))
        if (s.mode) {
          const mStr = typeof s.mode === "string" ? s.mode : s.mode.toString(8)
          lines.push("        mode: \"" + mStr.padStart(4, "0") + "\"")
        }
      } else if (s.type === "service") {
        lines.push("      - service: " + q((s.state || "restart") + " " + (s.svc || "nginx")))
      } else if (s.type === "wait") {
        lines.push("      - wait: " + Number(s.seconds || 5))
      }
    }
  }
  return lines.join("\n") + "\n"
}


function formTasksFromParsed(parsed) {
  return (parsed.tasks || []).map((t) => ({
    name: t.name || '',
    targets: (t.targets || []).join(', '),
    match_by: t.match_by || 'ip',
    steps: (t.steps || []).map((s) => {
      if (s.type === 'run') return { type: 'run', name: s.name || '', cmd: s.cmd || '', timeout: s.timeout || 600 }
      if (s.type === 'package') return { type: 'package', pkgs: (s.packages || []).join(' ') }
      if (s.type === 'copy') return { type: 'copy', name: s.name || '', src: s.src || '', dest: s.dest || '/tmp/', mode: String(s.mode || 420) }
      if (s.type === 'service') return { type: 'service', state: s.action || 'restart', svc: s.service || '' }
      if (s.type === 'wait') return { type: 'wait', seconds: s.seconds || 5 }
      return { type: 'run', name: '', cmd: '', timeout: 600 }
    })
  }))
}

export default function Orchestration() {
  const [overview, setOverview] = useState({ playbooks: [], packages: [], runs: [], nodes: [], package_dir: '', default_yaml: '' })
  const [templates, setTemplates] = useState([])
  const [orchConfirm, setOrchConfirm] = useState(null) // { data, resolve }

  const [playbookId, setPlaybookId] = useState(null)
  const [meta, setMeta] = useState({ name: '', description: '' })
  const [tasks, setTasks] = useState([])
  const [yamlText, setYamlText] = useState('')
  const [editMode, setEditMode] = useState('form') // form | yaml
  const [expandedTask, setExpandedTask] = useState(0)

  const [preview, setPreview] = useState(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [targetIps, setTargetIps] = useState('')
  const [runOpts, setRunOpts] = useState({ mode: 'parallel', concurrency: 8, transport: 'auto', become: 'auto' })

  const [runDetail, setRunDetail] = useState(null)
  const [runModalOpen, setRunModalOpen] = useState(false)

  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const fileInputRef = useRef(null)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const pollTimer = useRef(null)
  const initialLoadedRef = useRef(false)

  const fetchOverview = async () => {
    try {
      const res = await http.get('/api/orchestration/overview')
      if (res && res.status === 0) {
        setOverview(res.data)
        setTemplates(res.data.templates || [])
        if (!playbookId && !initialLoadedRef.current) {
          initialLoadedRef.current = true
          if (res.data.default_yaml) {
            setYamlText(res.data.default_yaml)
            http.post('/api/orchestration/validate', { format: 'yaml', content: res.data.default_yaml }).then((v) => {
              if (v && v.status === 0) {
                const parsed = v.data
                setMeta({ name: '', description: parsed.description || '' })
                setTasks(formTasksFromParsed(parsed))
                setExpandedTask(0)
              }
            }).catch(() => {})
          }
        }
      }
    } catch (e) {
      setError('获取任务编排数据失败')
    }
  }

  useEffect(() => {
    fetchOverview()
    return () => { if (pollTimer.current) clearInterval(pollTimer.current) }
  }, [])

  const currentYaml = () => {
    if (editMode === 'yaml') return yamlText
    return buildYamlFromForm(meta, tasks)
  }

  const loadParsedIntoForm = (parsed, nameFallback) => {
    setMeta({ name: parsed.name || nameFallback || '未命名编排', description: parsed.description || '' })
    setTasks(formTasksFromParsed(parsed))
    setExpandedTask(0)
  }

  const switchToForm = async () => {
    try {
      const res = await http.post('/api/orchestration/validate', { format: 'yaml', content: yamlText, name: meta.name })
      loadParsedIntoForm(res.data, meta.name)
      setEditMode('form')
      setError('')
    } catch (e) {
      setError(e.response?.data?.message || 'YAML 语法有误，无法切换到表单模式')
    }
  }

  const switchToYaml = () => {
    setYamlText(buildYamlFromForm(meta, tasks))
    setEditMode('yaml')
  }

  const handleNew = () => {
    setPlaybookId(null)
    const sample = overview.default_yaml || ''
    setYamlText(sample)
    setMeta({ name: '新建多子任务编排', description: '' })
    setEditMode('form')
    // 解析示例填充表单
    http.post('/api/orchestration/validate', { format: 'yaml', content: sample }).then((res) => {
      if (res && res.status === 0) {
        loadParsedIntoForm(res.data, '新建多子任务编排')
      }
    }).catch(() => {})
    setPreview(null)
    setTargetIps('')
    setNotice('')
    setError('')
  }

  const handleSelectPlaybook = async (id) => {
    try {
      const res = await http.get(`/api/orchestration/detail/${id}`)
      const pb = res.data
      setPlaybookId(pb.id)
      setYamlText(pb.content || '')
      try {
        const v = await http.post('/api/orchestration/validate', { format: pb.format, content: pb.content, name: pb.name })
        loadParsedIntoForm(v.data, pb.name)
        setEditMode('form')
      } catch (e) {
        setEditMode('yaml')
      }
      setPreview(null)
      setTargetIps('')
      setError('')
      setNotice('')
    } catch (e) {
      setError('加载编排模板失败')
    }
  }

  const handleSave = async () => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await http.post('/api/orchestration/save', {
        id: playbookId,
        name: meta.name,
        description: meta.description,
        format: 'yaml',
        content: currentYaml()
      })
      if (res && res.status === 0) {
        setPlaybookId(res.data.id)
        setYamlText(res.data.content || '')
        setNotice(`编排「${res.data.name}」已保存`)
        await fetchOverview()
      } else {
        setError(res?.message || '保存失败')
      }
    } catch (e) {
      setError(e.response?.data?.message || '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const handleDeletePlaybook = async (pb) => {
    if (!window.confirm(`确定删除编排模板「${pb.name}」？`)) return
    try {
      await http.delete(`/api/orchestration/${pb.id}`)
      if (playbookId === pb.id) handleNew()
      await fetchOverview()
    } catch (e) {
      setError('删除失败')
    }
  }

  const handlePreview = async () => {
    setPreviewLoading(true)
    setError('')
    try {
      const list = targetIps.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
      const res = await http.post('/api/orchestration/preview', {
        format: 'yaml',
        content: currentYaml(),
        target_ips: list
      })
      if (res && res.status === 0) {
        setPreview(res.data)
      } else {
        setError(res?.message || '分派预览失败')
      }
    } catch (e) {
      setError(e.response?.data?.message || '分派预览失败：请检查 YAML 语法')
    } finally {
      setPreviewLoading(false)
    }
  }

  const pollRun = (id) => {
    if (pollTimer.current) clearInterval(pollTimer.current)
    const fetchRun = async () => {
      try {
        const res = await http.get(`/api/orchestration/run/${id}`)
        if (res && res.status === 0) {
          setRunDetail(res.data)
          if (!res.data.live && res.data.status !== 'running') {
            if (pollTimer.current) clearInterval(pollTimer.current)
            pollTimer.current = null
            fetchOverview()
          }
        }
      } catch (e) {}
    }
    fetchRun()
    pollTimer.current = setInterval(fetchRun, 1500)
  }

  const [startingLock, setStartingLock] = useState(false)

  const handleRun = async () => {
    // 同步防重复提交锁（覆盖确认弹窗全过程）
    if (startingLock) return
    setStartingLock(true)
    setBusy(true)
    setError('')
    setNotice('')
    const snapshotYaml = currentYaml()
    const snapshotTargets = targetIps
    const sendRun = (confirmToken) => http.post('/api/orchestration/run', {
      playbook_id: null,
      name: meta.name || '未命名编排',
      format: 'yaml',
      content: snapshotYaml,
      target_ips: snapshotTargets.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean),
      options: runOpts,
      confirm_token: confirmToken || undefined
    }, { validateStatus: (st) => (st >= 200 && st < 300) || st === 409 || st === 400 || st === 403 })

    try {
      let res = await sendRun()
      // http 拦截器返回的是 response.data，因此业务包装结构为 { status: 409, data: { need_confirm, ... } }
      if (res && res.status === 409 && res.data && res.data.need_confirm) {
        const confirmed = await new Promise((resolve) => setOrchConfirm({ data: res.data, resolve }))
        if (!confirmed) {
          setNotice('已取消编排下发（未获确认，未创建任何任务）')
          setBusy(false)
          setStartingLock(false)
          return
        }
        const cr = await http.post('/api/orchestration/run/confirm', {
          manifest_text: res.data.manifest_text,
          target_ips: res.data.target_ips
        })
        if (!cr || cr.status !== 0 || !cr.data || !cr.data.confirm_token) {
          setError('确认令牌签发失败，未启动编排')
          setBusy(false)
          setStartingLock(false)
          return
        }
        res = await sendRun(cr.data.confirm_token)
      }
      if (res && res.status === 0 && res.data && res.data.id) {
        setNotice('编排已成功提交执行，请在下方查看进度')
        setRunModalOpen(true)
        pollRun(res.data.id)
        fetchOverview()
      } else {
        const msg = (res && res.message) || '启动编排失败（未确认是否创建任务，请先查看下方执行记录）'
        setError(msg)
        fetchOverview()
      }
    } catch (e) {
      setError('启动结果未知（网络异常或超时）：请先查看下方「执行记录」确认是否已受理，勿重复点击')
      fetchOverview()
    } finally {
      setBusy(false)
      setStartingLock(false)
    }
  }

  const handleCancelRun = async () => {
    if (!runDetail) return
    try {
      await http.post(`/api/orchestration/run/${runDetail.id}/cancel`)
      pollRun(runDetail.id)
    } catch (e) {}
  }

  const handleOpenRun = (id) => {
    setRunModalOpen(true)
    pollRun(id)
  }

  const uploadPackage = async (file) => {
    if (!file) return
    setUploading(true)
    setUploadProgress(0)
    setError('')
    try {
      const init = await http.post('/api/orchestration/pkg/init', { filename: file.name, size: file.size })
      const token = init.data.token
      let offset = 0
      while (offset < file.size) {
        const end = Math.min(offset + CHUNK_SIZE, file.size)
        const blob = file.slice(offset, end)
        await http.post(`/api/orchestration/pkg/chunk?token=${encodeURIComponent(token)}&offset=${offset}`, blob, {
          headers: { 'Content-Type': 'application/octet-stream' },
          transformRequest: [(data) => data]
        })
        offset = end
        setUploadProgress(Math.round((offset / file.size) * 100))
      }
      await http.post('/api/orchestration/pkg/finish', { token })
      setNotice(`安装包「${file.name}」已上传到主控包库`)
      await fetchOverview()
    } catch (e) {
      setError(e.response?.data?.message || '上传安装包失败')
    } finally {
      setUploading(false)
      setUploadProgress(0)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleRemovePkg = async (pkg) => {
    if (!window.confirm(`确定从主控删除安装包「${pkg.filename}」？`)) return
    try {
      await http.delete(`/api/orchestration/pkg/${pkg.id}`)
      await fetchOverview()
    } catch (e) {
      setError('删除安装包失败')
    }
  }

  const insertPackageStep = (pkg, targetIpsStr = "") => {
    const lower = pkg.filename.toLowerCase()
    let steps = []
    if (lower.endsWith(".rpm")) {
      const basePkg = pkg.filename.split(/[-_.]/)[0]
      steps = [
        { type: "copy", name: "下发 RPM 包 " + pkg.filename, src: pkg.filename, dest: "/tmp/" + pkg.filename, mode: "0644" },
        { type: "run", name: "rpm 安装并返回真实退出码", cmd: "__rc=0\nrpm -Uvh /tmp/" + pkg.filename + " || __rc=$?\necho \"RPM_EXIT_CODE=$__rc\"\nif [ \"$__rc\" -ne 0 ]; then exit \"$__rc\"; fi\nrpm -qa | grep -i " + basePkg + " || true", timeout: 600 }
      ]
    } else if (lower.endsWith(".run") || lower.endsWith(".sh")) {
      steps = [
        { type: "copy", name: "下发安装包 " + pkg.filename, src: pkg.filename, dest: "/tmp/" + pkg.filename, mode: "0755" },
        { type: "run", name: "赋权执行安装并返回真实退出码", cmd: "chmod +x /tmp/" + pkg.filename + "\n/tmp/" + pkg.filename + "\n__rc=$?\necho \"RUN_EXIT_CODE=$__rc\"\nexit \"$__rc\"", timeout: 900 }
      ]
    } else {
      steps = [
        { type: "copy", name: "下发 " + pkg.filename, src: pkg.filename, dest: "/tmp/" + pkg.filename, mode: "0644" },
        { type: "run", name: "安装部署", cmd: "tar -xzf /tmp/" + pkg.filename + " -C /opt/\n__rc=$?\necho \"EXIT_CODE=$__rc\"\nexit \"$__rc\"", timeout: 600 }
      ]
    }
    const newTask = {
      name: "安装 " + pkg.filename,
      targets: targetIpsStr || "",
      match_by: "ip",
      steps
    }
    const next = [...tasks, newTask]
    setTasks(next)
    setExpandedTask(next.length - 1)
    setEditMode("form")
    setNotice("已生成「" + newTask.name + "」子任务，请填写目标 IP 后启动")
  }


  const addTask = () => {
    const next = [...tasks, { name: `子任务 ${tasks.length + 1}`, targets: '', match_by: 'ip', steps: [{ type: 'run', name: '', cmd: '', timeout: 600 }] }]
    setTasks(next)
    setExpandedTask(next.length - 1)
  }

  const updateTask = (idx, patch) => {
    setTasks((prev) => prev.map((t, i) => (i === idx ? { ...t, ...patch } : t)))
  }

  const updateStep = (tIdx, sIdx, patch) => {
    setTasks((prev) => prev.map((t, i) => {
      if (i !== tIdx) return t
      return { ...t, steps: t.steps.map((s, j) => (j === sIdx ? { ...s, ...patch } : s)) }
    }))
  }

  const statusColor = (st) => {
    if (st === 'success') return 'text-emerald-500'
    if (st === 'error' || st === 'partial' || st === 'timeout') return 'text-red-500'
    if (st === 'cancelled') return 'text-amber-500'
    return 'text-blue-400'
  }

  const statusLabel = (st) => ({
    success: '成功', error: '失败', partial: '部分失败', timeout: '超时',
    cancelled: '已取消', running: '运行中', pending: '等待中', skipped: '跳过', ignored_error: '忽略错误'
  }[st] || st || '未知')

  const runSummary = (r) => {
    if (r.status === 'running') return <span className="text-blue-400 flex items-center gap-1 text-[11px]"><Loader2 className="h-3 w-3 animate-spin" /> 执行中</span>
    if (r.status === 'partial') return <span className="text-amber-500 text-[11px]">部分失败</span>
    if (r.status === 'cancelled') return <span className="text-amber-500 text-[11px]">已取消</span>
    if (r.status === 'success') return <span className="text-emerald-500 text-[11px]">全部成功</span>
    return <span className="text-red-500 text-[11px]">{statusLabel(r.status)}</span>
  }

  return (
    <div className="max-w-7xl mx-auto space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border/60 pb-5">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-violet-500/10 text-violet-500 border border-violet-500/20 flex items-center justify-center">
            <Network className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-foreground">任务编排</h1>
            <p className="text-xs text-muted-foreground mt-0.5">
              多子任务按 IP 自动分派 · 主控包库统一下发 · 支持 SSH 长连接与探针双通道
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={fetchOverview} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border bg-card hover:bg-muted text-xs font-medium text-muted-foreground hover:text-foreground transition">
            <RefreshCw className="h-3.5 w-3.5" /> 刷新
          </button>
          <button onClick={handlePreview} disabled={previewLoading} className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-primary/30 bg-primary/10 text-primary hover:bg-primary/20 text-xs font-semibold transition disabled:opacity-50">
            {previewLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye className="h-3.5 w-3.5" />}
            分派预览
          </button>
          <button onClick={handleSave} disabled={busy} className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-muted text-foreground hover:bg-muted/80 text-xs font-semibold transition disabled:opacity-50">
            <Save className="h-3.5 w-3.5" /> 保存编排
          </button>
          <button onClick={handleRun} disabled={busy} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold shadow-sm transition disabled:opacity-50">
            <Play className="h-3.5 w-3.5" /> 启动编排
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 bg-red-500/10 border border-red-500/20 text-red-400 rounded-lg text-xs flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" /> {error}
        </div>
      )}
      {notice && (
        <div className="p-3 bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 rounded-lg text-xs flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0" /> {notice}
        </div>
      )}

      {/* 顶部：模板列表 + 主控包库 */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* 编排模板列表 */}
        <div className="bg-card border border-border rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <FolderGit2 className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">编排模板</h2>
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground">{overview.playbooks.length}</span>
            </div>
            <select
            value=""
            onChange={(e) => {
              const t = templates.find((x) => x.id === e.target.value)
              if (!t) return
              setPlaybookId(null)
              setYamlText(t.yaml)
              setMeta({ name: t.name, description: t.description })
              http.post('/api/orchestration/validate', { format: 'yaml', content: t.yaml, name: t.name }).then((res) => {
                if (res && res.status === 0) loadParsedIntoForm(res.data, t.name)
              }).catch(() => {})
              setEditMode('form')
              setNotice('已加载模板「' + t.name + '」，请修改目标 IP 并在主控包库上传对应包后执行')
            }}
            className="text-xs px-2 py-1 rounded border border-border bg-background text-primary font-medium cursor-pointer"
          >
            <option value="">常用模板...</option>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <button onClick={handleNew} className="text-xs flex items-center gap-1 text-primary hover:underline">
              <Plus className="h-3.5 w-3.5" /> 新建
            </button>
          </div>
          <div className="max-h-60 overflow-y-auto space-y-1.5">
            {overview.playbooks.length === 0 ? (
              <div className="text-xs text-muted-foreground py-4 text-center">还没有保存的模板，编辑后点「保存编排」</div>
            ) : overview.playbooks.map((pb) => (
              <div key={pb.id} className={`flex items-center justify-between px-3 py-2 rounded-lg border cursor-pointer transition ${playbookId === pb.id ? 'border-primary/50 bg-primary/10' : 'border-border/60 hover:bg-muted/50'}`} onClick={() => handleSelectPlaybook(pb.id)}>
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground truncate">{pb.name}</div>
                  <div className="text-[10px] text-muted-foreground">{formatTime(pb.updated_at)}</div>
                </div>
                <button onClick={(e) => { e.stopPropagation(); handleDeletePlaybook(pb) }} className="p-1 text-muted-foreground hover:text-red-400 transition">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* 主控包库 */}
        <div className="lg:col-span-2 bg-card border border-border rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Package className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">主控包库</h2>
              <span className="text-[10px] text-muted-foreground">（安装包统一放在主控，编排中用包名引用）</span>
            </div>
            <div className="flex items-center gap-2">
              <input ref={fileInputRef} type="file" className="hidden" onChange={(e) => uploadPackage(e.target.files && e.target.files[0])} />
              <button onClick={() => fileInputRef.current && fileInputRef.current.click()} disabled={uploading} className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-primary text-primary-foreground text-xs font-medium hover:bg-primary/90 transition disabled:opacity-50">
                {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                {uploading ? `上传中 ${uploadProgress}%` : '上传安装包'}
              </button>
            </div>
          </div>

          <div className="text-[11px] text-muted-foreground">
            存放目录：<code className="font-mono">{overview.package_dir || 'packages/'}</code> · 单文件最大 5GB · 分片上传
          </div>

          {overview.packages.length === 0 ? (
            <div className="text-xs text-muted-foreground py-4 text-center border border-dashed border-border rounded-lg">
              包库为空。可先点击「上传安装包」上传 nginx/mysql/redis 安装包（tar.gz、deb、rpm 等）。
            </div>
          ) : (
            <div className="max-h-48 overflow-y-auto border border-border rounded-lg divide-y divide-border/60">
              {overview.packages.map((pkg) => (
                <div key={pkg.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs hover:bg-muted/30 transition">
                  <FileArchive className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span className="font-mono text-foreground font-medium">{pkg.filename}</span>
                  <span className="text-[11px] text-muted-foreground">{formatBytes(pkg.size)}</span>
                  <span className="ml-auto flex items-center gap-1">
                    <button onClick={() => insertPackageStep(pkg)} className="px-2 py-1 rounded bg-primary/10 text-primary text-[11px] font-medium hover:bg-primary/20 transition">
                      + 生成子任务
                    </button>
                    <button onClick={() => handleRemovePkg(pkg)} className="p-1 text-muted-foreground hover:text-red-400 transition" title="删除安装包">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 编排编辑器 */}
      <div className="bg-card border border-border rounded-xl shadow-sm overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-border/60">
          <div className="flex items-center gap-2">
            <FileCode className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-foreground">编排内容</h2>
            {playbookId && <span className="text-[11px] px-2 py-0.5 rounded-full bg-primary/10 text-primary">已保存 #{playbookId}</span>}
          </div>
          <div className="flex items-center gap-2">
            <div className="flex rounded-lg border border-border overflow-hidden text-xs">
              <button onClick={() => editMode === 'yaml' && switchToForm()} className={`px-3 py-1.5 transition ${editMode === 'form' ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground hover:text-foreground'}`}>步骤表单</button>
              <button onClick={() => editMode === 'form' && switchToYaml()} className={`px-3 py-1.5 transition ${editMode === 'yaml' ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground hover:text-foreground'}`}>YAML 编辑</button>
            </div>
          </div>
        </div>

        <div className="p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">编排名称</label>
              <input value={meta.name} onChange={(e) => setMeta({ ...meta, name: e.target.value })} placeholder="例如：批量部署 LAMP 环境" className="w-full px-3 py-1.5 text-xs bg-background border border-border rounded-md text-foreground focus:outline-none focus:ring-1 focus:ring-primary" />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">说明（可选）</label>
              <input value={meta.description} onChange={(e) => setMeta({ ...meta, description: e.target.value })} placeholder="用途说明" className="w-full px-3 py-1.5 text-xs bg-background border border-border rounded-md text-foreground focus:outline-none focus:ring-1 focus:ring-primary" />
            </div>
          </div>

          {editMode === 'yaml' ? (
            <textarea
              rows={18}
              value={yamlText}
              onChange={(e) => setYamlText(e.target.value)}
              spellCheck={false}
              className="w-full p-4 rounded-lg bg-[#0b1220] text-slate-100 border border-border font-mono text-xs leading-relaxed focus:outline-none focus:ring-1 focus:ring-primary"
            />
          ) : (
            <div className="space-y-3">
              <div className="p-3 rounded-lg bg-muted/40 border border-border/60 text-[11px] text-muted-foreground leading-relaxed">
                每个子任务可写多个目标（空格或逗号分隔，支持 IP、CIDR 网段如 <code className="font-mono">192.168.1.0/24</code>、范围 <code className="font-mono">192.168.1.10-20</code>）。
                <b>targets 留空</b>的子任务是「兜底任务」，只分给未匹配任何指定 IP 的服务器。同一 IP 若命中多个子任务，会按顺序全部执行。
              </div>

              {tasks.map((t, tIdx) => {
                const open = expandedTask === tIdx
                return (
                  <div key={tIdx} className="border border-border rounded-xl overflow-hidden bg-background/60">
                    <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 bg-muted/40 cursor-pointer" onClick={() => setExpandedTask(open ? -1 : tIdx)}>
                      {open ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
                      <span className="text-xs font-semibold text-foreground">{t.name || `子任务 ${tIdx + 1}`}</span>
                      <span className="text-[11px] font-mono text-muted-foreground">→ {(t.targets || '').trim() || '兜底(未匹配的IP)'}</span>
                      <span className="ml-auto flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <button disabled={tIdx === 0} onClick={() => { const n = [...tasks]; const tmp = n[tIdx - 1]; n[tIdx - 1] = n[tIdx]; n[tIdx] = tmp; setTasks(n); setExpandedTask(tIdx - 1) }} className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30" title="上移"><ArrowUp className="h-3.5 w-3.5" /></button>
                        <button disabled={tIdx === tasks.length - 1} onClick={() => { const n = [...tasks]; const tmp = n[tIdx + 1]; n[tIdx + 1] = n[tIdx]; n[tIdx] = tmp; setTasks(n); setExpandedTask(tIdx + 1) }} className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30" title="下移"><ArrowDown className="h-3.5 w-3.5" /></button>
                        <button onClick={() => { const n = tasks.filter((_, i) => i !== tIdx); setTasks(n); setExpandedTask(Math.min(expandedTask, n.length - 1)) }} className="p-1 text-muted-foreground hover:text-red-400" title="删除子任务"><Trash2 className="h-3.5 w-3.5" /></button>
                      </span>
                    </div>

                    {open && (
                      <div className="p-4 space-y-4 border-t border-border/60">
                        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                          <div className="space-y-1">
                            <label className="text-[11px] text-muted-foreground">子任务名称</label>
                            <input value={t.name} onChange={(e) => updateTask(tIdx, { name: e.target.value })} className="w-full px-2.5 py-1.5 text-xs bg-background border border-border rounded-md text-foreground" />
                          </div>
                          <div className="md:col-span-2 space-y-1">
                            <label className="text-[11px] text-muted-foreground">目标 IP / 网段 / 范围（留空 = 兜底）</label>
                            <input value={t.targets} onChange={(e) => updateTask(tIdx, { targets: e.target.value })} placeholder="10.0.0.11, 10.0.0.12 或 192.168.1.0/24" className="w-full px-2.5 py-1.5 text-xs bg-background border border-border rounded-md font-mono text-foreground" />
                          </div>
                          <div className="space-y-1">
                            <label className="text-[11px] text-muted-foreground">匹配方式</label>
                            <select value={t.match_by} onChange={(e) => updateTask(tIdx, { match_by: e.target.value })} className="w-full px-2 py-1.5 text-xs bg-background border border-border rounded-md text-foreground">
                              <option value="ip">按目标 IP</option>
                              <option value="label">按节点名称</option>
                            </select>
                          </div>
                        </div>

                        <div className="space-y-2.5">
                          <div className="text-[11px] font-medium text-muted-foreground">执行步骤（按顺序执行）</div>
                          {(t.steps || []).map((s, sIdx) => (
                            <div key={sIdx} className="p-3 rounded-lg border border-border/70 bg-card space-y-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-[11px] font-mono text-muted-foreground w-6">{sIdx + 1}.</span>
                                <select value={s.type} onChange={(e) => {
                                  const type = e.target.value
                                  const defaults = {
                                    run: { type: 'run', name: '', cmd: '', timeout: 600 },
                                    package: { type: 'package', pkgs: '' },
                                    copy: { type: 'copy', name: '', src: overview.packages[0]?.filename || '', dest: '/tmp/' + (overview.packages[0]?.filename || 'pkg.tar.gz'), mode: '420' },
                                    service: { type: 'service', state: 'restart', svc: '' },
                                    wait: { type: 'wait', seconds: 5 }
                                  }
                                  updateStep(tIdx, sIdx, defaults[type] || defaults.run)
                                }} className="px-2 py-1 text-xs bg-background border border-border rounded text-foreground">
                                  <option value="run">执行命令 run</option>
                                  <option value="package">安装系统包 package</option>
                                  <option value="copy">下发主控包 copy</option>
                                  <option value="service">服务管理 service</option>
                                  <option value="wait">等待 wait</option>
                                </select>
                                <input value={s.name || ''} onChange={(e) => updateStep(tIdx, sIdx, { name: e.target.value })} placeholder="步骤备注（可选）" className="flex-1 min-w-[140px] px-2 py-1 text-xs bg-background border border-border rounded text-foreground" />
                                <div className="flex items-center gap-1">
                                  <button disabled={sIdx === 0} onClick={() => { const steps = [...t.steps]; const tmp = steps[sIdx - 1]; steps[sIdx - 1] = steps[sIdx]; steps[sIdx] = tmp; updateTask(tIdx, { steps }) }} className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30"><ArrowUp className="h-3.5 w-3.5" /></button>
                                  <button disabled={sIdx === t.steps.length - 1} onClick={() => { const steps = [...t.steps]; const tmp = steps[sIdx + 1]; steps[sIdx + 1] = steps[sIdx]; steps[sIdx] = tmp; updateTask(tIdx, { steps }) }} className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30"><ArrowDown className="h-3.5 w-3.5" /></button>
                                  <button onClick={() => updateTask(tIdx, { steps: t.steps.filter((_, j) => j !== sIdx) })} className="p-1 text-muted-foreground hover:text-red-400"><Trash2 className="h-3.5 w-3.5" /></button>
                                </div>
                              </div>

                              {s.type === 'run' && (
                                <textarea rows={3} value={s.cmd} onChange={(e) => updateStep(tIdx, sIdx, { cmd: e.target.value })} placeholder="输入要在目标机执行的 Shell 命令（支持多行），支持 $变量 或 {{变量}}" className="w-full p-2 rounded-md bg-[#0b1220] text-slate-100 font-mono text-xs border border-border" />
                              )}
                              {s.type === 'package' && (
                                <input value={s.pkgs} onChange={(e) => updateStep(tIdx, sIdx, { pkgs: e.target.value })} placeholder="软件包名（空格分隔），如 nginx / redis-server mysql-server" className="w-full px-2.5 py-1.5 text-xs bg-background border border-border rounded text-foreground font-mono" />
                              )}
                              {s.type === 'copy' && (
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                  <select value={s.src} onChange={(e) => updateStep(tIdx, sIdx, { src: e.target.value })} className="px-2 py-1.5 text-xs bg-background border border-border rounded text-foreground font-mono">
                                    <option value="">选择主控包库中的包</option>
                                    {overview.packages.map((p) => <option key={p.id} value={p.filename}>{p.filename}</option>)}
                                  </select>
                                  <input value={s.dest} onChange={(e) => updateStep(tIdx, sIdx, { dest: e.target.value })} placeholder="远端路径 如 /opt/app.tar.gz" className="px-2 py-1.5 text-xs bg-background border border-border rounded text-foreground font-mono" />
                                  <select value={s.mode} onChange={(e) => updateStep(tIdx, sIdx, { mode: e.target.value })} className="px-2 py-1.5 text-xs bg-background border border-border rounded text-foreground font-mono">
                                    <option value="420">权限 0644</option>
                                    <option value="493">权限 0755 (可执行)</option>
                                    <option value="384">权限 0600</option>
                                  </select>
                                </div>
                              )}
                              {s.type === 'service' && (
                                <div className="flex gap-2">
                                  <select value={s.state} onChange={(e) => updateStep(tIdx, sIdx, { state: e.target.value })} className="px-2 py-1.5 text-xs bg-background border border-border rounded text-foreground">
                                    <option value="restart">restart 重启</option>
                                    <option value="start">start 启动</option>
                                    <option value="stop">stop 停止</option>
                                    <option value="reload">reload 重载</option>
                                    <option value="enable">enable 开机自启</option>
                                    <option value="daemon-reload">daemon-reload</option>
                                  </select>
                                  <input value={s.svc} onChange={(e) => updateStep(tIdx, sIdx, { svc: e.target.value })} placeholder="服务名，如 nginx / redis" className="flex-1 px-2.5 py-1.5 text-xs bg-background border border-border rounded text-foreground font-mono" />
                                </div>
                              )}
                              {s.type === 'wait' && (
                                <input type="number" min="0" max="600" value={s.seconds} onChange={(e) => updateStep(tIdx, sIdx, { seconds: e.target.value })} className="w-32 px-2.5 py-1.5 text-xs bg-background border border-border rounded text-foreground" placeholder="秒" />
                              )}
                            </div>
                          ))}
                          <button onClick={() => updateTask(tIdx, { steps: [...(t.steps || []), { type: 'run', name: '', cmd: '', timeout: 600 }] })} className="text-xs text-primary hover:underline flex items-center gap-1">
                            <Plus className="h-3.5 w-3.5" /> 添加步骤
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
              <button onClick={addTask} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-dashed border-primary/40 text-primary text-xs font-medium hover:bg-primary/5 transition">
                <Plus className="h-3.5 w-3.5" /> 添加子任务（绑定不同 IP）
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 目标选择与运行参数 */}
      <div className="bg-card border border-border rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Server className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">目标服务器与执行选项</h2>
        </div>

        <TargetSelector
          label="运行候选服务器（勾选或手动输入 IP；留空则自动按各子任务 targets 匹配清单中的服务器）"
          servers={overview.nodes.map((n) => ({ ip: n.ip, label: n.label }))}
          selected={targetIps ? targetIps.split(/[s,]+/).filter(Boolean) : []}
          manual={targetIps}
          onSelectedChange={(arr) => setTargetIps(arr.join(", "))}
          onManualChange={(val) => setTargetIps(val)}
        />

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="space-y-1">
            <label className="text-[11px] text-muted-foreground">执行模式</label>
            <select value={runOpts.mode} onChange={(e) => setRunOpts({ ...runOpts, mode: e.target.value })} className="w-full px-2.5 py-1.5 text-xs bg-background border border-border rounded text-foreground">
              <option value="parallel">按服务器并行（同一台内子任务串行）</option>
              <option value="serial">按子任务串行（第1组全部完成再跑第2组）</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] text-muted-foreground">并发数</label>
            <select value={runOpts.concurrency} onChange={(e) => setRunOpts({ ...runOpts, concurrency: parseInt(e.target.value, 10) })} className="w-full px-2.5 py-1.5 text-xs bg-background border border-border rounded text-foreground">
              {[4, 8, 16, 24, 32].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] text-muted-foreground">连接通道</label>
            <select value={runOpts.transport} onChange={(e) => setRunOpts({ ...runOpts, transport: e.target.value })} className="w-full px-2.5 py-1.5 text-xs bg-background border border-border rounded text-foreground">
              <option value="auto">自动（优先 SSH，无 SSH 走探针）</option>
              <option value="agent">仅探针（Agent 下发）</option>
              <option value="ssh">仅 SSH</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] text-muted-foreground">Root 提权</label>
            <select value={runOpts.become} onChange={(e) => setRunOpts({ ...runOpts, become: e.target.value })} className="w-full px-2.5 py-1.5 text-xs bg-background border border-border rounded text-foreground">
              <option value="auto">自动（非 root 加 sudo -n）</option>
              <option value="always">强制 sudo -n</option>
              <option value="never">不提权</option>
            </select>
          </div>
        </div>
      </div>

      {/* 分派预览 */}
      {preview && (
        <div className="bg-card border border-border rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-foreground">分派预览（IP → 子任务自动匹配结果）</h3>
            <button onClick={() => setPreview(null)} className="text-xs text-muted-foreground hover:text-foreground">收起</button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="border border-border rounded-lg p-3 space-y-2">
              <div className="text-xs font-semibold text-foreground">每个子任务分派到的 IP</div>
              {preview.task_summary.map((s) => (
                <div key={s.id} className="text-xs space-y-1">
                  <div className="font-medium text-foreground">{s.name} <span className="text-[10px] text-muted-foreground font-mono">({s.step_count} 步)</span></div>
                  <div className="font-mono text-[11px] text-muted-foreground break-words">{s.matched_ips.length ? s.matched_ips.join(', ') : '（无匹配 IP）'}</div>
                </div>
              ))}
            </div>
            <div className="border border-border rounded-lg p-3 space-y-2">
              <div className="text-xs font-semibold text-foreground">每台服务器执行的任务</div>
              <div className="max-h-52 overflow-y-auto space-y-1">
                {preview.assignments.map((a) => (
                  <div key={a.ip} className="text-[11px] font-mono flex flex-wrap gap-2">
                    <span className="text-foreground font-semibold">{a.ip}</span>
                    <span className="text-emerald-500">→ {a.matched_tasks.map((t) => t.name).join(' + ')}</span>
                  </div>
                ))}
                {preview.unassigned.length > 0 && (
                  <div className="text-[11px] text-amber-500 mt-2">未分派（不会执行）：{preview.unassigned.join(', ')}</div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 运行历史 */}
      <div className="bg-card border border-border rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-border/60 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-foreground">执行记录</h3>
          <span className="text-[11px] text-muted-foreground">点击记录查看各服务器执行进度</span>
        </div>
        {overview.runs.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted-foreground">暂无执行记录</div>
        ) : (
          <div className="divide-y divide-border/50">
            {overview.runs.map((r) => (
              <div key={r.id} className="px-5 py-3 flex flex-wrap items-center gap-3 hover:bg-muted/20 transition text-xs cursor-pointer" onClick={() => handleOpenRun(r.id)}>
                <span className="font-mono text-muted-foreground">#{r.id}</span>
                <span className="font-medium text-foreground">{r.name}</span>
                <span className="text-[11px] text-muted-foreground">{r.mode === 'serial' ? '子任务串行' : '服务器并行'}</span>
                {runSummary(r)}
                <span className="ml-auto text-[11px] text-muted-foreground">{r.total} 台 · {r.success} 成功 · {r.failed} 失败 · {formatTime(r.created_at)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 运行详情弹窗 */}
      {runModalOpen && runDetail && (
        <div className="fixed inset-0 z-[80] bg-black/70 flex items-center justify-center p-3 sm:p-6">
          <div className="w-full max-w-5xl max-h-[90vh] flex flex-col bg-card border border-border rounded-xl shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-border flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-sm font-semibold text-foreground">运行详情 #{runDetail.id} · {runDetail.name}</div>
                <div className="text-[11px] text-muted-foreground mt-0.5">
                  {runDetail.mode === 'serial' ? '按子任务串行' : '按服务器并行'} · 共 {runDetail.total} 台 · 成功 {runDetail.success} · 失败 {runDetail.failed}
                  {runDetail.live && ' · 实时执行中...'}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {runDetail.live && (
                  <button onClick={handleCancelRun} className="flex items-center gap-1 px-3 py-1.5 rounded-md bg-red-500/10 text-red-400 hover:bg-red-500/20 text-xs font-medium transition">
                    <Ban className="h-3.5 w-3.5" /> 取消运行
                  </button>
                )}
                <button onClick={() => { setRunModalOpen(false); if (pollTimer.current) clearInterval(pollTimer.current) }} className="px-3 py-1.5 rounded-md border border-border text-xs text-foreground hover:bg-muted transition">
                  关闭
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {runDetail.nodes.map((n, idx) => (
                <div key={`${n.ip}-${idx}`} className="border border-border rounded-lg p-3 space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-mono font-semibold text-foreground">{n.ip}</span>
                    <span className="text-muted-foreground">{n.label}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-mono">{n.transport || '...'}</span>
                    <span className={`font-semibold ${statusColor(n.status)}`}>{statusLabel(n.status)}</span>
                    <span className="ml-auto text-[10px] text-muted-foreground font-mono">{n.tasks && n.tasks.join(' + ')} · {n.duration_ms ? (n.duration_ms / 1000).toFixed(1) + 's' : ''}</span>
                  </div>
                  {n.error && <div className="text-[11px] text-red-400">{n.error}</div>}
                  {n.steps && n.steps.length > 0 && (
                    <div className="space-y-1.5">
                      {n.steps.map((s) => (
                        <div key={s.index} className="rounded bg-muted/30 px-2.5 py-1.5 text-[11px]">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-muted-foreground font-mono">[{s.index}]</span>
                            <span className={`font-medium ${s.status === 'success' ? 'text-emerald-500' : s.status === 'running' ? 'text-blue-400' : ['error', 'timeout', 'cancelled'].includes(s.status) ? 'text-red-400' : 'text-muted-foreground'}`}>{statusLabel(s.status)}</span>
                            <span className="text-foreground font-medium">{s.name}</span>
                            <span className="text-[10px] text-muted-foreground">({s.task})</span>
                            <span className="ml-auto text-[10px] font-mono text-muted-foreground">{s.duration_ms ? (s.duration_ms / 1000).toFixed(2) + 's' : ''}</span>
                          </div>
                          {s.error && <div className="text-red-400 mt-1 font-mono whitespace-pre-wrap">{s.error}</div>}
                          {s.output && (
                            <pre className="mt-1 font-mono text-[10px] text-muted-foreground whitespace-pre-wrap max-h-32 overflow-y-auto bg-black/20 p-1.5 rounded">{s.output}</pre>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {orchConfirm && (
        <div className="fixed inset-0 z-[110] bg-black/80 flex items-center justify-center p-4">
          <div className="w-full max-w-xl bg-card border-2 border-red-500/50 rounded-xl shadow-2xl overflow-hidden">
            <div className="px-5 py-4 bg-red-500/10 border-b border-red-500/20 flex items-center gap-2.5">
              <ShieldAlert className="h-5 w-5 text-red-500" />
              <h3 className="text-base font-bold text-red-500">编排包含高危命令 · 需二次确认</h3>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <ul className="space-y-1.5 p-3 rounded-lg bg-red-500/5 border border-red-500/20">
                {(orchConfirm.data.reasons || []).map((r, i) => <li key={i} className="text-red-400 font-mono">• {r}</li>)}
              </ul>
              <pre className="p-3 rounded-lg bg-[#0b1220] text-amber-200 font-mono text-[11px] max-h-48 overflow-auto whitespace-pre-wrap border border-border">{orchConfirm.data.preview}</pre>
            </div>
            <div className="px-5 py-3.5 border-t border-border flex justify-end gap-3">
              <button onClick={() => { orchConfirm.resolve(false); setOrchConfirm(null) }} className="px-4 py-2 rounded-md border border-border text-xs font-medium text-muted-foreground hover:text-foreground">取消下发</button>
              <button onClick={() => { orchConfirm.resolve(true); setOrchConfirm(null) }} className="px-4 py-2 rounded-md bg-red-600 text-white text-xs font-bold hover:bg-red-700">确认风险并执行</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
