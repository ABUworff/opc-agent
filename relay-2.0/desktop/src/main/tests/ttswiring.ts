import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestResult } from './types'

const readSource = (relative: string): string | null => {
  // 源码自检从项目根启动（WorkingDirectory=项目根），但 app.getAppPath() 在
  // `electron out/main/index.js` 直跑时并不等于项目根，导致断言被整组「跳过」而假通过。
  // 这里按 cwd → appPath → appPath/.. 依次探测；打包环境三者都没有 src/ 才真正跳过。
  const candidates = [
    join(process.cwd(), relative),
    join(app.getAppPath(), relative),
    join(app.getAppPath(), '..', relative)
  ]
  const path = candidates.find((candidate) => existsSync(candidate))
  return path ? readFileSync(path, 'utf8') : null
}

/**
 * TTS / 媒体卡接线回归（3.3 闭环）。
 *
 * 事故链：audio.tts 真实产出了 mp3 与逐词时间轴，但卡上没有播放器——
 * 1) 节点 schema 没有 path 字段，addNode 传入的 path 被 zod 剥掉；
 * 2) 文件面板只枚举 evidence/exports/downloads/files，assets/ 永远看不见；
 * 3) 面板点音频一律建 kind:'file'，没有 <audio controls>；
 * 4) ProjectFile.kind 只有 image/docx/other，音频被当 other。
 * 这里锁的是这四条接线的源码契约。
 */
export async function runTtsWiringTests(): Promise<TestResult[]> {
  const results: TestResult[] = []
  const sources = {
    boundary: readSource('src/main/workspace/boundary.ts'),
    schemas: readSource('src/shared/schemas.ts'),
    protocol: readSource('src/shared/protocol.ts'),
    docpane: readSource('src/renderer/src/components/DocPane.tsx'),
    app: readSource('src/renderer/src/App.tsx'),
    media: readSource('src/main/agent/mediaTool.ts')
  }
  if (Object.values(sources).some((value) => !value)) {
    results.push({
      name: '媒体卡接线回归（源码静态契约）',
      pass: true,
      detail: '打包环境不含 src/，静态契约断言仅在开发自检中生效（跳过）'
    })
    return results
  }
  const boundary = sources.boundary as string
  const schemas = sources.schemas as string
  const protocol = sources.protocol as string
  const docpane = sources.docpane as string
  const app = sources.app as string
  const media = sources.media as string

  const check = (name: string, ok: boolean, detail: string): void => {
    results.push({ name, pass: ok, detail })
  }

  check(
    '媒体接线：assets/ 进产物根与文件面板分组',
    boundary.includes("join(this.paths.sandboxDir, 'assets')") &&
      boundary.includes("group: 'asset'") &&
      boundary.includes("if (group === 'asset') return 'assets'"),
    'artifactRoots() 与 artifacts() 都必须包含 assets/，否则 TTS 产物既不能预览也不能列在面板'
  )

  check(
    '媒体接线：扩展名映射出 audio/video 类型',
    boundary.includes('const AUDIO_EXT') &&
      boundary.includes('const VIDEO_EXT') &&
      boundary.includes("if (AUDIO_EXT.has(ext)) return 'audio'") &&
      boundary.includes("if (VIDEO_EXT.has(ext)) return 'video'"),
    'ProjectFile.kind 只有 image/docx/other 时音频会被当 other，面板无法选播放器'
  )

  check(
    '媒体接线：节点 schema 保留 path 且接受 audio/video 文件卡',
    schemas.includes('path: z.string().max(2048).optional()') &&
      schemas.includes("kind: z.enum(['image', 'docx', 'audio', 'video', 'other'])"),
    'addNode({kind:"audio", path}) 的 path 若不在 schema 就会被 zod 剥掉，卡上没有源文件'
  )

  check(
    '媒体接线：共享 ProjectFile 类型含 audio/video',
    protocol.includes("kind: 'image' | 'docx' | 'audio' | 'video' | 'other'") &&
      protocol.includes('媒体卡绝对路径（无 file 元数据时用它播放）') &&
      protocol.includes('  path?: string'),
    '主进程写卡、渲染层读卡必须共用同一联合类型'
  )

  check(
    '媒体接线：MediaCard 优先用 node.path 播放',
    docpane.includes('const mediaPath = node.path ?? node.file?.path ?? \'\'') &&
      docpane.includes('const src = mediaPath ? mediaFileUrl(mediaPath) : \'\'') &&
      docpane.includes('{node.kind === \'audio\' && <audio src={src} controls'),
    'AudioCard 必须把 node.path 交给 mediaFileUrl，否则只有 file 元数据的卡能播'
  )

  check(
    '媒体接线：文件面板点音频/视频落媒体卡',
    app.includes("file.kind === 'audio' ? 'audio' : file.kind === 'video' ? 'video' : 'file'") &&
      app.includes("label: kind === 'file' ? undefined : file.name"),
    'openFile 对任何文件恒建 kind:"file" 时，面板点音频只得到一张没有播放器的文件卡'
  )

  check(
    '媒体接线：audio.tts 建卡带 path 且提示勿重复建卡',
    media.includes("kind: 'audio'") &&
      media.includes('path: written.path') &&
      media.includes('不要重复'),
    'audio.tts 必须把落盘路径挂到卡上，并在回执里提醒模型不要重复建卡'
  )

  return results
}
