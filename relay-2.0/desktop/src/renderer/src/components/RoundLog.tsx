import { useEffect, useRef, useState } from 'react'
import type { AgentStepView } from '../../../shared/agent'
import { Ic } from './Icon'

const fmtTokens = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

/**
 * 轮次与上下文：图四那种浮层列表。
 * 收起时只占左下角一行，展开后按时间正序列出每一轮，当前轮高亮。
 */
export default function RoundLog({ steps, tokens }: { steps: AgentStepView[]; tokens: number }) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    setActive(steps.length - 1)
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [open, steps.length])

  return (
    <div className="round-log">
      <button className="round-trigger" id="roundTrigger" onClick={() => setOpen((v) => !v)}>
        <Ic name="layers" />
        <span>{steps.length} 轮</span>
        <em>{fmtTokens(tokens)} tok</em>
        <Ic name="chevron-down" className={open ? 'flip' : ''} />
      </button>

      {open && (
        <>
          <div className="round-mask" onClick={() => setOpen(false)} />
          <div className="round-pop" ref={listRef} role="dialog" aria-label="轮次与上下文">
            <div className="round-head">轮次与上下文</div>
            {steps.length ? (
              steps.map((s, i) => (
                <button
                  key={`${s.index}-${i}`}
                  className="round-item"
                  data-on={active === i ? 1 : undefined}
                  onClick={() => setActive(i)}
                  title={s.result || s.verify || ''}
                >
                  <b>#{s.index}</b>
                  <span>{s.thought || s.rationale || s.tool}</span>
                  <em>{s.tool}</em>
                </button>
              ))
            ) : (
              <div className="round-empty">还没有轮次，输入目标后会逐轮出现</div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
