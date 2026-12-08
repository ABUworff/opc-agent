/**
 * Agent 协议：模型每轮只产出一个结构化决策，系统校验后执行并验证。
 * 这里没有"第几步做什么"，步骤由模型根据观测决定。
 */
import { z } from 'zod'

/** 思考强度六档：none 不发字段；med/high/xhigh/max 按厂商协议映射后发送 */
export type ReasoningEffort = 'none' | 'low' | 'med' | 'high' | 'xhigh' | 'max'
export const REASONING_EFFORTS: ReasoningEffort[] = ['none', 'low', 'med', 'high', 'xhigh', 'max']

export type LlmConfig = {
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  maxTokens: number
  timeoutMs: number
  /** 思考强度：只有能力表里的模型才会真正发字段 */
  reasoningEffort: ReasoningEffort
  /** 上下文窗口长度（token）：128K / 256K / 1M */
  contextLength: number
  /** 厂商开关：false 时禁止发起新的模型调用（端点与 Key 保留） */
  enabled: boolean
}

export type PublicConfig = {
  configured: boolean
  baseUrl: string
  model: string
  keyMasked: string
  temperature: number
  maxTokens: number
  reasoningEffort: ReasoningEffort
  contextLength: number
  enabled: boolean
}

export const CONTEXT_LENGTHS = [128_000, 256_000, 1_000_000] as const
export type ContextLength = (typeof CONTEXT_LENGTHS)[number]

export const DEFAULT_CONFIG: LlmConfig = {
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-v4-pro',
  temperature: 0.2,
  maxTokens: 1200,
  timeoutMs: 60000,
  reasoningEffort: 'none',
  contextLength: 128_000,
  enabled: true
}

export const TOOL_NAMES = [
  'look',
  'read',
  'write',
  'tools.search',
  'design.learnFromDiff',
  'design.generatePage',
  'design.checkConsistency',
  'browser.navigate',
  'browser.click',
  'browser.type',
  'browser.press',
  'browser.hover',
  'browser.select',
  'browser.scroll',
  'browser.back',
  'browser.wait',
  'browser.upload',
  'browser.waitStable',
  'doc.export',
  'doc.exportPDF',
  'template.list',
  'template.preview',
  'template.apply',
  'template.publish',
  'bash.run',
  'script.run',
  'code.search',
  'code.patch',
  'lint',
  'typecheck',
  'test',
  'git.status',
  'media.render',
  'media.animate',
  'audio.tts',
  'audio.synth',
  'media.compose',
  'media.edit',
  'gen.status',
  'session.list',
  'session.search',
  'session.recall',
  'memory.query',
  'memory.remember',
  'evidence.bundle',
  'demo.script',
  'skill.list',
  'skill.invoke',
  'skill.compileFromHistory',
  'skill.validate',
  'skill.testRun',
  'skill.publishToCommunity',
  'plugin.compileFromCanvas',
  'tools.describe',
  'context.read',
  'relay.status',
  'relay.context',
  'relay.office',
  'relay.cu',
  'ask_user',
  'finish'
] as const

export type ToolName = (typeof TOOL_NAMES)[number]

export const LEGACY_TOOL_NAMES = [
  'browser.snapshot',
  'browser.extract',
  'doc.read',
  'doc.append',
  'doc.replace',
  'doc.insert',
  'doc.continuePage',
  'xlsx.export',
  'pptx.export',
  'canvas.addNode',
  'canvas.read',
  'canvas.addEdge',
  'canvas.updateNode',
  'canvas.focus',
  'canvas.autoLayout',
  'files.read',
  'files.list',
  'files.write'
] as const

export type LegacyToolName = (typeof LEGACY_TOOL_NAMES)[number]

export type ExpectKind =
  | 'none'
  | 'url_contains'
  | 'selector_exists'
  | 'text_contains'
  | 'block_contains'

export type Expectation = { kind: ExpectKind; value?: string }

export const EXPECT_KINDS: ExpectKind[] = [
  'none',
  'url_contains',
  'selector_exists',
  'text_contains',
  'block_contains'
]

/** 内部工具：不占真实工具合规名额，只用于建立 feedback 通道 */
export const INTERNAL_TOOL_NAMES = ['feedback.subscribe'] as const
export type InternalToolName = (typeof INTERNAL_TOOL_NAMES)[number]

