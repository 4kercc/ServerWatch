import React, { useEffect, useRef, useState } from 'react'
import http from '../lib/http'
import TerminalModal from '../components/TerminalModal'
import ReportPreviewModal from '../components/ReportPreviewModal'
import {
  ClipboardCheck, Play, Download, Eye, Trash2, RefreshCw, Clock,
  AlertCircle, CheckCircle2, Loader2, CalendarClock, FileText,
  Terminal, Bot, Server as ServerIcon, ShieldOff, X, DownloadCloud,
  ChevronLeft, ChevronRight
} from 'lucide-react'

const PAGE_SIZE = 100

function formatTime(ts) {
  if (!ts) return '-'
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

function StatusBadge({ status }) {
  if (status === 'running') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-500/10 text-blue-400 border border-blue-500/20">
        <Loader2 className="h-3 w-3 animate-spin" /> 巡检中
      </span>
    )
  }
  if (status === 'error') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/10 text-red-400 border border-red-500/20">
        <AlertCircle className="h-3 w-3" /> 失败
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/10 text-emerald-500 border border-emerald-500/20">
      <CheckCircle2 className="h-3 w-3" /> 已完成
    </span>
  )
}

export default function Inspection() {
  const [loading, setLoading] = useState(true)
  const [overview, setOverview] = useState({ schedule: { enabled: false, time: '03:00' }, reports: [], running: null })
  const [schedule, setSchedule] = useState({ enabled: false, time: '03:00' })
  const [savingSchedule, setSavingSchedule] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [preview, setPreview] = useState({ open: false, loading: false, html: '', title: '', error: '', report: null })
  const [nodes, setNodes] = useState([])
  const [termSession, setTermSession] = useState({ open: false, node: null, mode: 'ssh' })
  const [ignoreOpen, setIgnoreOpen] = useState(false)
  const [ignoreText, setIgnoreText] = useState('')
  const [savingIgnore, setSavingIgnore] = useState(false)
  const [downloadingAll, setDownloadingAll] = useState(false)
  const [page, setPage] = useState(1)
  const pollRef = useRef(null)

  const fetchOverview = async (silent = false) => {
    try {
      const res = await http.get('/api/inspection/overview')
      if (res && res.data) {
        setOverview(res.data)
        if (!silent) setSchedule(res.data.schedule || { enabled: false, time: '03:00' })
        setRunning(Boolean(res.data.running))
        const hasRunning = res.data.running || (res.data.reports || []).some(r => r.status === 'running')
        if (hasRunning && !pollRef.current) {
          startPolling()
        } else if (!hasRunning && pollRef.current) {
          clearInterval(pollRef.current)
          pollRef.current = null
        }
      }
    } catch (e) {
      if (!silent) setError('获取巡检数据失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchOverview()
    http.get('/api/nodes').then((res) => {
      if (res && res.data) {
        setNodes(res.data.filter(n => n.installed && !n.discovered))
      }
    }).catch(() => {})
    return () => {
      if (pollRef.current) clearInterval(pollRef.current)
    }
  }, [])

  const startPolling = () => {
    if (pollRef.current) return
    pollRef.current = setInterval(() => fetchOverview(true), 3000)
  }

  const handleRun = async () => {
    setError('')
    setNotice('')
    try {
      await http.post('/api/inspection/run', {})
      setRunning(true)
      setNotice('巡检任务已启动，正在并发采集各节点数据...')
      await fetchOverview(true)
      startPolling()
    } catch (e) {
      setError('启动巡检失败')
    }
  }

  const handleSaveSchedule = async () => {
    setSavingSchedule(true)
    setError('')
    setNotice('')
    try {
      const res = await http.post('/api/inspection/schedule', {
        enabled: schedule.enabled,
        time: schedule.time
      })
      if (res && res.status === 0) {
        setNotice(schedule.enabled ? `已开启每日 ${schedule.time} 自动巡检` : '已关闭每日自动巡检')
        await fetchOverview(true)
      } else {
        setError(res?.message || '保存定时设置失败')
      }
    } catch (e) {
      setError('保存定时设置失败')
    } finally {
      setSavingSchedule(false)
    }
  }

  const openIgnore = () => {
    const units = (overview.schedule && overview.schedule.ignore_units) || []
    setIgnoreText(units.join('\n'))
    setIgnoreOpen(true)
  }

  const handleSaveIgnore = async () => {
    setSavingIgnore(true)
    setError('')
    setNotice('')
    try {
      const units = ignoreText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      const res = await http.post('/api/inspection/ignore', { units })
      if (res && res.status === 0) {
        setNotice(res.message || '忽略清单已保存')
        setIgnoreOpen(false)
        await fetchOverview(true)
      } else {
        setError(res?.message || '保存忽略清单失败')
      }
    } catch (e) {
      setError('保存忽略清单失败')
    } finally {
      setSavingIgnore(false)
    }
  }

  const fetchReportBlob = async (id) => {
    const blob = await http.get(`/api/inspection/report/${id}/download`, { responseType: 'blob' })
    return blob instanceof Blob ? blob : new Blob([blob], { type: 'text/html;charset=utf-8' })
  }

  const handleView = async (report) => {
    setPreview({
      open: true,
      loading: true,
      html: '',
      title: `巡检报告 #${report.id}`,
      error: '',
      report
    })
    try {
      const blob = await fetchReportBlob(report.id)
      const html = await blob.text()
      setPreview((prev) => ({ ...prev, loading: false, html }))
    } catch (e) {
      setPreview((prev) => ({ ...prev, loading: false, error: '加载报告失败，请尝试下载后打开' }))
    }
  }

  const closePreview = () => {
    setPreview((prev) => ({ ...prev, open: false, html: '', report: null, error: '' }))
  }

  const handleDownload = async (report) => {
    try {
      const blob = await fetchReportBlob(report.id)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `serverwatch-inspection-${report.id}.html`
      a.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      setError('下载报告失败')
    }
  }

  const handleDownloadAll = async () => {
    if (!reports.length) return
    setDownloadingAll(true)
    setError('')
    try {
      const blob = await http.get('/api/inspection/reports/download-all', { responseType: 'blob' })
      const zipBlob = blob instanceof Blob ? blob : new Blob([blob], { type: 'application/zip' })
      const url = URL.createObjectURL(zipBlob)
      const a = document.createElement('a')
      a.href = url
      a.download = `serverwatch-inspection-reports-${Date.now()}.zip`
      a.click()
      URL.revokeObjectURL(url)
      setNotice(`已打包下载 ${reports.filter(r => r.status === 'ready').length} 份报告`)
    } catch (e) {
      setError('下载全部报告失败')
    } finally {
      setDownloadingAll(false)
    }
  }

  const handleRemove = async (report) => {
    if (!window.confirm(`确定删除 ${formatTime(report.created_at)} 的巡检报告？`)) return
    try {
      await http.delete(`/api/inspection/report/${report.id}`)
      await fetchOverview(true)
    } catch (e) {
      setError('删除报告失败')
    }
  }

  const reports = overview.reports || []
  const latest = reports.find(r => r.status === 'ready')
  const ignoreUnits = (overview.schedule && overview.schedule.ignore_units) || []
  const totalPages = Math.max(1, Math.ceil(reports.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pageReports = reports.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      {/* 头部 */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border/60 pb-5">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-primary/10 text-primary border border-primary/20 flex items-center justify-center">
            <ClipboardCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-foreground">巡检报告</h1>
            <p className="text-xs text-muted-foreground mt-0.5">
              一键巡检所有已接入节点，覆盖 CPU / 内存 / 磁盘 / 进程 / 端口 / 服务 / 安全基线
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => fetchOverview()}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border bg-card hover:bg-muted text-xs font-medium text-muted-foreground hover:text-foreground transition"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
          <button
            onClick={handleRun}
            disabled={running}
            className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold shadow-sm transition ${
              running ? 'bg-muted text-muted-foreground cursor-not-allowed' : 'bg-primary text-primary-foreground hover:bg-primary/90'
            }`}
          >
            {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {running ? '巡检进行中...' : '立即巡检'}
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3.5 bg-red-500/10 border border-red-500/20 text-red-400 rounded-lg text-xs flex items-center gap-2">
          <AlertCircle className="h-4 w-4 flex-shrink-0" />
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3.5 bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 rounded-lg text-xs flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 flex-shrink-0" />
          {notice}
        </div>
      )}

      {/* 定时任务与概览 */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 bg-card border border-border rounded-xl p-5 shadow-sm space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CalendarClock className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-sm font-semibold text-foreground">每日自动巡检</h2>
            </div>
            <button
              onClick={openIgnore}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-muted/40 hover:bg-muted text-[11px] font-medium text-muted-foreground hover:text-foreground transition"
              title="配置不参与告警的服务清单"
            >
              <ShieldOff className="h-3.5 w-3.5" />
              忽略服务清单
              {ignoreUnits.length > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-primary/10 text-primary font-mono">{ignoreUnits.length}</span>
              )}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 text-xs text-foreground cursor-pointer select-none">
              <input
                type="checkbox"
                checked={schedule.enabled}
                onChange={(e) => setSchedule({ ...schedule, enabled: e.target.checked })}
                className="accent-primary"
              />
              开启每日定时巡检
            </label>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Clock className="h-3.5 w-3.5" />
              <span>每天</span>
              <input
                type="time"
                value={schedule.time}
                onChange={(e) => setSchedule({ ...schedule, time: e.target.value })}
                className="px-2.5 py-1.5 text-xs bg-background border border-border rounded-md font-mono focus:outline-none focus:ring-1 focus:ring-primary"
              />
              <span>自动执行一次</span>
            </div>
            <button
              onClick={handleSaveSchedule}
              disabled={savingSchedule}
              className="px-3.5 py-1.5 rounded-md bg-muted text-foreground hover:bg-muted/80 text-xs font-medium transition disabled:opacity-50"
            >
              {savingSchedule ? '保存中...' : '保存定时设置'}
            </button>
          </div>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            巡检范围：所有已安装探针的节点。有 SSH 凭据优先走 SSH，否则通过探针心跳通道执行；报告永久保存，可随时回看或下载 HTML。
          </p>
          {ignoreUnits.length > 0 && (
            <p className="text-[11px] text-muted-foreground">
              已忽略 {ignoreUnits.length} 项服务：
              <span className="font-mono">{ignoreUnits.slice(0, 6).join('、')}{ignoreUnits.length > 6 ? ' …' : ''}</span>
            </p>
          )}
        </div>

        <div className="bg-card border border-border rounded-xl p-5 shadow-sm">
          <h2 className="text-sm font-semibold text-foreground mb-3">最近一次巡检</h2>
          {latest ? (
            <div className="space-y-2">
              <div className="text-xs text-muted-foreground">{formatTime(latest.created_at)} · {latest.trigger_type === 'scheduled' ? '定时触发' : '手动触发'}</div>
              <div className="grid grid-cols-4 gap-2 text-center">
                <div className="rounded-lg bg-muted/40 border border-border/60 py-2">
                  <div className="text-lg font-bold text-foreground">{latest.total}</div>
                  <div className="text-[10px] text-muted-foreground">节点</div>
                </div>
                <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/20 py-2">
                  <div className="text-lg font-bold text-emerald-500">{latest.ok_count}</div>
                  <div className="text-[10px] text-muted-foreground">正常</div>
                </div>
                <div className="rounded-lg bg-amber-500/10 border border-amber-500/20 py-2">
                  <div className="text-lg font-bold text-amber-500">{latest.warn_count}</div>
                  <div className="text-[10px] text-muted-foreground">警告</div>
                </div>
                <div className="rounded-lg bg-red-500/10 border border-red-500/20 py-2">
                  <div className="text-lg font-bold text-red-500">{latest.fail_count}</div>
                  <div className="text-[10px] text-muted-foreground">异常</div>
                </div>
              </div>
              <button
                onClick={() => handleView(latest)}
                className="w-full mt-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-border bg-muted/40 hover:bg-muted text-xs font-medium text-foreground transition"
              >
                <Eye className="h-3.5 w-3.5" /> 查看最新报告
              </button>
            </div>
          ) : (
            <div className="text-xs text-muted-foreground py-6 text-center">
              还没有巡检报告，点击右上角「立即巡检」生成第一份
            </div>
          )}
        </div>
      </div>

      {/* 节点连接 */}
      <div className="bg-card border border-border rounded-xl shadow-sm overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-border/60">
          <div className="flex items-center gap-2">
            <ServerIcon className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-semibold text-foreground">节点连接</span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-primary/10 text-primary font-mono">{nodes.length}</span>
          </div>
          <span className="text-[11px] text-muted-foreground">SSH 交互终端 / 探针命令控制台</span>
        </div>
        {nodes.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted-foreground">暂无已接入节点</div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3 p-4">
            {nodes.map(n => {
              const ver = parseInt((n.snapshot || {}).agent_version, 10) || 0
              const hasSsh = Boolean(n.ssh_ready)
              const hasAgent = Boolean(n.installed) && ver >= 2
              const sudoMode = parseInt((n.snapshot || {}).agent_sudo, 10) === 1
              return (
                <div key={n.id} className="border border-border rounded-lg p-3 bg-muted/20">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-foreground truncate">{n.label || '未命名主机'}</span>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      <span className={`text-[10px] px-1.5 py-0.5 rounded border ${hasSsh ? 'bg-emerald-500/10 text-emerald-500 border-emerald-500/20' : 'bg-muted text-muted-foreground border-border'}`}>SSH</span>
                      <span className={`text-[10px] px-1.5 py-0.5 rounded border ${hasAgent ? 'bg-blue-500/10 text-blue-400 border-blue-500/20' : 'bg-muted text-muted-foreground border-border'}`}>
                        {hasAgent ? (sudoMode ? 'AGENT·ROOT' : 'AGENT') : 'AGENT'}
                      </span>
                    </div>
                  </div>
                  <div className="text-[11px] text-muted-foreground font-mono mt-0.5 truncate">
                    {n.ip || '-'}{hasAgent ? ` · 探针 v${ver}` : ''}
                  </div>
                  <div className="flex items-center gap-2 mt-2.5">
                    <button
                      disabled={!hasSsh}
                      onClick={() => setTermSession({ open: true, node: n, mode: 'ssh' })}
                      className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-medium transition disabled:opacity-40 disabled:cursor-not-allowed"
                      title={hasSsh ? '打开 SSH 交互终端' : '未配置 SSH 凭据'}
                    >
                      <Terminal className="h-3.5 w-3.5" /> SSH 终端
                    </button>
                    <button
                      disabled={!hasAgent}
                      onClick={() => setTermSession({ open: true, node: n, mode: 'agent' })}
                      className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 rounded-md bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-medium transition disabled:opacity-40 disabled:cursor-not-allowed"
                      title={hasAgent ? '打开探针命令控制台' : '探针版本过低或未安装'}
                    >
                      <Bot className="h-3.5 w-3.5" /> 探针控制台
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 报告列表 */}
      <div className="bg-card border border-border rounded-xl shadow-sm overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-border/60">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-semibold text-foreground">历史报告</span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-primary/10 text-primary font-mono">{reports.length}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-muted-foreground">永久保存</span>
            <button
              onClick={handleDownloadAll}
              disabled={downloadingAll || reports.length === 0}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-muted text-foreground hover:bg-muted/80 text-[11px] font-medium transition disabled:opacity-50"
              title="将全部巡检报告打包为 ZIP 下载"
            >
              {downloadingAll ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <DownloadCloud className="h-3.5 w-3.5" />}
              {downloadingAll ? '打包中...' : '下载全部'}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-muted-foreground text-sm">
            <Loader2 className="h-5 w-5 animate-spin" /> 正在加载...
          </div>
        ) : reports.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-center px-6">
            <ClipboardCheck className="h-10 w-10 text-muted-foreground/50 mb-3" />
            <p className="text-sm font-medium text-foreground">暂无巡检报告</p>
            <p className="text-xs text-muted-foreground mt-1">点击「立即巡检」对所有节点执行一次全面体检</p>
          </div>
        ) : (
          <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground border-b border-border/60">
                  <th className="px-5 py-3 font-medium">生成时间</th>
                  <th className="px-4 py-3 font-medium">触发方式</th>
                  <th className="px-4 py-3 font-medium">节点</th>
                  <th className="px-4 py-3 font-medium">正常 / 警告 / 异常</th>
                  <th className="px-4 py-3 font-medium">状态</th>
                  <th className="px-5 py-3 font-medium text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {pageReports.map(r => (
                  <tr key={r.id} className="border-b border-border/40 hover:bg-muted/30 transition">
                    <td className="px-5 py-3.5 font-mono text-xs text-foreground">{formatTime(r.created_at)}</td>
                    <td className="px-4 py-3.5 text-xs text-muted-foreground">{r.trigger_type === 'scheduled' ? '每日定时' : '手动触发'}</td>
                    <td className="px-4 py-3.5 text-xs text-foreground">{r.total}</td>
                    <td className="px-4 py-3.5 text-xs">
                      <span className="text-emerald-500 font-semibold">{r.ok_count}</span>
                      <span className="text-muted-foreground"> / </span>
                      <span className="text-amber-500 font-semibold">{r.warn_count}</span>
                      <span className="text-muted-foreground"> / </span>
                      <span className="text-red-500 font-semibold">{r.fail_count}</span>
                    </td>
                    <td className="px-4 py-3.5"><StatusBadge status={r.status} /></td>
                    <td className="px-5 py-3.5">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          onClick={() => handleView(r)}
                          disabled={r.status !== 'ready'}
                          className="p-1.5 rounded-md bg-muted hover:bg-muted/70 text-foreground transition disabled:opacity-40"
                          title="在线查看"
                        >
                          <Eye className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => handleDownload(r)}
                          disabled={r.status !== 'ready'}
                          className="p-1.5 rounded-md bg-muted hover:bg-muted/70 text-foreground transition disabled:opacity-40"
                          title="下载 HTML"
                        >
                          <Download className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => handleRemove(r)}
                          className="p-1.5 rounded-md bg-red-500/10 hover:bg-red-500/20 text-red-500 transition"
                          title="删除报告"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {reports.length > PAGE_SIZE && (
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 border-t border-border/60 bg-card">
              <span className="text-[11px] text-muted-foreground">
                第 <span className="font-mono text-foreground">{currentPage}</span> / {totalPages} 页 · 共 {reports.length} 份报告
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setPage(1)}
                  disabled={currentPage <= 1}
                  className="px-2.5 py-1 rounded-md border border-border bg-muted/40 text-[11px] text-muted-foreground hover:bg-muted transition disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  首页
                </button>
                <button
                  onClick={() => setPage(currentPage - 1)}
                  disabled={currentPage <= 1}
                  className="flex items-center gap-0.5 px-2.5 py-1 rounded-md border border-border bg-muted/40 text-[11px] text-muted-foreground hover:bg-muted transition disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <ChevronLeft className="h-3.5 w-3.5" /> 上一页
                </button>
                <button
                  onClick={() => setPage(currentPage + 1)}
                  disabled={currentPage >= totalPages}
                  className="flex items-center gap-0.5 px-2.5 py-1 rounded-md border border-border bg-muted/40 text-[11px] text-muted-foreground hover:bg-muted transition disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  下一页 <ChevronRight className="h-3.5 w-3.5" />
                </button>
                <button
                  onClick={() => setPage(totalPages)}
                  disabled={currentPage >= totalPages}
                  className="px-2.5 py-1 rounded-md border border-border bg-muted/40 text-[11px] text-muted-foreground hover:bg-muted transition disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  末页
                </button>
              </div>
            </div>
          )}
          </>
        )}
      </div>

      {/* 忽略服务清单弹窗 */}
      {ignoreOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-card border border-border rounded-xl shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-border">
              <div className="flex items-center gap-2.5">
                <ShieldOff className="h-4 w-4 text-muted-foreground" />
                <div>
                  <h3 className="text-sm font-semibold text-foreground">忽略服务清单</h3>
                  <p className="text-[11px] text-muted-foreground">这些 systemd unit 失败时不计入巡检告警</p>
                </div>
              </div>
              <button
                onClick={() => setIgnoreOpen(false)}
                className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <textarea
                rows={8}
                value={ignoreText}
                onChange={(e) => setIgnoreText(e.target.value)}
                placeholder={`logrotate.service\napt-daily.service\n*.mount`}
                className="w-full px-3 py-2.5 text-xs bg-background border border-border rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-primary resize-y"
              />
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                每行一个 systemd unit 名称，支持 <code className="font-mono text-foreground">*</code> 通配符（如 <code className="font-mono">*.mount</code>、<code className="font-mono">apt-daily*.service</code>）。
                保存后仅对之后生成的巡检报告生效，已生成的历史报告不会改变。
              </p>
            </div>
            <div className="px-5 py-3 border-t border-border flex items-center justify-end gap-2">
              <button
                onClick={() => setIgnoreOpen(false)}
                className="px-4 py-2 text-xs rounded-lg border border-border text-muted-foreground hover:bg-muted transition"
              >
                取消
              </button>
              <button
                onClick={handleSaveIgnore}
                disabled={savingIgnore}
                className="flex items-center gap-1.5 px-5 py-2 bg-primary text-primary-foreground font-semibold text-xs rounded-lg hover:bg-primary/90 transition shadow-sm disabled:opacity-50"
              >
                {savingIgnore && <Loader2 className="h-4 w-4 animate-spin" />}
                {savingIgnore ? '保存中...' : '保存清单'}
              </button>
            </div>
          </div>
        </div>
      )}

      <TerminalModal
        open={termSession.open}
        node={termSession.node}
        mode={termSession.mode}
        onClose={() => setTermSession({ open: false, node: null, mode: 'ssh' })}
      />

      <ReportPreviewModal
        open={preview.open}
        title={preview.title}
        html={preview.html}
        loading={preview.loading}
        error={preview.error}
        onClose={closePreview}
        onDownload={preview.report ? () => handleDownload(preview.report) : null}
      />
    </div>
  )
}
