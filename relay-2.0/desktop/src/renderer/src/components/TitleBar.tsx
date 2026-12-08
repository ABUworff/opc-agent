import type { AppState } from '../../../shared/protocol'
import { Ic } from './Icon'
import { BoboMark } from './BoboMark'
import type { Lang } from '../lib/prefs'
import { makeT } from '../lib/i18n'

export default function TitleBar({
  state,
  lang,
  onAudit,
  onUsage
}: {
  state: AppState
  lang: Lang
  onAudit: () => void
  onUsage: () => void
}) {
  const L = makeT(lang)
  const win = (kind: 'minimize' | 'maximize' | 'close') => void window.relay.windowControl(kind)
  return (
    <header
      className="titlebar"
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest('button, .win-controls')) return
        win('maximize')
      }}
    >
      <div className="brand">
        <span className="logo-mark">
          <BoboMark size={24} title="波波 · Relay" />
        </span>
        <span className="brand-name">Relay</span>
        <span className="brand-cn">{L('接力', 'Handoff')}</span>
      </div>

      <div className="title-actions">
        <button className="btn ghost icon-only" onClick={onUsage} title={L('token 统计日志', 'Token usage log')}>
          <Ic name="activity" />
        </button>
        <button className="btn ghost icon-only" onClick={onAudit} title={L('打开事件账本', 'Open event ledger')}>
          <Ic name="database" />
        </button>
        <div className="win-controls">
          <button className="win-btn" title={L('最小化', 'Minimize')} onClick={() => win('minimize')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d="M5 12h14" />
            </svg>
          </button>
          <button className="win-btn" title={L('最大化 / 还原', 'Maximize / Restore')} onClick={() => win('maximize')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
              <rect x="5" y="5" width="14" height="14" rx="1.4" />
            </svg>
          </button>
          <button className="win-btn close" title={L('关闭', 'Close')} onClick={() => win('close')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M6 6l12 12" />
              <path d="M18 6 6 18" />
            </svg>
          </button>
        </div>
      </div>
    </header>
  )
}