/** 模型决策允许使用公开工具、resolver 旧名和内部工具；旧名不计入公开目录。 */
export const DECISION_TOOL_NAMES = [...TOOL_NAMES, ...LEGACY_TOOL_NAMES, ...INTERNAL_TOOL_NAMES] as const
export type DecisionToolName = (typeof DECISION_TOOL_NAMES)[number]

export type AgentDecision = {
  thought: string
  tool: DecisionToolName
  args: Record<string, unknown>
  rationale: string
  expect?: Expectation
}

export const decisionSchema = z.object({
  thought: z.string().min(1).max(2000),
  tool: z.enum(DECISION_TOOL_NAMES),
  args: z.record(z.unknown()).default({}),
  rationale: z.string().min(1).max(240),
  expect: z
    .object({
      kind: z.enum(EXPECT_KINDS as [ExpectKind, ...ExpectKind[]]),
      value: z.string().max(600).optional()
    })
    .optional()
})

export type StepStatus = 'running' | 'ok' | 'rejected' | 'failed' | 'waiting'

export type AgentStepView = {
  index: number
  thought: string
  tool: DecisionToolName | 'observe' | 'thinking'
  rationale: string
  status: StepStatus
  result: string
  verify: string
  at: number
  durationMs: number
  opId?: string
  code?: string
}

export type ReasoningSupport = 'reasoning_effort' | 'thinking_budget' | null

/** 思考强度能力表：只有真正支持该参数的模型才发字段，避免向服务商瞎发 */
export function reasoningSupportOf(model: string): ReasoningSupport {
  const m = model.trim().toLowerCase()
  if (/^o[1-9](\b|-)|^gpt-5/.test(m)) return 'reasoning_effort'
  if (/deepseek-(reasoner|r1)/.test(m) || /^deepseek-r1/.test(m)) return 'reasoning_effort'
  if (/^qwq/.test(m) || /qwen.*thinking/.test(m)) return 'reasoning_effort'
  if (/^claude.*(opus|sonnet|haiku)/.test(m)) return 'thinking_budget'
  return null
}

/** Claude thinking.budget_tokens：与六档一一对应（none 不发） */
export const REASONING_BUDGET: Record<Exclude<ReasoningEffort, 'none'>, number> = {
  low: 1024,
  med: 4096,
  high: 8192,
  xhigh: 16384,
  max: 32768
}

/** 线上字段映射：none 不发送；med 在多数厂商叫 medium */
export const REASONING_WIRE: Record<ReasoningEffort, string | null> = {
  none: null,
  low: 'low',
  med: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max'
}

/** 哪些服务端接受自定义上下文窗口参数（UI 与请求体共用同一判定） */
export function contextLengthSupportOf(baseUrl: string): 'context_length' | 'context_management' | null {
  let host = ''
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return null
  }
  if (host.includes('deepseek')) return 'context_length'
  if (host.includes('anthropic') || host.includes('claude')) return 'context_management'
  return null
}

export type AgentStatus =
  | 'idle'
  | 'running'
  | 'suspended'
  | 'paused'
  /** 暂停/接管时的低耗状态：循环仍活着接收 feedback，但不调用模型、不执行工具 */
  | 'deferred'
  | 'waiting_user'
  | 'done'
  | 'failed'
  | 'cancelled'

export type AgentInfo = {
  status: AgentStatus
  config: PublicConfig
  goal: string
  usage: {
    steps: number
    calls: number
    promptTokens: number
    completionTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    /** 平均首字延迟（实测；没有流式数据时为 0） */
    avgTtftMs: number
    /** cacheRead / promptTokens，0–1 */
    cacheHitRate: number
    elapsedMs: number
  }
  error: string | null
  question: string | null
  summary: string | null
  observation: string
  /** 真实执行过的轮次，用于中间容器的 Agent 卡片与轮次列表 */
  steps: AgentStepView[]
  limits: { maxSteps: number }
  /** feedback 通道状态：缓冲条数 / 已注入条数 / 是否已订阅 / 是否处于低耗 deferred */
  feedback: { enabled: boolean; buffered: number; injected: number; subscribed: boolean; deferred: boolean }
}

