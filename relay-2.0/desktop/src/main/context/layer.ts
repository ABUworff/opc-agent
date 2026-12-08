import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { FIRST_TIER, LIMITS, TOOL_CATALOG, toolTier } from '../../shared/agent'
import {
  compile,
  cpLen,
  fold,
  maskObservation as maskSections,
  shortDigest,
  type ContextMode,
  type PushSnapshot,
  type StepEvent,
  type WorkingSet
} from './push'

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

/**
 * 三层上下文的外置层：
 * - L1：context/index.md（工具索引 + 文件清单，确定性）
 * - L2：context/latest.md、context/history.jsonl、design/、pages/、tools/*.schema.json
 * 静态层逐字节稳定，动态内容只写文件、prompt 里放指针。
 */
export class ContextLayer {
  readonly root: string
  /** push：每轮注入工作集；pull：改造前的「指针 + context.read」回滚路径 */
  readonly mode: ContextMode
  private toolsDir: string
  private latestVersion = 1
  private schemaCache = new Set<string>()
  private stepSeq = 0
  private workingSet: WorkingSet = {
    goal: '',
    status: '',
    notes: [],
    pending: [],
    done: [],
    decisions: [],
    steps: [],
    observation: '',
    observationDigest: null,
    archivePath: 'context/archive/T-main.jsonl',
    archiveCount: 0,
    lastObservationDigest: null
  }
  /** 本轮注入 prompt 的快照；context.read 用它判断「已注入」 */
  private snapshot: PushSnapshot | null = null
  /** latest.md 本轮写出的内容 digest（push 模式） */
  private latestDigest: string | null = null
  /** 上一轮遮蔽进 prompt 的去重键；每轮替换，不无限增长 */
  private injectedKeys = new Set<string>()
  /** 本任务内读过的 path+lines，第二次直接返回 ALREADY_INJECTED */
  private readSeen = new Map<string, { id: number | null }>()

  constructor(
    workspaceDir: string,
    private sandboxDir: string,
    opts?: { mode?: ContextMode }
  ) {
    this.root = join(workspaceDir, 'context')
    this.toolsDir = join(this.root, 'tools')
    this.mode = opts?.mode ?? 'push'
  }

  ensure(): void {
    mkdirSync(this.root, { recursive: true })
    mkdirSync(this.toolsDir, { recursive: true })
    mkdirSync(this.archiveDir(), { recursive: true })
    const latest = join(this.root, 'latest.md')
    if (!existsSync(latest)) writeFileSync(latest, '# 当前观测\n\n（还没有观测）\n', 'utf8')
    const history = join(this.root, 'history.jsonl')
    if (!existsSync(history)) writeFileSync(history, '', 'utf8')
    const log = join(this.root, 'read-log.md')
    if (!existsSync(log)) writeFileSync(log, '# context.read 读取记录\n\n', 'utf8')
  }

  private archiveDir(): string {
    return join(this.root, 'archive')
  }

  private archiveFile(taskId: string): string {
    return join(this.archiveDir(), `${taskId}.jsonl`)
  }

  /**
   * L1 索引：只播第一层 4 行（tier='first'），第一层做不了才 tools.search。
   * 第一层的索引行必须写全能力边界——写不全模型就会保守地去检索，两层结构退化成每次搜。
   * `discovered` 是本任务里被真实调用过的专有工具（临时广播），只放一行 name — desc。
   */
  index(skills: { id: string; name: string }[] = [], designFiles: string[] = [], discovered: string[] = []): string {
    const order = new Map(FIRST_TIER.map((n, i) => [n, i]))
    const tools = [...TOOL_CATALOG]
      .filter((t) => toolTier(t.name) === 'first')
      .sort((a, b) => (order.get(a.name) ?? 99) - (order.get(b.name) ?? 99))
      .map((t) => `${t.name} — ${t.desc}`)
      .join('\n')
    const found = discovered
      .map((name) => TOOL_CATALOG.find((t) => t.name === name))
      .filter((t): t is (typeof TOOL_CATALOG)[number] => !!t)
      .slice(0, 12)
      .map((t) => `${t.name} — ${t.desc.split('；')[0].slice(0, 40)}`)
    const lines = [
      '### 工具索引（第一层常驻；做不了再 tools.search 检索专有工具）',
      tools,
      ...(found.length ? ['', `本任务已发现（${found.length}）：`, ...found] : []),
      '',
      '### 外置上下文',
      'context/latest.md — 当前观测全文（每轮递增版本）',
      'context/history.jsonl — 完整决策/结果（用 context.read 取行）',
      'context/handoff.md — 交接包',
      'context/index.md — 本文件',
      'design/ — 六份设计规范',
      'pages/ — 生成的页面',
      '',
      '### 设计文件',
      ...(designFiles.length ? designFiles.map((f) => `design/${f}`) : ['design/（首轮 seed）']),
      '',
      '### 技能',
      ...(skills.length ? skills.map((s) => `${s.id} — ${s.name}`) : ['（暂无）'])
    ]
    return lines.join('\n')
  }

