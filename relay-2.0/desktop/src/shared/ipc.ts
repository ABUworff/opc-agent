/** IPC 通道白名单：preload 只暴露这些方法 */
export const IPC = {
  getState: 'app:getState',
  action: 'app:action',
  state: 'relay:state',
  toast: 'relay:toast',
  beginEdit: 'doc:beginEdit',
  commitUser: 'doc:commitUser',
  sendMessage: 'agent:message',
  browserBounds: 'browser:setBounds',
  revealExport: 'app:revealExport',
  windowControl: 'app:windowControl',
  uiScale: 'app:setUiScale',
  releaseLease: 'app:releaseLease',
  filesList: 'files:list',
  chooseFolder: 'files:chooseFolder',
  revealPath: 'files:reveal',
  fileData: 'files:data',
  notify: 'app:notify',
  pointerPlayback: 'relay:pointerPlayback',
  focus: 'relay:focus',
  projectList: 'project:list',
  projectStatus: 'project:status',
  projectGrant: 'project:grant',
  projectRevoke: 'project:revoke',
  projectSwitch: 'project:switch',
  projectLifecycle: 'project:lifecycle'
} as const

/**
 * P1-6：项目目录授权 IPC 契约（主进程 <-> preload <-> 渲染层共用）。
 * 这里是唯一事实来源：主进程 workspace/grants.ts 与渲染层都从这里取类型。
 */
export type ProjectGrantStatus = 'granted' | 'revoked' | 'none'
export type ProjectLifecycle = 'active' | 'archived' | 'trashed'
export type ProjectLifecycleAction = 'archive' | 'trash' | 'restore' | 'purge'

/** 授权相关错误码；都在错误文案里以 `CODE：说明` 的固定格式出现 */
export type ProjectAuthCode =
  | 'AUTH_REQUIRED'
  | 'AUTH_REVOKED'
  | 'AUTH_STALE'
  | 'AUTH_SWITCHED'
  | 'AUTH_INVALID_ROOT'
  | 'AUTH_ROOT_UNC'
  | 'AUTH_ROOT_TOO_BROAD'
  | 'AUTH_PROTECTED_ROOT'
  | 'AUTH_LIFECYCLE'
  | 'AUTH_OUTSIDE_ROOT'
  | 'UNSAFE_PATH'
  | 'NOT_FOUND'
  | 'IO_ERROR'

/** 渲染层看到的授权状态（不含主进程内部 generation 自增细节之外的敏感信息） */
export type ProjectView = {
  projectId: string | null
  name: string | null
  root: string | null
  rootRaw: string | null
  status: ProjectGrantStatus
  grantedAt: number | null
  revokedAt: number | null
  generation: number
  lifecycle: ProjectLifecycle | null
  active: boolean
  diskExists: boolean
}

export type ProjectFailure = { ok: false; code: ProjectAuthCode; detail: string }
export type ProjectGrantResult = { ok: true; view: ProjectView } | ProjectFailure
export type ProjectListResult = { ok: true; projects: ProjectView[] } | ProjectFailure
export type ProjectStatusResult = { ok: true; view: ProjectView } | ProjectFailure
export type ProjectSwitchResult = { ok: true; view: ProjectView } | ProjectFailure
export type ProjectLifecycleResult =
  | {
      ok: true
      action: ProjectLifecycleAction
      view: ProjectView
      /** 归档/回收站/恢复/删除前后对磁盘做快照比对：true = 一个字节都没动 */
      diskUntouched: boolean
      rootExists: boolean
      before: string
      after: string
    }
  | ProjectFailure
