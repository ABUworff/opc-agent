import { BrowserWindow } from 'electron'
import type { CaptureRequest, CaptureResult } from './core'

/**
 * 十三-2：设计截图。只允许两种白名单目标：
 * - artifact：render 生成的 preview-<id>.html（路径合法性已在 core 校验），
 *   载入专用隐藏窗口截图，不复用用户的浏览器视图。
 * - canvasCard：当前画布页面视口（主窗口）；卡片合法性由注入方校验。
 * 绝不接受 URL / 任意路径。
 */
export function createArtifactCapture(mainWin: BrowserWindow) {
  return async (req: CaptureRequest, viewport: { width: number; height: number }): Promise<CaptureResult | { error: string }> => {
    try {
      if (req.kind === 'canvasCard') {
        const image = await mainWin.webContents.capturePage()
        if (!image || image.isEmpty()) return { error: 'CAPTURE_UNAVAILABLE' }
        const size = image.getSize()
        return { png: image.toPNG(), width: size.width, height: size.height, source: 'canvasCard' }
      }
      const win = new BrowserWindow({
        show: false,
        width: viewport.width,
        height: viewport.height,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
      })
      try {
        await win.loadFile(req.file)
        await new Promise<void>((resolve) => setTimeout(resolve, 250))
        const image = await win.webContents.capturePage()
        if (!image || image.isEmpty()) return { error: 'CAPTURE_UNAVAILABLE' }
        const size = image.getSize()
        return { png: image.toPNG(), width: size.width, height: size.height, source: 'artifact', artifactId: req.artifactId }
      } finally {
        if (!win.isDestroyed()) win.destroy()
      }
    } catch {
      return { error: 'CAPTURE_UNAVAILABLE' }
    }
  }
}
