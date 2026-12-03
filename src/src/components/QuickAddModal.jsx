import React, { useState } from 'react'
import http from '../lib/http'
import { X, Zap, AlertCircle, CheckCircle2, Loader2, KeyRound, ListChecks } from 'lucide-react'

// 解析快速添加文本：每行 IP:端口:用户名:密码
// 支持 IPv6 写成 [2001:db8::1]:22:root:pass；端口/用户名可省略（默认 22/root）
function parseServerLines(text) {
  const servers = []
  const errors = []
  const lines = String(text || '').split(/\r?\n/)

  lines.forEach((raw, index) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return

    let rest = line
    let ip = ''

    if (rest.startsWith('[')) {
      const end = rest.indexOf(']')
      if (end < 0) {
        errors.push(`第 ${index + 1} 行：IPv6 地址缺少 ]`)
        return
      }
      ip = rest.slice(1, end).trim()
      rest = rest.slice(end + 1)
      if (rest.startsWith(':')) rest = rest.slice(1)
    } else {
      const firstColon = rest.indexOf(':')
      if (firstColon < 0) {
        ip = rest
        rest = ''
      } else {
        ip = rest.slice(0, firstColon).trim()
        rest = rest.slice(firstColon + 1)
      }
    }

    if (!ip) {
      errors.push(`第 ${index + 1} 行：缺少 IP/域名`)
      return
    }

    const segs = rest === '' ? [] : rest.split(':')
    let port = 22
    let user = 'root'
    let password = ''

    if (segs.length > 0 && /^\d{1,5}$/.test(segs[0])) {
      port = parseInt(segs.shift(), 10)
    }
    if (segs.length > 0) {
      user = segs.shift() || 'root'
    }
    password = segs.join(':')

    if (port < 1 || port > 65535) {
      errors.push(`第 ${index + 1} 行：端口 ${port} 无效`)
      return
    }

    servers.push({ ip, port, user, password })
  })

  return { servers, errors }
}

export default function QuickAddModal({ open, onClose, onCreated }) {
  const [text, setText] = useState('')
  const [keyText, setKeyText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)

  if (!open) return null

  const close = () => {
    if (submitting) return
    setText('')
    setKeyText('')
    setError('')
    setResult(null)
    onClose()
  }

  const handleSubmit = async () => {
    setError('')
    const { servers, errors } = parseServerLines(text)

    if (errors.length > 0) {
      setError(errors.slice(0, 5).join('；') + (errors.length > 5 ? `；等 ${errors.length} 个错误` : ''))
      return
    }
    if (!servers.length) {
      setError('请至少输入一台服务器，格式：IP:端口:用户名:密码')
      return
    }

    const key = keyText.trim()
    const payload = servers.map((s) => ({
      ...s,
      // 密码留空时使用下方私钥；密码优先
      key: s.password ? '' : key
    }))

    setSubmitting(true)
    try {
      const res = await http.post('/api/node/batch-create', {
        servers: payload,
        update_interval: 5,
        record_interval: 60,
        record_limit: 1440,
        remark: '快速添加'
      })
      if (res && res.status === 0) {
        setResult(res.data)
        setText('')
        setKeyText('')
      } else {
        setError(res?.message || '快速添加失败')
      }
    } catch (e) {
      setError('网络异常，快速添加失败')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-card border border-border rounded-xl shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-border bg-card flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-primary/10 text-primary border border-primary/20 flex items-center justify-center">
              <Zap className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-foreground">快速添加服务器</h2>
              <p className="text-xs text-muted-foreground">批量粘贴 IP / SSH 凭据，一次创建多台节点</p>
            </div>
          </div>
          <button onClick={close} className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto flex-1 space-y-4 bg-background">
          <div className="text-[11px] text-muted-foreground bg-muted/30 border border-border rounded-lg px-3 py-2 leading-relaxed">
            每行一台：<code className="font-mono text-foreground">IP:端口:用户名:密码</code><br />
            端口/用户名可省略（默认 22/root）；密码可留空，将使用下方私钥；IPv6 请写成 <code className="font-mono">[2001:db8::1]:22:root:pass</code>。
          </div>

          <div className="space-y-1.5">
            <label className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <ListChecks className="h-3.5 w-3.5 text-muted-foreground" />
              服务器列表
            </label>
            <textarea
              rows={7}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={`1.1.1.1:222:root:a4ker.cc\n2.2.2.2:22:root:\n# 以 # 开头的行为注释`}
              className="w-full px-3 py-2.5 text-xs bg-background border border-border rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-primary resize-y"
            />
          </div>

          <div className="space-y-1.5">
            <label className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
              SSH 私钥（可选，密码留空时使用）
            </label>
            <textarea
              rows={5}
              value={keyText}
              onChange={(e) => setKeyText(e.target.value)}
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              className="w-full px-3 py-2 text-xs bg-background border border-border rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-primary resize-y"
            />
            <p className="text-[11px] text-muted-foreground">
              填了私钥后，列表中密码为空的服务器将自动使用该私钥；密码不为空时仍使用密码。
            </p>
          </div>

          {error && (
            <div className="text-xs text-red-500 bg-red-500/10 border border-red-500/20 rounded-md px-3 py-2 flex items-start gap-2">
              <AlertCircle className="h-4 w-4 flex-shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {result && (
            <div className="space-y-2">
              <div className="text-xs text-emerald-500 bg-emerald-500/10 border border-emerald-500/20 rounded-md px-3 py-2 flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 flex-shrink-0" />
                <span>成功添加 {result.created.length} 台服务器{result.skipped.length ? `，跳过 ${result.skipped.length} 台` : ''}</span>
              </div>
              {result.skipped.length > 0 && (
                <div className="text-[11px] text-amber-500 bg-amber-500/10 border border-amber-500/20 rounded-md px-3 py-2 space-y-1">
                  {result.skipped.map((s, i) => (
                    <div key={i} className="font-mono">{s.ip || '(空)'}：{s.reason}</div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-border bg-card flex items-center justify-end gap-2 flex-shrink-0">
          <button
            onClick={close}
            className="px-4 py-2 text-xs rounded-lg border border-border text-muted-foreground hover:bg-muted transition"
          >
            {result ? '关闭' : '取消'}
          </button>
          {result ? (
            <button
              onClick={() => {
                const res = result
                setText('')
                setKeyText('')
                setError('')
                setResult(null)
                if (onCreated) onCreated(res)
              }}
              className="px-5 py-2 bg-primary text-primary-foreground font-semibold text-xs rounded-lg hover:bg-primary/90 transition shadow-sm"
            >
              完成
            </button>
          ) : (
            <button
              onClick={handleSubmit}
              disabled={submitting}
              className="flex items-center gap-1.5 px-5 py-2 bg-primary text-primary-foreground font-semibold text-xs rounded-lg hover:bg-primary/90 transition shadow-sm disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
              {submitting ? '正在添加...' : '开始添加'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
