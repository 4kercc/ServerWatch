import React, { useEffect, useRef, useState } from 'react'
import http from '../lib/http'
import { Terminal as TerminalIcon, X, Bot, ShieldCheck, Loader2 } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

function shq(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "'\\''") + "'"
}

const STATUS_TEXT = {
  connecting: '连接中...',
  connected: '已连接',
  waiting: '等待探针执行...',
  closed: '已断开',
  error: '连接失败'
}

export default function TerminalModal({ open, node, mode, onClose }) {
  const containerRef = useRef(null)
  const termRef = useRef(null)
  const fitRef = useRef(null)
  const wsRef = useRef(null)
  const stateRef = useRef({ line: '', cwd: '~', busy: false, pendingCd: false })
  const [status, setStatus] = useState('connecting')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || !node) return
    let disposed = false
    let ws = null
    let term = null
    let fit = null
    let resizeObserver = null

    const writeLine = (text, color) => {
      if (!term) return
      const prefix = color ? `\x1b[${color}m` : ''
      const suffix = color ? '\x1b[0m' : ''
      term.write(prefix + text + suffix)
    }

    const prompt = () => {
      if (!term) return
      const st = stateRef.current
      term.write(`\r\n\x1b[32m${node.label || 'node'}\x1b[0m:\x1b[36m${st.cwd}\x1b[0m$ `)
    }

    const init = async () => {
      setStatus('connecting')
      setError('')

      term = new Terminal({
        cursorBlink: true,
        fontSize: 13,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
        scrollback: 3000,
        convertEol: false,
        theme: {
          background: '#0b1220',
          foreground: '#dbe4f0',
          cursor: '#38bdf8',
          selectionBackground: '#334155'
        }
      })
      fit = new FitAddon()
      term.loadAddon(fit)
      term.open(containerRef.current)
      fit.fit()
      termRef.current = term
      fitRef.current = fit

      resizeObserver = new ResizeObserver(() => {
        try { fit.fit() } catch (e) {}
      })
      resizeObserver.observe(containerRef.current)

      if (mode === 'ssh') {
        term.writeln('\x1b[90m正在申请终端票据...\x1b[0m')
      } else {
        term.writeln('\x1b[90m探针命令控制台：每条命令通过心跳任务执行，非交互式 Shell（cd 会被保持）。\x1b[0m')
      }

      let ticket
      try {
        const res = await http.post('/api/terminal/ticket', {
          node_id: node.index_id || node.id,
          mode
        })
        ticket = res && res.data && res.data.ticket
        if (!ticket) throw new Error(res?.message || '获取终端票据失败')
      } catch (e) {
        if (disposed) return
        setStatus('error')
        setError(e.message || '获取终端票据失败')
        writeLine('连接失败: ' + (e.message || '获取终端票据失败'), '31')
        return
      }
      if (disposed) return

      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
      const wsUrl = `${proto}://${window.location.host}/api/terminal/ws?ticket=${encodeURIComponent(ticket)}`
      ws = new WebSocket(wsUrl)
      wsRef.current = ws

      ws.onopen = () => {
        setStatus('connected')
      }

      ws.onmessage = (event) => {
        let msg
        try { msg = JSON.parse(event.data) } catch (e) { return }

        if (msg.type === 'ready') {
          setStatus('connected')
          if (mode === 'ssh') {
            term.writeln('\x1b[32m已连接到 ' + (msg.node || node.label) + ' (' + (msg.ip || node.ip || '') + ')\x1b[0m')
          } else {
            term.writeln('\x1b[32m探针通道就绪，命令将在下一次心跳时执行。\x1b[0m')
            prompt()
          }
          term.focus()
        } else if (msg.type === 'output') {
          term.write(String(msg.data || '').replace(/\r?\n/g, '\r\n'))
        } else if (msg.type === 'busy') {
          setStatus('waiting')
        } else if (msg.type === 'result') {
          const st = stateRef.current
          if (msg.output) term.write(String(msg.output).replace(/\r?\n/g, '\r\n'))
          if (msg.status !== 'success') {
            term.write(`\r\n\x1b[31m[${msg.status}] ${msg.error || '执行失败'}\x1b[0m`)
          }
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
          setError(msg.message || '终端错误')
          term.writeln('\r\n\x1b[31m' + (msg.message || '终端错误') + '\x1b[0m')
        } else if (msg.type === 'exit') {
          setStatus('closed')
          term.writeln('\r\n\x1b[90m会话已结束\x1b[0m')
        }
      }

      ws.onerror = () => {
        setStatus('error')
        setError('WebSocket 连接失败')
        term.writeln('\r\n\x1b[31mWebSocket 连接失败\x1b[0m')
      }

      ws.onclose = () => {
        if (disposed) return
        setStatus((prev) => (prev === 'error' ? prev : 'closed'))
      }

      term.onData((data) => {
        if (!ws || ws.readyState !== 1) return
        if (mode === 'ssh') {
          ws.send(JSON.stringify({ type: 'input', data }))
          return
        }

        // Agent 模式：本地行编辑，回车后把整条命令交给探针执行
        const st = stateRef.current
        if (st.busy) return
        if (data === '\r') {
          term.write('\r\n')
          const command = st.line.trim()
          st.line = ''
          if (!command) { prompt(); return }
          if (command === 'clear' || command === 'cls') { term.clear(); prompt(); return }

          st.busy = true
          if (/^cd(\s|$)/.test(command)) {
            const target = command.replace(/^cd\s*/, '').trim() || '~'
            st.pendingCd = true
            ws.send(JSON.stringify({ type: 'exec', command: `cd ${target} && pwd`, timeout: 60 }))
          } else {
            ws.send(JSON.stringify({
              type: 'exec',
              command: `cd ${shq(st.cwd)} 2>/dev/null || true; ${command}`,
              timeout: 60
            }))
          }
          setStatus('waiting')
        } else if (data === '\u007f') {
          if (st.line.length > 0) {
            st.line = st.line.slice(0, -1)
            term.write('\b \b')
          }
        } else if (data === '\u0003') {
          st.line = ''
          term.write('^C')
          prompt()
        } else if (data >= ' ' || data === '\t') {
          st.line += data
          term.write(data)
        }
      })

      term.onResize(({ cols, rows }) => {
        if (ws && ws.readyState === 1 && mode === 'ssh') {
          ws.send(JSON.stringify({ type: 'resize', cols, rows }))
        }
      })

      setTimeout(() => {
        try { fit.fit() } catch (e) {}
        term.focus()
      }, 50)
    }

    init()

    return () => {
      disposed = true
      try { if (ws) ws.close() } catch (e) {}
      try { if (resizeObserver) resizeObserver.disconnect() } catch (e) {}
      try { if (term) term.dispose() } catch (e) {}
      termRef.current = null
      fitRef.current = null
      wsRef.current = null
    }
  }, [open, node, mode])

  if (!open || !node) return null

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-5xl h-[78vh] flex flex-col bg-card border border-border rounded-xl shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3 border-b border-border bg-card flex-shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary border border-primary/20 flex items-center justify-center">
              {mode === 'ssh' ? <TerminalIcon className="h-4 w-4" /> : <Bot className="h-4 w-4" />}
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-foreground truncate">
                {node.label || '未命名主机'}
                <span className="ml-2 text-[10px] font-mono px-1.5 py-0.5 rounded border border-border bg-muted text-muted-foreground align-middle">
                  {mode === 'ssh' ? 'SSH' : 'AGENT'}
                </span>
              </div>
              <div className="text-[11px] text-muted-foreground font-mono truncate">
                {node.ip || '-'} · {mode === 'ssh' ? '交互式 Shell' : '探针命令控制台（非交互）'}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span className={`text-[11px] flex items-center gap-1 ${
              status === 'connected' ? 'text-emerald-500' : status === 'waiting' ? 'text-amber-400' : status === 'error' ? 'text-red-400' : 'text-muted-foreground'
            }`}>
              {(status === 'connecting' || status === 'waiting') && <Loader2 className="h-3 w-3 animate-spin" />}
              {STATUS_TEXT[status] || status}
            </span>
            <button onClick={onClose} className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 bg-[#0b1220] p-2 min-h-0">
          <div ref={containerRef} className="w-full h-full" />
        </div>

        <div className="px-5 py-2 border-t border-border bg-card text-[11px] text-muted-foreground flex items-center justify-between gap-3 flex-shrink-0">
          <span>
            {mode === 'ssh'
              ? 'SSH 交互终端：支持 vim/top 等全屏程序，30 分钟无操作或 2 小时自动断开。'
              : '探针控制台：命令通过 monitor 用户（或 sudo 模式）执行，每条命令等待一次心跳，不支持 vim/top 等交互程序。'}
          </span>
          {error && <span className="text-red-400 truncate">{error}</span>}
        </div>
      </div>
    </div>
  )
}
