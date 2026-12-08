import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
// 校验要放行 resolver 旧名（如 canvas.addNode）：执行层 router.ts 会把它们改写成公开工具，
// 只认 TOOL_NAMES 会把本来能跑的技能挡在 validate 阶段（kimi 终审 skill testRun:false 根因）。
import { DECISION_TOOL_NAMES } from '../../shared/agent'
import type { SkillManifest, SkillResult } from '../../shared/skill'
import type { Ledger } from '../core/ledger'
import type { SkillView } from '../../shared/design'
import { zipBuffer } from '../workspace/evidence'
import { scanText } from '../design/templates'

export type SkillRunner = (
  tool: string,
  args: Record<string, unknown>
) => Promise<{ ok: boolean; observation: string; code?: string }>

export type SkillDeps = {
  ledger: Ledger
  exportsDir: string
  runner: SkillRunner
  history: () => { tool: string; rationale: string; ok: boolean }[]
  designDigest: () => string
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 10)

type Builtin = SkillManifest & { run?: (input: Record<string, unknown>, deps: SkillDeps) => Promise<SkillResult> }

const BUILTIN: Builtin[] = [
  {
    id: 'relay.design-apply',
    version: '1.0.0',
    name: '应用设计规范',
    description: '按设计卡绑定的产物跑一次一致性检查，输出报告与违规清单',
    author: 'Relay',
    license: 'MIT',
    input: {},
    output: { pages: 'number', issues: 'number', report: 'string' },
    tools: ['design.checkConsistency'],
    prompt: '对当前画布上被 design 边绑定的产物做一致性检查。',
    steps: [{ tool: 'design.checkConsistency', note: '检查主色 / 字号 / 圆角 / 被替代颜色' }],
    ui: { label: '应用设计规范', icon: 'palette' },
    source: 'builtin'
  },
  {
    id: 'relay.evidence-export',
    version: '1.0.0',
    name: '导出答辩证据包',
    description: '把账本、判定、设计过程与页面打包为证据 ZIP',
    author: 'Relay',
    license: 'MIT',
    input: {},
    output: { file: 'string' },
    tools: ['evidence.bundle'],
    prompt: '导出当前会话的完整证据包。',
    steps: [{ tool: 'evidence.bundle', note: '导出证据包' }],
    ui: { label: '导出证据包', icon: 'archive' },
    source: 'builtin'
  },
  {
    id: 'relay.competitive-brief',
    version: '1.0.0',
    name: '生成竞品简报',
    description: '按模板写一份竞品简报 Markdown，并在画布留下结论卡',
    author: 'Relay',
    license: 'MIT',
    input: {
      product: { type: 'string', required: true, desc: '你的产品名' },
      competitors: { type: 'string', required: false, desc: '竞品，逗号分隔' }
    },
    output: { file: 'string', nodeId: 'string' },
    tools: ['files.write', 'canvas.addNode'],
    prompt: '为 {{input.product}} 写一份竞品简报，对比 {{input.competitors}}。',
    steps: [
      {
        tool: 'files.write',
        args: {
          path: 'reports/brief.md',
          content:
            '# {{input.product}} 竞品简报\n\n## 结论摘要\n\n## 对比对象\n{{input.competitors}}\n\n## 差异与机会\n- \n'
        },
        note: '写入简报 Markdown'
      },
      {
        tool: 'canvas.addNode',
        args: { kind: 'conclusion', label: '{{input.product}} 竞品简报', content: '见 reports/brief.md' },
        note: '画布留下结论卡'
      }
    ],
    ui: { label: '生成竞品简报', icon: 'file-text' },
    source: 'builtin'
  },
  {
    id: 'relay.design-page',
    version: '1.0.0',
    name: '按规范生成页面',
    description: '按 design 六件套生成一个页面 HTML 并放到画布',
    author: 'Relay',
    license: 'MIT',
    input: {
      pageName: { type: 'string', required: true, desc: '页面名，如「首页」' },
      pageType: { type: 'string', required: false, desc: 'home/features/pricing…' }
    },
    output: { file: 'string', nodeId: 'string' },
    tools: ['design.generatePage'],
    prompt: '按当前设计规范生成 {{input.pageName}}。',
    steps: [
      {
        tool: 'design.generatePage',
        args: { pageName: '{{input.pageName}}', pageType: '{{input.pageType}}' },
        note: '生成页面并建卡'
      }
    ],
    ui: { label: '生成页面', icon: 'globe' },
    source: 'builtin'
  },
  {
    id: 'relay.polish-brief',
    version: '1.0.0',
    name: '简报润色（软 skill）',
    description: '没有固定步骤，把提示词交给 agent 自主编排',
    author: 'Relay',
    license: 'MIT',
    input: { target: { type: 'string', required: true, desc: '要润色的文件或块' } },
    output: { summary: 'string' },
    tools: [],
    prompt: '读取 {{input.target}}，在不改变事实的前提下压缩到 600 字，保留来源；改完用 doc.replace 或 files.write 落盘。',
    ui: { label: '简报润色', icon: 'wand' },
    source: 'builtin'
  }
]

