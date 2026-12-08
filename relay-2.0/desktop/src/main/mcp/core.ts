/**
 * 八-0B：设计-only MCP 能力层。
 * 只接受结构化设计输入（风格词 / 令牌 / 坐标 / 模板 id / HTML 产物），
 * 不暴露文件、命令、浏览器、证据包、会话检索等执行能力。
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import type { CanvasSnapshot } from '../../shared/protocol'
import { buildPageHtml, parseTokens, scanPage, type TokenSet } from '../design/rules'
import type { DesignRule } from '../../shared/design'
import {
  DESIGN_FILES,
  DESIGN_LANGUAGE_PRESETS,
  renderDesignLanguageMarkdown,
  validateDesignLanguage,
  type DesignLanguage
} from '../../shared/design'
import type { CanvasEdgeView, CanvasNodeView } from '../../shared/protocol'
import { SEED_DESIGN } from '../design/seed'
import { autoLayout } from '../design/layout'
import { BUILTIN } from '../design/builtin'

export type CaptureTarget =
  | { kind: 'artifact'; artifactId: string }
  | { kind: 'canvasCard'; cardId: string }

export type CaptureRequest =
  | { kind: 'artifact'; file: string; artifactId: string }
  | { kind: 'canvasCard'; cardId: string }

export type CaptureResult = {
  png: Buffer
  width: number
  height: number
  source: 'artifact' | 'canvasCard'
  artifactId?: string
}

/**
 * MCP 上下文。capture / canvas 只在 HTTP server 注入：
 * stdio 是无 GUI 进程，拿不到 BrowserWindow，因此不提供截图能力。
 */
export type McpCtx = {
  designDir: string
  capture?: (req: CaptureRequest, viewport: { width: number; height: number }) => Promise<CaptureResult | { error: string }>
  canvas?: () => CanvasSnapshot
}

const LANGUAGE_FILE = 'design-language.json'

const readText = (file: string): string => {
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}

const readLanguage = (ctx: McpCtx): DesignLanguage => {
  try {
    const raw = JSON.parse(readText(join(ctx.designDir, LANGUAGE_FILE)) || '{}') as unknown
    const v = validateDesignLanguage(raw)
    if (v.ok) return v.lang
  } catch {
    // 忽略坏文件，回落到默认预设
  }
  return DESIGN_LANGUAGE_PRESETS[0].lang
}

const write = (ctx: McpCtx, name: string, content: string): void => {
  mkdirSync(ctx.designDir, { recursive: true })
  writeFileSync(join(ctx.designDir, name), content, 'utf8')
}

