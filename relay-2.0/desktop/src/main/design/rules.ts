import { createHash } from 'node:crypto'
import type { DesignRule } from '../../shared/design'

export type LearnInput = {
  pageId: string
  beforeHtml: string
  afterHtml: string
  userActions?: string[]
}

export type TokenSet = {
  colors: Record<string, string>
  sizes: Record<string, number>
  cardRadius: number
  spacing: number[]
  shadows: string[]
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 8)

const fontSizes = (html: string): number[] =>
  [...html.matchAll(/font-size\s*:\s*(\d{1,3}(?:\.\d+)?)px/gi)].map((m) => Number(m[1])).filter((n) => n > 0)

const radii = (html: string): number[] =>
  [...html.matchAll(/border-radius\s*:\s*(\d{1,3})px/gi)].map((m) => Number(m[1])).filter((n) => n > 0)

const COLOR_RE = /#[0-9a-fA-F]{6}\b/g

const NEUTRAL = new Set(['#ffffff', '#fff', '#000000', '#f1f4f1', '#fffdf7', '#f6f1e4', '#f8fbf8', '#eef3ef'])

/** 出现最多的非中性色视为主色 */
const primaryColor = (html: string): string | null => {
  const counts = new Map<string, number>()
  for (const m of html.match(COLOR_RE) ?? []) {
    const c = m.toLowerCase()
    if (NEUTRAL.has(c)) continue
    counts.set(c, (counts.get(c) ?? 0) + 1)
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1])
  return sorted[0]?.[0] ?? null
}

