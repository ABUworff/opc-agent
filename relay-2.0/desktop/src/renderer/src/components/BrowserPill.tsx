import type { RelayCtx } from '../lib/types'
import { WAITING_TEXT } from '../lib/status'
import { makeT } from '../lib/i18n'

/** 浏览器底部居中的换手胶囊：Agent 正在接管 / 我来接管 */
export default function BrowserPill({ ctx }: { ctx: RelayCtx }) {
  const { state, act } = ctx
  const L = makeT(ctx.prefs.lang)
  const takeOver = state.browser.takenOver
  const status = state.agent.status
  const canTakeover =
    !takeOver &&
    (status === 'running' ||
      status === 'suspended' ||
      status === 'paused' ||
      status === 'deferred' ||
      status === 'waiting_user')
  const stateText = takeOver
    ? L('你正在接管浏览器', 'You hold the browser')
    : status === 'running'
      ? L('Agent 正在接管浏览器', 'Agent is driving the browser')
      : status === 'suspended'
        ? L('你持有浏览器 · Agent 在做别的', 'You hold the browser · agent works elsewhere')
        : status === 'waiting_user'
          ? WAITING_TEXT
          : status === 'paused' || status === 'deferred'
            ? L('Agent 已暂停（仍可补充）', 'Agent paused (notes still accepted)')
            : status === 'done'
              ? L('Agent 已结束', 'Agent finished')
              : L('Agent 暂未操作浏览器', 'Agent has not touched the browser')

  return (
    <div className="browser-handoff" data-mode={takeOver ? 'user' : status === 'running' ? 'agent' : 'idle'}>
      <span className="bh-state">
        <i className="bh-dot" />
        {stateText}
      </span>
      <span className="bh-sep" />
      <button
        className="bh-action"
        disabled={!takeOver && !canTakeover}
        onClick={() => void act({ type: takeOver ? 'handoff' : 'takeover' })}
      >
        {takeOver ? L('交还 Agent', 'Hand back to agent') : L('我来接管', 'Take over')}
      </button>
    </div>
  )
}