export const MCP_TOOLS = [
  {
    name: 'relay.design.init',
    description: '用一句话定位初始化设计包：生成 design 六件套骨架 + 设计语言包（4 字段）。只写 design/ 目录。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { position: { type: 'string', minLength: 1, maxLength: 200 } },
      required: ['position']
    }
  },
  {
    name: 'relay.design.setTokens',
    description: '更新设计语言包（style / font / 三个颜色），写回 design-language.json 与 design-tokens.md。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        language: {
          type: 'object',
          additionalProperties: false,
          required: ['style', 'font', 'primary', 'secondary', 'highlight'],
          properties: {
            style: { type: 'string', minLength: 1, maxLength: 24 },
            font: {
              type: 'object',
              additionalProperties: false,
              required: ['levels', 'sizes', 'family'],
              properties: {
                levels: { type: 'array', minItems: 3, maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 2 } },
                sizes: { type: 'array', minItems: 3, maxItems: 3, items: { type: 'number', minimum: 8, maximum: 72 } },
                family: { type: 'string', minLength: 1, maxLength: 40 }
              }
            },
            primary: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
            secondary: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
            highlight: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' }
          }
        }
      },
      required: ['language']
    }
  },
  {
    name: 'relay.template.list',
    description: '列出模板索引（docx / pptx / xlsx / html）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { kind: { type: 'string', enum: ['docx', 'pptx', 'xlsx', 'html'] } }
    }
  },
  {
    name: 'relay.template.preview',
    description: '预览一个模板的结构、槽位与首屏 HTML。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', minLength: 1, maxLength: 120 } },
      required: ['id']
    }
  },
  {
    name: 'relay.canvas.planLayout',
    description: '根据节点与边计算确定性布局方案（absolute 坐标 + 分区）；只返回方案，不落库。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        nodes: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'x', 'y'],
            properties: {
              id: { type: 'string', minLength: 1, maxLength: 120 },
              kind: { type: 'string', enum: ['doc', 'file', 'mind', 'html', 'source', 'conclusion', 'design', 'template'] },
              label: { type: 'string', maxLength: 120 },
              x: { type: 'number' },
              y: { type: 'number' },
              w: { type: 'number' },
              h: { type: 'number' }
            }
          }
        },
        edges: {
          type: 'array',
          maxItems: 400,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['from', 'to'],
            properties: {
              from: { type: 'string', minLength: 1, maxLength: 120 },
              to: { type: 'string', minLength: 1, maxLength: 120 },
              kind: { type: 'string', enum: ['arrow', 'line', 'design-binding'] }
            }
          }
        },
        strategy: { type: 'string', enum: ['semantic', 'grid', 'radial', 'layered'] }
      },
      required: ['nodes']
    }
  },
  {
    name: 'relay.design.checkConsistency',
    description: '检查 HTML 产物是否遵守设计语言包：未登记颜色、字号偏小、缺少主色。只报告，不改文件。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        language: {
          type: 'object',
          additionalProperties: false,
          properties: {
            style: { type: 'string', maxLength: 24 },
            font: {
              type: 'object',
              additionalProperties: false,
              properties: {
                levels: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: 2 } },
                sizes: { type: 'array', maxItems: 3, items: { type: 'number' } },
                family: { type: 'string', maxLength: 40 }
              }
            },
            primary: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
            secondary: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
            highlight: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' }
          }
        },
        artifacts: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'html'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 120 },
              html: { type: 'string', minLength: 1, maxLength: 200000 }
            }
          }
        },
        artifactId: { type: 'string', minLength: 1, maxLength: 80 }
      }
    }
  },
  {
    name: 'relay.design.render',
    description: '用设计语言包确定性渲染一个页面 HTML，写到 design/preview-<id>.html；只写 design/ 目录，不接受 URL/任意 HTML/路径。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pageName: { type: 'string', minLength: 1, maxLength: 120 },
        pageType: { type: 'string', enum: ['home', 'pricing', 'feature', 'docs'] },
        tokens: {
          type: 'object',
          additionalProperties: false,
          properties: {
            style: { type: 'string', maxLength: 24 },
            font: {
              type: 'object',
              additionalProperties: false,
              properties: {
                levels: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: 2 } },
                sizes: { type: 'array', maxItems: 3, items: { type: 'number' } },
                family: { type: 'string', maxLength: 40 }
              }
            },
            primary: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
            secondary: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
            highlight: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' }
          }
        },
        evidenceRules: {
          type: 'array',
          maxItems: 40,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', maxLength: 60 },
              kind: { type: 'string', enum: ['color', 'font-size', 'radius', 'spacing', 'other'] },
              value: { type: 'string', maxLength: 40 }
            }
          }
        }
      },
      required: ['pageName']
    }
  },
  {
    name: 'relay.design.capture',
    description: '把设计产物或设计卡所在画布页截成 PNG（仅 HTTP MCP 可用）。只接受白名单目标，不接受 URL/任意路径。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: {
          type: 'object',
          additionalProperties: false,
          required: ['kind'],
          properties: {
            kind: { type: 'string', enum: ['artifact', 'canvasCard'] },
            artifactId: { type: 'string', minLength: 1, maxLength: 80 },
            cardId: { type: 'string', minLength: 1, maxLength: 120 }
          }
        },
        viewport: {
          type: 'object',
          additionalProperties: false,
          properties: {
            width: { type: 'number', minimum: 800, maximum: 1920 },
            height: { type: 'number', minimum: 600, maximum: 1200 }
          }
        },
        cleanup: { type: 'boolean' }
      },
      required: ['target']
    }
  },
  {
    name: 'relay.canvas.read',
    description: '只读当前画布坐标快照（id/kind/label/x/y/w/h + edges），用于定位设计卡；不改画布。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { cardKind: { type: 'string', enum: ['design'] } }
    }
  },
  {
    name: 'relay.design.exportPlan',
    description: '导出 .relaydesign 设计包（六件套 + 设计语言 + 版本号），JSON 文本返回，不写任意路径。',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} }
  }
] as const

const ALLOWED_NEUTRAL = new Set(['#FFFFFF', '#000000', '#F7FAF7', '#F1F4F1', '#17221D', '#4B5851', '#D9E2DC', '#FFFFFF'])

