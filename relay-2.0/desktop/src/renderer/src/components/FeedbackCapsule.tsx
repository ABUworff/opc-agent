import { useMemo, useState } from 'react'
import { Ic } from './Icon'
import type { RelayCtx } from '../lib/types'
import type { EventRecord } from '../../../shared/protocol'
import { makeT } from '../lib/i18n'

const clip = (s: string, n = 56): string => (s.length > n ? `${s.slice(0, n)}…` : s)

/** 八-0.4：画布右下角回话卡。只发 feedback，不走 sendUserMessage / 新任务 */
export default function FeedbackCapsule({ ctx }: { ctx: RelayCtx }) {
  const { state, act, pushToast } = ctx
  const L = makeT(ctx.prefs.lang)
  const [open, setOpen] = useState(true)
  const [text, setText] = useState('')
  const fb = state.agent.feedback

  const lines = useMemo(() => {
    const human = (e: EventRecord): string | null => {
      const p = e.payload ?? {}
      if (e.type === 'op.applied') return `✓ ${String(p.op ?? 'action')} → ${clip(String(p.detail ?? p.summary ?? p.reason ?? 'done'))}`
      if (e.type === 'op.rejected') return `⏸ ${String(p.op ?? 'action')} ${L('被拦', 'blocked')}：${clip(String(p.detail ?? p.code ?? ''))}`
      if (e.type === 'task.suspend') return p.deferred ? L('⏸ 已暂停 · 仍可补充给 agent', '⏸ Paused · you can still add notes') : L('⏸ 你接管了浏览器', '⏸ You took over the browser')
      if (e.type === 'task.resume') return L('✓ 继续执行', '✓ Resumed')
      if (e.type === 'promote.consumed') return L('✓ 交接完成 → agent 继续', '✓ Handoff done → agent continues')
      if (e.type === 'feedback.pushed') return L(`· 你补充：${clip(String(p.text ?? ''), 44)}`, `· You added: ${clip(String(p.text ?? ''), 44)}`)
      if (e.type === 'feedback.injected') return L(`✓ 已把 ${Number(p.count ?? 0)} 条补充注入 history`, `✓ Injected ${Number(p.count ?? 0)} notes into history`)
      return null
    }
    return state.events
      .map(human)
      .filter((x): x is string => Boolean(x))
      .slice(-6)
  }, [state.events, ctx.prefs.lang])

  const send = async () => {
    const value = text.trim()
    if (!value) return
    const res = await act({ type: 'feedback:push', text: value })
    if (res.message) pushToast(res.message, res.tone)
    if (res.ok) setText('')
  }

  return (
    <div className={`fb-capsule${open ? '' : ' collapsed'}`} id="fbCapsule">
      <button className="fb-head" onClick={() => setOpen((v) => !v)} title={L('feedback 实时通道', 'Live feedback channel')} aria-expanded={open}>
        <Ic name="activity" />
        <b>{L('补充给 agent', 'Add to agent')}</b>
        <span className="fb-state" data-on={fb.buffered ? 1 : 0}>
          {fb.buffered ? `${L('缓冲', 'buffered')} ${fb.buffered}` : `${L('已注入', 'injected')} ${fb.injected}`}
        </span>
        <Ic name="chevron-down" className="fb-caret" />
      </button>
      {open && (
        <>
          <div className="fb-log">
            {lines.length ? (
              lines.map((l, i) => <div key={`${i}-${l}`}>{l}</div>)
            ) : (
              <div className="fb-empty">{L('agent 的动作摘要会出现在这里（不显示决策 JSON）', 'Action summaries appear here (no decision JSON)')}</div>
            )}
          </div>
          <div className="fb-input">
            <input
              aria-label={L('补充给 agent 的内容', 'Notes for the agent')}
              value={text}
              placeholder={L('补充给 agent（不是新任务）', 'Add to agent (not a new task)')}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void send()
                }
              }}
            />
            <button disabled={!text.trim()} onClick={() => void send()} title={L('发送补充', 'Send note')} aria-label={L('发送补充', 'Send note')}>
              <Ic name="arrow-up" />
            </button>
          </div>
          <p className="fb-note">{L('只 append 进 history：不重建 prompt、不中断当前 token 流', 'Appends to history only: no prompt rebuild, no token stream interruption')}</p>
        </>
      )}
    </div>
  )
}
