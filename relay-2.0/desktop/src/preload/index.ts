import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '../shared/ipc'
import type {
  ProjectGrantResult,
  ProjectLifecycleAction,
  ProjectLifecycleResult,
  ProjectListResult,
  ProjectStatusResult,
  ProjectSwitchResult
} from '../shared/ipc'
import type { AppState, AppAction, ActionResult, ProjectFile } from '../shared/protocol'

export type ToastPayload = { id: number; msg: string; tone: string }

/** P1-6：项目引用（projectId 或 root 二选一；都缺省时表示「当前活动项目」） */
export type ProjectRefInput = { projectId?: string; root?: string }

/** 主进程按屏幕高度算出的 UI 缩放；native 浏览器视图 bounds 需要乘回去 */
const uiScaleArg = process.argv.find((a) => a.startsWith('--relay-ui-scale='))
const uiScale = Math.min(3, Math.max(0.5, Number(uiScaleArg?.split('=')[1]) || 1))

const api = {
  uiScale,
  getState: (): Promise<AppState> => ipcRenderer.invoke(IPC.getState),
  action: (action: AppAction): Promise<ActionResult> => ipcRenderer.invoke(IPC.action, action),
  beginEdit: (blockId: string): Promise<ActionResult> => ipcRenderer.invoke(IPC.beginEdit, { blockId }),
  commit: (payload: { blockId: string; html: string; baseRev?: number }): Promise<ActionResult> =>
    ipcRenderer.invoke(IPC.commitUser, payload),
  sendMessage: (text: string): Promise<ActionResult> => ipcRenderer.invoke(IPC.sendMessage, { text }),
  setBrowserBounds: (rect: { x: number; y: number; width: number; height: number } | null): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.browserBounds, rect),
  releaseLease: (leaseId: string): Promise<ActionResult> => ipcRenderer.invoke(IPC.releaseLease, { leaseId }),
  revealExport: (): Promise<{ ok: boolean }> => ipcRenderer.invoke(IPC.revealExport),
  listFiles: (): Promise<{ ok: boolean; files: ProjectFile[] }> => ipcRenderer.invoke(IPC.filesList),
  chooseFolder: (): Promise<string | null> => ipcRenderer.invoke(IPC.chooseFolder),
  revealPath: (path: string): Promise<{ ok: boolean }> => ipcRenderer.invoke(IPC.revealPath, path),
  readImage: (path: string): Promise<{ ok: boolean; data: string }> => ipcRenderer.invoke(IPC.fileData, path),
  playback: (payload: { playbackId: string; steps: number; folded: string | null; interrupted: boolean; reason?: string }): Promise<void> =>
    ipcRenderer.invoke(IPC.pointerPlayback, payload),
  notify: (payload: {
    title: string
    body: string
    silent?: boolean
    category?: 'taskDone' | 'approval' | 'failed'
    target?: 'approval' | 'canvas' | 'none'
    nodeId?: string
    simulateClick?: boolean
  }): Promise<{ ok: boolean }> => ipcRenderer.invoke(IPC.notify, payload),
  windowControl: (kind: 'minimize' | 'maximize' | 'close'): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.windowControl, kind),
  setUiScale: (percent: number): Promise<{ ok: boolean }> => ipcRenderer.invoke(IPC.uiScale, percent),
  // P1-6：项目目录授权。全部由主进程校验并持久化，渲染层不持有授权事实。
  projectList: (): Promise<ProjectListResult> => ipcRenderer.invoke(IPC.projectList),
  projectStatus: (ref?: ProjectRefInput): Promise<ProjectStatusResult> => ipcRenderer.invoke(IPC.projectStatus, ref),
  projectGrant: (input: { projectId?: string; root: string; name?: string; activate?: boolean }): Promise<ProjectGrantResult> =>
    ipcRenderer.invoke(IPC.projectGrant, input),
  projectRevoke: (ref: ProjectRefInput): Promise<ProjectGrantResult> => ipcRenderer.invoke(IPC.projectRevoke, ref),
  projectSwitch: (ref: ProjectRefInput): Promise<ProjectSwitchResult> => ipcRenderer.invoke(IPC.projectSwitch, ref),
  projectLifecycle: (action: ProjectLifecycleAction, ref: ProjectRefInput): Promise<ProjectLifecycleResult> =>
    ipcRenderer.invoke(IPC.projectLifecycle, { action, ref }),
  onState: (callback: (state: AppState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: AppState): void => callback(state)
    ipcRenderer.on(IPC.state, handler)
    return () => ipcRenderer.removeListener(IPC.state, handler)
  },
  onToast: (callback: (toast: ToastPayload) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, toast: ToastPayload): void => callback(toast)
    ipcRenderer.on(IPC.toast, handler)
    return () => ipcRenderer.removeListener(IPC.toast, handler)
  },
  onFocus: (callback: (target: { target: string; nodeId: string; category: string }) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { target: string; nodeId: string; category: string }): void =>
      callback(payload)
    ipcRenderer.on(IPC.focus, handler)
    return () => ipcRenderer.removeListener(IPC.focus, handler)
  }
}

contextBridge.exposeInMainWorld('relay', api)

export type RelayApi = typeof api
