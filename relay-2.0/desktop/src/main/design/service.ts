import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { ActorId, CanvasSnapshot } from '../../shared/protocol'
import {
  DESIGN_FILES,
  DESIGN_LANGUAGE_PRESETS,
  renderDesignLanguageMarkdown,
  validateDesignLanguage,
  type DesignFileView,
  type DesignLanguage,
  type DesignRule,
  type DesignSummary
} from '../../shared/design'
import type { Ledger } from '../core/ledger'
import type { CanvasOps } from '../agent/tools'
import { SEED_DESIGN, seedDesignFiles } from './seed'
import { buildPageHtml, extractRules, parseTokens, renderEvidence, scanPage, type LearnInput } from './rules'

export type DesignDeps = {
  workspaceDir: string
  sandboxDir: string
  ledger: Ledger
  canvas: () => CanvasSnapshot
  canvasOps: CanvasOps
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 12)
const READ = (file: string): string => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** 设计规范服务：六份 design 文件、偏好证据、页面生成与一致性 */
export class DesignService {
  readonly dir: string
  readonly pagesDir: string
  private rulesFile: string
  private consistency: DesignSummary['consistency'] = null
  private issues: DesignSummary['consistencyIssues'] = []

  constructor(private deps: DesignDeps) {
    this.dir = join(deps.sandboxDir, 'design')
    this.pagesDir = join(deps.sandboxDir, 'pages')
    this.rulesFile = join(this.dir, 'rules.jsonl')
  }

  ensureSeed(): string[] {
    mkdirSync(this.pagesDir, { recursive: true })
    const { created } = seedDesignFiles(this.dir)
    if (created.length) {
      this.deps.ledger.appendEvent({
        at: Date.now(),
        type: 'design.change',
        actor: 'user',
        payload: { files: created.join(','), source: 'seed', summary: '初始化 design 六件套' }
      })
    }
    return created
  }

  readDoc(name: string): string {
    return READ(join(this.dir, name))
  }

  files(): DesignFileView[] {
    return DESIGN_FILES.map((f) => {
      const file = join(this.dir, f.name)
      const text = READ(file)
      return {
        key: f.key,
        name: f.name,
        label: f.label,
        exists: existsSync(file),
        chars: text.length,
        assumed: text.includes('[assumed]') || text.includes('推断'),
        updatedAt: existsSync(file) ? Date.now() : 0
      }
    })
  }

