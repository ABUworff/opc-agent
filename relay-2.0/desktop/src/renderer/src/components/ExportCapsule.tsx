import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Ic } from './Icon'
import type { RelayCtx } from '../lib/types'
import { makeT } from '../lib/i18n'

const ITEMS: { key: 'mcp' | 'context' | 'zip' | 'evidence'; label: string; en: string; desc: string; enDesc: string; icon: string; soon?: string }[] = [
  { key: 'mcp', label: '导出为 MCP', en: 'Export as MCP', desc: 'mcp-config.json + 工具 schema + 资源清单', enDesc: 'mcp-config.json + tool schema + resource list', icon: 'layers' },
  { key: 'context', label: '导出为上下文', en: 'Export as context', desc: '设计 / 账本 / 页面压成 Markdown', enDesc: 'Design / ledger / pages as Markdown', icon: 'file-text' },
  { key: 'zip', label: '导出为 ZIP', en: 'Export as ZIP', desc: 'design / pages / canvas / 账本', enDesc: 'design / pages / canvas / ledger', icon: 'folder' },
  { key: 'evidence', label: '导出为证据包', en: 'Export evidence pack', desc: '答辩用完整证据 ZIP', enDesc: 'Full evidence ZIP for review', icon: 'database' }
]

/**
 * 画布右上角导出胶囊：四项导出，点击向下弹开卡片。
 * 十三-17：卡片用 portal 到 body，避免被画布 overflow 裁剪导致「点开没内容」。
 */
export default function ExportCapsule({ ctx }: { ctx: RelayCtx }) {
  const L = makeT(ctx.prefs.lang)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null)
  const pillRef = useRef<HTMLButtonElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)

  const toggle = (): void => {
    if (open) {
      setOpen(false)
      return
    }
    const r = pillRef.current?.getBoundingClientRect()
    setPos(
      r
        ? { top: Math.round(r.bottom + 8), right: Math.max(8, Math.round(window.innerWidth - r.right)) }
        : { top: 56, right: 24 }
    )
    setOpen(true)
  }

  const run = async (key: (typeof ITEMS)[number]['key']) => {
    setBusy(key)
    try {
      await ctx.act({ type: 'exportBundle', format: key })
    } finally {
      setBusy(null)
    }
  }

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    // 十三-24：不用全屏遮罩（会吞掉其它交互）；capture 阶段点外部才关闭
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node | null
      if (!t) return
      if (cardRef.current?.contains(t) || pillRef.current?.contains(t)) return
      setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown, true)
    }
  }, [open])

  return (
    <div className="export-capsule" data-open={open ? 1 : 0}>
      <button
        ref={pillRef}
        className="export-pill"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={toggle}
        title={L('导出', 'Export')}
      >
        <Ic name="download" />
        {L('导出', 'Export')}
        <Ic name="chevron-down" className="export-caret" />
      </button>
      {open && pos
        ? createPortal(
            <div className="export-card" ref={cardRef} style={{ position: 'fixed', top: pos.top, right: pos.right, zIndex: 70 }}>
                <div className="export-head">
                  {L('导出', 'Export')} <span>{L('实验性：MCP 仅供外部 agent 参考', 'Experimental: MCP is for external agents')}</span>
                </div>
                {ITEMS.map((it) => (
                  <button key={it.key} className="export-item" disabled={busy === it.key} onClick={() => void run(it.key)}>
                    <span className="export-icon">
                      <Ic name={it.icon} />
                    </span>
                    <span className="export-text">
                      <b>{L(it.label, it.en)}</b>
                      <em>{L(it.desc, it.enDesc)}</em>
                    </span>
                    {busy === it.key ? <span className="export-spin" /> : <Ic name="chevron-right" />}
                  </button>
                ))}
              </div>,
            document.body
          )
        : null}
    </div>
  )
}
