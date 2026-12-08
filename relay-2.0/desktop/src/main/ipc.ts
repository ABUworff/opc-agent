import { app, BrowserWindow, Notification, dialog, ipcMain, shell } from 'electron'
import { extname, resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { IPC } from '../shared/ipc'
import type {
  ProjectFailure,
  ProjectGrantResult,
  ProjectLifecycleAction,
  ProjectLifecycleResult,
  ProjectListResult,
  ProjectStatusResult,
  ProjectSwitchResult
} from '../shared/ipc'
import type { ProjectFile } from '../shared/protocol'
import {
  actionSchema,
  beginEditSchema,
  boundsSchema,
  commitUserSchema,
  messageSchema,
  windowControlSchema
} from '../shared/schemas'
import type { RelaySession } from './session'
import type { BrowserHost } from './tools/browserHost'
import { sharedProjectWorkspace } from './workspace/project'

const releaseLeaseSchema = z.object({ leaseId: z.string().min(1).max(64) })

// P1-6：项目授权通道的入参校验。root 的长度/UNC/盘符根等语义校验在主进程 grants.ts 里再做一次。
const projectRefSchema = z.object({
  projectId: z.string().min(1).max(120).optional(),
  root: z.string().min(1).max(2048).optional()
})
const projectRefInput = z.union([z.string().min(1).max(2048), projectRefSchema])
const projectGrantSchema = z.object({
  projectId: z.string().min(1).max(120).optional(),
  root: z.string().min(1).max(2048),
  name: z.string().max(200).optional(),
  activate: z.boolean().optional()
})
const projectLifecycleSchema = z.object({
  action: z.enum(['archive', 'trash', 'restore', 'purge']),
  ref: projectRefInput
})

const badRequest = (detail: string): ProjectFailure => ({ ok: false, code: 'UNSAFE_PATH', detail: `UNSAFE_PATH：${detail}` })

export function registerIpc(opts: {
  win: BrowserWindow
  session: RelaySession
  host: BrowserHost
}): void {
  const { win, session, host } = opts

  ipcMain.handle(IPC.getState, () => session.buildState())

  ipcMain.handle(IPC.action, async (_event, raw: unknown) => {
    const parsed = actionSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, message: `非法动作：${parsed.error.issues[0]?.message ?? ''}` }
    return session.action(parsed.data)
  })

  ipcMain.handle(IPC.beginEdit, (_event, raw: unknown) => {
    const parsed = beginEditSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, message: '非法块 id' }
    return session.beginEdit(parsed.data.blockId)
  })

  ipcMain.handle(IPC.commitUser, (_event, raw: unknown) => {
    const parsed = commitUserSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, message: '提交内容不合规' }
    return session.userCommit(parsed.data.blockId, parsed.data.html, parsed.data.baseRev)
  })

  ipcMain.handle(IPC.sendMessage, (_event, raw: unknown) => {
    const parsed = messageSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, message: '消息不合规' }
    return session.sendUserMessage(parsed.data.text)
  })

  ipcMain.handle(IPC.browserBounds, (_event, raw: unknown) => {
    const parsed = boundsSchema.safeParse(raw)
    if (!parsed.success) return { ok: false }
    const rect = parsed.data
    if (!rect) {
      if (host.isAttached()) host.hide()
      return { ok: true }
    }
    host.show(rect)
    return { ok: true }
  })

  ipcMain.handle(IPC.releaseLease, (_event, raw: unknown) => {
    const parsed = releaseLeaseSchema.safeParse(raw)
    if (!parsed.success) return { ok: false }
    return session.releaseUserLease(parsed.data.leaseId)
  })

  ipcMain.handle(IPC.revealExport, () => {
    const state = session.buildState()
    if (state.exportPath) shell.showItemInFolder(state.exportPath)
    return { ok: !!state.exportPath }
  })

  // 项目文件树：统一走工作区边界服务，只列当前会话产出的产物（十二-4）
  ipcMain.handle(IPC.filesList, async (): Promise<{ ok: boolean; files: ProjectFile[] }> => {
    const files: ProjectFile[] = session.listArtifacts()
    return { ok: true, files }
  })

  ipcMain.handle(IPC.chooseFolder, async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择项目文件夹',
      properties: ['openDirectory', 'createDirectory']
    })
    return res.canceled ? null : (res.filePaths[0] ?? null)
  })

  ipcMain.handle(IPC.revealPath, (_event, raw: unknown) => {    const parsed = z.string().min(1).max(1024).safeParse(raw)
    if (!parsed.success) return { ok: false }
    shell.showItemInFolder(parsed.data)
    return { ok: true }
  })

  // 预览用图片：只允许读本会话产物目录，且限 3MB，避免变成任意文件读取通道
  ipcMain.handle(IPC.fileData, async (_event, raw: unknown) => {
    const parsed = z.string().min(1).max(1024).safeParse(raw)
    if (!parsed.success) return { ok: false, data: '' }
    const target = resolve(parsed.data)
    if (!session.isArtifactPath(target)) return { ok: false, data: '' }
    const buf = await readFile(target).catch(() => null)
    if (!buf || buf.length === 0 || buf.length > 3_000_000) return { ok: false, data: '' }
    const ext = extname(target).toLowerCase()
    const mime =
      ext === '.png'
        ? 'image/png'
        : ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : 'application/octet-stream'
    return { ok: true, data: `data:${mime};base64,${buf.toString('base64')}` }
  })

  ipcMain.handle(IPC.pointerPlayback, (_event, raw: unknown) => {
    const parsed = z.object({
      playbackId: z.string().min(1).max(120),
      steps: z.number().int().min(0).max(10000),
      folded: z.string().max(80).nullable(),
      interrupted: z.boolean(),
      reason: z.string().max(40).optional()
    }).safeParse(raw)
    if (parsed.success) session.playback(parsed.data)
  })

  ipcMain.handle(IPC.notify, (_event, raw: unknown) => {
    const parsed = z
      .object({
        title: z.string().min(1).max(80),
        body: z.string().max(400),
        silent: z.boolean().optional(),
        category: z.enum(['taskDone', 'approval', 'failed']).optional(),
        target: z.enum(['approval', 'canvas', 'none']).optional(),
        nodeId: z.string().max(120).optional(),
        /** 无头验证用：显示后立即触发 click 回调（模拟用户点击系统通知） */
        simulateClick: z.boolean().optional()
      })
      .safeParse(raw)
    if (!parsed.success || !Notification.isSupported()) return { ok: false }
    const n = new Notification({
      title: parsed.data.title,
      body: parsed.data.body || ' ',
      silent: parsed.data.silent ?? false,
      icon: resolve(app.getAppPath(), 'build', 'icon.png')
    })
    const onClick = (): void => {
      if (win.isDestroyed()) return
      if (win.isMinimized()) win.restore()
      if (!win.isVisible()) win.show()
      win.focus()
      win.webContents.send(IPC.focus, {
        target: parsed.data.target ?? 'none',
        nodeId: parsed.data.nodeId ?? '',
        category: parsed.data.category ?? 'taskDone'
      })
    }
    n.on('click', onClick)
    n.show()
    if (parsed.data.simulateClick) setTimeout(onClick, 80)
    return { ok: true }
  })

  ipcMain.handle(IPC.uiScale, (_event, raw: unknown) => {
    const parsed = z.number().int().min(50).max(200).safeParse(raw)
    if (!parsed.success) return { ok: false }
    win.webContents.setZoomFactor(parsed.data / 100)
    return { ok: true }
  })

  // ---------- P1-6：项目目录真实授权（主进程校验，渲染层只是显示） ----------
  ipcMain.handle(IPC.projectList, (): ProjectListResult => sharedProjectWorkspace().list())

  ipcMain.handle(IPC.projectStatus, (_event, raw: unknown): ProjectStatusResult => {
    if (raw === undefined || raw === null) return sharedProjectWorkspace().status()
    const parsed = projectRefInput.safeParse(raw)
    if (!parsed.success) return badRequest('项目引用不合法')
    return sharedProjectWorkspace().status(parsed.data)
  })

  ipcMain.handle(IPC.projectGrant, (_event, raw: unknown): ProjectGrantResult => {
    const parsed = projectGrantSchema.safeParse(raw)
    if (!parsed.success) return badRequest('授权参数不合法')
    return sharedProjectWorkspace().grant(parsed.data)
  })

  ipcMain.handle(IPC.projectRevoke, (_event, raw: unknown): ProjectGrantResult => {
    const parsed = projectRefInput.safeParse(raw)
    if (!parsed.success) return badRequest('撤销授权参数不合法')
    return sharedProjectWorkspace().revoke(parsed.data)
  })

  ipcMain.handle(IPC.projectSwitch, (_event, raw: unknown): ProjectSwitchResult => {
    const parsed = projectRefInput.safeParse(raw)
    if (!parsed.success) return badRequest('切换项目参数不合法')
    return sharedProjectWorkspace().switchTo(parsed.data)
  })

  ipcMain.handle(IPC.projectLifecycle, (_event, raw: unknown): ProjectLifecycleResult => {
    const parsed = projectLifecycleSchema.safeParse(raw)
    if (!parsed.success) return badRequest('项目生命周期参数不合法')
    return sharedProjectWorkspace().lifecycle(parsed.data.action as ProjectLifecycleAction, parsed.data.ref)
  })

  ipcMain.handle(IPC.windowControl, (_event, raw: unknown) => {
    const parsed = windowControlSchema.safeParse(raw)
    if (!parsed.success) return { ok: false }
    if (parsed.data === 'minimize') win.minimize()
    else if (parsed.data === 'maximize') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    } else win.close()
    return { ok: true }
  })
}
