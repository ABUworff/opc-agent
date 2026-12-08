import { createHash } from 'node:crypto'

/**
 * 上下文 push 模式：每轮把「工作集」编译成一段文本直接注入 prompt。
 * 这里只放纯函数（不读文件、不取当前时间、不碰全局），单测不需要 Electron。
 */

export type ContextMode = 'push' | 'pull'

export type StepEvent = {
  id: number
  at: number
  tool: string
  args: Record<string, unknown>
  rationale: string
  ok: boolean
  observation: string
  digest: string
  chars: number
}

export type WorkingSet = {
  goal: string
  status: string
  notes: string[]
  pending: string[]
  done: string[]
  decisions: { id: number; text: string; rationale: string }[]
  steps: StepEvent[]
  /** 本轮遮蔽后的观测文本（§9） */
  observation: string
  observationDigest: string | null
  archivePath: string
  archiveCount: number
  lastObservationDigest: string | null
}

export type PushSnapshot = {
  text: string
  chars: number
  injectedIds: number[]
  digest: string
}

/** 分区上限（§6），导出给测试 */
export const PUSH_CAPS = {
  goal: 400,
  status: 60,
  note: 120,
  notes: 6,
  pending: 6,
  done: 6,
  doneLen: 100,
  decisions: 8,
  decisionLen: 140,
  observation: 1200,
  recentSteps: 4,
  stepLine: 80,
  total: 3200
} as const

/** 按码点计长，避免 UTF-16 代理对被算成两个字符 */
export const cpLen = (s: string): number => Array.from(s).length

/** 按码点截断，绝不切出半个代理对 */
export const cut = (s: string, n: number): string => {
  const arr = Array.from(s)
  if (arr.length <= n) return s
  return `${arr.slice(0, Math.max(0, n - 1)).join('')}…`
}

export const shortDigest = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 12)

/** 与上一轮观测相同则折叠成一行，避免重复贴正文（压重复调用的关键之一） */
export function sameAsLastObservation(ws: WorkingSet): boolean {
  return !!ws.observationDigest && ws.observationDigest === ws.lastObservationDigest
}

/** 超过 maxSteps 的最老步骤折进【已完成】；原文仍在 archive */
export function fold(ws: WorkingSet, maxSteps = 12): WorkingSet {
  if (ws.steps.length <= maxSteps) return ws
  const cutAt = ws.steps.length - maxSteps
  const folded = ws.steps.slice(0, cutAt)
  const done = [...ws.done, ...folded.map((s) => `#${s.id} ${s.tool}${s.ok ? ' 完成' : ' 失败'}`)]
  return { ...ws, steps: ws.steps.slice(cutAt), done }
}

/** `- #12 canvas.read(ok) 812字 · 读了 3 张卡…` */
export function stepLine(step: StepEvent): string {
  const first =
    step.observation
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? step.rationale
  const summary = cut(first, PUSH_CAPS.stepLine)
  return `- #${step.id} ${step.tool}(${step.ok ? 'ok' : 'fail'}) ${step.chars}字 · ${summary}`
}