export const LIMITS = {
  maxSteps: 40,
  maxConsecutiveNoProgress: 3,
  maxHistory: 8,
  observationChars: 2600,
  extractChars: 6000,
  /** 单轮注入总上限（push 模式） */
  pushChars: 3200,
  /** 【最近步骤】条数 */
  pushRecentSteps: 4,
  /** workingSet 保留原文的步数，更早的折叠成【已完成】一行 */
  pushKeepSteps: 12,
  /** context/archive/<taskId>.jsonl 保留行数 */
  archiveKeep: 500
} as const

/**
 * 第一层：常驻索引的 4 个入口。
 * 其余专有工具全部 tier='second'，只能被 tools.search 检索发现。
 */
export const FIRST_TIER: ToolName[] = ['look', 'read', 'write', 'tools.search']

const FIRST_TIER_SET = new Set<string>(FIRST_TIER)

export function toolTier(name: string): 'first' | 'second' {
  return FIRST_TIER_SET.has(name) ? 'first' : 'second'
}

/* ---------- B8：五部分分组 / 权限档 / 状态词（都由工具名查表，不由模型自称） ---------- */

export type ToolGroup = '画布' | '浏览器' | '办公' | 'coding' | '媒体' | '系统底座'

export function toolGroupOf(name: string): ToolGroup {
  if (name.startsWith('canvas.') || name.startsWith('design.')) return '画布'
  if (name.startsWith('browser.')) return '浏览器'
  if (name.startsWith('doc.') || name.startsWith('template.') || name.startsWith('xlsx.') || name.startsWith('pptx.')) return '办公'
  if (
    name.startsWith('files.') ||
    name.startsWith('code.') ||
    ['bash.run', 'script.run', 'lint', 'typecheck', 'test', 'git.status'].includes(name)
  )
    return 'coding'
  if (name.startsWith('media.') || name.startsWith('audio.') || name === 'gen.status') return '媒体'
  return '系统底座'
}

export type ToolPermission = '读' | '写' | '危险'

export function toolPermissionOf(name: string): ToolPermission {
  if (['finish', 'ask_user', 'tools.search', 'tools.describe', 'gen.status', 'relay.status'].includes(name)) return '读'
  if (/delete|remove|publish|purge/i.test(name)) return '危险'
  if (
    ['bash.run', 'script.run'].includes(name) ||
    /\.(write|replace|insert|append|setCell|setRange|patch|export)$/i.test(name) ||
    ['look', 'read', 'code.search', 'lint', 'typecheck', 'test', 'git.status'].includes(name)
  ) {
    return ['look', 'read', 'code.search', 'lint', 'typecheck', 'test', 'git.status'].includes(name) ? '读' : '写'
  }
  if (name.startsWith('media.') || name.startsWith('audio.')) return '写'
  if (
    name.startsWith('browser.') &&
    ['browser.snapshot', 'browser.extract', 'browser.wait', 'browser.waitStable'].includes(name)
  )
    return '读'
  return '写'
}

/** 状态卡状态词：由当前正在执行的工具名查表，不由模型自称 */
export function statusWordOf(name?: string): string {
  if (!name) return '思考'
  if (['canvas.addNode', 'template.apply'].includes(name)) return '创建画布'
  if (name === 'write') return '管理画布'
  if (name.startsWith('canvas.')) return '管理画布'
  if (name.startsWith('media.') || name.startsWith('audio.') || name === 'gen.status') return '生成'
  if (['look', 'read'].includes(name)) return '查看'
  if (name === 'canvas.read') return '管理画布'
  if (name.startsWith('browser.') || name.startsWith('files.') || name.startsWith('doc.') || name === 'bash.run' || name === 'script.run')
    return '操作'
  return '操作'
}