  writeDoc(name: string, content: string, source: 'user' | 'agent' = 'agent'): void {
    if (!DESIGN_FILES.some((f) => f.name === name)) throw new Error(`未知 design 文件：${name}`)
    mkdirSync(this.dir, { recursive: true })
    writeFileSync(join(this.dir, name), content, 'utf8')
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'design.change',
      actor: source === 'user' ? 'user' : ('agent:T-main' as ActorId),
      payload: { file: name, source, chars: content.length, hash: sha(content) }
    })
    this.syncCard()
  }

  rules(): DesignRule[] {
    if (!existsSync(this.rulesFile)) return []
    const out: DesignRule[] = []
    for (const line of READ(this.rulesFile).split('\n')) {
      if (!line.trim()) continue
      try {
        out.push(JSON.parse(line) as DesignRule)
      } catch {
        // 跳过坏行
      }
    }
    return out
  }

  private persistRules(rules: DesignRule[]): void {
    mkdirSync(this.dir, { recursive: true })
    writeFileSync(this.rulesFile, rules.map((r) => JSON.stringify(r)).join('\n') + (rules.length ? '\n' : ''), 'utf8')
    writeFileSync(join(this.dir, 'design-evidence.md'), renderEvidence(rules), 'utf8')
  }

  /** 从改前/改后抽规则，冲突时新规则优先并保留 supersededBy */
  learn(input: LearnInput): { rules: DesignRule[]; conflicts: number } {
    const at = Date.now()
    const existing = this.rules()
    const { rules, conflicts } = extractRules(input, existing, at)
    if (!rules.length) return { rules: [], conflicts: 0 }
    this.persistRules([...existing, ...rules])
    this.deps.ledger.appendEvent({
      at,
      type: 'design.learned',
      actor: 'agent:T-main' as ActorId,
      payload: {
        page: input.pageId,
        rules: rules.map((r) => `${r.kind}=${r.value}`).join(','),
        conflicts: conflicts.length,
        evidence: rules.map((r) => r.id).join(',')
      }
    })
    for (const c of conflicts) {
      this.deps.ledger.appendEvent({
        at,
        type: 'design.change',
        actor: 'user',
        payload: { file: 'design-evidence.md', source: 'conflict', superseded: c.old.id, next: c.next.id }
      })
    }
    this.markBound('need-regen')
    this.syncCard()
    return { rules, conflicts: conflicts.length }
  }

  private tokens() {
    return parseTokens(this.readDoc('design-tokens.md'))
  }

  /** 八-1：当前设计语言包（design-tokens.md 的机器可读视图） */
  language(): DesignLanguage {
    try {
      const raw = JSON.parse(READ(join(this.dir, 'design-language.json'))) as unknown
      const v = validateDesignLanguage(raw)
      if (v.ok) return v.lang
    } catch {
      // 没有或损坏时用默认预设
    }
    return DESIGN_LANGUAGE_PRESETS[0].lang
  }

  presetIdOf(lang: DesignLanguage): string {
    const hit = DESIGN_LANGUAGE_PRESETS.find(
      (p) =>
        p.lang.style === lang.style &&
        p.lang.primary === lang.primary &&
        p.lang.secondary === lang.secondary &&
        p.lang.highlight === lang.highlight &&
        p.lang.font.family === lang.font.family
    )
    return hit?.id ?? 'custom'
  }

  /** 写入设计语言包：design-language.json + design-tokens.md（不覆盖其余六件套） */
  setLanguage(input: unknown): { ok: true; lang: DesignLanguage } | { ok: false; reason: string } {
    const v = validateDesignLanguage(input)
    if (!v.ok) return v
    mkdirSync(this.dir, { recursive: true })
    writeFileSync(join(this.dir, 'design-language.json'), JSON.stringify(v.lang, null, 2), 'utf8')
    this.writeDoc('design-tokens.md', renderDesignLanguageMarkdown(v.lang), 'user')
    return { ok: true, lang: v.lang }
  }

  generatePage(input: { pageName: string; pageType: string; requirements?: string }): {
    ok: boolean
    file?: string
    html?: string
    nodeId?: string
    applied?: string[]
    detail?: string
  } {
    const name = input.pageName.trim()
    if (!name) return { ok: false, detail: '缺少 pageName' }
    const rules = this.rules()
    const built = buildPageHtml({
      pageName: name,
      pageType: input.pageType || 'home',
      requirements: input.requirements,
      tokens: this.tokens(),
      rules
    })
    const slug = name
      .toLowerCase()
      .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
      .replace(/^-+|-+$/g, '') || `page-${Date.now()}`
    const rel = `pages/${slug}.html`
    const file = join(this.pagesDir, `${slug}.html`)
    mkdirSync(this.pagesDir, { recursive: true })
    writeFileSync(file, built.html, 'utf8')
    const label = `${name} · 页面`
    const existing = this.deps.canvas().nodes.find((n) => n.kind === 'html' && n.label === label)
    const node = existing
      ? (this.deps.canvasOps.patchNode({ id: existing.id, content: built.html.slice(0, 3900) }), { ok: true, nodeId: existing.id })
      : this.deps.canvasOps.addNode({
          kind: 'html',
          label,
          content: built.html.slice(0, 3900)
        })
    const design = this.designNodeId()
    if (design && node.ok && node.nodeId) {
      this.bind(design, node.nodeId)
    }
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'design.pageGenerated',
      actor: 'agent:T-main' as ActorId,
      payload: {
        page: name,
        file: rel,
        nodeId: node.nodeId ?? '',
        evidence: built.applied.join(','),
        designId: design ?? '',
        chars: built.html.length
      }
    })
    this.syncCard()
    return { ok: true, file: rel, html: built.html, nodeId: node.nodeId, applied: built.applied }
  }

  bind(from: string, to: string): { ok: boolean; edgeId?: string; detail?: string } {
    const exists = this.deps.canvas().edges.some((e) => e.kind === 'design-binding' && e.from === from && e.to === to)
    if (exists) return { ok: true }
    const res = this.deps.canvasOps.addEdge({ from, to, label: '设计绑定', kind: 'design-binding' })
    if (res.ok) {
      this.deps.ledger.appendEvent({
        at: Date.now(),
        type: 'design.binding',
        actor: 'agent:T-main' as ActorId,
        payload: { designId: from, nodeId: to, edgeId: res.edgeId ?? '' }
      })
    }
    return res
  }

  checkConsistency(): {
    ok: boolean
    total: number
    issues: number
    pages: { nodeId: string; label: string; issues: string[] }[]
    report: string
  } {
    const rules = this.rules()
    const tokens = this.tokens()
    const design = this.designNodeId()
    const bound = design
      ? this.deps.canvas().edges.filter((e) => e.kind === 'design-binding' && e.from === design).map((e) => e.to)
      : []
    const pages = this.deps
      .canvas()
      .nodes.filter((n) => bound.includes(n.id))
      .map((n) => {
        const html = this.pageHtmlOf(n.label, n.content ?? '')
        return { nodeId: n.id, label: n.label, issues: html ? scanPage(html, tokens, rules) : ['找不到页面文件'] }
      })
    const issues = pages.reduce((sum, p) => sum + p.issues.length, 0)
    const lines = [
      '# 一致性检查',
      '',
      `- 时间：${new Date().toISOString()}`,
      `- 设计卡：${design ?? '无'}`,
      `- 绑定产物：${pages.length} 张`,
      `- 违规：${issues} 条`,
      ''
    ]
    if (!pages.length) lines.push('没有被 design 边绑定的产物，暂不检查。')
    for (const p of pages) {
      lines.push(`## ${p.label}`)
      if (!p.issues.length) lines.push('- 通过')
      for (const i of p.issues) lines.push(`- ${i}`)
      lines.push('')
    }
    const report = lines.join('\n')
    try {
      writeFileSync(join(this.dir, 'consistency.md'), report, 'utf8')
    } catch {
      // 写盘失败不阻断检查
    }
    this.consistency = { total: pages.length, issues, at: Date.now() }
    this.issues = pages.filter((p) => p.issues.length).map((p) => ({ ...p }))
    for (const p of pages) this.deps.canvasOps.patchNode({ id: p.nodeId, flags: p.issues.length ? ['violation'] : ['ok'] })
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'design.consistency',
      actor: 'agent:T-main' as ActorId,
      payload: { total: pages.length, issues, pages: pages.map((p) => `${p.nodeId}:${p.issues.length}`).join(',') }
    })
    this.syncCard()
    return { ok: issues === 0, total: pages.length, issues, pages, report }
  }

  private pageHtmlOf(label: string, content: string): string {
    const name = label.replace(/\s*·\s*页面$/, '').trim()
    const slug = name
      .toLowerCase()
      .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    const file = join(this.pagesDir, `${slug}.html`)
    if (existsSync(file)) return READ(file)
    return content.length > 200 ? content : ''
  }

  designNodeId(): string | null {
    return this.deps.canvas().nodes.find((n) => n.kind === 'design')?.id ?? null
  }

  ensureCard(): string | null {
    const id = this.designNodeId()
    if (id) {
      this.syncCard()
      return id
    }
    const res = this.deps.canvasOps.addNode({
      kind: 'design',
      label: '设计规范 · 六件套',
      content: JSON.stringify(this.cardContent())
    })
    if (!res.ok) return null
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'design.change',
      actor: 'agent:T-main' as ActorId,
      payload: { file: 'design.md', source: 'card', nodeId: res.nodeId ?? '', summary: '创建设计卡' }
    })
    return res.nodeId ?? null
  }

  syncCard(): void {
    const id = this.designNodeId()
    if (!id) return
    this.deps.canvasOps.patchNode({ id, content: JSON.stringify(this.cardContent()), flags: this.consistency ? (this.consistency.issues ? ['violation'] : ['ok']) : undefined })
  }

  private cardContent(): Record<string, unknown> {
    const rules = this.rules()
    const language = this.language()
    return {
      project: this.projectName(),
      files: this.files().map((f) => ({ key: f.key, label: f.label, exists: f.exists, assumed: f.assumed, chars: f.chars })),
      language,
      presetId: this.presetIdOf(language),
      rules: rules.filter((r) => !r.supersededBy).length,
      superseded: rules.filter((r) => r.supersededBy).length,
      pages: this.pagesCount(),
      bound: this.boundCount(),
      consistency: this.consistency,
      issues: this.issues
    }
  }

  projectName(): string {
    const md = this.readDoc('design.md')
    const m = /产品一句话[：:]\s*(.+)/.exec(md)
    return m ? m[1].slice(0, 60) : '未命名设计'
  }

  pagesCount(): number {
    try {
      return readdirSync(this.pagesDir).filter((f) => f.endsWith('.html')).length
    } catch {
      return 0
    }
  }

  private boundCount(): number {
    const id = this.designNodeId()
    if (!id) return 0
    return this.deps.canvas().edges.filter((e) => e.kind === 'design-binding' && e.from === id).length
  }

  summary(): DesignSummary {
    const rules = this.rules()
    return {
      project: this.projectName(),
      keyword: '克制 / 可信 / 留白',
      files: this.files(),
      rules: rules.filter((r) => !r.supersededBy).length,
      superseded: rules.filter((r) => r.supersededBy).length,
      bound: this.boundCount(),
      pages: this.pagesCount(),
      consistency: this.consistency,
      consistencyIssues: this.issues
    }
  }

  private markBound(flag: string): void {
    const design = this.designNodeId()
    if (!design) return
    for (const e of this.deps.canvas().edges) {
      if (e.kind === 'design-binding' && e.from === design) {
        this.deps.canvasOps.patchNode({ id: e.to, flags: [flag] })
      }
    }
  }

  /** 读取 design 六件套全文（给 observe / skill 用） */
  digest(maxChars = 2600): string {
    const parts: string[] = []
    for (const f of DESIGN_FILES) {
      const text = this.readDoc(f.name)
      parts.push(`## ${f.name}\n${text.trim()}`)
    }
    const body = parts.join('\n\n')
    return body.length > maxChars ? `${body.slice(0, maxChars)}…` : body
  }

  /** 供外部（模板 / 证据包）读取页面清单 */
  pageFiles(): { name: string; file: string }[] {
    try {
      return readdirSync(this.pagesDir)
        .filter((f) => f.endsWith('.html'))
        .map((name) => ({ name, file: join(this.pagesDir, name) }))
    } catch {
      return []
    }
  }

  /** 确保当前会话有六件套（外部入口） */
  ensureAll(): void {
    this.ensureSeed()
    this.ensureCard()
  }

  seedFileNames(): string[] {
    return Object.keys(SEED_DESIGN)
  }
}