function checkArtifact(lang: DesignLanguage, name: string, html: string): { artifact: string; rule: string; detail: string }[] {
  const out: { artifact: string; rule: string; detail: string }[] = []
  const colors = [...html.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((m) => m[0].toUpperCase())
  const known = new Set([lang.primary.toUpperCase(), lang.secondary.toUpperCase(), lang.highlight.toUpperCase(), ...ALLOWED_NEUTRAL])
  const unknown = [...new Set(colors.filter((c) => !known.has(c)))].slice(0, 6)
  if (unknown.length) {
    out.push({ artifact: name, rule: 'color-registered', detail: `未登记颜色：${unknown.join(' / ')}` })
  }
  if (!html.toUpperCase().includes(lang.primary.toUpperCase())) {
    out.push({ artifact: name, rule: 'primary-used', detail: `产物里没有出现主题色 ${lang.primary}` })
  }
  const tooSmall = [...html.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)]
    .map((m) => Number(m[1]))
    .filter((n) => n > 0 && n < 11)
  if (tooSmall.length) {
    out.push({ artifact: name, rule: 'min-font', detail: `存在 ${tooSmall.length} 处小于 11px 的字号：${[...new Set(tooSmall)].join(', ')}px` })
  }
  return out
}

export type McpCallResult = {
  ok: boolean
  payload: unknown
  code?: string
  /** 截图工具：PNG base64，由传输层转成 MCP image content */
  image?: { data: string; mimeType: string }
}

const clampNum = (n: number, min: number, max: number): number => Math.max(min, Math.min(max, Math.round(n)))

/** pageName → 安全 id（只允许 [a-z0-9-]），防路径穿越 */
const safeArtifactId = (name: string): string => {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug || `p-${createHash('sha1').update(name).digest('hex').slice(0, 8)}`
}

/** 设计语言 → TokenSet + 证据规则（确定性渲染/质检共用） */
function renderContext(ctx: McpCtx, language?: unknown): { lang: DesignLanguage; tokens: TokenSet; rules: DesignRule[] } {
  const direct = language ? validateDesignLanguage(language) : null
  const lang = direct && direct.ok ? direct.lang : readLanguage(ctx)
  const tokens = parseTokens(readText(join(ctx.designDir, 'design-tokens.md')))
  // scanPage 用小写 HTML 比较，主色必须统一小写，避免大小写误报
  tokens.colors['--brand'] = lang.primary.toLowerCase()
  const rules: DesignRule[] = [
    { id: 'mcp-brand', rule: '主色', kind: 'color', value: lang.primary.toLowerCase(), scope: 'global', confidence: 1, source: { page: 'mcp', action: 'render', at: 0 } }
  ]
  return { lang, tokens, rules }
}

/** artifactId → designDir 内的预览文件；非法/越界返回 null */
function previewFile(ctx: McpCtx, artifactId: string): string | null {
  const m = /^preview-([a-z0-9-]+)$/.exec(artifactId.trim())
  if (!m) return null
  const root = resolve(ctx.designDir)
  const file = resolve(join(root, `${artifactId}.html`))
  if (file === root || !file.startsWith(root + sep)) return null
  return file
}

