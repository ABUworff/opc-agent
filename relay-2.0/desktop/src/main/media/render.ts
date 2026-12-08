import { BrowserWindow } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * B7.2 / B7.3：隐藏窗口渲染。
 * 单帧：HTML/SVG → PNG；动画：页面实现 window.renderAt(t) → 逐帧 capturePage。
 * 复用 pdf.ts 的隐藏窗口写法，不引 Puppeteer。
 */

export type PngResult = { ok: boolean; png?: Buffer; w: number; h: number; detail?: string }

const MAX_W = 1920
const MAX_H = 1080
const FRAME_TIMEOUT = 2000

function escapeData(url: string): string {
  return url.replace(/#/g, '%23')
}

async function createWindow(w: number, h: number): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    show: false,
    width: Math.max(64, Math.round(w)),
    height: Math.max(64, Math.round(h)),
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // 隐藏窗只渲染 data: 文档，不需要跨源能力；关掉 webSecurity 会让页面里的
      // <img src="file:///..."> 直接读到本机文件（终审 security-probes 已复现）。
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false
    }
  })
  return win
}

async function loadHtml(win: BrowserWindow, html: string): Promise<void> {
  const url = `data:text/html;charset=utf-8,${escapeData(encodeURIComponent(html))}`
  await win.loadURL(url)
  await win.webContents.executeJavaScript(
    'document.fonts && document.fonts.ready ? document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))) : new Promise((r) => requestAnimationFrame(r))'
  )
}

/**
 * 只补成完整 HTML；DPR 交给 webContents.setZoomFactor 处理（它会真正改变 CSS 视口）。
 * 早先用 transform:scale 包一层，完整 HTML 里样式注入不可靠，导致内容只占左上角。
 */