/** 只取工作集里已有的时间信息，保证纯函数（测试 6） */
function timeLabel(ws: WorkingSet): string {
  const last = ws.steps[ws.steps.length - 1]
  if (!last) return '—'
  const d = new Date(last.at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function compile(ws: WorkingSet, opts?: { maxChars?: number; maxSteps?: number }): PushSnapshot {
  const caps = PUSH_CAPS
  const maxChars = opts?.maxChars ?? caps.total
  const maxSteps = opts?.maxSteps ?? 40
  const injectedIds: number[] = []

  const goal = cut(ws.goal || '（未设定）', caps.goal)
  const status = cut(
    `${ws.status || 'idle'} · 步 ${ws.archiveCount}/${maxSteps} · 本轮 ${timeLabel(ws)}`,
    caps.status
  )
  const notes = ws.notes.slice(-caps.notes)
  const pending = ws.pending.slice(0, caps.pending)
  const done = ws.done.slice(-caps.done)
  const decisions = ws.decisions.slice(-caps.decisions)

  const same = sameAsLastObservation(ws)
  const obsDigest = ws.observationDigest ?? shortDigest(ws.observation)
  let obs = same
    ? `（与上一轮相同 · ${obsDigest}）`
    : cut(ws.observation || '（暂无观测）', caps.observation)

  const recent = ws.steps.slice(-caps.recentSteps)
  for (const s of recent) injectedIds.push(s.id)

  const bullet = (items: string[]): string[] => (items.length ? items.map((x) => `- ${x}`) : ['（暂无）'])
  const noteLines = bullet(notes.map((n) => cut(n, caps.note)))
  const pendingLines = bullet(pending.map((n) => cut(n, caps.note)))
  let doneLines = bullet(done.map((n) => cut(n, caps.doneLen)))
  const decisionLines = bullet(decisions.map((d) => `#${d.id} ${cut(d.text, caps.decisionLen)}（${cut(d.rationale, 60)}）`))
  const stepLines = bullet(recent.map(stepLine))
  const recentSection = recent.length
    ? ['【最近步骤】', ...stepLines, '   ↑ 最近 4 条给全文级摘要；更早的不在此列，只在【归档】']
    : ['【最近步骤】', ...stepLines]
  const archive = `【归档】${ws.archivePath} · 共 ${ws.archiveCount} 条 · 需要原文：context.read id=<stepId>`

  const build = (): string =>
    [
      `【目标】${goal}`,
      `【状态】${status}`,
      '【工作笔记】',
      ...noteLines,
      '【待解决】',
      ...pendingLines,
      '【已完成】',
      ...doneLines,
      '【关键决策】',
      ...decisionLines,
      `【当前观测 · ${obsDigest}】`,
      obs,
      ...recentSection,
      archive
    ].join('\n')

  let text = build()
  // 超了先从【当前观测】尾部截，再不够从【已完成】截（§6）
  while (cpLen(text) > maxChars && cpLen(obs) > 24) {
    const over = cpLen(text) - maxChars
    obs = cut(obs, Math.max(24, cpLen(obs) - over))
    text = build()
  }
  while (cpLen(text) > maxChars && doneLines.length > 1) {
    doneLines = doneLines.slice(0, -1)
    text = build()
  }
  if (cpLen(text) > maxChars) text = cut(text, maxChars)

  return { text, chars: cpLen(text), injectedIds, digest: shortDigest(text) }
}

/* ---------------- §9 观测遮蔽 ---------------- */

type DocEntry = { base: string; body: string }
type BlockOut =
  | { kind: 'doc'; header: string; entries: DocEntry[] }
  | { kind: 'canvas'; header: string; nodes: string[]; edges: string[] }
  | { kind: 'other'; text: string }
  | { kind: 'unknown'; text: string }

export type MaskResult = { text: string; keys: string[] }

const FULL_BLOCKS = new Set(['页面', '权限', '租约', '状态', '接管'])

function splitBlocks(full: string): { title: string; lines: string[] }[] {
  const blocks: { title: string; lines: string[] }[] = []
  for (const line of full.split('\n')) {
    const m = /^【([^】]+)】/.exec(line)
    if (m) blocks.push({ title: m[1], lines: [line] })
    else if (blocks.length) blocks[blocks.length - 1].lines.push(line)
    else blocks.push({ title: '', lines: [line] })
  }
  return blocks
}

/**
 * 观测分区遮蔽：近期/短块全文，远期/长块摘要；上轮注入过的键不再重复。
 * seen 是上一轮的键集合，返回值里的 keys 是本轮键集合（每轮替换，不无限增长）。
 */
export function maskObservation(full: string, seen: Set<string>, opts?: { maxChars?: number }): MaskResult {
  const maxChars = opts?.maxChars ?? PUSH_CAPS.observation
  const keys: string[] = []
  const blocks: BlockOut[] = []

  for (const b of splitBlocks(full)) {
    if (b.title === '文档') {
      const entries: DocEntry[] = []
      for (const line of b.lines.slice(1)) {
        const m = /^-\s+(\S+)\s+rev=(\d+)\s+(\S+)(.*)$/.exec(line)
        if (!m) continue
        const [, id, rev, kind, rest] = m
        const key = `${id}:${rev}`
        keys.push(key)
        if (seen.has(key)) {
          entries.push({ base: `- ${id} rev=${rev}（未变）`, body: '' })
          continue
        }
        const userFlag = rest.includes('[用户内容]') ? ' [用户内容]' : ''
        const bodyIdx = rest.indexOf(': ')
        const body = bodyIdx >= 0 ? rest.slice(bodyIdx + 2) : rest.trim()
        entries.push({ base: `- ${id} rev=${rev} ${kind}${userFlag}`, body: cut(body.replace(/\s+/g, ' '), 80) })
        if (entries.length >= 8) break
      }
      blocks.push({ kind: 'doc', header: b.lines[0], entries })
      continue
    }
    if (b.title === '画布') {
      const nodes: string[] = []
      const edges: string[] = []
      for (const line of b.lines.slice(1)) {
        if (/^-\s+连线\s/.test(line)) {
          const m = /^-\s+连线\s+(\S+)\s+→\s+(\S+)(.*)$/.exec(line)
          if (m && edges.length < 20) edges.push(`- 连线 ${m[1]} → ${m[2]}${m[3]}`)
          continue
        }
        const m = /^-\s+(\S+)\s+\[([^\]]+)\]\s+(.*?)\s+at\s+\(/.exec(line)
        if (!m || nodes.length >= 16) continue
        const [, id, kind, rawLabel] = m
        const label = cut(rawLabel, 80)
        const tail = line.split(' · ').pop() ?? ''
        const digest = tail && tail !== line && !/^(author|parent)=/.test(tail) ? tail : ''
        const key = `${id}:${digest || rawLabel}`
        keys.push(key)
        if (seen.has(key)) {
          nodes.push(`- ${id} [${kind}] ${label}`)
          continue
        }
        nodes.push(`- ${id} [${kind}] ${label}`)
      }
      blocks.push({ kind: 'canvas', header: b.lines[0], nodes, edges })
      continue
    }
    const text = b.lines.join('\n')
    if (b.title === '页面选区') blocks.push({ kind: 'other', text: cut(text, 200) })
    else if (FULL_BLOCKS.has(b.title)) blocks.push({ kind: 'other', text: cut(text, 300) })
    else blocks.push({ kind: 'unknown', text: cut(text, 200) })
  }

  const render = (b: BlockOut, keepDocBody: boolean, keepEdges: boolean): string => {
    if (b.kind === 'other') return b.text
    if (b.kind === 'unknown') return b.text
    if (b.kind === 'doc') {
      const rows = [b.header]
      for (const e of b.entries) rows.push(keepDocBody && e.body ? `${e.base}：${e.body}` : e.base)
      return rows.join('\n')
    }
    const rows = [b.header, ...b.nodes]
    if (keepEdges) rows.push(...b.edges)
    return rows.join('\n')
  }

  let keepDocBody = true
  let keepEdges = true
  let outs = blocks.map((b) => render(b, true, true))
  const joinOut = (): string => outs.filter(Boolean).join('\n')

  // 丢块顺序：未知块 → 画布连线 → 文档正文（§9）
  if (cpLen(joinOut()) > maxChars) {
    outs = blocks.map((b) => (b.kind === 'unknown' ? '' : render(b, true, true)))
  }
  if (cpLen(joinOut()) > maxChars) {
    keepEdges = false
    outs = blocks.map((b) => render(b, keepDocBody, keepEdges))
  }
  if (cpLen(joinOut()) > maxChars) {
    keepDocBody = false
    outs = blocks.map((b) => render(b, keepDocBody, keepEdges))
  }

  let text = joinOut()
  if (cpLen(text) > maxChars) text = cut(text, maxChars)
  return { text, keys }
}