/** 设计-only 工具实现；所有写操作都限制在 ctx.designDir 内 */
export async function callDesignTool(name: string, args: Record<string, unknown>, ctx: McpCtx): Promise<McpCallResult> {
  switch (name) {
    case 'relay.design.init': {
      const position = String(args.position ?? '').trim().slice(0, 200)
      mkdirSync(ctx.designDir, { recursive: true })
      const created: string[] = []
      for (const [file, content] of Object.entries(SEED_DESIGN)) {
        const target = join(ctx.designDir, file)
        if (existsSync(target)) continue
        let body = content
        if (file === 'design.md' && position) {
          body = body.replace(/- 产品一句话：.*/g, `- 产品一句话：${position}`)
        }
        writeFileSync(target, body, 'utf8')
        created.push(file)
      }
      const language = readLanguage(ctx)
      if (!existsSync(join(ctx.designDir, LANGUAGE_FILE))) write(ctx, LANGUAGE_FILE, JSON.stringify(language, null, 2))
      return {
        ok: true,
        payload: {
          format: 'relay.design',
          version: 1,
          position: position || readText(join(ctx.designDir, 'design.md')).match(/- 产品一句话：(.+)/)?.[1] || '',
          created,
          files: DESIGN_FILES.map((f) => ({ name: f.name, label: f.label, chars: readText(join(ctx.designDir, f.name)).length })),
          language
        }
      }
    }
    case 'relay.design.setTokens': {
      const v = validateDesignLanguage(args.language)
      if (!v.ok) return { ok: false, code: 'INVALID_INPUT', payload: { reason: v.reason } }
      write(ctx, LANGUAGE_FILE, JSON.stringify(v.lang, null, 2))
      write(ctx, 'design-tokens.md', renderDesignLanguageMarkdown(v.lang))
      return { ok: true, payload: { language: v.lang, files: [LANGUAGE_FILE, 'design-tokens.md'] } }
    }
    case 'relay.template.list': {
      const kind = typeof args.kind === 'string' ? args.kind : ''
      const list = BUILTIN.filter((t) => !kind || t.kind === kind).map((t) => ({
        id: t.id,
        kind: t.kind,
        name: t.name,
        scenario: t.scenario,
        slots: t.slots,
        fileExt: t.fileExt,
        source: 'builtin'
      }))
      return { ok: true, payload: { count: list.length, templates: list } }
    }
    case 'relay.template.preview': {
      const t = BUILTIN.find((x) => x.id === String(args.id ?? ''))
      if (!t) return { ok: false, code: 'NOT_FOUND', payload: { reason: `模板 ${String(args.id)} 不存在` } }
      return {
        ok: true,
        payload: { id: t.id, name: t.name, kind: t.kind, scenario: t.scenario, slots: t.slots, structure: t.structure, preview: t.preview.slice(0, 2000) }
      }
    }
    case 'relay.canvas.planLayout': {
      const rawNodes = Array.isArray(args.nodes) ? (args.nodes as Record<string, unknown>[]) : []
      const nodes: CanvasNodeView[] = rawNodes.map((n, i) => ({
        id: String(n.id ?? `n${i}`).slice(0, 120),
        kind: (['doc', 'file', 'mind', 'html', 'source', 'conclusion', 'design', 'template'].includes(String(n.kind))
          ? String(n.kind)
          : 'source') as CanvasNodeView['kind'],
        label: String(n.label ?? n.id ?? `node-${i}`).slice(0, 120),
        x: Number(n.x) || 0,
        y: Number(n.y) || 0,
        w: Number(n.w) || 300,
        h: Number(n.h) || 200
      }))
      const rawEdges = Array.isArray(args.edges) ? (args.edges as Record<string, unknown>[]) : []
      const edges: CanvasEdgeView[] = rawEdges.map((e, i) => ({
        id: `e${i}`,
        from: String(e.from ?? ''),
        to: String(e.to ?? ''),
        kind: (['arrow', 'line', 'design-binding'].includes(String(e.kind)) ? String(e.kind) : 'arrow') as CanvasEdgeView['kind']
      }))
      const strategy = (['semantic', 'grid', 'radial', 'layered'].includes(String(args.strategy)) ? String(args.strategy) : 'semantic') as
        | 'semantic'
        | 'grid'
        | 'radial'
        | 'layered'
      const plan = autoLayout(nodes, edges, strategy)
      return { ok: true, payload: { strategy, moves: plan.moves, partitions: plan.partitions, edgesPreserved: plan.edgesPreserved } }
    }
    case 'relay.design.checkConsistency': {
      const { lang, tokens, rules } = renderContext(ctx, args.language)
      const artifactId = typeof args.artifactId === 'string' ? args.artifactId.trim() : ''
      if (artifactId) {
        // 十三-3：检查「自己渲染的产物」，用更强的 scanPage（替代色/字号/圆角）
        const file = previewFile(ctx, artifactId)
        if (!file) return { ok: false, code: 'POLICY_DENIED', payload: { reason: 'artifactId 非法' } }
        if (!existsSync(file)) return { ok: false, code: 'PREVIEW_NOT_FOUND', payload: { reason: `预览不存在：${artifactId}` } }
        const issues = scanPage(readFileSync(file, 'utf8'), tokens, rules)
        return { ok: true, payload: { source: 'generated', artifactId, language: lang, issues, passed: issues.length === 0 } }
      }
      const artifacts = Array.isArray(args.artifacts) ? (args.artifacts as Record<string, unknown>[]) : []
      if (!artifacts.length) return { ok: false, code: 'INVALID_INPUT', payload: { reason: '需要 artifacts 或 artifactId' } }
      const violations = artifacts.flatMap((a) => checkArtifact(lang, String(a.name ?? 'artifact'), String(a.html ?? '')))
      return { ok: true, payload: { source: 'external', language: lang, artifacts: artifacts.length, violations, passed: violations.length === 0 } }
    }
    case 'relay.design.render': {
      const pageName = String(args.pageName ?? '').trim().slice(0, 120)
      if (!pageName) return { ok: false, code: 'INVALID_INPUT', payload: { reason: 'pageName 不能为空' } }
      const pageType = ['home', 'pricing', 'feature', 'docs'].includes(String(args.pageType)) ? String(args.pageType) : 'home'
      const { lang, tokens, rules } = renderContext(ctx, args.tokens)
      const evidence = Array.isArray(args.evidenceRules) ? (args.evidenceRules as Record<string, unknown>[]) : []
      for (const r of evidence) {
        if (typeof r.id !== 'string' || typeof r.value !== 'string') continue
        const kind = (['color', 'font-size', 'radius', 'spacing', 'other'].includes(String(r.kind)) ? String(r.kind) : 'other') as DesignRule['kind']
        rules.push({ id: String(r.id).slice(0, 60), rule: String(r.id), kind, value: String(r.value).slice(0, 40), scope: 'global', confidence: 1, source: { page: 'mcp', action: 'render', at: 0 } })
      }
      const built = buildPageHtml({ pageName, pageType, tokens, rules })
      const id = safeArtifactId(pageName)
      const artifactId = `preview-${id}`
      const previewPath = `${artifactId}.html`
      write(ctx, previewPath, built.html)
      return {
        ok: true,
        payload: {
          artifactId,
          htmlChars: built.html.length,
          applied: built.applied,
          previewPath,
          themeColor: lang.primary,
          heroFontPx: tokens.sizes['--fs-hero'] ?? 56
        }
      }
    }
    case 'relay.design.capture': {
      if (!ctx.capture) return { ok: false, code: 'CAPTURE_UNAVAILABLE', payload: { reason: 'stdio 模式无截图能力，请用 HTTP 连接' } }
      const target = (args.target ?? {}) as Record<string, unknown>
      const kind = String(target.kind ?? '')
      const vpRaw = (args.viewport ?? {}) as Record<string, unknown>
      const viewport = {
        width: clampNum(Number(vpRaw.width) || 1280, 800, 1920),
        height: clampNum(Number(vpRaw.height) || 800, 600, 1200)
      }
      const cleanup = args.cleanup !== false
      let req: CaptureRequest
      if (kind === 'artifact') {
        const artifactId = String(target.artifactId ?? '').trim()
        const file = previewFile(ctx, artifactId)
        if (!file) return { ok: false, code: 'POLICY_DENIED', payload: { reason: 'artifactId 非法' } }
        if (!existsSync(file)) return { ok: false, code: 'PREVIEW_NOT_FOUND', payload: { reason: `预览不存在：${artifactId}` } }
        req = { kind: 'artifact', file, artifactId }
      } else if (kind === 'canvasCard') {
        const cardId = String(target.cardId ?? '').trim()
        if (!cardId) return { ok: false, code: 'POLICY_DENIED', payload: { reason: 'cardId 缺失' } }
        req = { kind: 'canvasCard', cardId }
      } else {
        return { ok: false, code: 'POLICY_DENIED', payload: { reason: '不支持的 target' } }
      }
      const res = await ctx.capture(req, viewport)
      if ('error' in res) return { ok: false, code: res.error, payload: { reason: res.error } }
      if (res.png.length > 4_000_000) {
        return { ok: false, code: 'CAPTURE_TOO_LARGE', payload: { reason: '截图超过 4MB，已降级为文字说明（不截断图片）' } }
      }
      const label = (res.artifactId ?? (req.kind === 'canvasCard' ? req.cardId : 'card')).replace(/[^a-z0-9-]/gi, '-').slice(0, 60) || 'card'
      const capturesDir = join(ctx.designDir, 'captures')
      mkdirSync(capturesDir, { recursive: true })
      const file = join(capturesDir, `capture-${label}-${Date.now()}.png`)
      writeFileSync(file, res.png)
      const data = res.png.toString('base64')
      if (cleanup) {
        try {
          unlinkSync(file)
        } catch {
          /* 删除失败不影响响应 */
        }
      }
      return {
        ok: true,
        image: { data, mimeType: 'image/png' },
        payload: {
          artifactId: res.artifactId ?? '',
          width: res.width,
          height: res.height,
          bytes: res.png.length,
          source: res.source
        }
      }
    }
    case 'relay.canvas.read': {
      const snap = ctx.canvas?.()
      if (!snap) return { ok: false, code: 'CAPTURE_UNAVAILABLE', payload: { reason: '当前连接无画布上下文' } }
      const wanted = String(args.cardKind ?? '')
      const nodes = snap.nodes
        .filter((n) => !wanted || n.kind === wanted)
        .map((n) => ({ id: n.id, kind: n.kind, label: n.label, x: n.x, y: n.y, w: n.w, h: n.h }))
      const ids = new Set(nodes.map((n) => n.id))
      const edges = snap.edges.filter((e) => ids.has(e.from) && ids.has(e.to)).map((e) => ({ from: e.from, to: e.to, kind: e.kind }))
      return { ok: true, payload: { nodes, edges, partitions: snap.partitions ?? [] } }
    }
    case 'relay.design.exportPlan': {
      const files: Record<string, string> = {}
      for (const f of DESIGN_FILES) files[f.name] = readText(join(ctx.designDir, f.name)) || SEED_DESIGN[f.name] || ''
      return {
        ok: true,
        payload: {
          format: 'relay.design',
          version: 1,
          exportedAt: new Date().toISOString(),
          language: readLanguage(ctx),
          files
        }
      }
    }
    default:
      return { ok: false, code: 'METHOD_NOT_FOUND', payload: { reason: `未知工具：${name}` } }
  }
}