  writeIndex(text: string): void {
    this.ensure()
    writeFileSync(join(this.root, 'index.md'), text, 'utf8')
  }

  writeHandoff(text: string): void {
    this.ensure()
    writeFileSync(join(this.root, 'handoff.md'), text, 'utf8')
  }

  /** 写观测全文，返回版本号与变化摘要指针 */
  writeObservation(round: number, full: string): { version: number; pointer: string; summary: string } {
    this.ensure()
    this.latestVersion = round
    writeFileSync(
      join(this.root, 'latest.md'),
      `# 当前观测 v${round}\n\n${full}\n`,
      'utf8'
    )
    const summary = clip(
      full
        .split('\n')
        .filter((l) => /^【(页面|文档|画布|权限|接管)】/.test(l))
        .map((l) => clip(l, 120))
        .join(' · '),
      480
    )
    return {
      version: round,
      summary: summary || `观测 ${full.length} 字`,
      pointer: `context/latest.md#v${round}`
    }
  }

  /** 完整一步追加到 history.jsonl，返回可引用的行号 */
  appendHistory(round: number, decision: { tool: string; rationale: string; args: unknown }, outcome: { ok: boolean; observation: string }): number {
    this.ensure()
    let line = 0
    try {
      line = readFileSync(join(this.root, 'history.jsonl'), 'utf8').split('\n').filter(Boolean).length + 1
    } catch {
      line = 1
    }
    appendFileSync(
      join(this.root, 'history.jsonl'),
      `${JSON.stringify({
        at: Date.now(),
        round,
        tool: decision.tool,
        rationale: decision.rationale,
        args: decision.args,
        ok: outcome.ok,
        observation: outcome.observation
      })}\n`,
      'utf8'
    )
    return line
  }

  historyLineCount(): number {
    try {
      return readFileSync(join(this.root, 'history.jsonl'), 'utf8').split('\n').filter(Boolean).length
    } catch {
      return 0
    }
  }

  /**
   * 工作集入口：每轮观测遮蔽后写入（§9）。返回本轮观测 digest。
   * 去重键集合在每轮替换，避免无限增长。
   */
  maskObservation(full: string): { text: string; digest: string } {
    const masked = maskSections(full, this.injectedKeys)
    this.injectedKeys = new Set(masked.keys)
    this.workingSet.observation = masked.text
    this.workingSet.observationDigest = shortDigest(masked.text)
    return { text: masked.text, digest: this.workingSet.observationDigest }
  }

  setGoal(goal: string): void {
    this.workingSet.goal = goal
  }

  setStatus(status: string): void {
    this.workingSet.status = status
  }

  /** 编译本轮快照；编译后才把「上一轮观测 digest」推进，下一轮才能识别重复（§7.1） */
  compileCurrent(taskId?: string): PushSnapshot {
    if (taskId) this.workingSet.archivePath = `context/archive/${taskId}.jsonl`
    const snapshot = compile(this.workingSet)
    this.snapshot = snapshot
    this.workingSet.lastObservationDigest = this.workingSet.observationDigest
    return snapshot
  }