function wrap(html: string): string {
  if (/<html[\s>]/i.test(html)) return html
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent}</style></head><body style="margin:0">${html}</body></html>`
}

/** 单帧：svg 或 html → PNG（dpr 放大到窗口尺寸，保证清晰） */
export async function renderPng(input: { html?: string; svg?: string; w: number; h: number; dpr?: number }): Promise<PngResult> {
  const w = Math.round(input.w)
  const h = Math.round(input.h)
  const dpr = Math.min(4, Math.max(1, input.dpr ?? 1))
  if (w < 16 || h < 16 || w > MAX_W || h > MAX_H) {
    return { ok: false, w, h, detail: `尺寸必须在 16..${MAX_W} × 16..${MAX_H} 之间` }
  }
  const source = input.svg
    ? `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent}svg{display:block;width:100%;height:100%}</style></head><body>${input.svg}</body></html>`
    : input.html ?? ''
  if (!source.trim()) return { ok: false, w, h, detail: '需要 svg 或 html 源码' }
  const win = await createWindow(w * dpr, h * dpr)
  try {
    await loadHtml(win, wrap(source))
    // zoom 必须在导航后设置，且再等一帧让布局按新视口重排
    win.webContents.setZoomFactor(dpr)
    await win.webContents.executeJavaScript('new Promise((r)=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
    const image = await win.webContents.capturePage({ x: 0, y: 0, width: w * dpr, height: h * dpr })
    const png = image.toPNG()
    if (!png.length) return { ok: false, w, h, detail: 'capturePage 返回空图' }
    return { ok: true, png, w: w * dpr, h: h * dpr }
  } catch (err) {
    return { ok: false, w, h, detail: `渲染失败：${(err as Error).message}` }
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

export type FramePlan = {
  html: string
  w: number
  h: number
  dpr: number
  duration: number
  fps: number
  parallel: number
  frameDir: string
  sourceHash: string
  onProgress?: (done: number, total: number) => void
}

export type FramesResult = {
  ok: boolean
  code?: 'MISSING_RENDER_AT' | 'NON_DETERMINISTIC' | 'FRAME_TIMEOUT' | 'INTERNAL'
  detail?: string
  total: number
  rendered: number
  skipped: number
  failedFrame?: number
  firstFrame?: string
}

const hashOf = (buf: Buffer): string => createHash('sha1').update(buf).digest('hex')

async function prepareFrames(win: BrowserWindow, plan: FramePlan): Promise<{ ok: true } | { ok: false; code: FramesResult['code']; detail: string }> {
  await loadHtml(win, wrap(plan.html))
  win.webContents.setZoomFactor(plan.dpr)
  await win.webContents.executeJavaScript('new Promise((r)=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
  const kind = await win.webContents.executeJavaScript('typeof window.renderAt')
  if (kind !== 'function') {
    return {
      ok: false,
      code: 'MISSING_RENDER_AT',
      detail:
        '页面没有实现 window.renderAt(t)。最小示例：<script>window.renderAt=(t)=>{document.body.style.opacity=String(Math.min(1,t))}</script>'
    }
  }
  return { ok: true }
}

/** 渲一帧：renderAt(t) 后等两帧 rAF，再截图 */
async function renderFrame(win: BrowserWindow, plan: FramePlan, t: number, index: number): Promise<{ ok: true; png: Buffer } | { ok: false; code: FramesResult['code']; detail: string }> {
  try {
    await Promise.race([
      win.webContents.executeJavaScript(
        `(async()=>{window.renderAt(${t});await new Promise((r)=>requestAnimationFrame(()=>requestAnimationFrame(r)));return true})()`
      ),
      new Promise((_, reject) => setTimeout(() => reject(new Error('frame timeout')), FRAME_TIMEOUT))
    ])
    const image = await win.webContents.capturePage({
      x: 0,
      y: 0,
      width: plan.w * plan.dpr,
      height: plan.h * plan.dpr
    })
    const png = image.toPNG()
    if (!png.length) return { ok: false, code: 'INTERNAL', detail: `第 ${index} 帧截图为空` }
    return { ok: true, png }
  } catch (err) {
    const msg = (err as Error).message
    return { ok: false, code: /timeout/.test(msg) ? 'FRAME_TIMEOUT' : 'INTERNAL', detail: `第 ${index} 帧：${msg}` }
  }
}

/**
 * 逐帧渲染：分片并行 + 断点续渲（frames/.relay-meta.json 匹配时跳过已有帧）。
 * 第一帧渲两次比对 hash，确认整条管线是确定性的。
 */
export async function renderFrames(plan: FramePlan): Promise<FramesResult> {
  const total = Math.max(1, Math.round(plan.duration * plan.fps))
  mkdirSync(plan.frameDir, { recursive: true })
  const metaPath = join(plan.frameDir, '.relay-meta.json')
  let skipExisting = false
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    skipExisting =
      meta.hash === plan.sourceHash &&
      meta.w === plan.w &&
      meta.h === plan.h &&
      meta.dpr === plan.dpr &&
      meta.fps === plan.fps &&
      meta.total === total
  } catch {
    skipExisting = false
  }
  writeFileSync(metaPath, JSON.stringify({ hash: plan.sourceHash, w: plan.w, h: plan.h, dpr: plan.dpr, fps: plan.fps, total }), 'utf8')

  const workers = Math.min(4, Math.max(1, plan.parallel))
  const chunks: number[][] = Array.from({ length: workers }, () => [])
  for (let i = 0; i < total; i += 1) chunks[i % workers].push(i)

  let rendered = 0
  let skipped = 0
  let done = 0
  type WorkerResult = { ok: true } | { ok: false; code: FramesResult['code']; detail: string; failedFrame?: number }
  const results: WorkerResult[] = await Promise.all(
    chunks.map(async (indices): Promise<WorkerResult> => {
      if (!indices.length) return { ok: true as const }
      const win = await createWindow(plan.w * plan.dpr, plan.h * plan.dpr)
      try {
        const prep = await prepareFrames(win, plan)
        if (!prep.ok) return prep
        // 确定性检查：第 0 帧渲两次
        if (indices[0] === 0) {
          const a = await renderFrame(win, plan, 0, 0)
          if (!a.ok) return a
          const b = await renderFrame(win, plan, 0, 0)
          if (!b.ok) return b
          if (hashOf(a.png) !== hashOf(b.png)) {
            return {
              ok: false as const,
              code: 'NON_DETERMINISTIC' as const,
              detail: '第 0 帧两次渲染不一致：检查 Date.now() / Math.random() / 未等字体加载'
            }
          }
          const path = join(plan.frameDir, 'f0000.png')
          writeFileSync(path, a.png)
          rendered += 1
          done += 1
          plan.onProgress?.(done, total)
        }
        for (const index of indices) {
          if (index === 0) continue
          const file = join(plan.frameDir, `f${String(index).padStart(4, '0')}.png`)
          if (skipExisting && existsSync(file)) {
            skipped += 1
            done += 1
            plan.onProgress?.(done, total)
            continue
          }
          const frame = await renderFrame(win, plan, index / plan.fps, index)
          if (!frame.ok) return { ...frame, failedFrame: index }
          writeFileSync(file, frame.png)
          rendered += 1
          done += 1
          plan.onProgress?.(done, total)
        }
        return { ok: true as const }
      } finally {
        if (!win.isDestroyed()) win.destroy()
      }
    })
  )
  const bad = results.find((r): r is Extract<WorkerResult, { ok: false }> => !r.ok)
  if (bad) return { ok: false, code: bad.code, detail: bad.detail, total, rendered, skipped, failedFrame: bad.failedFrame }
  return { ok: true, total, rendered, skipped, firstFrame: join(plan.frameDir, 'f0000.png') }
}
