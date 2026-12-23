import React, { useEffect } from 'react'
import { AlertTriangle, Download, Loader2, X } from 'lucide-react'

/**
 * 报告在线预览：用 iframe srcDoc 在当前页面内渲染，避免移动端
 * window.open(blobURL) 被拦截或一直加载的问题。
 */
export default function ReportPreviewModal({
  open,
  title,
  html,
  loading,
  error,
  onClose,
  onDownload
}) {
  useEffect(() => {
    if (!open) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose && onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onClose])

  if (!open) return null

  return (
    <div className="fixed inset-0 z-[100] flex flex-col bg-background">
      <div
        className="flex items-center gap-2 sm:gap-3 px-3 sm:px-5 py-2.5 sm:py-3 border-b border-border bg-card shrink-0"
        style={{ paddingTop: 'max(0.625rem, env(safe-area-inset-top))' }}
      >
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-foreground truncate">{title || '报告预览'}</div>
          <div className="text-[11px] text-muted-foreground mt-0.5">在线预览 · 支持下载 HTML 后本地打开</div>
        </div>
        {onDownload && (
          <button
            type="button"
            onClick={onDownload}
            className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-md bg-muted hover:bg-muted/80 text-xs font-medium text-foreground transition shrink-0"
          >
            <Download className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">下载</span>
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          className="p-2 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition shrink-0"
          title="关闭预览"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 min-h-0 bg-white">
        {loading ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-muted-foreground bg-background">
            <Loader2 className="h-6 w-6 animate-spin" />
            <span className="text-sm">正在加载报告...</span>
          </div>
        ) : error ? (
          <div className="h-full flex flex-col items-center justify-center gap-3 px-6 text-center bg-background">
            <AlertTriangle className="h-8 w-8 text-red-500" />
            <div className="text-sm font-medium text-foreground">{error}</div>
            <div className="text-xs text-muted-foreground">可尝试点击右上角「下载」，下载后用浏览器打开。</div>
          </div>
        ) : (
          <iframe
            title={title || '报告预览'}
            srcDoc={html || ''}
            sandbox=''
            referrerPolicy="no-referrer"
            className="w-full h-full border-0 bg-white"
          />
        )}
      </div>
    </div>
  )
}
