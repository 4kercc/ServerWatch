import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import http from '../lib/http'
import {
  X, Terminal as TerminalIcon, Bot, Loader2, RefreshCw, Zap,
  ShieldCheck, Monitor, SendHorizontal
} from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

function shq(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "'\\''") + "'"
}

function base64ToBytes(b64) {
  const bin = atob(b64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  return arr
}

/**
 * 单窗格终端实例：
 * - ssh：SSH 交互长连接
 * - pty：Agent 反向长连接 PTY（交互式 Shell，目标机需有 python3）
 * - agent：Agent 命令控制台（轮询心跳，无 python3 时的回退）
 */
function TerminalPane({ item, transport, onUpdateStatus }) {
  const containerRef = useRef(null)
  const [status, setStatus] = useState('connecting')
  const [hint, setHint] = useState('')
  const wsRef = useRef(null)
  const modeRef = useRef(transport)

  useEffect(() => {
    let disposed = false
    let ws = null
    let term = null
    let fit = null
    let ro = null
    modeRef.current = transport
    const st = { line: '', cwd: '~', busy: false, pendingCd: false }

    const prompt = () => {
      if (!term) return
      term.write(`\r\n\x1b[32m${item.label || 'node'}\x1b[0m:\x1b[36m${st.cwd}\x1b[0m$ `)
    }

    const start = async (initMode) => {
      term = new Terminal({
        cursorBlink: true,
        fontSize: 12,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        scrollback: 2000,
        convertEol: false,
        theme: { background: '#0b1220', foreground: '#dbe4f0', cursor: '#38bdf8', selectionBackground: '#334155' }
      })
      fit = new FitAddon()
      term.loadAddon(fit)
      if (containerRef.current) term.open(containerRef.current)
      try { fit.fit() } catch (e) {}

      ro = new ResizeObserver(() => { try { fit.fit() } catch (e) {} })
      if (containerRef.current) ro.observe(containerRef.current)

      let ticket
      try {
        const res = await http.post('/api/terminal/ticket', { node_id: item.node_id, mode: initMode })
        ticket = res.data.ticket
      } catch (e) {
        if (!disposed) {
          setStatus('error')
          term.writeln('\x1b[31m获取票据失败: ' + (e.response?.data?.message || e.message || '') + '\x1b[0m')
        }
        return
      }
      if (disposed) return

      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
      ws = new WebSocket(`${proto}://${window.location.host}/api/terminal/ws?ticket=${encodeURIComponent(ticket)}`)
      wsRef.current = ws

      ws.onmessage = (event) => {
        let msg
        try { msg = JSON.parse(event.data) } catch (e) { return }
        if (msg.type === 'ready') {
          setStatus('connected')
          const modeTag = msg.mode === 'ssh' ? 'SSH 交互长连接' : (msg.mode === 'pty' ? 'Agent 长连接 PTY' : '探针命令控制台')
          setHint(modeTag)
          term.writeln(`\x1b[32m已连接 [${modeTag}] → ${msg.node || item.label}\x1b[0m`)
          term.focus()
        } else if (msg.type === 'output') {
          term.write(String(msg.data || '').replace(/\r?\n/g, '\r\n'))
        } else if (msg.type === 'output_b64') {
          term.write(base64ToBytes(msg.data))
        } else if (msg.type === 'info') {
          if (msg.message) setHint(msg.message)
        } else if (msg.type === 'pty_unavailable') {
          term.writeln(`\r\n\x1b[33m${msg.message || 'PTY 不可用，已自动回退到命令控制台'}\x1b[0m`)
          setHint('已回退到探针命令控制台（5 秒心跳延迟，非交互）')
          modeRef.current = 'agent'
          try { ws.send(JSON.stringify({ type: 'fallback_console' })) } catch (e) {}
          setTimeout(prompt, 200)
        } else if (msg.type === 'confirm_required') {
          setStatus('connected')
          const yes = window.confirm('探针命令触发高危拦截：\n\n' + (msg.message || '') + '\n\n命令：' + msg.command + '\n\n确认仅对这一台服务器执行该命令吗？')
          if (yes) {
            st.busy = true
            setStatus('waiting')
            http.post('/api/terminal/agent-confirm', { node_id: item.node_id, command: msg.command }).then((r) => {
              const tok = r.data && r.data.confirm_token
              if (!tok) throw new Error('确认令牌签发失败')
              ws.send(JSON.stringify({ type: 'exec', command: msg.command, timeout: 60, confirm_token: tok }))
            }).catch((err) => {
              st.busy = false
              term.writeln('\r\n\x1b[31m[确认取消] ' + (err.response?.data?.message || err.message) + '\x1b[0m')
              prompt()
            })
          } else {
            term.writeln('\r\n\x1b[33m[已取消高危命令下发]\x1b[0m')
            prompt()
          }
        } else if (msg.type === 'busy') {
          setStatus('waiting')
        } else if (msg.type === 'result') {
          if (msg.output) term.write(String(msg.output).replace(/\r?\n/g, '\r\n'))
          if (msg.status !== 'success') term.write(`\r\n\x1b[31m[${msg.status}] ${msg.error || '失败'}\x1b[0m`)
          if (st.pendingCd) {
            const lines = String(msg.output || '').trim().split(/\r?\n/).filter(Boolean)
            const last = lines[lines.length - 1] || ''
            if (msg.status === 'success' && last.startsWith('/')) st.cwd = last
            st.pendingCd = false
          }
          st.busy = false
          setStatus('connected')
          prompt()
        } else if (msg.type === 'error') {
          setStatus('error')
          term.writeln('\r\n\x1b[31m' + (msg.message || '错误') + '\x1b[0m')
        } else if (msg.type === 'exit') {
          setStatus('closed')
          term.writeln('\r\n\x1b[90m会话已结束\x1b[0m')
        }
      }

      ws.onerror = () => { if (!disposed) setStatus('error') }
      ws.onclose = () => { if (!disposed) setStatus((p) => (p === 'error' ? p : 'closed')) }

      term.onData((data) => {
        if (!ws || ws.readyState !== 1) return
        // SSH 与交互式 PTY 都是逐字符透传
        if (modeRef.current === 'ssh' || modeRef.current === 'pty') {
          ws.send(JSON.stringify({ type: 'input', data }))
          return
        }
        if (st.busy) return
        if (data === '\r') {
          term.write('\r\n')
          const cmd = st.line.trim()
          st.line = ''
          if (!cmd) { prompt(); return }
          if (cmd === 'clear') { term.clear(); prompt(); return }
          st.busy = true
          if (/^cd(\s|$)/.test(cmd)) {
            const target = cmd.replace(/^cd\s*/, '').trim() || '~'
            st.pendingCd = true
            ws.send(JSON.stringify({ type: 'exec', command: `cd ${target} && pwd`, timeout: 60 }))
          } else {
            ws.send(JSON.stringify({ type: 'exec', command: `cd ${shq(st.cwd)} 2>/dev/null || true; ${cmd}`, timeout: 60 }))
          }
          setStatus('waiting')
        } else if (data === '\u007f') {
          if (st.line.length > 0) { st.line = st.line.slice(0, -1); term.write('\b \b') }
        } else if (data === '\u0003') {
          st.line = ''; term.write('^C'); prompt()
        } else if (data >= ' ' || data === '\t') {
          st.line += data; term.write(data)
        }
      })

      term.onResize(({ cols, rows }) => {
        if (ws && ws.readyState === 1 && (modeRef.current === 'ssh' || modeRef.current === 'pty')) {
          ws.send(JSON.stringify({ type: 'resize', cols, rows }))
        }
      })

      setTimeout(() => { try { fit.fit() } catch (e) {} }, 80)
    }

    start(transport)
    onUpdateStatus && onUpdateStatus(status)

    return () => {
      disposed = true
      try { if (ws) ws.close() } catch (e) {}
      try { if (ro) ro.disconnect() } catch (e) {}
      try { if (term) term.dispose() } catch (e) {}
    }
  }, [item.node_id, transport])

  return (
    <div className="flex flex-col bg-[#0b1220] rounded-lg border border-border/70 overflow-hidden min-h-[240px] relative z-10">
      <div className="flex items-center gap-2 px-3 py-1.5 bg-card border-b border-border text-xs">
        <span className={`h-2 w-2 rounded-full ${status === 'connected' ? 'bg-emerald-500' : status === 'error' ? 'bg-red-500' : 'bg-amber-400 animate-pulse'}`}></span>
        <span className="font-semibold text-foreground truncate">{item.label || item.ip}</span>
        <span className="font-mono text-[11px] text-muted-foreground">{item.ip}</span>
        <span className="ml-auto text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-mono">
          {transport === 'ssh' ? 'SSH' : 'AGENT'}
        </span>
      </div>
      <div ref={containerRef} className="flex-1 min-h-[180px] p-1" />
      {hint && (
        <div className="px-3 py-1 text-[10px] text-muted-foreground bg-card/80 border-t border-border/60 truncate">{hint}</div>
      )}
    </div>
  )
}

/**
 * 批量命令广播栏（可选）：把命令同时发往所有已连接的交互终端
 */
export default function MultiTerminalModal({ open, items, transportMap, onClose }) {
  const [transportOverride, setTransportOverride] = useState({})

  if (!open || !items || !items.length) return null

  const count = Math.min(4, items.length)
  const gridClass = count === 1
    ? 'grid-cols-1 grid-rows-1'
    : count === 2
      ? 'grid-cols-1 lg:grid-cols-2 grid-rows-2 lg:grid-rows-1'
      : 'grid-cols-1 md:grid-cols-2 grid-rows-3 md:grid-rows-2'

  return createPortal(
    <div className="fixed inset-0 z-[9999] bg-black/85 backdrop-blur-sm flex flex-col p-2 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-card border border-border rounded-xl mb-2">
        <div className="flex items-center gap-2">
          <TerminalIcon className="h-4 w-4 text-primary" />
          <span className="text-sm font-semibold text-foreground">SSH 连接终端中心</span>
          <span className="text-[11px] text-muted-foreground">已连接 {count} 台 · 支持分屏并排操作</span>
        </div>
        <div className="flex items-center gap-3">
          <span className="hidden sm:inline text-[11px] text-muted-foreground">
            探针连接优先尝试「反向长连接 PTY」（支持 vim/top 实时交互）；若无 python3 则自动回退命令控制台
          </span>
          <button onClick={onClose} className="flex items-center gap-1 px-3 py-1.5 rounded-md bg-muted hover:bg-muted/80 text-xs text-foreground transition">
            <X className="h-3.5 w-3.5" /> 关闭全部
          </button>
        </div>
      </div>

      <div className={`flex-1 min-h-0 grid ${gridClass} gap-2 bg-[#0b1220] p-2 rounded-xl border border-border overflow-y-auto`}>
        {items.slice(0, 4).map((it) => {
          const override = transportOverride[it.node_id]
          const transport = override || (transportMap && transportMap[it.node_id]) || (it.hasSsh ? 'ssh' : 'pty')
          return (
            <TerminalPane
              key={`${it.node_id}-${transport}`}
              item={it}
              transport={transport}
              onUpdateStatus={() => {}}
            />
          )
        })}
      </div>
    </div>,
    document.body
  )
}