  /** push 模式下 latest.md 写注入文本，UI 面板与 QA 探针仍靠它取证（§7.6） */
  writeLatest(round: number, text: string): void {
    this.ensure()
    this.latestVersion = round
    writeFileSync(join(this.root, 'latest.md'), `# 当前观测 v${round}\n\n${text}\n`, 'utf8')
    this.latestDigest = shortDigest(text)
  }

  /** 记录一步：追加 archive、更新工作集并折叠；返回该步与快照（§7.2） */
  recordStep(
    input: Omit<StepEvent, 'id' | 'at' | 'digest' | 'chars'>,
    taskId = 'T-main'
  ): { step: StepEvent; snapshot: PushSnapshot } {
    this.ensure()
    const file = this.archiveFile(taskId)
    if (this.stepSeq === 0) this.stepSeq = this.lastArchiveId(file)
    const id = (this.stepSeq += 1)
    const step: StepEvent = {
      ...input,
      id,
      at: Date.now(),
      digest: shortDigest(input.observation),
      chars: cpLen(input.observation)
    }
    appendFileSync(file, `${JSON.stringify(step)}\n`, 'utf8')
    this.trimArchive(file)
    this.workingSet.archivePath = `context/archive/${taskId}.jsonl`
    this.workingSet.archiveCount += 1
    this.workingSet.steps.push(step)
    this.workingSet = fold(this.workingSet, LIMITS.pushKeepSteps)
    return { step, snapshot: compile(this.workingSet) }
  }

  /** 按 step id 取归档原文；找不到时给出可用 id 区间 */
  readArchive(taskId: string, id: number): { ok: boolean; text: string; detail?: string; step?: StepEvent } {
    let steps: StepEvent[] = []
    try {
      steps = readFileSync(this.archiveFile(taskId), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((row) => JSON.parse(row) as StepEvent)
    } catch {
      steps = []
    }
    const hit = steps.find((s) => s.id === id)
    if (!hit) {
      const ids = steps.map((s) => s.id)
      const range = ids.length ? `可用 id ${Math.min(...ids)}-${Math.max(...ids)}` : '归档为空'
      return { ok: false, text: '', detail: `归档里没有步骤 #${id}（${range}）` }
    }
    return { ok: true, text: clip(hit.observation, 12000), step: hit }
  }

  private lastArchiveId(file: string): number {
    try {
      const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean)
      const last = rows[rows.length - 1]
      const parsed = JSON.parse(last) as { id?: number }
      return typeof parsed.id === 'number' ? parsed.id : 0
    } catch {
      return 0
    }
  }

  /** 归档超过 archiveKeep 行时保留最近 N 行，原子 rename 覆盖 */
  private trimArchive(file: string): void {
    let rows: string[] = []
    try {
      rows = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    } catch {
      return
    }
    if (rows.length <= LIMITS.archiveKeep) return
    const tmp = `${file}.tmp`
    writeFileSync(tmp, `${rows.slice(-LIMITS.archiveKeep).join('\n')}\n`, 'utf8')
    renameSync(tmp, file)
  }

