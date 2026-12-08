import { useEffect, useState } from 'react'
import type { AppAction, AppState, PromotePacket } from '../../../shared/protocol'
import { Ic } from './Icon'
import { agentReply } from '../lib/reply'
import { makeT } from '../lib/i18n'
import type { Lang } from '../lib/prefs'
import { renderMarkdown } from './Markdown'

/** 会话内的常驻卡：只保留 Agent 回复，右侧用胶囊提示当前工具调用 */
export default function AgentStatusCard({
  state,
  lang,
  railCollapsed,
  onClose,
  onAction
}: {
  state: AppState
  lang: Lang
  railCollapsed: boolean
  onClose: () => void
  onAction: (action: AppAction) => void
}) {
  const L = makeT(lang)
  const reply = agentReply(state.agent, lang)
  const packet = state.packet
  const [directive, setDirective] = useState<PromotePacket['directive']>(packet?.directive ?? 'continue')
  const [nextStep, setNextStep] = useState(packet?.resume.nextStep ?? packet?.intent.label ?? '')
  const [preserve, setPreserve] = useState<PromotePacket['preserve']>(packet?.preserve ?? [])
  useEffect(() => {
    setDirective(packet?.directive ?? 'continue')
    setNextStep(packet?.resume.nextStep ?? packet?.intent.label ?? '')
    setPreserve(packet?.preserve ?? [])
  }, [packet?.promoteId])
  const status = state.agent.status
  const steps = state.agent.steps
  const lastTool = steps.length ? steps[steps.length - 1].tool : ''
  const toolText =
    status === 'running'
      ? lastTool
        ? L(`正在调用 ${lastTool}`, `Calling ${lastTool}`)
        : L('正在思考…', 'Thinking…')
      : status === 'waiting_user'
        ? L('等待你确认', 'Waiting for you')
        : status === 'failed'
          ? lastTool
            ? L(`${lastTool} · 失败`, `${lastTool} · failed`)
            : L('任务失败', 'Failed')
          : status === 'done'
            ? lastTool
              ? L(`${lastTool} · 完成`, `${lastTool} · done`)
              : L('已完成', 'Done')
            : lastTool
              ? L(`上次 ${lastTool}`, `Last ${lastTool}`)
              : L('暂无工具调用', 'No tool call')

  return (
    <div className={`agent-status-dock${railCollapsed ? ' is-rail-collapsed' : ''}`}>
      <section className="agent-status-card" aria-label={L('Agent 回复', 'Agent reply')}>
        <button
          className="agent-status-card-close"
          onClick={onClose}
          title={L('关闭回复卡片', 'Dismiss this reply card')}
          aria-label={L('关闭', 'Close')}
        >
          <Ic name="x" />
        </button>
        <div className="agent-status-card-reply">
          <div className="agent-status-card-label">{L('Agent 的回复', 'Agent reply')}</div>
          <div className="agent-status-card-markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(reply) }} />
        </div>
        {packet && (
          <div className="agent-handoff-preview" data-promote-id={packet.promoteId}>
            <div className="agent-status-card-label">{L('交接预览', 'Handoff preview')} · {packet.promoteId}</div>
            {state.browser.takenOver ? (
              <div className="agent-handoff-editor" onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  onAction({ type: 'handoff:cancel', promoteId: packet.promoteId })
                }
              }}>
                <label>
                  directive
                  <select value={directive} onChange={(event) => setDirective(event.target.value as PromotePacket['directive'])}>
                    <option value="continue">continue</option>
                    <option value="wait">wait</option>
                    <option value="replan">replan</option>
                    <option value="abort">abort</option>
                  </select>
                </label>
                <div className="agent-handoff-preserve">
                  <span>preserve</span>
                  {preserve.length === 0 && <em>{L('无', 'None')}</em>}
                  {preserve.map((rule, index) => (
                    <div key={`${rule.target.kind}:${rule.target.id}:${rule.target.blockId ?? ''}`}>
                      <span>{rule.target.kind}:{rule.target.id}{rule.target.blockId ? `#${rule.target.blockId}` : ''} ({rule.strength})</span>
                      <button type="button" onClick={() => setPreserve((current) => current.filter((_, i) => i !== index))}>{L('移除', 'Remove')}</button>
                      <input
                        value={rule.note ?? ''}
                        placeholder={L('保留说明', 'Preservation note')}
                        onChange={(event) => setPreserve((current) => current.map((item, i) => i === index ? { ...item, note: event.target.value } : item))}
                      />
                    </div>
                  ))}
                </div>
                <label>
                  {L('下一步', 'Next step')}
                  <textarea value={nextStep} onChange={(event) => setNextStep(event.target.value)} rows={2} />
                </label>
                <div className="agent-handoff-actions">
                  <button type="button" onClick={() => onAction({ type: 'handoff:cancel', promoteId: packet.promoteId })}>{L('取消', 'Cancel')}</button>
                  <button type="button" className="primary" disabled={!nextStep.trim()} onClick={() => onAction({ type: 'handoff:confirm', promoteId: packet.promoteId, directive, preserve, nextStep: nextStep.trim() })}>
                    {L('确认交接', 'Confirm handoff')}
                  </button>
                </div>
              </div>
            ) : (
              <dl>
                <div><dt>directive</dt><dd>{packet.directive}</dd></div>
                <div><dt>preserve</dt><dd>{packet.preserve.length ? packet.preserve.map((p) => `${p.target.kind}:${p.target.id}${p.target.blockId ? `#${p.target.blockId}` : ''} (${p.strength})`).join(' · ') : L('无', 'None')}</dd></div>
                <div><dt>{L('下一步', 'Next step')}</dt><dd>{packet.resume.nextStep ?? packet.intent.label}</dd></div>
              </dl>
            )}
          </div>
        )}
      </section>
      <div className="tool-call-capsule" data-state={status} title={toolText}>
        {status === 'running' && <i className="pulse-dot" />}
        <Ic name="terminal" />
        <span>{toolText}</span>
      </div>
    </div>
  )
}
