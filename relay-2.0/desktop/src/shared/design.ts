/** 设计层共享类型：六份 design 文件、规则、模板、技能与插件 */

export const DESIGN_FILES = [
  { name: 'design.md', label: '总纲', key: 'design' },
  { name: 'design-tokens.md', label: '令牌', key: 'tokens' },
  { name: 'design-components.md', label: '组件', key: 'components' },
  { name: 'design-pages.md', label: '页面', key: 'pages' },
  { name: 'design-interactions.md', label: '交互', key: 'interactions' },
  { name: 'design-evidence.md', label: '偏好证据', key: 'evidence' }
] as const

export type DesignDocKey = (typeof DESIGN_FILES)[number]['key']

export type DesignFileView = {
  key: DesignDocKey
  name: string
  label: string
  exists: boolean
  chars: number
  assumed: boolean
  updatedAt: number
}

export type DesignSummary = {
  project: string
  keyword: string
  files: DesignFileView[]
  rules: number
  superseded: number
  bound: number
  pages: number
  consistency: { total: number; issues: number; at: number } | null
  consistencyIssues: { nodeId: string; label: string; issues: string[] }[]
}

export type DesignRule = {
  id: string
  rule: string
  kind: 'color' | 'font-size' | 'radius' | 'spacing' | 'other'
  value: string
  scope: 'global' | 'page'
  confidence: number
  source: { page: string; action: string; at: number }
  supersededBy?: string
}

export type TemplateKind = 'docx' | 'pptx' | 'xlsx' | 'html'

/** 八-1：设计语言包（design-tokens.md 的机器可读视图，4 项） */
export type DesignLanguage = {
  style: string
  font: { levels: string[]; sizes: number[]; family: string }
  primary: string
  secondary: string
  highlight: string
}

export const DESIGN_LANGUAGE_PRESETS: { id: string; name: string; lang: DesignLanguage }[] = [
  {
    id: 'relay',
    name: 'Relay 默认',
    lang: {
      style: '克制现代',
      font: { levels: ['A', 'a', 'a'], sizes: [20, 15, 11], family: 'Inter' },
      primary: '#0B7A4E',
      secondary: '#2F6F5E',
      highlight: '#B8860B'
    }
  },
  {
    id: 'academic',
    name: '学术简报',
    lang: {
      style: '严谨',
      font: { levels: ['A', 'a', 'a'], sizes: [20, 15, 11], family: 'Georgia + Inter' },
      primary: '#1D3F6E',
      secondary: '#5F6B7A',
      highlight: '#B45309'
    }
  },
  {
    id: 'tech',
    name: '科技发布',
    lang: {
      style: '几何高对比',
      font: { levels: ['A', 'a', 'a'], sizes: [20, 15, 11], family: 'Inter' },
      primary: '#6D28D9',
      secondary: '#0E7490',
      highlight: '#F59E0B'
    }
  },
  {
    id: 'editorial',
    name: '杂志编辑',
    lang: {
      style: 'Editorial',
      font: { levels: ['A', 'a', 'a'], sizes: [20, 15, 11], family: 'Georgia' },
      primary: '#A32D2D',
      secondary: '#7C6F5A',
      highlight: '#D97706'
    }
  }
]

/** 校验设计语言包（MCP 与 UI 共用同一套约束） */
export function validateDesignLanguage(input: unknown): { ok: true; lang: DesignLanguage } | { ok: false; reason: string } {
  if (!input || typeof input !== 'object') return { ok: false, reason: '设计语言包必须是对象' }
  const raw = input as Record<string, unknown>
  const style = typeof raw.style === 'string' ? raw.style.trim() : ''
  if (!style || style.length > 24) return { ok: false, reason: 'style 必须是 1–24 字的词' }
  const font = raw.font as Record<string, unknown> | undefined
  const levels = Array.isArray(font?.levels) ? font!.levels.map((x) => String(x)).slice(0, 3) : []
  const sizes = Array.isArray(font?.sizes) ? font!.sizes.map((x) => Number(x)).slice(0, 3) : []
  const family = typeof font?.family === 'string' ? font!.family.trim().slice(0, 40) : ''
  if (levels.length !== 3 || sizes.length !== 3 || !family) return { ok: false, reason: 'font 需要 levels/sizes 各 3 项和 family' }
  if (levels.some((c) => c.length === 0 || c.length > 2)) return { ok: false, reason: 'levels 是三个独立字符（如 A / a / a）' }
  if (sizes.some((n) => !Number.isFinite(n) || n < 8 || n > 72)) return { ok: false, reason: '字号需在 8–72 之间' }
  if (![sizes[0], sizes[1], sizes[2]].every((n, i, arr) => i === 0 || n <= arr[i - 1])) {
    return { ok: false, reason: '字号必须递减：20/15/11 这种顺序' }
  }
  const hex = (v: unknown): string | null => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toUpperCase() : null)
  const primary = hex(raw.primary)
  const secondary = hex(raw.secondary)
  const highlight = hex(raw.highlight)
  if (!primary || !secondary || !highlight) return { ok: false, reason: '三个颜色必须是 #RRGGBB' }
  return { ok: true, lang: { style, font: { levels, sizes, family }, primary, secondary, highlight } }
}

/** 把设计语言写成 design-tokens.md 的用户视图（不覆盖其余令牌段落） */
export function renderDesignLanguageMarkdown(lang: DesignLanguage): string {
  return [
    '# 设计令牌',
    '',
    '## 设计语言',
    '',
    `- 风格：${lang.style}`,
    `- 字体：${lang.font.levels.map((c, i) => `${c} ${lang.font.sizes[i]}px`).join(' · ')}（${lang.font.family}）`,
    `- 主题色：${lang.primary}`,
    `- 次级色：${lang.secondary}`,
    `- 高亮：${lang.highlight}`,
    '',
    '## 颜色',
    `| --brand | ${lang.primary} | 主色 / 主按钮 |`,
    `| --brand-secondary | ${lang.secondary} | 次级信息 |`,
    `| --brand-highlight | ${lang.highlight} | 高亮 / 强调 |`,
    '',
    '> 本段由设计语言包生成；改色后需要重新生成绑定产物。'
  ].join('\n')
}

export type TemplateView = {
  id: string
  kind: TemplateKind
  name: string
  scenario: string
  tags: string[]
  author: string
  license: string
  source: 'builtin' | 'community'
  version: string
  /** 首屏缩略图（可直接 iframe srcDoc 预览） */
  preview: string
  /** 结构说明 + 变量槽位 */
  structure: string
  slots: string[]
  fileExt: string
}

export type SkillStepView = { tool: string; note: string }

export type SkillView = {
  id: string
  name: string
  description: string
  author: string
  version: string
  license: string
  source: 'builtin' | 'community'
  enabled: boolean
  steps: SkillStepView[]
  tools: string[]
  soft: boolean
  ui: { label: string; icon: string }
  lastRun?: { at: number; ok: boolean; durationMs: number; calls: number }
}

export type PluginView = {
  id: string
  name: string
  version: string
  description: string
  author: string
  license: string
  relayVersion: string
  source: 'builtin' | 'community'
  enabled: boolean
  trusted: boolean
  tools: number
  skills: number
  resources: number
  rejected?: string
}

export type CacheView = {
  staticHash: string
  staticChars: number
  staticTokens: number
  rounds: number
  hitRate: number
  measured: boolean
  provider: string
  lastAt: number
  note: string
}

export const TEMPLATE_KIND_LABEL: Record<TemplateKind, string> = {
  docx: 'Word',
  pptx: 'PPT',
  xlsx: 'Excel',
  html: '网页'
}
