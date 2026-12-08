import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestResult } from './types'

/** P2-8 协作回归（静态契约）：冲突检测必须拿「外部 rev」比「上次持久化 rev」，而不是本地 rev。
 * 之前本地 apply 会把 rev 抬到 before+1，导致 revOf(latest) > revOf(local) 永不成立。
 * 打包环境没有 src/ 时整组跳过并计 pass（与 pointer 组同策略）。
 */

const readSource = (relative: string): string | null => {
  const roots = [process.cwd(), process.cwd() + '/..', process.cwd() + '/../..']
  const appPath = (() => {
    try {
      return require('electron').app.getAppPath() as string
    } catch {
      return ''
    }
  })()
  const candidates = [
    ...roots.map((root) => join(root, relative)),
    ...(appPath ? [join(appPath, relative), join(appPath, '..', relative)] : [])
  ]
  for (const file of candidates) {
    try {
      if (existsSync(file)) return readFileSync(file, 'utf8')
    } catch {
      /* 继续找 */
    }
  }
  return null
}

export async function runP28RevTests(): Promise<TestResult[]> {
  const sheet = readSource('src/renderer/src/components/SheetGrid.tsx')
  const deck = readSource('src/renderer/src/components/DeckEditor.tsx')
  const results: TestResult[] = []

  if (!sheet || !deck) {
    results.push({
      name: 'P2-8 协作 rev 契约（源码不可用，跳过）',
      pass: true,
      detail: '打包环境不含 src/，静态契约按设计跳过'
    })
    return results
  }

  const flushSheet = sheet.slice(sheet.indexOf('const flush = useCallback'), sheet.indexOf('const commit = useCallback'))
  const flushDeck = deck.slice(deck.indexOf('const flush = useCallback'), deck.indexOf('const commit = useCallback'))

  results.push({
    name: 'SheetGrid 冲突检测使用 baseRevRef 而非本地 rev',
    pass:
      sheet.includes('const baseRevRef = useRef(revOf(initial))') &&
      flushSheet.includes('revOf(latest) > baseRevRef.current') &&
      !flushSheet.includes('revOf(latest) > revOf(local)') &&
      sheet.includes('baseRevRef.current = revOf(local)') &&
      sheet.includes('baseRevRef.current = revOf(next)'),
    detail: 'baseRev 初始化/冲刷后/采纳最新三处齐备'
  })
  results.push({
    name: 'DeckEditor 冲突检测使用 baseRevRef 而非本地 rev',
    pass:
      deck.includes('const baseRevRef = useRef(revOf(initial))') &&
      flushDeck.includes('revOf(latest) > baseRevRef.current') &&
      !flushDeck.includes('revOf(latest) > revOf(local)') &&
      deck.includes('baseRevRef.current = revOf(local)') &&
      deck.includes('baseRevRef.current = revOf(next)'),
    detail: 'baseRev 初始化/冲刷后/采纳最新三处齐备'
  })
  results.push({
    name: 'DeckEditor 正文输入保留逐键草稿（回车不再被过滤吞掉）',
    pass:
      deck.includes('const [bodyDrafts, setBodyDrafts]') &&
      deck.includes('bodyDrafts[index] ?? slide.bullets.join') &&
      !/onChange=\{\(event\) =>\s*updateSlide\(index, \{ bullets: event\.target\.value/.test(deck),
    detail: '受控值取草稿，blur 时才过滤空行'
  })

  return results
}
