import type { AppState, ActionResult, AppAction } from '../../../shared/protocol'
import type { Prefs } from './prefs'

export type ToastTone = 'info' | 'success' | 'danger' | 'warn'

export type SettingsSection =
  | 'general'
  | 'agent'
  | 'model'
  | 'browser'
  | 'plugins'
  | 'keys'
  | 'env'
  | 'about'
  | 'lab'
  | 'archive'

export type RelayCtx = {
  state: AppState
  act: (action: AppAction) => Promise<ActionResult>
  pushToast: (msg: string, tone?: ToastTone) => void
  /** 打开设置并直接落在某个分区 */
  openSettings: (section?: SettingsSection) => void
  prefs: Prefs
  setPrefs: (patch: Partial<Prefs>) => void
}
