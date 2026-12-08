import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { loadPrefs } from '../lib/prefs'
import { makeT } from '../lib/i18n'

type AskOpts = {
  title: string
  body?: string
  initial?: string
  placeholder?: string
  multiline?: boolean
  /** 允许留空提交（用于“清除标签”“可留空”的场景） */
  optional?: boolean
  okText?: string
  cancelText?: string
}

type ConfirmOpts = {
  title: string
  body?: string
  okText?: string
  cancelText?: string
  danger?: boolean
}

type Req =
  | { kind: 'ask'; opts: AskOpts; resolve: (v: string | null) => void }
  | { kind: 'confirm'; opts: ConfirmOpts; resolve: (v: boolean) => void }

let push: ((req: Req) => void) | null = null

/** 十-2.4：替代 window.prompt 的内联输入弹窗 */
export function askText(opts: AskOpts | string): Promise<string | null> {
  const o = typeof opts === 'string' ? { title: opts } : opts
  return new Promise((resolve) => {
    if (!push) {
      resolve(null)
      return
    }
    push({ kind: 'ask', opts: o, resolve })
  })
}

/** 十-2.2：破坏性操作二次确认（默认焦点落在取消） */
export function confirmDialog(opts: ConfirmOpts | string): Promise<boolean> {
  const o = typeof opts === 'string' ? { title: opts } : opts
  return new Promise((resolve) => {
    if (!push) {
      resolve(false)
      return
    }
    push({ kind: 'confirm', opts: o, resolve })
  })
}

export default function DialogHost() {
  const L = makeT(loadPrefs().lang)
  const [req, setReq] = useState<Req | null>(null)
  const [text, setText] = useState('')
  const layerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const lastFocus = useRef<HTMLElement | null>(null)

  useEffect(() => {
    push = (r) => {
      lastFocus.current = (document.activeElement as HTMLElement | null) ?? null
      setReq(r)
      setText(r.kind === 'ask' ? r.opts.initial ?? '' : '')
    }
    return () => {
      push = null
    }
  }, [])

  useEffect(() => {
    if (!req) return
    const t = window.setTimeout(() => {
      if (req.kind === 'ask') inputRef.current?.focus()
      else cancelRef.current?.focus()
    }, 30)
    // 十-3.3：无论焦点在哪，Escape 都能关闭当前对话框
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      if (req.kind === 'ask') req.resolve(null)
      else req.resolve(false)
      setReq(null)
      window.setTimeout(() => lastFocus.current?.focus(), 0)
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(t)
      window.removeEventListener('keydown', onKey)
    }
  }, [req])

  if (!req) return null

  const close = (value: string | null | boolean): void => {
    if (req.kind === 'ask') req.resolve(value as string | null)
    else req.resolve(value === true)
    setReq(null)
    // 十-3.3：关闭后焦点回到触发元素
    window.setTimeout(() => lastFocus.current?.focus(), 0)
  }

  const submit = (): void => {
    if (req.kind === 'ask') {
      const v = text.trim()
      if (!v && !req.opts.optional) return
      close(v)
    } else if (!req.opts.danger) close(true)
    else close(true)
  }

  const opts = req.opts
  const danger = req.kind === 'confirm' && req.opts.danger

  // 轻量焦点陷阱：Tab 在弹层内循环
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      close(req.kind === 'ask' ? null : false)
      return
    }
    if (e.key === 'Enter' && req.kind === 'ask' && !(opts as AskOpts).multiline) {
      e.preventDefault()
      submit()
      return
    }
    if (e.key !== 'Tab') return
    const nodes = layerRef.current?.querySelectorAll<HTMLElement>('button, input, textarea, [tabindex="0"]')
    if (!nodes || !nodes.length) return
    const list = Array.from(nodes).filter((n) => !n.hasAttribute('disabled'))
    const first = list[0]
    const last = list[list.length - 1]
    if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    } else if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    }
  }

  return (
    <div className="dialog-layer" role="presentation">
      <div className="dialog-mask" onClick={() => close(req.kind === 'ask' ? null : false)} />
      <div
        className="dialog-box"
        ref={layerRef}
        role={req.kind === 'confirm' ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby="dlg-title"
        data-danger={danger ? 1 : undefined}
        onKeyDown={onKeyDown}
      >
        <h3 id="dlg-title">{opts.title}</h3>
        {opts.body && <p className="dialog-body">{opts.body}</p>}
        {req.kind === 'ask' &&
          ((opts as AskOpts).multiline ? (
            <textarea
              ref={inputRef as RefObject<HTMLTextAreaElement>}
              className="dialog-input"
              rows={4}
              value={text}
              placeholder={(opts as AskOpts).placeholder}
              onChange={(e) => setText(e.target.value)}
            />
          ) : (
            <input
              ref={inputRef as RefObject<HTMLInputElement>}
              className="dialog-input"
              value={text}
              placeholder={(opts as AskOpts).placeholder}
              onChange={(e) => setText(e.target.value)}
            />
          ))}
        <div className="dialog-actions">
          <button
            ref={cancelRef}
            className="dialog-btn"
            onClick={() => close(req.kind === 'ask' ? null : false)}
            type="button"
          >
            {(opts as AskOpts).cancelText ?? L('取消', 'Cancel')}
          </button>
          <button
            className="dialog-btn primary"
            data-danger={danger ? 1 : undefined}
            onClick={submit}
            disabled={req.kind === 'ask' && !text.trim() && !(opts as AskOpts).optional}
            type="button"
          >
            {opts.okText ?? (req.kind === 'ask' ? L('确定', 'OK') : L('继续', 'Continue'))}
          </button>
        </div>
      </div>
    </div>
  )
}