/** 防白嫖：显式拒绝执行类工具 */
export const MCP_BLOCKED = [
  'files.write',
  'files.read',
  'files.list',
  'bash.run',
  'canvas.addNode',
  'canvas.addEdge',
  'canvas.updateNode',
  'evidence.bundle',
  'session.recall',
  'session.search',
  'browser.navigate',
  'browser.click',
  'browser.type',
  'browser.extract',
  'doc.append',
  'doc.replace',
  'script.run'
]

export function blockedReason(name: string): string | null {
  if (MCP_BLOCKED.includes(name)) return 'POLICY_DENIED：这是设计-only server，不暴露文件 / 命令 / 浏览器 / 执行能力'
  if (name.startsWith('browser.') || name.startsWith('files.') || name.startsWith('bash.')) {
    return 'POLICY_DENIED：这是设计-only server，不暴露文件 / 命令 / 浏览器 / 执行能力'
  }
  return null
}

type Schema = {
  type?: string
  properties?: Record<string, Schema>
  required?: string[]
  additionalProperties?: boolean
  items?: Schema
  enum?: unknown[]
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  pattern?: string
}

/** 轻量 JSON Schema 校验：只覆盖本 server 用到的关键字 */
export function validateInput(schema: Schema, value: unknown, path = 'arguments'): string | null {
  const t = schema.type
  if (t === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return `${path} 必须是对象`
    const obj = value as Record<string, unknown>
    for (const key of schema.required ?? []) {
      if (!(key in obj)) return `${path}.${key} 缺失`
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!schema.properties || !(key in schema.properties)) return `${path}.${key} 不被允许（设计-only server 不接受任意字段）`
      }
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (!(key in obj)) continue
      const err = validateInput(sub, obj[key], `${path}.${key}`)
      if (err) return err
    }
    return null
  }
  if (t === 'array') {
    if (!Array.isArray(value)) return `${path} 必须是数组`
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} 至少 ${schema.minItems} 项`
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} 最多 ${schema.maxItems} 项`
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        const err = validateInput(schema.items, value[i], `${path}[${i}]`)
        if (err) return err
      }
    }
    return null
  }
  if (t === 'string') {
    if (typeof value !== 'string') return `${path} 必须是字符串`
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} 至少 ${schema.minLength} 字`
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} 最多 ${schema.maxLength} 字`
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${path} 不符合格式 ${schema.pattern}`
  }
  if (t === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return `${path} 必须是数字`
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} 不能小于 ${schema.minimum}`
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} 不能大于 ${schema.maximum}`
  }
  if (schema.enum && !schema.enum.includes(value)) return `${path} 必须是 ${schema.enum.map(String).join(' / ')} 之一`
  return null
}
