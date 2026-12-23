import React, { useState } from 'react'
import { Server, Search, X } from 'lucide-react'

function ipSortValue(ip) {
  const str = String(ip || "").trim()
  if (!str) return null
  const parts = str.split(".")
  if (parts.length === 4 && parts.every((p) => /^d+$/.test(p))) {
    return parts.reduce((acc, p) => acc * 256 + (parseInt(p, 10) || 0), 0)
  }
  return str
}

function TargetSelector({
  label,
  servers = [],
  selected = [],
  manual = '',
  onSelectedChange,
  onManualChange,
  compact = false
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [draft, setDraft] = useState([])

  const sortedServers = [...servers].sort((a, b) => {
    const va = ipSortValue(a.ip)
    const vb = ipSortValue(b.ip)
    if (va === null && vb === null) return 0
    if (va === null) return 1
    if (vb === null) return -1
    if (typeof va === 'number' && typeof vb === 'number') return va - vb
    return String(va).localeCompare(String(vb))
  })

  const keyword = search.trim().toLowerCase()
  const filteredServers = keyword
    ? sortedServers.filter((s) => String(s.label || '').toLowerCase().includes(keyword) || String(s.ip || '').toLowerCase().includes(keyword))
    : sortedServers

  const serverByIp = new Map(servers.map((s) => [s.ip, s]))

  const openPicker = () => {
    setDraft([...selected])
    setSearch('')
    setOpen(true)
  }

  const toggleDraft = (ip) => {
    setDraft((prev) => (prev.includes(ip) ? prev.filter((x) => x !== ip) : [...prev, ip]))
  }

  const allFilteredSelected = filteredServers.length > 0 && filteredServers.every((s) => draft.includes(s.ip))

  const toggleAllFiltered = () => {
    const ips = filteredServers.map((s) => s.ip)
    setDraft((prev) => {
      if (allFilteredSelected) return prev.filter((ip) => !ips.includes(ip))
      return [...new Set([...prev, ...ips])]
    })
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-[11px] font-medium text-muted-foreground">{label}</label>
        <div className="flex items-center gap-2">
          {selected.length > 0 && (
            <button
              type="button"
              onClick={() => onSelectedChange([])}
              className="text-[11px] text-muted-foreground hover:text-foreground transition"
            >
              清空已选
            </button>
          )}
          <button
            type="button"
            onClick={openPicker}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-muted/50 hover:bg-muted text-[11px] font-medium text-foreground transition"
          >
            <Server className="h-3.5 w-3.5" />
            选择服务器{selected.length ? ` (${selected.length})` : ''}
          </button>
        </div>
      </div>

      {selected.length > 0 && (
        <div className={`flex flex-wrap gap-1.5 overflow-y-auto p-2 rounded-md border border-border/60 bg-muted/25 ${compact ? 'max-h-16' : 'max-h-24'}`}>
          {selected.map((ip) => {
            const s = serverByIp.get(ip)
            return (
              <span key={ip} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-primary/25 bg-primary/10 text-primary text-[11px] font-mono">
                <span className="max-w-[180px] truncate">{s ? `${s.label || '未命名'} · ${ip}` : ip}</span>
                <button
                  type="button"
                  onClick={() => onSelectedChange(selected.filter((x) => x !== ip))}
                  className="hover:text-red-400 transition"
                  title="移除"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )
          })}
        </div>
      )}

      <textarea
        rows={compact ? 1 : 2}
        value={manual}
        onChange={(e) => onManualChange(e.target.value)}
        placeholder="也可手动输入 IP / CIDR / 域名，空格或逗号分隔；留空 = 所有已接入节点"
        className="w-full px-3 py-2 text-xs bg-background border border-border rounded-md font-mono focus:outline-none focus:ring-1 focus:ring-primary resize-y"
      />

      {open && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60" onClick={() => setOpen(false)}></div>
          <div className="relative w-full max-w-2xl max-h-[82vh] bg-card border border-border rounded-xl shadow-2xl flex flex-col overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-border/60">
              <div className="flex items-center gap-2">
                <Server className="h-4 w-4 text-muted-foreground" />
                <h3 className="text-sm font-semibold text-foreground">选择服务器</h3>
                <span className="text-[11px] text-muted-foreground">已选 {draft.length} 台</span>
              </div>
              <button onClick={() => setOpen(false)} className="p-1.5 rounded-md hover:bg-muted text-muted-foreground transition">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border/60">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索名称或 IP..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-background border border-border rounded-md focus:outline-none focus:ring-1 focus:ring-primary"
                />
              </div>
              <button
                type="button"
                onClick={toggleAllFiltered}
                disabled={filteredServers.length === 0}
                className="px-2.5 py-1.5 rounded-md bg-muted text-foreground hover:bg-muted/80 text-[11px] font-medium transition disabled:opacity-40"
              >
                {allFilteredSelected ? '取消全选当前' : '全选当前'}
              </button>
              <button
                type="button"
                onClick={() => setDraft([])}
                className="px-2.5 py-1.5 rounded-md border border-border text-muted-foreground hover:text-foreground text-[11px] transition"
              >
                清空
              </button>
            </div>

            <div className="flex-1 overflow-y-auto">
              {filteredServers.length === 0 ? (
                <div className="py-14 text-center text-xs text-muted-foreground">
                  {servers.length === 0 ? '暂无服务器，请先接入节点' : '没有匹配的服务器'}
                </div>
              ) : (
                filteredServers.map((s) => (
                  <label
                    key={s.ip}
                    className="flex items-center gap-2.5 px-5 py-2.5 border-b border-border/40 hover:bg-muted/40 cursor-pointer transition"
                  >
                    <input
                      type="checkbox"
                      checked={draft.includes(s.ip)}
                      onChange={() => toggleDraft(s.ip)}
                      className="accent-primary"
                    />
                    <span className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${s.online ? 'bg-emerald-500' : 'bg-muted-foreground/40'}`}></span>
                    <span className="text-xs text-foreground truncate">{s.label || '未命名主机'}</span>
                    {!s.installed && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-500 border border-amber-500/20 text-[10px]">未接入</span>
                    )}
                    <span className="ml-auto font-mono text-[11px] text-muted-foreground">{s.ip}</span>
                  </label>
                ))
              )}
            </div>

            <div className="flex items-center justify-between gap-3 px-5 py-3 border-t border-border/60 bg-muted/20">
              <span className="text-[11px] text-muted-foreground">勾选后会与手动输入合并，留空则扫描全部已接入节点</span>
              <div className="flex items-center gap-2">
                <button onClick={() => setOpen(false)} className="px-3 py-1.5 rounded-md border border-border text-xs text-muted-foreground hover:text-foreground transition">取消</button>
                <button
                  onClick={() => { onSelectedChange(draft); setOpen(false) }}
                  className="px-3.5 py-1.5 rounded-md bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 transition"
                >
                  应用选择
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}


export default TargetSelector
