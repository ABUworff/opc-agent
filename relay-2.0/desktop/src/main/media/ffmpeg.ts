import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'

/**
 * B7.1：ffmpeg 接入。优先环境变量 → ffmpeg-static → 系统 PATH。
 * 没有就如实报告（不静默），由调用方回 NOT_AVAILABLE / 只出 PNG 序列。
 */
export type FfmpegInfo = { available: boolean; path: string; source: 'env' | 'bundled' | 'system' | 'none'; version: string }

let cached: FfmpegInfo | null = null

export function bundledFfmpegPath(input: { packaged: boolean; resourcesPath: string; cwd: string; platform: string }): string {
  const root = input.packaged ? join(input.resourcesPath, 'app.asar.unpacked') : input.cwd
  return join(root, 'node_modules', 'ffmpeg-static', input.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg').replace(/\\/g, '/')
}

function probe(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile(bin, ['-version'], { timeout: 8000, windowsHide: true }, (err, stdout) => {
        resolve(!err && /ffmpeg version/i.test(stdout ?? ''))
      })
    } catch {
      resolve(false)
    }
  })
}

export async function detectFfmpeg(force = false): Promise<FfmpegInfo> {
  if (cached && !force) return cached
  const candidates: { path: string; source: FfmpegInfo['source'] }[] = []
  if (process.env.RELAY_FFMPEG) candidates.push({ path: process.env.RELAY_FFMPEG, source: 'env' })
  const bundled = bundledFfmpegPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, cwd: process.cwd(), platform: process.platform })
  if (existsSync(bundled)) candidates.push({ path: bundled, source: 'bundled' })
  candidates.push({ path: 'ffmpeg', source: 'system' })
  for (const c of candidates) {
    if (c.source !== 'system' && !existsSync(c.path)) continue
    if (await probe(c.path)) {
      cached = { available: true, path: c.path, source: c.source, version: 'ok' }
      return cached
    }
  }
  cached = { available: false, path: '', source: 'none', version: '' }
  return cached
}

export function runFfmpeg(
  args: string[],
  timeoutMs = 180_000
): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  return new Promise(async (resolve) => {
    const info = await detectFfmpeg()
    if (!info.available) {
      resolve({ ok: false, code: -1, stdout: '', stderr: 'ffmpeg 不可用' })
      return
    }
    execFile(
      info.path,
      args,
      { timeout: Math.min(300_000, Math.max(5000, timeoutMs)), maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: number }).code === 'number' ? Number((err as { code?: number }).code) : err ? 1 : 0
        resolve({ ok: code === 0, code, stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
  })
}