/** 工具清单：同时给模型看，也作为系统准入的依据 */
export const TOOL_CATALOG: { name: ToolName; args: string; desc: string }[] = [
  {
    name: 'look',
    args: '{ "target": "canvas|browser|office|coding|media", "ref"?: string, "detail"?: "index|meta|shot", "budget"?: number }',
    desc: '看结构 · 画布/浏览器/办公/代码/媒体五域，只回条目与 meta，不读正文'
  },
  {
    name: 'read',
    args: '{ "target": "canvas|browser|office|coding|media", "ref": string, "range"?: string, "format"?: "text|html|grid", "maxChars"?: number }',
    desc: '读内容 · 同上五域，按 ref 取，text/html/grid 三视图'
  },
  {
    name: 'write',
    args: '{ "target": "canvas|office|coding|media", "ops"?: Op[], "content"?: string, "mode"?: "append|replace|patch", "atomic"?: boolean, "include"?: string[], "withShot"?: "auto|false|true" }；canvas add op={"op":"add","kind":"source|conclusion|mind|doc|html|md|sheet|slide","label":string,"content"?:string,"x"?:number,"y"?:number}（正文用 content，兼容 body）；html 卡 update 可传 webOps 数组可视化改 DOM（setText/setStyle/insert/remove/move）',
    desc: '写结构 · 画布(移动/连线/编辑/删除/布局/撤销) / 办公(Word块·表格单元格·幻灯片页) / 代码 / 媒体元数据；浏览器不写只输入；导出与模板不在此列，需检索。coding 域可直接新建文件：ref 传 ws:files/x.md，配 content 与 mode=replace（新建不需要 baseHash）'
  },
  { name: 'browser.navigate', args: '{ "url": string }', desc: '打开 http/https 或 file:// 地址，等待 DOM 就绪' },
  { name: 'browser.click', args: '{ "ref": string }', desc: '点击 snapshot 里的 ref 元素；不可见或不存在会失败' },
  { name: 'browser.type', args: '{ "ref": string, "text": string }', desc: '向 ref 对应的输入框写入文本（真实输入事件，可触发受控组件）' },
  { name: 'browser.press', args: '{ "key": string }', desc: '对当前焦点按键，如 Enter、Escape、Tab（会触发默认行为，回车可提交表单）' },
  { name: 'browser.hover', args: '{ "ref": string }', desc: '悬停 ref 元素，用于展开下拉菜单或提示' },
  { name: 'browser.select', args: '{ "ref": string, "value": string }', desc: '选择 ref 对应下拉框的选项（按 value 或可见文本）' },
  { name: 'browser.scroll', args: '{ "dy": number }', desc: '滚动页面（正数向下）；滚完需要重新 snapshot' },
  { name: 'browser.back', args: '{}', desc: '返回上一页' },
  { name: 'browser.wait', args: '{ "mode": "load|networkidle|selector|ms", "value"?: string, "ms"?: number }', desc: '等待加载完成、网络空闲、某个元素出现，或固定毫秒' },
  {
    name: 'browser.upload',
    args: '{ "ref": string, "paths": string[] }',
    desc: '给 ref 对应的 file input 上传沙箱内文件（路径必须先过沙箱闸门）'
  },
  { name: 'browser.waitStable', args: '{ "timeoutMs"?: number }', desc: '等网络空闲 + DOM 静默 400ms，替代盲等 sleep' },
  {
    name: 'doc.export',
    args: '{ "includeSources"?: boolean, "format"?: "docx|xlsx|pptx", "nodeId"?: string }',
    desc: '导出当前 Word 文档，或按 nodeId 导出表格 / 幻灯片；旧 xlsx.export / pptx.export 由 resolver 兼容'
  },
  { name: 'doc.exportPDF', args: '{}', desc: '把 Word 文档导出为真 PDF（隐藏窗口 printToPDF），落会话 exports/' },
  {
    name: 'bash.run',
    args: '{ "command": string, "timeoutMs"?: number }',
    desc: '在会话沙箱内执行白名单命令（node/npm/git 只读/Get-Content 等）；越权命令会被拒绝并记账'
  },
  {
    name: 'code.search',
    args: '{ "query": string, "limit"?: number }',
    desc: '在会话沙箱内全仓检索（跳过 node_modules/.git），返回文件:行:片段，最多 30 条'
  },
  {
    name: 'code.patch',
    args: '{ "path": string, "blocks": [{ "find": string, "replace": string }] }',
    desc: '按块精确替换沙箱文件；find 未匹配的块进 rejected，不做模糊改写'
  },
  { name: 'lint', args: '{}', desc: '跑沙箱内 ESLint；没安装会如实回 UNSUPPORTED，不伪造通过' },
  { name: 'typecheck', args: '{}', desc: '跑沙箱内 tsconfig 的 tsc --noEmit，只回前 20 条错误' },
  { name: 'test', args: '{}', desc: '跑沙箱 package.json 的 test 脚本，返回 passed / failed 与失败摘录' },
  { name: 'git.status', args: '{}', desc: '只读：当前分支与改动文件列表（porcelain）' },
  { name: 'session.list', args: '{}', desc: '列出历史会话（日期、标题、状态），用于回答“上一个会话做了什么”' },
  { name: 'session.search', args: '{ "query": string }', desc: '全文检索所有会话的 context.jsonl，返回来源 sessionId 与片段' },
  { name: 'session.recall', args: '{ "sessionId": string, "fromSeq"?: number, "toSeq"?: number }', desc: '读取某个会话的上下文片段（观测/决策/结果）' },
  { name: 'memory.query', args: '{ "query": string, "limit"?: number }', desc: '查询长期记忆池，返回相关事实与来源会话' },
  { name: 'memory.remember', args: '{ "content": string, "tags"?: string[] }', desc: '把用户明确要求记住的偏好/约定写入长期记忆' },
  { name: 'evidence.bundle', args: '{}', desc: '导出证据包 ZIP：账本、判定、交接包、截图清单、心跳与 README 对应关系' },
  { name: 'demo.script', args: '{}', desc: '生成 3 段演示脚本与字幕（接管换手 / 并行不被覆盖 / agent 建卡连线）' },
  {
    name: 'design.learnFromDiff',
    args: '{ "pageId": string, "beforeHtml": string, "afterHtml": string, "userActions"?: string[] }',
    desc: '从用户改前/改后的页面 diff 抽取偏好规则，写入 design-evidence.md（新规则覆盖旧规则并保留 supersededBy）'
  },
  {
    name: 'design.generatePage',
    args: '{ "pageName": string, "pageType"?: "home|features|demo|pricing|about|contact", "requirements"?: string }',
    desc: '按 design 六件套 + 偏好证据生成页面 HTML，写到 pages/<name>.html，并在画布建页面卡'
  },
  { name: 'design.checkConsistency', args: '{}', desc: '检查被 design 边绑定的产物：主色 / 标题字号 / 圆角 / 被替代颜色，报告写入 design/consistency.md' },
  { name: 'template.list', args: '{ "kind"?: "docx|pptx|xlsx|html", "tag"?: string }', desc: '列出内置与社区模板（Word / PPT / Excel / 网页）' },
  { name: 'template.preview', args: '{ "id"?: string, "name"?: string }', desc: '按 id 读取模板结构、槽位与首屏预览；id/name 必填其一，先用 template.list 获取' },
  { name: 'template.apply', args: '{ "id"?: string, "name"?: string }', desc: '把模板放到画布上作为实例卡；id/name 必填其一，生成时必须参考其结构' },
  { name: 'template.publish', args: '{ "nodeId": string }', desc: '把画布上定稿的产物卡发布为社区模板（静态扫描后写入 community 目录）' },
  { name: 'skill.list', args: '{}', desc: '列出当前可用的 skill（工作流）及其输入契约' },
  { name: 'skill.invoke', args: '{ "id": string, "input": object }', desc: '直接调用一个 skill；有 steps 的确定性执行，不消耗模型调用' },
  { name: 'skill.compileFromHistory', args: '{ "sessionId"?: string, "name": string }', desc: '从当前/历史会话账本抽取步骤序列，生成 SkillManifest 草稿' },
  { name: 'skill.validate', args: '{ "manifest": object }', desc: '校验 SkillManifest：字段齐全、依赖工具存在、权限档合法' },
  { name: 'skill.testRun', args: '{ "manifest": object, "input"?: object }', desc: '在沙箱里试跑一次 skill，返回步骤结果与耗时（不发布）' },
  { name: 'skill.publishToCommunity', args: '{ "manifest": object, "input"?: object }', desc: '打包 skill 并离线导出到 exports/（有社区后端时上传），需用户显式确认' },
  {
    name: 'media.render',
    args: '{ "svg"?: string, "html"?: string, "w"?: number, "h"?: number, "dpr"?: number }',
    desc: '单帧 PNG：SVG 或 HTML 渲染成图。边界：代码能画信息（图表/示意/架构），画不出现实（写实人像/实拍）'
  },
  {
    name: 'media.animate',
    args: '{ "html"?: string, "template"?: "chart|whiteboard|intro", "duration"?: number, "fps"?: number, "size"?: { "w": number, "h": number }, "audio"?: string, "parallel"?: number, "framesOnly"?: boolean }',
    desc: '代码动画：页面实现 window.renderAt(t) 或使用内置模板，逐帧截图后 ffmpeg 合 MP4（上限 120s/1080p/3600 帧）'
  },
  { name: 'audio.tts', args: '{ "text": string, "voice"?: string, "rate"?: string }', desc: '文本转语音（edge-tts，联网、境外）：MP3 + 逐词时间轴；首次需用户确认隐私说明' },
  { name: 'audio.synth', args: '{ "preset": "ding|whoosh|pad", "seconds"?: number }', desc: '纯本地 PCM 合成音效（不联网），产出 WAV' },
  { name: 'media.compose', args: '{ "video": string, "audio"?: string, "subtitle"?: string, "transition"?: "none|fade" }', desc: '用 ffmpeg 合成视频、音轨与 MP4 字幕轨；不同时长按较长者输出并明确告警，不静默截尾' },
  { name: 'media.edit', args: '{ "asset": string, "trim"?: [number, number], "speed"?: number, "size"?: { "w": number, "h": number }, "frameAt"?: number }', desc: 'ffmpeg 裁剪 / 缩放 / 音视频变速 / 抽帧，产出新 asset' },
  { name: 'gen.status', args: '{ "jobId": string }', desc: '轮询媒体任务进度、帧数、ETA 与产物路径' },
  { name: 'plugin.compileFromCanvas', args: '{ "name"?: string }', desc: '把画布上的设计卡 / 模板卡 / 产物打包成 plugin 草稿' },
  { name: 'tools.search', args: '{ "query": string, "limit"?: number, "detail"?: "name|summary|full" }', desc: 'BM25 检索工具清单，返回最相关的工具与一句话说明' },
  { name: 'tools.describe', args: '{ "name": string }', desc: '读取某个工具的完整 schema 与参数说明' },
  { name: 'context.read', args: '{ "path"?: string, "lines"?: string, "id"?: number, "force"?: boolean }', desc: '读上下文：有 id 读归档步骤原文；有 path 读 context/ design/ pages/ 文件；重复读取返回 ALREADY_INJECTED' },
  {
    name: 'script.run',
    args: '{ "code": string }',
    desc: 'code mode：在隔离 vm 里执行一段 JS，用 relay.call(tool,args) 批量调用工具，只回传 console.log 摘要；每次调用仍走权限闸门'
  },
  {
    name: 'relay.status',
    args: '{}',
    desc: '查看 Relay 2.0 Rust 后端（HTTP 网关 + context/office/cu 三条 MCP 链路）的健康状态与端口'
  },
  {
    name: 'relay.context',
    args: '{ "op": string, "args"?: object }',
    desc: '调用 Rust context 链路：context.observe/record/compile/read/read_seq/status/notes.patch/add_open/resolve_open/add_done/add_decision/set_goal/set_status/archive/ledger'
  },
  {
    name: 'relay.office',
    args: '{ "op": string, "args"?: object }',
    desc: '调用 Rust office 链路：office.create_docx/create_xlsx/fill_template/formula/info/kind/list/lock/put/read/unlock'
  },
  {
    name: 'relay.cu',
    args: '{ "op": string, "args"?: object }',
    desc: '调用 Rust cu 链路：cu.observe/screenshot/click/type/key/scroll/drag/move/wait（无头 MemoryBackend，原生桌面未启用）'
  },
  { name: 'ask_user', args: '{ "question": string }', desc: '需要人判断时暂停并提问（例如登录、验证码、选择来源）' },
  { name: 'finish', args: '{ "summary": string, "achieved": boolean }', desc: '结束任务并说明结果；achieved=false 表示没做成' }
]
