import { useEffect, useState } from 'react'
import { Ic } from './Icon'

export type ToastItem = { id: number; msg: string; tone: string; leaving?: boolean }

/** 单条 toast：hover 暂停计时，danger 6s / 其余 4s，可键盘关闭 */
function ToastRow({ item, onDismiss }: { item: ToastItem; onDismiss: (id: number) => void }) {
  const [hover, setHover] = useState(false)
  useEffect(() => {
    if (hover) return
    const life = item.tone === 'danger' ? 6000 : 4000
    const timer = window.setTimeout(() => onDismiss(item.id), life)
    return () => window.clearTimeout(timer)
  }, [hover, item.id, item.tone, onDismiss])
  return (
    <div
      className={`toast${item.leaving ? ' out' : ''}`}
      data-tone={item.tone}
      role={item.tone === 'danger' ? 'alert' : 'status'}
      aria-live={item.tone === 'danger' ? 'assertive' : 'polite'}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <span className="toast-dot" />
      <span className="toast-msg">{item.msg}</span>
      <button className="toast-close" aria-label="关闭提示" title="关闭" onClick={() => onDismiss(item.id)}>
        <Ic name="x" />
      </button>
    </div>
  )
}

export default function Toasts({ items, onDismiss }: { items: ToastItem[]; onDismiss: (id: number) => void }) {
  return (
    <div className="toasts" id="toasts">
      {items.map((t) => (
        <ToastRow key={t.id} item={t} onDismiss={onDismiss} />
      ))}
    </div>
  )
}