function fill(template: unknown, input: Record<string, unknown>): unknown {
  if (typeof template === 'string') {
    return template.replace(/\{\{input\.([a-zA-Z0-9_]+)\}\}/g, (_m, k: string) => String(input[k] ?? ''))
  }
  if (Array.isArray(template)) return template.map((t) => fill(t, input))
  if (template && typeof template === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(template as Record<string, unknown>)) out[k] = fill(v, input)
    return out
  }
  return template
}

/** Skill 注册表：内置工作流 + 社区导入（声明式，无任意代码） */
export class SkillService {
  private community: SkillManifest[] = []
  private lastRun = new Map<string, SkillView['lastRun']>()

  constructor(private deps: SkillDeps) {}

  registerCommunity(manifest: SkillManifest): void {
    this.community = [...this.community.filter((s) => s.id !== manifest.id), manifest]
  }

  manifests(): SkillManifest[] {
    return [...BUILTIN.map((b) => ({ ...b, run: undefined })), ...this.community]
  }

  list(): SkillView[] {
    return this.manifests().map((m) => {
      const builtin = BUILTIN.find((b) => b.id === m.id)
      return {
        id: m.id,
        name: m.name,
        description: m.description,
        author: m.author,
        version: m.version,
        license: m.license,
        source: m.source ?? 'builtin',
        enabled: true,
        steps: (m.steps ?? []).map((s) => ({ tool: s.tool, note: s.note })),
        tools: m.tools,
        soft: !builtin?.steps?.length,
        ui: m.ui ?? { label: m.name, icon: 'play' },
        lastRun: this.lastRun.get(m.id)
      }
    })
  }

  get(id: string): SkillManifest | null {
    return this.manifests().find((m) => m.id === id) ?? null
  }

  validate(manifest: unknown): { ok: boolean; issues: string[] } {
    const issues: string[] = []
    const m = manifest as Partial<SkillManifest>
    if (!m || typeof m !== 'object') return { ok: false, issues: ['manifest 不是对象'] }
    for (const k of ['id', 'version', 'name', 'description', 'author', 'license', 'prompt'] as const) {
      if (!m[k] || typeof m[k] !== 'string') issues.push(`缺少字段 ${k}`)
    }
    if (!m.input || typeof m.input !== 'object') issues.push('缺少 input 契约')
    if (!m.output || typeof m.output !== 'object') issues.push('缺少 output 契约')
    if (!Array.isArray(m.tools)) issues.push('缺少 tools 声明')
    for (const t of m.tools ?? []) {
      if (!(DECISION_TOOL_NAMES as readonly string[]).includes(t)) issues.push(`依赖工具不存在：${t}`)
    }
    if (m.steps) {
      for (const s of m.steps) {
        if (!(DECISION_TOOL_NAMES as readonly string[]).includes(s.tool)) issues.push(`步骤工具不存在：${s.tool}`)
      }
    }
    if (m.permissions?.mode && !['readonly', 'partial', 'auto'].includes(m.permissions.mode)) {
      issues.push(`权限档不合法：${m.permissions.mode}`)
    }
    return { ok: issues.length === 0, issues }
  }

  private checkInput(manifest: SkillManifest, input: Record<string, unknown>): string | null {
    for (const [key, spec] of Object.entries(manifest.input)) {
      if (!spec.required) continue
      const v = input[key]
      if (v === undefined || v === null || String(v).trim() === '') return `缺少必填输入：${key}${spec.desc ? `（${spec.desc}）` : ''}`
    }
    return null
  }

