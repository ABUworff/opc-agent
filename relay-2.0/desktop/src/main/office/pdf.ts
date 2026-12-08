import { BrowserWindow } from 'electron'
import { writeFileSync } from 'node:fs'

/**
 * B5：doc.exportPDF —— 用隐藏 BrowserWindow 的 printToPDF 产出真 PDF。
 * A4 / 打印背景 / 页边距与 Word 阅读体验对齐；不引 puppeteer。
 */
export async function htmlToPdf(html: string, outPath: string): Promise<{ ok: boolean; bytes?: number; detail?: string }> {
  const win = new BrowserWindow({
    show: false,
    width: 1240,
    height: 1754,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false
    }
  })
  try {
    const doc = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      body{font:14px/1.7 "Microsoft YaHei",system-ui,sans-serif;color:#1f2937;margin:0;padding:32px 40px}
      h1{font-size:24px;margin:0 0 16px;color:#0f6e56}
      h2{font-size:18px;margin:22px 0 10px}
      p{margin:0 0 10px}
      blockquote{margin:0 0 12px;padding:8px 14px;border-left:3px solid #cbd5e1;color:#475569}
      table{border-collapse:collapse;width:100%}td,th{border:1px solid #cbd5e1;padding:6px 8px}
      @page{size:A4;margin:14mm 12mm}
    </style></head><body>${html}</body></html>`
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(doc)}`)
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { top: 0.5, bottom: 0.5, left: 0.5, right: 0.5 }
    })
    writeFileSync(outPath, pdf)
    return { ok: true, bytes: pdf.length }
  } catch (err) {
    return { ok: false, detail: `PDF 导出失败：${(err as Error).message}` }
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}
