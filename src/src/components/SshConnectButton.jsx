import React, { useState, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { Terminal, Search, X, Server, Play, CheckSquare, Square } from 'lucide-react'
import http from '../lib/http'
import MultiTerminalModal from './MultiTerminalModal'

export default function SshConnectButton() {
  const [open, setOpen] = useState(false)
  const [nodes, setNodes] = useState([])
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState({}) // nodeKey -> transport
  const [termOpen, setTermOpen] = useState(false)
  const [termItems, setTermItems] = useState([])
  const [termTransportMap, setTermTransportMap] = useState({})
  const [msg, setMsg] = useState('')

  const fetchNodes = async () => {
    setLoading(true)
    setMsg('')
    try {
      const res = await http.get('/api/nodes')
      if (res && res.status === 0) {
        const list = (res.data || []).filter((n) => n.ip)
        setNodes(list)
      } else {
        setMsg(res?.message || '获取节点失败')
      }
    } catch (e) {
      setMsg('获取节点失败，请确认已登录管理员账号')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (open) fetchNodes()
  }, [open])

  const filtered = useMemo(() => {
    const kw = search.trim().toLowerCase()
    const list = [...nodes].sort((a, b) => String(a.ip).localeCompare(String(b.ip), undefined, { numeric: true }))
    if (!kw) return list
    return list.filter((n) => String(n.label || '').toLowerCase().includes(kw) || String(n.ip || '').toLowerCase().includes(kw))
  }, [nodes, search])

  const keyOf = (n) => String(n.index_id || n.display_id || n.id)

  const selectedKeys = Object.keys(selected)
  const canConnectCount = selectedKeys.length

  const toggleNode = (n) => {
    const k = keyOf(n)
    setSelected((prev) => {
      const next = { ...prev }
      if (next[k]) {
        delete next[k]
      } else {
        if (Object.keys(next).length >= 4) {
          setMsg('一次最多同时连接 4 台服务器')
          return prev
        }
        const ver = parseInt((n.snapshot || {}).agent_version, 10) || 0
        const defMode = (n.ssh_ready || n.ssh_password || n.ssh_key) ? 'ssh' : (n.installed && ver >= 2 ? 'agent' : 'ssh')
        next[k] = defMode
      }
      return next
    })
  }

  const setMode = (n, mode) => {
    const k = keyOf(n)
    setSelected((prev) => ({ ...prev, [k]: mode }))
  }

  const startConnect = () => {
    const items = []
    const tMap = {}
    for (const n of nodes) {
      const k = keyOf(n)
      if (selected[k]) {
        // 注意：node_id 必须使用服务端 getNodeMetaById 识别的 id（index_id 优先）
        items.push({
          node_id: n.index_id || n.id,
          label: n.label || n.ip,
          ip: n.ip,
          hasSsh: Boolean(n.ssh_ready)
        })
        tMap[n.index_id || n.id] = selected[k]
      }
    }
    if (!items.length) return
    setTermItems(items)
    setTermTransportMap(tMap)
    setOpen(false)
    setTermOpen(true)
  }

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20 text-xs font-semibold transition cursor-pointer"
        title="通过 SSH 或探针连接服务器（最多 4 台分屏）"
      >
        <Terminal className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">SSH连接</span>
      </button>

      {open && createPortal(
        <div className="fixed inset-0 z-[9990] bg-black/60 flex items-center justify-center p-3">
          <div className="w-full max-w-2xl max-h-[85vh] flex flex-col bg-card border border-border rounded-xl shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-border flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-primary" />
                <h3 className="text-sm font-semibold text-foreground">选择服务器连接终端（最多 4 台）</h3>
              </div>
              <button onClick={() => setOpen(false)} className="p-1 text-muted-foreground hover:text-foreground">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="px-5 py-3 border-b border-border/60 flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索名称或 IP..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-background border border-border rounded-md text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                />
              </div>
              <span className="text-xs font-medium text-primary">已选 {canConnectCount} / 4</span>
              {canConnectCount > 0 && (
                <button onClick={() => setSelected({})} className="text-xs text-muted-foreground hover:text-foreground">清空</button>
              )}
            </div>

            {msg && <div className="mx-5 mt-3 p-2 rounded bg-red-500/10 text-red-400 text-xs">{msg}</div>}

            <div className="flex-1 overflow-y-auto divide-y divide-border/40">
              {loading ? (
                <div className="py-10 text-center text-xs text-muted-foreground">正在加载服务器列表...</div>
              ) : filtered.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">没有匹配的服务器</div>
              ) : filtered.map((n) => {
                const k = keyOf(n)
                const mode = selected[k]
                const isSelected = Boolean(mode)
                const hasSsh = Boolean(n.ssh_ready)
                const ver = parseInt((n.snapshot || {}).agent_version, 10) || 0
                const hasAgent = Boolean(n.installed) && ver >= 2

                return (
                  <div key={k} className={`px-5 py-2.5 flex flex-wrap items-center gap-3 transition ${isSelected ? 'bg-primary/5' : 'hover:bg-muted/30'}`}>
                    <button disabled={!hasSsh && !hasAgent} onClick={() => toggleNode(n)} className="flex items-center gap-2 text-left min-w-0 flex-1 disabled:opacity-40 disabled:cursor-not-allowed">
                      {isSelected ? <CheckSquare className="h-4 w-4 text-primary shrink-0" /> : <Square className="h-4 w-4 text-muted-foreground shrink-0" />}
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-foreground truncate">{n.label || '未命名主机'}</div>
                        <div className="text-[11px] font-mono text-muted-foreground">{n.ip} · {hasSsh ? 'SSH可用' : '无SSH凭据'} {hasAgent ? `· Agent v${ver}` : ''}</div>
                      </div>
                    </button>

                    {isSelected && (
                      <select
                        value={mode}
                        onChange={(e) => setMode(n, e.target.value)}
                        className="px-2 py-1 text-xs bg-background border border-border rounded text-foreground"
                      >
                        {hasSsh && <option value="ssh">SSH 长连接</option>}
                        {hasAgent && <option value="agent">探针命令控制台（逐条下发）</option>}
                        {!hasSsh && !hasAgent && <option value="ssh">SSH（未配置凭据）</option>}
                      </select>
                    )}
                  </div>
                )
              })}
            </div>

            <div className="px-5 py-3 border-t border-border bg-muted/20 flex items-center justify-between gap-3">
              <div className="text-[11px] text-muted-foreground leading-relaxed">
                支持 SSH 交互长连接与探针命令控制台（无 SSH 凭据时通过探针逐条下发命令，受高危命令拦截保护）。Agent PTY 反向长连接保持关闭。
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button onClick={() => setOpen(false)} className="px-3 py-1.5 rounded-md border border-border text-xs text-muted-foreground hover:text-foreground transition">取消</button>
                <button
                  onClick={startConnect}
                  disabled={canConnectCount === 0}
                  className="flex items-center gap-1.5 px-4 py-1.5 rounded-md bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 transition disabled:opacity-40"
                >
                  <Play className="h-3.5 w-3.5" /> 启动终端
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      <MultiTerminalModal
        open={termOpen}
        items={termItems}
        transportMap={termTransportMap}
        onClose={() => setTermOpen(false)}
      />
    </>
  )
}