  /** 调用 skill：有 steps 走确定性编排（不消耗 llm.call），无 steps 返回 prompt 交给 agent */
  async invoke(id: string, input: Record<string, unknown>, opts: { confirmed?: boolean } = {}): Promise<SkillResult & { soft?: boolean; prompt?: string }> {
    const start = Date.now()
    const manifest = this.get(id)
    if (!manifest) return { ok: false, output: {}, steps: [], durationMs: 0, calls: 0, detail: `skill ${id} 不存在` }
    const invalid = this.checkInput(manifest, input)
    if (invalid) {
      this.deps.ledger.appendEvent({
        at: Date.now(),
        type: 'skill.invoke',
        actor: 'agent:T-main',
        payload: { skillId: id, ok: false, code: 'SKILL_INPUT_INVALID', detail: invalid }
      })
      return { ok: false, output: {}, steps: [], durationMs: 0, calls: 0, detail: invalid }
    }
    const builtin = BUILTIN.find((b) => b.id === id)
    const steps = manifest.steps ?? []
    if (!steps.length) {
      this.deps.ledger.appendEvent({
        at: Date.now(),
        type: 'skill.invoke',
        actor: 'agent:T-main',
        payload: { skillId: id, ok: true, soft: true, input: JSON.stringify(input).slice(0, 300) }
      })
      this.lastRun.set(id, { at: Date.now(), ok: true, durationMs: Date.now() - start, calls: 0 })
      return {
        ok: true,
        output: { prompt: fill(manifest.prompt, input) },
        steps: [],
        durationMs: Date.now() - start,
        calls: 0,
        soft: true,
        prompt: String(fill(manifest.prompt, input))
      }
    }
    const results: SkillResult['steps'] = []
    for (const step of steps) {
      const args = (fill(step.args ?? {}, input) ?? {}) as Record<string, unknown>
      const res = await this.deps.runner(step.tool, args)
      results.push({ tool: step.tool, ok: res.ok, observation: res.observation })
      if (!res.ok && step.required !== false && step !== steps[steps.length - 1]) {
        // 中间步骤失败就停；最后一步失败也如实返回
        break
      }
    }
    const ok = results.every((r) => r.ok) && results.length === steps.length
    const durationMs = Date.now() - start
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'skill.invoke',
      actor: 'agent:T-main',
      payload: {
        skillId: id,
        ok,
        inputDigest: sha(JSON.stringify(input)),
        outputDigest: sha(JSON.stringify(results)),
        steps: results.length,
        durationMs,
        calls: 0
      }
    })
    this.lastRun.set(id, { at: Date.now(), ok, durationMs, calls: 0 })
    return { ok, output: { results }, steps: results, durationMs, calls: 0 }
  }

  /** 从账本/上下文抽步骤序列，生成 manifest 草稿 */
  compileFromHistory(name: string): { manifest: SkillManifest; tools: string[] } {
    const history = this.deps.history()
    const tools: string[] = []
    for (const h of history) {
      if (!tools.length || tools[tools.length - 1] !== h.tool) tools.push(h.tool)
      if (tools.length >= 10) break
    }
    const id = `relay.${(name || 'workflow')
      .toLowerCase()
      .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
      .replace(/^-+|-+$/g, '')}-${sha(name + tools.join(','))}`
    const manifest: SkillManifest = {
      id,
      version: '0.1.0',
      name: name || '历史工作流',
      description: `从账本抽取的工作流：${tools.join(' → ')}`,
      author: 'agent:T-main',
      license: 'MIT',
      input: {},
      output: { summary: 'string' },
      tools,
      prompt: `按以下工具序列完成「${name}」：${tools.join(' → ')}。每步先说明依据，再调用。`,
      steps: tools.filter((t) => t !== 'finish' && t !== 'ask_user').map((t) => ({ tool: t, note: `历史步骤：${t}` })),
      source: 'community'
    }
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'skill.compiled',
      actor: 'agent:T-main',
      payload: { skillId: id, name: manifest.name, tools: tools.join(',') }
    })
    return { manifest, tools }
  }

  async testRun(manifest: SkillManifest, input: Record<string, unknown> = {}): Promise<SkillResult> {
    const v = this.validate(manifest)
    if (!v.ok) return { ok: false, output: { issues: v.issues }, steps: [], durationMs: 0, calls: 0, detail: v.issues.join('；') }
    this.registerCommunity(manifest)
    const res = await this.invoke(manifest.id, input)
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'skill.testRun',
      actor: 'agent:T-main',
      payload: { skillId: manifest.id, ok: res.ok, steps: res.steps.length, durationMs: res.durationMs }
    })
    return res
  }

  /** 发布到社区：静态扫描 + 离线 ZIP（有后端时再扩展 HTTP） */
  publish(manifest: SkillManifest, opts: { confirmed?: boolean } = {}): { ok: boolean; file?: string; detail?: string; blocked?: string } {
    if (!opts.confirmed) return { ok: false, detail: '需要用户显式确认后才能发布（再次调用并传 confirmed=true）' }
    const v = this.validate(manifest)
    if (!v.ok) return { ok: false, detail: `manifest 校验失败：${v.issues.join('；')}` }
    const text = `${JSON.stringify(manifest)}\n${manifest.prompt}`
    const blocked = scanText(text)
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'community.scan',
      actor: 'agent:T-main',
      payload: { skillId: manifest.id, blocked: Boolean(blocked), detail: blocked ?? 'ok' }
    })
    if (blocked) return { ok: false, blocked, detail: `静态扫描拒绝：${blocked}` }
    const dir = join(this.deps.exportsDir, 'community')
    mkdirSync(dir, { recursive: true })
    const json = JSON.stringify({ manifest, publisher: 'agent:T-main', publishedAt: Date.now() }, null, 2)
    const zipFile = join(dir, `${manifest.id}.zip`)
    writeFileSync(zipFile, zipBuffer([{ name: 'skill.json', data: Buffer.from(json, 'utf8') }]))
    writeFileSync(join(dir, `${manifest.id}.publish.json`), json, 'utf8')
    this.registerCommunity(manifest)
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'community.published',
      actor: 'agent:T-main',
      payload: { skillId: manifest.id, file: zipFile, publisher: 'agent:T-main' }
    })
    return { ok: true, file: zipFile }
  }
}