  /** context.read：白名单目录内，带行号；push 模式下带注入去重（§8） */
  read(
    path: string,
    lines?: string,
    opts?: { force?: boolean }
  ): {
    ok: boolean
    text: string
    detail?: string
    count?: number
    version?: number
    code?: string
    alreadyInjected?: boolean
    digest?: string
  } {
    const rel = path.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!/^(context|design|pages)\//.test(rel) || rel.includes('..')) {
      return { ok: false, text: '', detail: '只允许读取 context/、design/、pages/ 下的文件' }
    }
    const file = rel.startsWith('design/')
      ? join(this.sandboxDir, rel)
      : rel.startsWith('pages/')
        ? join(this.sandboxDir, rel)
        : join(this.root, rel.slice('context/'.length))
    if (!existsSync(file) || !statSync(file).isFile()) return { ok: false, text: '', detail: `文件不存在：${rel}` }
    if (this.mode === 'push' && !opts?.force) {
      const snap = this.snapshot
      if (rel === 'context/latest.md' && snap && this.latestDigest === snap.digest) {
        const ids = snap.injectedIds
        const range = ids.length ? ` · 含步骤 #${Math.min(...ids)}-#${Math.max(...ids)}` : ''
        return {
          ok: false,
          text: '',
          code: 'ALREADY_INJECTED',
          alreadyInjected: true,
          digest: snap.digest,
          detail: `该内容已在本轮 prompt 中（digest ${snap.digest} · ${snap.chars} 字${range}）。真需要原文请用 {id: <stepId>} 或 force:true。`
        }
      }
      const key = `${rel}|${lines ?? ''}`
      if (this.readSeen.has(key)) {
        return {
          ok: false,
          text: '',
          code: 'ALREADY_INJECTED',
          alreadyInjected: true,
          detail: `同一段（${rel}${lines ? ` L${lines}` : ''}）本次任务已读过，不再重复贴全文。真需要请用 force:true。`
        }
      }
      this.readSeen.set(key, { id: null })
    }
    const rows = readFileSync(file, 'utf8').split('\n')
    let from = 1
    let to = rows.length
    if (lines) {
      const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(lines.trim())
      if (m) {
        from = Math.max(1, Number(m[1]))
        to = Math.min(rows.length, m[2] ? Number(m[2]) : from + 120)
      }
    }
    const slice = rows.slice(from - 1, to)
    const text = slice.map((l, i) => `${from + i}: ${l}`).join('\n')
    try {
      appendFileSync(join(this.root, 'read-log.md'), `- ${new Date().toISOString()} ${rel}${lines ? ` L${lines}` : ''}\n`, 'utf8')
    } catch {
      // 记录失败不影响读取
    }
    const version = rel === 'context/latest.md' ? this.latestVersion : undefined
    return { ok: true, text: clip(text, 12000), count: slice.length, version }
  }

  /** 工具 schema 首访写入 tools/<name>.schema.json，之后 memoize */
  ensureSchema(name: string): string | null {
    const cat = TOOL_CATALOG.find((t) => t.name === name)
    if (!cat) return null
    const file = join(this.toolsDir, `${name}.schema.json`)
    if (!this.schemaCache.has(name) || !existsSync(file)) {
      mkdirSync(this.toolsDir, { recursive: true })
      writeFileSync(
        file,
        JSON.stringify({ name: cat.name, args: cat.args, description: cat.desc, returns: 'ToolOutcome', version: 1 }, null, 2),
        'utf8'
      )
      this.schemaCache.add(name)
    }
    try {
      return readFileSync(file, 'utf8')
    } catch {
      return null
    }
  }

  writeAllSchemas(): void {
    for (const t of TOOL_CATALOG) this.ensureSchema(t.name)
  }

  staticHash(parts: string[]): string {
    return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
  }

  /** 供导出上下文包：把 L2 目录打包为 Markdown 摘要 */
  bundleMarkdown(): string {
    const read = (p: string): string => {
      try {
        return readFileSync(p, 'utf8')
      } catch {
        return ''
      }
    }
    const designDir = join(this.sandboxDir, 'design')
    const files: string[] = []
    for (const name of ['design.md', 'design-tokens.md', 'design-components.md', 'design-pages.md', 'design-interactions.md', 'design-evidence.md']) {
      const p = join(designDir, name)
      const text = read(p)
      if (text) files.push(`## design/${name}\n\n${text}`)
    }
    let pages: string[] = []
    try {
      const dir = join(this.sandboxDir, 'pages')
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.html')) continue
        pages.push(`## pages/${f}\n\n\`\`\`html\n${clip(read(join(dir, f)), 4000)}\n\`\`\``)
      }
    } catch {
      pages = []
    }
    const latest = read(join(this.root, 'latest.md'))
    const index = read(join(this.root, 'index.md'))
    return ['# Relay 上下文包', '', '## 索引', '', index, '', '## 当前观测', '', latest, '', ...files, ...pages].join('\n')
  }

  /** 安全拼接：仅用于调试，确保路径不越界 */
  inside(p: string): boolean {
    const base = resolve(this.root)
    const abs = resolve(p)
    const rel = relative(base, abs)
    return abs === base || (!!rel && !rel.startsWith('..') && !isAbsolute(rel))
  }
}

export const normalizePath = (p: string): string => normalize(p).split(sep).join('/')
