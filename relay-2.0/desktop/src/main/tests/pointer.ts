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

const POINTER = 'src/renderer/src/components/VirtualPointer.tsx'
const STYLES = 'src/renderer/src/styles.css'

/**
 * P1-4a 虚拟指针回归。
 *
 * 指针效果完全是渲染层 DOM/CSS，主进程没有可断言的运行时状态；这里锁的是
 * 「行为契约」而非实现细节：图片/音视频卡框选必须贴合媒体区域并用四角括号，
 * 不能回退成整卡虚线外框（这是验收证据 02-image-marquee.png 里的真实缺陷）。
 */
export async function runPointerTests(): Promise<TestResult[]> {
  const results: TestResult[] = []
  const pointer = readSource(POINTER)
  const styles = readSource(STYLES)
  if (!pointer || !styles) {
    results.push({
      name: '指针回归（源码静态契约）',
      pass: true,
      detail: '打包环境不含 src/，静态契约断言仅在开发自检中生效（跳过）'
    })
    return results
  }

  const check = (name: string, ok: boolean, detail: string): void => {
    results.push({ name, pass: ok, detail })
  }

  check(
    '指针回归：图片框选取媒体区域矩形',
    pointer.includes('const mediaRectOf = (id: string)') &&
      pointer.includes("const marqueeRect = next.kind === 'select' ? mediaRectOf(next.id) : null"),
    'select 分支必须用 .cv-media 的 getBoundingClientRect 作为框选矩形'
  )

  const corners = pointer.match(/vp-corner-(tl|tr|bl|br)/g) ?? []
  check(
    '指针回归：框选渲染四角括号',
    new Set(corners).size === 4,
    `渲染层出现 ${new Set(corners).size} 个独立角标（期望 4）`
  )

  check(
    '指针回归：框选不再复用整卡虚线外框',
    !pointer.includes('marquee: next.kind === \'select\' && !!document.querySelector') &&
      !styles.includes('clip-path: polygon(0 0, 22px 0'),
    '旧的整卡 clip-path 虚线框必须移除，否则会再次覆盖图片四边'
  )

  check(
    '指针回归：框选样式不含整卡边框',
    /.vp-marquee \{[^}]*border: 0;/.test(styles) && styles.includes('.vp-marquee .vp-corner {'),
    '.vp-marquee 自身不能有边框，四角由 .vp-corner 提供'
  )

  check(
    '指针回归：Agent 截图隐藏框选层',
    /html\[data-capture-hidden="agent"\] \.vp-select,\s*\nhtml\[data-capture-hidden="agent"\] \.vp-marquee \{/.test(styles),
    '隐式/Agent 截图不得带出指针框选残留'
  )

  const scopedCorners = ['.vp-corner-tl', '.vp-corner-tr', '.vp-corner-bl', '.vp-corner-br'].filter((c) =>
    new RegExp('\\.vp-marquee \\' + c + ' \\{').test(styles)
  )
  check(
    '指针回归：四角描边规则带 .vp-marquee 前缀',
    scopedCorners.length === 4,
    `四角规则命中 ${scopedCorners.length}/4；若退回 .vp-corner-* 单类选择器，会被 .vp-marquee .vp-corner 的 border:0 覆盖成 0px（真实回归）`
  )

  const appSrc = readSource('src/renderer/src/App.tsx')
  check(
    '指针回归：远端合并保留媒体卡 path',
    !!appSrc && appSrc.includes('path: n.path') && appSrc.includes('path: n.path ?? local.path'),
    'audio 卡只有 path 没有 file 元数据；合并时必须保留，否则播放地址丢失'
  )

  check(
    '指针回归：文本读取仍逐行框选并保留 I 形光标',
    pointer.includes('readLineRects(next.id, next.read)') &&
      pointer.includes("setCursor({ x: point.x, y: point.y, kind: 'select'") &&
      styles.includes('.vp-caret {'),
    'read 走 Range 行矩形逐行播放，光标保持文本 caret 形态'
  )

  return results
}