const parseAction = (line: string): { kind: DesignRule['kind']; value: string; text: string } | null => {
  const fs = /(?:font-size|字号)\s*[:：]?\s*(\d{1,3})\s*(?:px)?\s*(?:→|->|到)\s*(\d{1,3})/i.exec(line)
  if (fs) return { kind: 'font-size', value: `${fs[2]}`, text: `主标题字号 ≥ ${fs[2]}px` }
  const color = /(?:color|颜色|主色)\s*[:：]?\s*(#[0-9a-f]{6})\s*(?:→|->|到)\s*(#[0-9a-f]{6})/i.exec(line)
  if (color) return { kind: 'color', value: color[2].toLowerCase(), text: `主色使用 ${color[2].toLowerCase()}` }
  const radius = /(?:border-radius|圆角)\s*[:：]?\s*(\d{1,3})\s*(?:px)?\s*(?:→|->|到)\s*(\d{1,3})/i.exec(line)
  if (radius) return { kind: 'radius', value: `${radius[2]}`, text: `卡片圆角 ≥ ${radius[2]}px` }
  return null
}

/**
 * 从第一页改前/改后 diff 抽偏好规则。
 * 只产可复算的结构化规则：字号下限、主色、圆角下限。
 */
export function extractRules(input: LearnInput, existing: DesignRule[], at = Date.now()): {
  rules: DesignRule[]
  conflicts: { old: DesignRule; next: DesignRule }[]
} {
  const found: { kind: DesignRule['kind']; value: string; text: string; action: string }[] = []
  const beforeFs = Math.max(0, ...fontSizes(input.beforeHtml))
  const afterFs = Math.max(0, ...fontSizes(input.afterHtml))
  if (afterFs > beforeFs && afterFs >= 20) {
    found.push({
      kind: 'font-size',
      value: String(afterFs),
      text: `主标题字号 ≥ ${afterFs}px`,
      action: `font-size ${beforeFs || '—'}→${afterFs}`
    })
  }
  const beforeColor = primaryColor(input.beforeHtml)
  const afterColor = primaryColor(input.afterHtml)
  if (afterColor && afterColor !== beforeColor) {
    found.push({
      kind: 'color',
      value: afterColor,
      text: `主色使用 ${afterColor}`,
      action: `color ${beforeColor ?? '—'}→${afterColor}`
    })
  }
  const beforeR = Math.max(0, ...radii(input.beforeHtml))
  const afterR = Math.max(0, ...radii(input.afterHtml))
  if (afterR > beforeR && afterR >= 4) {
    found.push({
      kind: 'radius',
      value: String(afterR),
      text: `卡片圆角 ≥ ${afterR}px`,
      action: `border-radius ${beforeR || '—'}→${afterR}`
    })
  }
  for (const line of input.userActions ?? []) {
    const parsed = parseAction(String(line))
    if (!parsed) continue
    if (found.some((f) => f.kind === parsed.kind)) continue
    found.push({ ...parsed, action: line.slice(0, 120) })
  }

  const rules: DesignRule[] = []
  const conflicts: { old: DesignRule; next: DesignRule }[] = []
  for (const f of found) {
    const id = `r_${sha(`${f.kind}:${f.value}:${input.pageId}:${at}`)}`
    const rule: DesignRule = {
      id,
      rule: f.text,
      kind: f.kind,
      value: f.value,
      scope: 'global',
      confidence: 0.9,
      source: { page: input.pageId, action: f.action, at }
    }
    const active = [...existing].reverse().find((r) => r.kind === f.kind && !r.supersededBy)
    if (active && active.value !== f.value) {
      active.supersededBy = id
      conflicts.push({ old: active, next: rule })
    }
    rules.push(rule)
  }
  return { rules, conflicts }
}

/** 人读的 design-evidence.md：表格 + 来源明细 */
export function renderEvidence(rules: DesignRule[]): string {
  const active = rules.filter((r) => !r.supersededBy)
  const lines = [
    '# 偏好证据',
    '',
    '> 由 design.learnFromDiff 自动维护。这里记录用户实际改动推导出的规则，优先级高于 design-tokens.md。',
    '',
    '| 规则 | 类型 | 作用域 | 置信度 | 来源 |',
    '|---|---|---|---|---|'
  ]
  if (!active.length) lines.push('| （还没有规则，先改第一页） | - | - | - | - |')
  for (const r of active) {
    lines.push(`| ${r.rule} | ${r.kind} | ${r.scope} | ${r.confidence.toFixed(2)} | ${r.source.page} · ${r.source.action} |`)
  }
  lines.push('', '## 来源明细', '')
  if (!active.length) lines.push('- 暂无。')
  for (const r of active) {
    lines.push(`- ${r.rule} ← ${r.source.page} · ${r.source.action} · ${r.confidence.toFixed(2)} · id=${r.id}`)
  }
  const superseded = rules.filter((r) => r.supersededBy)
  if (superseded.length) {
    lines.push('', '## 已被替代', '')
    for (const r of superseded) lines.push(`- ${r.rule}（被 ${r.supersededBy} 替代）`)
  }
  return lines.join('\n') + '\n'
}

export function parseTokens(markdown: string): TokenSet {
  const colors: Record<string, string> = {}
  for (const m of markdown.matchAll(/\|\s*(--[a-z0-9-]+)\s*\|\s*(#[0-9a-fA-F]{6})\s*\|/g)) {
    colors[m[1]] = m[2].toLowerCase()
  }
  if (!colors['--brand']) colors['--brand'] = '#0f9d63'
  if (!colors['--ink']) colors['--ink'] = '#17221d'
  if (!colors['--paper']) colors['--paper'] = '#fffdf7'
  if (!colors['--bg']) colors['--bg'] = '#f1f4f1'
  if (!colors['--line']) colors['--line'] = '#d9e2dc'
  const sizes: Record<string, number> = {}
  for (const m of markdown.matchAll(/\|\s*(--fs-[a-z0-9-]+)\s*\|\s*(\d{1,3})px\s*\|/g)) sizes[m[1]] = Number(m[2])
  if (!sizes['--fs-hero']) sizes['--fs-hero'] = 56
  if (!sizes['--fs-body']) sizes['--fs-body'] = 16
  const radiusMatch = /圆角[：:][^\n]*?(\d{1,3})px/.exec(markdown)
  const spacing = [...(markdown.match(/间距阶[：:][^\n]*/)?.[0].match(/\d{1,3}/g) ?? ['8', '16', '24', '40', '64'])].map(Number)
  return {
    colors,
    sizes,
    cardRadius: radiusMatch ? Number(radiusMatch[1]) : 14,
    spacing: spacing.length ? spacing : [8, 16, 24, 40, 64],
    shadows: []
  }
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

export type PageInput = {
  pageName: string
  pageType: string
  requirements?: string
  tokens: TokenSet
  rules: DesignRule[]
}

type Resolved = { brand: string; ink: string; paper: string; bg: string; line: string; hero: number; body: number; radius: number; applied: string[] }

export function resolveDesign(tokens: TokenSet, rules: DesignRule[]): Resolved {
  const active = rules.filter((r) => !r.supersededBy)
  const color = active.filter((r) => r.kind === 'color').at(-1)
  const fs = active.filter((r) => r.kind === 'font-size').at(-1)
  const radius = active.filter((r) => r.kind === 'radius').at(-1)
  const applied: string[] = []
  if (color) applied.push(color.id)
  if (fs) applied.push(fs.id)
  if (radius) applied.push(radius.id)
  return {
    brand: color?.value ?? tokens.colors['--brand'],
    ink: tokens.colors['--ink'],
    paper: tokens.colors['--paper'],
    bg: tokens.colors['--bg'],
    line: tokens.colors['--line'],
    hero: Math.max(tokens.sizes['--fs-hero'] ?? 56, fs ? Number(fs.value) : 0),
    body: tokens.sizes['--fs-body'] ?? 16,
    radius: Math.max(tokens.cardRadius, radius ? Number(radius.value) : 0),
    applied
  }
}

const SECTIONS: Record<string, { title: string; body: string }[]> = {
  home: [
    { title: '不和人抢工具，和人换手', body: 'Agent 在真实浏览器与文档上工作；你随时接管，它继续做别的。' },
    { title: '设计先定，页面后生', body: '首页是规范样本。你改一次，Agent 抽成规则，后面每页都遵守。' },
    { title: '每个动作都可回放', body: '事件账本记录每一次读写与拒绝，证据包一键导出。' }
  ],
  features: [
    { title: '真实浏览器', body: 'Playwright 经 CDP 驱动内置视图，不是截图模拟。' },
    { title: '设计约束', body: '六份 design 文件 + 偏好证据，生成前必读。' },
    { title: '本地优先', body: '文档、画布、账本都在会话工作区，可离线导出。' }
  ],
  demo: [
    { title: '1 · 说目标', body: '输入一句目标，Agent 自己决定第一步。' },
    { title: '2 · 改第一页', body: '在画布上点选元素改字号与颜色。' },
    { title: '3 · 自动成站', body: '规则沉淀后，其余页面按规范一次生成。' }
  ],
  pricing: [
    { title: '个人版', body: '免费 · 单会话 · 本地账本' },
    { title: '团队版', body: '¥49 / 人 / 月 · 共享模板 · 审批档' },
    { title: '企业版', body: '私有部署 · 审计导出 · 定制沙箱' }
  ],
  about: [
    { title: '为什么做 Relay', body: '让人的判断和 Agent 的执行各就各位。' },
    { title: '我们相信', body: '可回放的过程，比漂亮的结论更可信。' }
  ],
  contact: [
    { title: '聊聊你的工作流', body: '把最重复的一步发给我们，我们帮你把它交给 Agent。' },
    { title: '邮箱', body: 'hello@relay.local' }
  ]
}

/** 确定性页面生成：同一套 tokens + evidence 产出稳定 HTML（便于一致性检查） */
export function buildPageHtml(input: PageInput): { html: string; applied: string[] } {
  const d = resolveDesign(input.tokens, input.rules)
  const type = SECTIONS[input.pageType] ? input.pageType : 'home'
  const sections = SECTIONS[type]
  const nav = ['功能', '演示', '定价', '关于', '联系']
  const cards = sections
    .map(
      (s) => `      <article class="card">
        <h3>${esc(s.title)}</h3>
        <p>${esc(s.body)}</p>
      </article>`
    )
    .join('\n')
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(input.pageName)} · Relay</title>
<style>
  :root { --brand: ${d.brand}; --ink: ${d.ink}; --paper: ${d.paper}; --bg: ${d.bg}; --line: ${d.line}; --radius: ${d.radius}px; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: ${d.body}px/1.7 "Segoe UI", "PingFang SC", sans-serif; }
  header { position: sticky; top: 0; display: flex; align-items: center; gap: 24px; height: 64px; padding: 0 40px; background: color-mix(in srgb, var(--paper) 88%, transparent); border-bottom: 1px solid var(--line); }
  header b { font-size: 18px; }
  nav { margin-left: auto; display: flex; gap: 20px; }
  nav a { color: var(--ink); text-decoration: none; font-size: 14px; }
  nav a:hover { color: var(--brand); }
  main { max-width: 1080px; margin: 0 auto; padding: 64px 40px 80px; }
  h1 { font-size: ${d.hero}px; line-height: 1.12; margin: 0 0 20px; letter-spacing: -0.02em; }
  h2 { font-size: 28px; margin: 0 0 12px; }
  h3 { font-size: 20px; margin: 0 0 8px; }
  p { color: #4b5851; margin: 0; }
  .lead { font-size: 20px; max-width: 620px; margin-bottom: 32px; }
  .btn { display: inline-block; padding: 12px 20px; border-radius: 10px; background: var(--brand); color: #04170e; font-weight: 600; text-decoration: none; }
  .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 20px; margin-top: 48px; }
  .card { background: #ffffff; border: 1px solid var(--line); border-radius: var(--radius); padding: 24px; }
  footer { padding: 28px 40px; border-top: 1px solid var(--line); color: #6a756f; font-size: 13px; }
</style>
</head>
<body>
<header><b>Relay</b><nav>${nav.map((n) => `<a href="#">${n}</a>`).join('')}</nav></header>
<main>
  <h1>${esc(input.pageName)}</h1>
  <p class="lead">${esc(input.requirements || '按设计规范生成的页面：先有规则，再有一致的页面。')}</p>
  <a class="btn" href="#">开始使用</a>
  <section class="grid">
${cards}
  </section>
</main>
<footer>Relay · 由设计规范与偏好证据生成</footer>
</body>
</html>`
  return { html, applied: d.applied }
}

/** 一致性扫描：主色、标题字号下限、卡片圆角下限、被替代颜色 */
export function scanPage(html: string, tokens: TokenSet, rules: DesignRule[]): string[] {
  const d = resolveDesign(tokens, rules)
  const issues: string[] = []
  const lower = html.toLowerCase()
  if (!lower.includes(d.brand)) issues.push(`未使用主色 ${d.brand}`)
  const forbidden = rules.filter((r) => r.kind === 'color' && r.supersededBy)
  for (const f of forbidden) {
    if (lower.includes(f.value)) issues.push(`仍在用已被替代的颜色 ${f.value}`)
  }
  const hero = /h1[^{}]*\{[^}]*font-size\s*:\s*(\d{1,3})px/i.exec(html)
  if (hero && Number(hero[1]) < d.hero) issues.push(`主标题字号 ${hero[1]}px 低于规则 ${d.hero}px`)
  const card = /\.card[^{}]*\{[^}]*border-radius\s*:\s*(\d{1,3})px/i.exec(html)
  if (card && Number(card[1]) < d.radius) issues.push(`卡片圆角 ${card[1]}px 低于规则 ${d.radius}px`)
  const allowed = new Set([...Object.values(tokens.colors), d.brand, '#ffffff', '#fff', '#000000', '#04170e', '#4b5851', '#6a756f'])
  const used = new Set((html.match(COLOR_RE) ?? []).map((c) => c.toLowerCase()))
  for (const c of used) {
    if (allowed.has(c)) continue
    if (/^#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3$/.test(c)) continue
    issues.push(`出现未登记颜色 ${c}`)
  }
  return issues
}
