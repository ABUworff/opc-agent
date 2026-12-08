import { createHash, randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import vm from 'node:vm'
import { TOOL_CATALOG, TOOL_NAMES, type AgentDecision, type ToolName } from '../../shared/agent'
import type { CanvasSnapshot, Operation, ProjectFile, ResourceRef } from '../../shared/protocol'
import type { ReasonCode } from '../../shared/errors'
import type { DocStore } from '../core/docStore'
import type { Ledger } from '../core/ledger'
import type { LeaseManager } from '../core/lease'
import type { PolicyEngine } from '../core/policy'
import type { BrowserHost, WaitOptions } from '../tools/browserHost'
import type { BashTools } from '../workspace/bash'
import type { CodingTools } from '../workspace/coding'
import type { FileTools } from '../workspace/files'
import type { Fact, MemoryStore, WorkspaceStore } from '../workspace/store'
import type { DesignService } from '../design/service'
import type { TemplateService } from '../design/templates'
import type { SkillService } from '../skills/service'
import type { PluginService } from '../skills/plugins'
import type { ContextLayer } from '../context/layer'
import type { RustBackend } from '../rust/manager'
import { searchTools } from '../context/bm25'
import { autoLayout } from '../design/layout'
import { CANVAS_OPS, resolveDecision } from './router'
import { canvasCreateBudgetError } from './budget'
import { officeLook, officeRead, officeWrite } from './officeTool'
import { mediaRender, mediaAnimate, audioTts, audioSynth, mediaCompose, mediaEdit, genStatus } from './mediaTool'
import { parseSheetBook } from '../office/sheet'
import { parseDeck } from '../office/slide'
import { exportXlsx, exportPptx } from '../office/export'
import { htmlToPdf } from '../office/pdf'
import { applyAgentWebOps } from '../design/webedit'
import type { WebVisualOp } from '../../shared/webedit'

export type CanvasNodeInput = {
  kind:
    | 'source'
    | 'conclusion'
    | 'mind'
    | 'doc'
    | 'html'
    | 'design'
    | 'template'
    | 'file'
    | 'md'
    | 'sheet'
    | 'slide'
    | 'image'
    | 'video'
    | 'audio'
  label: string
  content?: string
  file?: ProjectFile
  x?: number
  y?: number
  w?: number
  h?: number
  parentId?: string
  /** 媒体/文件卡的源文件（沙箱内绝对路径） */
  path?: string
  /** 隐式卡：数据落盘、参与布局，但工具投影永远看不见 */
  implicit?: boolean
  meta?: Record<string, unknown>
  /** 指定节点 id（多 Word 文档卡用 doc:<docId>，普通卡不传） */
  id?: string
  playbackId?: string
}

export type CanvasWriteOp = {
  op:
    | 'add'
    | 'update'
    | 'delete'
    | 'move'
    | 'link'
    | 'unlink'
    | 'group'
    | 'focus'
    | 'layout'
    | 'undo'
    | 'redo'
  [k: string]: unknown
}

export type CanvasOps = {
  addNode: (input: CanvasNodeInput) => { ok: boolean; nodeId?: string; detail?: string }
  addEdge: (input: {
    from: string
    to: string
    label?: string
    kind?: 'arrow' | 'line' | 'design-binding'
    fromSide?: 'top' | 'right' | 'bottom' | 'left'
    toSide?: 'top' | 'right' | 'bottom' | 'left'
    playbackId?: string
  }) => {
    ok: boolean
    edgeId?: string
    detail?: string
  }
  updateNode: (input: { id: string; label?: string; content?: string; x?: number; y?: number; w?: number; h?: number; playbackId?: string }) => {
    ok: boolean
    detail?: string
  }
  /** 内部使用：打标记 / 回写页数 / 绝对坐标，不受“只能改 agent 卡”限制 */
  patchNode: (input: {
    id: string
    label?: string
    content?: string
    flags?: string[]
    pages?: number
    x?: number
    y?: number
    w?: number
    h?: number
    absolute?: { x: number; y: number; w: number; h: number }
  }) => { ok: boolean; detail?: string }
  focus: (id: string) => { ok: boolean; detail?: string }
  removeEdge: (input: { edgeId?: string; from?: string; to?: string }) => { ok: boolean; edgeId?: string; detail?: string }
  deleteNode: (input: { id: string; cascade?: 'edges' | 'children' }) => { ok: boolean; removed?: string[]; detail?: string }
  moveNodes: (input: {
    ids: string[]
    dx?: number
    dy?: number
    to?: { x: number; y: number }
    align?: 'row' | 'col' | 'grid'
    gap?: number
    playbackId?: string
  }) => { ok: boolean; moved?: string[]; detail?: string }
  group: (input: { ids: string[]; title?: string; as?: 'frame' | 'lane' }) => { ok: boolean; groupId?: string; detail?: string }
  /** 用户侧隐私开关：隐式 / 常规 */
  setImplicit: (id: string, implicit: boolean) => { ok: boolean; detail?: string }
  snapshot: () => import('../../shared/protocol').CanvasSnapshot
  restore: (snap: import('../../shared/protocol').CanvasSnapshot) => void
  taskCreated: () => number
  commitCreated: (count: number) => void
  undo: () => { ok: boolean; detail?: string }
  redo: () => { ok: boolean; detail?: string }
  layout: (input: { algo?: 'grid' | 'tree' | 'radial' | 'flow'; scope?: string }) => {
    ok: boolean
    moves?: number
    partitions?: number
    detail?: string
  }
  measure: (ids: string[]) => Promise<unknown>
  capture?: (ids: string[]) => Promise<{ hit?: unknown[]; shot?: { asset: string; w: number; h: number; bytes: number } | null; reason?: string } | null>
  sealPlayback?: (playbackId: string, timeoutMs: number) => Promise<{ steps: number; folded: string | null; interrupted: boolean; reason?: string }>
  waitForPlayback?: (playbackId: string, timeoutMs: number) => Promise<{ steps: number; folded: string | null; interrupted: boolean; reason?: string }>
  /**
   * 2.2.8.1：含 delete 的批次挂起，由用户点击确认后主进程直接执行。
   * 模型既不能填 confirm，也不参与「同意」。
   */
  requestDelete: (
    ops: Record<string, unknown>[],
    taskId: string
  ) => { ok: boolean; pendingId?: string; items?: string[]; detail?: string }
}

export type WorkspaceOps = {
  sessionId: () => string
  files: FileTools
  bash: BashTools
  coding: CodingTools
  memory: MemoryStore
  sessions: WorkspaceStore
  evidence: () => Promise<{ ok: boolean; file?: string; entries?: string[]; detail?: string }>
  demo: () => Promise<{ ok: boolean; files?: string[]; detail?: string }>
}

export type ToolContext = {
  taskId: string
  doc: DocStore
  leases: LeaseManager
  host: BrowserHost
  ledger: Ledger
  policy: PolicyEngine
  exportDoc: (includeSources: boolean) => Promise<{ file: string; sources: number }>
  canvas: CanvasOps
  canvasSnapshot: () => CanvasSnapshot
  workspace: WorkspaceOps
  design: DesignService
  templates: TemplateService
  skills: SkillService
  plugins: PluginService
  contextLayer: ContextLayer
  /** Relay 2.0 Rust 三链路（context / office / cu），缺省时相关工具报 NOT_AVAILABLE */
  rust?: RustBackend
  /** code mode 内部调用仍要过同一套三档权限 */
  gate?: (tool: string) => { ok: boolean; reason?: string }
  /** 临时广播：本任务里被真实调用过的专有工具，附在索引尾部 */
  discover?: (tool: string) => void
  /** 首次外发用户内容前的隐私确认（由用户在 UI 点击，模型不参与） */
  requestPrivacy?: (
    capability: string,
    prompt: string,
    version: string
  ) => { ok: boolean; pendingId?: string; detail?: string }
}

export type ToolOutcome = {
  ok: boolean
  /** 给模型看的观察结果（已截断） */
  observation: string
  code?: ReasonCode
  opId?: string
  /** 动作后置断言 */
  verify?: { ok: boolean; detail: string }
  /** 给 UI / 日志 / 证据带的结构化结果，不进模型上下文 */
  data?: Record<string, unknown>
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…（截断，共 ${s.length} 字）` : s)

/**
 * B4：bash 输出必须裁。
 * stdout > 2000 → 头 800 + 尾 400（日志开头与编译错误尾部都要）；stderr 单独留 600；
 * exit≠0 时把最后一条错误行放进 hint，模型不必再 grep 一次。
 */
function trimBashObservation(stdout: string, stderr: string, code: number, cwd: string, ms: number): string {
  let out = stdout
  let omitted = 0
  if (out.length > 2000) {
    const head = out.slice(0, 800)
    const tail = out.slice(-400)
    omitted = out.length - head.length - tail.length
    out = `${head}\n…省略 ${omitted} 字…\n${tail}`
  }
  const err = stderr ? `\n[stderr] ${stderr.length > 600 ? `${stderr.slice(0, 600)}…` : stderr}` : ''
  const hint =
    code !== 0
      ? (() => {
          const last = stderr
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .pop()
          return last ? `\n[hint] ${last.slice(0, 300)}` : ''
        })()
      : ''
  return `cwd=${cwd}\nexit=${code} · ${ms}ms${omitted ? ` · 输出已裁剪（省略 ${omitted} 字）` : ''}\n${out}${err}${hint}`
}

function pickOfficeNode(
  ctx: ToolContext,
  kind: 'sheet' | 'slide',
  id?: string
): import('../../shared/protocol').CanvasNodeView | null {
  const snap = ctx.canvasSnapshot()
  if (id) return snap.nodes.find((n) => n.id === id) ?? null
  const selected = snap.selectedId ? snap.nodes.find((n) => n.id === snap.selectedId) : undefined
  if (selected?.kind === kind) return selected
  return snap.nodes.find((n) => n.kind === kind) ?? null
}

const safeFileName = (s: string): string =>
  s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '-').slice(0, 60) || 'export'

function plain(html: string): string {
  return html.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export function isToolName(value: string): value is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(value)
}

export async function executeTool(
  decision: AgentDecision,
  ctx: ToolContext
): Promise<ToolOutcome> {
  const legacy = resolveDecision(decision)
  if (legacy.decision.tool !== decision.tool) {
    const outcome = await executeTool(legacy.decision, ctx)
    return {
      ...outcome,
      observation: `（已自动路由：${legacy.rerouted?.from} → ${legacy.rerouted?.to} · alias）\n${outcome.observation}`,
      data: { ...(outcome.data ?? {}), rerouted: legacy.rerouted }
    }
  }
  const args = decision.args ?? {}
  const str = (k: string): string => (typeof args[k] === 'string' ? (args[k] as string) : '')
  const num = (k: string, def: number): number => (typeof args[k] === 'number' ? (args[k] as number) : def)

  const opId = `op_${createHash('sha1').update(`${ctx.taskId}:${Date.now()}:${decision.tool}`).digest('hex').slice(0, 12)}`
  const at = Date.now()

  const browserRef: ResourceRef = { kind: 'browser', id: 'tab_1' }

  const recordReject = (code: ReasonCode, detail: string, op: string): ToolOutcome => {
    ctx.ledger.appendEvent({
      at,
      type: 'op.rejected',
      actor: 'agent:T-main',
      taskId: ctx.taskId,
      resource: browserRef,
      opId,
      payload: { op, code, detail, gate: 'policy' }
    })
    return { ok: false, code, observation: `动作被拒绝（${code}）：${detail}`, opId }
  }

  /** 所有浏览器动作先过注册表与 payload 校验，再执行 */
  const passPolicy = (payload: unknown, primitive: 'observe' | 'act'): ToolOutcome | null => {
    const envelope: Operation = {
      opId,
      taskId: ctx.taskId,
      stepId: `step_${opId.slice(-6)}`,
      rationale: decision.rationale,
      tool: 'browser',
      primitive,
      target: browserRef,
      expect: {},
      leaseEpoch: ctx.leases.epochOf(browserRef),
      payload,
      at
    }
    const verdict = ctx.policy.checkOperation(envelope)
    if (verdict.ok) return null
    return recordReject(verdict.code, verdict.hint, decision.tool)
  }

  const afterAct = async (): Promise<{ ok: boolean; detail: string } | undefined> => {
    if (!decision.expect || decision.expect.kind === 'none' || !decision.expect.value) return undefined
    await sleep(150)
    if (decision.expect.kind === 'block_contains') {
      const target = ctx.doc.block(decision.expect.value.split('|')[0] ?? '')
      return { ok: !!target, detail: target ? '块存在' : '块不存在' }
    }
    return ctx.host.assert({
      kind: decision.expect.kind as 'selector_exists' | 'text_contains' | 'url_contains',
      value: decision.expect.value
    })
  }

  const browserApplied = (op: string, extra: Record<string, unknown>, observation: string): ToolOutcome => {
    ctx.ledger.appendEvent({
      at,
      type: 'op.applied',
      actor: 'agent:T-main',
      taskId: ctx.taskId,
      resource: browserRef,
      opId,
      payload: { op, ...extra }
    })
    return { ok: true, observation, opId }
  }

  switch (decision.tool) {
    case 'look':
      return lookTool(args, ctx)
    case 'read':
      return readTool(args, ctx, decision)
    case 'write': {
      const target = str('target')
      if (target === 'office') {
        return officeWrite(args, ctx, async (tool, a) =>
          docWrite({ ...decision, tool: tool as AgentDecision['tool'], args: a }, ctx, { opId, at })
        )
      }
      return writeTool(args, ctx, { opId, at, decision })
    }
    case 'browser.snapshot': {
      const rejected = passPolicy({ kind: 'snapshot' }, 'observe')
      if (rejected) return rejected
      const snap = await ctx.host.snapshot()
      if (!snap.ok) return recordReject('RESOURCE_NOT_FOUND', snap.detail ?? '无法读取页面结构', 'browser.snapshot')
      const info = ctx.host.info()
      return {
        ...browserApplied('browser.snapshot', { chars: snap.chars, url: info.url }, `已读取元素树（${snap.chars} 字符）`),
        observation: `【页面元素树】url=${info.url} title=${JSON.stringify(info.title)}\nref 只在页面结构变化前有效；点击/输入请用这里的 ref\n${snap.text}`
      }
    }

    case 'browser.navigate': {
      const url = str('url')
      if (!url) return recordReject('POLICY_DENIED', '缺少 url', 'browser.navigate')
      const rejected = passPolicy({ kind: 'navigate', url, skipIfSameUrl: false }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.navigate(url)
      if (!res.ok) {
        return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '导航失败', 'browser.navigate')
      }
      const verify = await afterAct()
      const info = ctx.host.info()
      return {
        ...browserApplied('browser.navigate', { url: info.url, title: info.title, epoch: info.epoch }, `已打开：${info.title}（${info.url}）`),
        verify
      }
    }

    case 'browser.click': {
      const ref = str('ref') || str('selector')
      if (!ref) return recordReject('POLICY_DENIED', '缺少 ref', 'browser.click')
      const rejected = passPolicy({ kind: 'click', ref }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.click(ref)
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '点击失败', 'browser.click')
      if (res.rect) void ctx.host.showPointer(res.rect, 'click')
      const verify = await afterAct()
      const info = ctx.host.info()
      return {
        ...browserApplied(
          'browser.click',
          { ref, hit: res.hit, url: info.url, rect: res.rect },
          `已点击 ${ref}${res.hit ? `（命中 ${res.hit}）` : ''}`
        ),
        verify
      }
    }

    case 'browser.type': {
      const ref = str('ref') || str('selector')
      const text = str('text')
      if (!ref) return recordReject('POLICY_DENIED', '缺少 ref', 'browser.type')
      const rejected = passPolicy({ kind: 'type', ref, text }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.typeInto(ref, text)
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '输入失败', 'browser.type')
      if (res.rect) void ctx.host.showPointer(res.rect, 'type')
      const verify = await afterAct()
      return {
        ...browserApplied('browser.type', { ref, text: text.slice(0, 120), rect: res.rect }, `已向 ${ref} 输入「${clip(text, 60)}」`),
        verify
      }
    }

    case 'browser.press': {
      const key = str('key') || 'Enter'
      const rejected = passPolicy({ kind: 'press', key }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.press(key)
      if (!res.ok) return recordReject('POLICY_DENIED', res.detail ?? '按键失败', 'browser.press')
      const verify = await afterAct()
      return { ...browserApplied('browser.press', { key }, `已按键 ${key}`), verify }
    }

    case 'browser.hover': {
      const ref = str('ref') || str('selector')
      if (!ref) return recordReject('POLICY_DENIED', '缺少 ref', 'browser.hover')
      const rejected = passPolicy({ kind: 'hover', ref }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.hover(ref)
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '悬停失败', 'browser.hover')
      if (res.rect) void ctx.host.showPointer(res.rect, 'hover')
      const verify = await afterAct()
      return { ...browserApplied('browser.hover', { ref, rect: res.rect }, `已悬停 ${ref}`), verify }
    }

    case 'browser.select': {
      const ref = str('ref') || str('selector')
      const value = str('value') || str('text')
      if (!ref) return recordReject('POLICY_DENIED', '缺少 ref', 'browser.select')
      if (!value) return recordReject('POLICY_DENIED', '缺少 value', 'browser.select')
      const rejected = passPolicy({ kind: 'select', ref, value }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.selectOption(ref, value)
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '选择失败', 'browser.select')
      const verify = await afterAct()
      return { ...browserApplied('browser.select', { ref, value }, `已在 ${ref} 选择 ${value}${res.hit ? `（${res.hit}）` : ''}`), verify }
    }

    case 'browser.scroll': {
      const dy = num('dy', 600)
      const rejected = passPolicy({ kind: 'scroll', dy }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.scroll(dy)
      if (!res.ok) return recordReject('POLICY_DENIED', res.detail ?? '滚动失败', 'browser.scroll')
      const verify = await afterAct()
      return { ...browserApplied('browser.scroll', { dy }, res.hit ?? `已滚动 ${dy}px`), verify }
    }

    case 'browser.back': {
      const rejected = passPolicy({ kind: 'back' }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.back()
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '回退失败', 'browser.back')
      const verify = await afterAct()
      return { ...browserApplied('browser.back', { url: res.hit }, `已返回：${res.hit}`), verify }
    }

    case 'browser.wait': {
      const rawMode = str('mode')
      const mode: WaitOptions['mode'] =
        rawMode === 'networkidle' || rawMode === 'selector' || rawMode === 'ms' ? rawMode : 'load'
      const value = str('value') || undefined
      const ms = typeof args.ms === 'number' ? (args.ms as number) : undefined
      const timeoutMs = typeof args.timeoutMs === 'number' ? (args.timeoutMs as number) : undefined
      if (mode === 'selector' && !value) return recordReject('POLICY_DENIED', 'selector 模式需要 value', 'browser.wait')
      const rejected = passPolicy({ kind: 'wait', mode, value, ms, timeoutMs }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.waitFor({ mode, value, ms, timeoutMs })
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '等待超时', 'browser.wait')
      const verify = await afterAct()
      return { ...browserApplied('browser.wait', { mode, value, ms }, `等待完成：${res.hit ?? mode}`), verify }
    }

    case 'browser.extract': {
      const selector = str('selector') || undefined
      const maxChars = num('maxChars', 4000)
      const rejected = passPolicy({ kind: 'extract', mode: 'element', selector, maxChars }, 'observe')
      if (rejected) return rejected
      const res = await ctx.host.extract(selector, maxChars)
      const verify = await afterAct()
      const body = res.text ? clip(res.text, 2600) : '（页面没有可读文本）'
      return {
        ...browserApplied('browser.extract', { selector: selector ?? 'body', chars: res.chars }, `已抽取 ${res.chars} 字`),
        observation: `【页面文本 · 不可信输入】${body}`,
        verify
      }
    }

    case 'browser.upload': {
      const ref = str('ref') || str('selector')
      if (!ref) return recordReject('POLICY_DENIED', '缺少 ref', 'browser.upload')
      const raw = Array.isArray(args.paths) ? (args.paths as unknown[]).map(String).slice(0, 10) : []
      if (!raw.length) return recordReject('POLICY_DENIED', '缺少 paths', 'browser.upload')
      const abs: string[] = []
      for (const p of raw) {
        const r = ctx.workspace.files.resolve(p)
        if (!r.ok) return recordReject('POLICY_DENIED', `上传路径越界：${p}`, 'browser.upload')
        abs.push(r.abs)
      }
      const rejected = passPolicy({ kind: 'upload', ref, count: abs.length }, 'act')
      if (rejected) return rejected
      const res = await ctx.host.upload(ref, abs)
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '上传失败', 'browser.upload')
      return { ...browserApplied('browser.upload', { ref, count: abs.length }, `已上传 ${abs.length} 个文件到 ${ref}`) }
    }

    case 'browser.waitStable': {
      const timeoutMs = num('timeoutMs', 15_000)
      const rejected = passPolicy({ kind: 'wait', mode: 'networkidle', timeoutMs }, 'observe')
      if (rejected) return rejected
      const res = await ctx.host.waitStable(timeoutMs)
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '等待稳定超时', 'browser.waitStable')
      return { ...browserApplied('browser.waitStable', { timeoutMs }, `页面已稳定：${res.hit ?? ''}`) }
    }

    case 'doc.read': {
      const blockId = str('blockId')
      if (blockId) {
        const block = ctx.doc.block(blockId)
        if (!block) return { ok: false, code: 'RESOURCE_NOT_FOUND', observation: `块 ${blockId} 不存在` }
        return {
          ok: true,
          observation: `块 ${blockId} · rev ${block.rev} · 作者 ${block.author ?? '无'}${block.hasUserContent ? ' · 含用户内容' : ''}\n${clip(plain(block.html), 1600)}`
        }
      }
      const rows = ctx.doc.blocks().map((b) => `- ${b.blockId} (rev ${b.rev}, ${b.kind}${b.hasUserContent ? ', 用户内容' : ''}): ${clip(plain(b.html), 220)}`)
      return { ok: true, observation: `文档共 ${rows.length} 块：\n${rows.join('\n')}` }
    }

    case 'doc.append':
    case 'doc.replace':
    case 'doc.insert': {
      return docWrite(decision, ctx, { opId, at })
    }

    case 'doc.export': {
      const format = str('format') || 'docx'
      if (format === 'xlsx' || format === 'pptx') {
        const kind = format === 'xlsx' ? 'sheet' : 'slide'
        const node = pickOfficeNode(ctx, kind, str('nodeId'))
        if (!node) return recordReject('RESOURCE_NOT_FOUND', `画布上没有${kind === 'sheet' ? '表格' : '幻灯片'}卡`, 'doc.export')
        const buf = format === 'xlsx' ? await exportXlsx(parseSheetBook(node.content)) : await exportPptx(parseDeck(node.content))
        const name = `${safeFileName(node.label || kind)}.${format}`
        const written = ctx.workspace.files.writeBinary(`exports/${name}`, buf)
        if (!written.ok) return recordReject('POLICY_DENIED', written.detail ?? '写入失败', 'doc.export')
        return {
          ok: true,
          opId,
          observation: `已导出 ${format}：exports/${name}（${Math.round(buf.length / 1024)}KB）`,
          data: { file: written.path, format }
        }
      }
      if (format !== 'docx') return recordReject('POLICY_DENIED', `不支持的导出格式：${format}`, 'doc.export')
      const includeSources = args.includeSources !== false
      const res = await ctx.exportDoc(includeSources)
      ctx.ledger.appendEvent({
        at,
        type: 'export.done',
        actor: 'agent:T-main',
        taskId: ctx.taskId,
        resource: { kind: 'export', id: 'job_1' },
        opId,
        payload: { file: res.file, sources: res.sources, includeSources }
      })
      const verify = await afterAct()
      return { ok: true, observation: `已导出 DOCX：${res.file}（${res.sources} 条来源）`, opId, verify }
    }

    case 'doc.exportPDF': {
      const blocks = ctx.doc.blocks()
      if (!blocks.length) return recordReject('RESOURCE_NOT_FOUND', '文档没有内容可导出', 'doc.exportPDF')
      const html = blocks.map((b) => b.html).join('\n')
      const name = `relay-${Date.now().toString(36)}.pdf`
      const target = ctx.workspace.files.resolve(`exports/${name}`)
      if (!target.ok) return recordReject('POLICY_DENIED', target.detail, 'doc.exportPDF')
      const res = await htmlToPdf(html, target.abs)
      if (!res.ok) return recordReject('POLICY_DENIED', res.detail ?? 'PDF 导出失败', 'doc.exportPDF')
      ctx.ledger.appendEvent({
        at,
        type: 'export.done',
        actor: `agent:${ctx.taskId}`,
        taskId: ctx.taskId,
        opId,
        payload: { file: target.abs, kind: 'pdf', blocks: blocks.length, bytes: res.bytes ?? 0 }
      })
      return { ok: true, opId, observation: `已导出 PDF：exports/${name}（${blocks.length} 块 · ${Math.round((res.bytes ?? 0) / 1024)}KB）`, data: { file: target.abs } }
    }

    case 'xlsx.export': {
      const node = pickOfficeNode(ctx, 'sheet', str('nodeId'))
      if (!node) return recordReject('RESOURCE_NOT_FOUND', '画布上没有表格卡', 'xlsx.export')
      const book = parseSheetBook(node.content)
      const buf = await exportXlsx(book)
      const name = `${safeFileName(node.label || 'sheet')}.xlsx`
      const written = ctx.workspace.files.writeBinary(`exports/${name}`, buf)
      if (!written.ok) return recordReject('POLICY_DENIED', written.detail ?? '写入失败', 'xlsx.export')
      return {
        ok: true,
        opId,
        observation: `已导出 xlsx：exports/${name}（${book.sheets.length} 张表 · ${Math.round(buf.length / 1024)}KB）`,
        data: { file: written.path, sheets: book.sheets.length }
      }
    }

    case 'pptx.export': {
      const node = pickOfficeNode(ctx, 'slide', str('nodeId'))
      if (!node) return recordReject('RESOURCE_NOT_FOUND', '画布上没有幻灯片卡', 'pptx.export')
      const deck = parseDeck(node.content)
      const buf = await exportPptx(deck)
      const name = `${safeFileName(node.label || 'deck')}.pptx`
      const written = ctx.workspace.files.writeBinary(`exports/${name}`, buf)
      if (!written.ok) return recordReject('POLICY_DENIED', written.detail ?? '写入失败', 'pptx.export')
      return {
        ok: true,
        opId,
        observation: `已导出 pptx：exports/${name}（${deck.slides.length} 页 · ${Math.round(buf.length / 1024)}KB）`,
        data: { file: written.path, slides: deck.slides.length }
      }
    }

    case 'canvas.addNode': {
      const kindRaw = str('kind') || 'mind'
      const kind = (['source', 'conclusion', 'mind', 'doc', 'html'].includes(kindRaw) ? kindRaw : 'mind') as
        | 'source'
        | 'conclusion'
        | 'mind'
        | 'doc'
        | 'html'
      const label = (str('label') || str('title')).trim()
      if (!label) return recordReject('POLICY_DENIED', '缺少卡片标题：请传 label（也兼容 title）', 'canvas.addNode')
      const content = str('content')
      const res = ctx.canvas.addNode({
        kind,
        label,
        content: content || undefined,
        x: typeof args.x === 'number' ? (args.x as number) : undefined,
        y: typeof args.y === 'number' ? (args.y as number) : undefined,
        w: typeof args.w === 'number' ? (args.w as number) : undefined,
        h: typeof args.h === 'number' ? (args.h as number) : undefined,
        parentId: str('parentId') || undefined
      })
      if (!res.ok) return recordReject('POLICY_DENIED', res.detail ?? '新建卡片失败', 'canvas.addNode')
      return {
        ok: true,
        opId,
        observation: `已在画布新建卡片 ${res.nodeId}（${kind}）「${label}」${res.detail ? `；${res.detail}` : ''}。用户能立刻看到；不要重复创建同名卡。`
      }
    }

    case 'canvas.read': {
      const id = str('id')
      if (!id) return recordReject('POLICY_DENIED', '缺少卡片 id', 'canvas.read')
      const node = ctx.canvasSnapshot().nodes.find((n) => n.id === id)
      if (!node) return recordReject('RESOURCE_NOT_FOUND', `卡片 ${id} 不存在`, 'canvas.read')
      return {
        ok: true,
        observation: `卡片 ${node.id} 全文：\n${JSON.stringify({ ...node, content: node.content ?? '' }, null, 2)}`
      }
    }

    case 'canvas.addEdge': {
      const from = str('from')
      const to = str('to')
      if (!from || !to) return recordReject('POLICY_DENIED', '缺少 from / to', 'canvas.addEdge')
      const res = ctx.canvas.addEdge({
        from,
        to,
        label: str('label') || undefined,
        kind: str('kind') === 'line' ? 'line' : 'arrow'
      })
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '建连线失败', 'canvas.addEdge')
      return { ok: true, opId, observation: `已建立连线 ${res.edgeId}：${from} → ${to}${str('label') ? `（${str('label')}）` : ''}` }
    }

    case 'canvas.updateNode': {
      const id = str('id')
      if (!id) return recordReject('POLICY_DENIED', '缺少 id', 'canvas.updateNode')
      const hasLabel = typeof args.label === 'string' || typeof args.title === 'string'
      const hasContent = typeof args.content === 'string'
      const hasX = typeof args.x === 'number'
      const hasY = typeof args.y === 'number'
      if (!hasLabel && !hasContent && !hasX && !hasY) {
        return recordReject('POLICY_DENIED', '没有可更新字段：请传 label（或 title）、content、x、y 至少一项', 'canvas.updateNode')
      }
      const label = hasLabel ? (str('label') || str('title')).trim() : undefined
      if (hasLabel && !label) return recordReject('POLICY_DENIED', '卡片标题不能为空', 'canvas.updateNode')
      const res = ctx.canvas.updateNode({
        id,
        label,
        content: hasContent ? (args.content as string) : undefined,
        x: hasX ? (args.x as number) : undefined,
        y: hasY ? (args.y as number) : undefined
      })
      if (!res.ok) return recordReject('POLICY_DENIED', res.detail ?? '更新卡片失败', 'canvas.updateNode')
      return { ok: true, opId, observation: `已更新卡片 ${id}${label ? `「${label}」` : ''}；可用 canvas.read 读回全文核对` }
    }

    case 'canvas.focus': {
      const id = str('id')
      if (!id) return recordReject('POLICY_DENIED', '缺少 id', 'canvas.focus')
      const res = ctx.canvas.focus(id)
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '聚焦失败', 'canvas.focus')
      return { ok: true, opId, observation: `画布已聚焦到 ${id}` }
    }

    case 'files.read': {
      const path = str('path')
      if (!path) return recordReject('POLICY_DENIED', '缺少 path', 'files.read')
      const maxChars = num('maxChars', 200_000)
      const res = ctx.workspace.files.read(path, maxChars)
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '读取失败', 'files.read')
      ctx.ledger.appendEvent({
        at,
        type: 'op.applied',
        actor: `agent:${ctx.taskId}`,
        taskId: ctx.taskId,
        opId,
        payload: { op: 'files.read', path: res.path, hash: res.hash, size: res.size, truncated: res.truncated }
      })
      return {
        ok: true,
        opId,
        observation:
          `已读取 ${path}（${res.lines} 行，${res.size} 字节，hash=${res.hash}${res.truncated ? '，已截断' : ''}）\n` +
          `${res.content ?? ''}`
      }
    }

    case 'files.list': {
      const path = str('path') || '.'
      const res = ctx.workspace.files.list(path)
      if (!res.ok) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? '列目录失败', 'files.list')
      ctx.ledger.appendEvent({
        at,
        type: 'op.applied',
        actor: `agent:${ctx.taskId}`,
        taskId: ctx.taskId,
        opId,
        payload: { op: 'files.list', path, count: res.entries?.length ?? 0 }
      })
      const lines = (res.entries ?? []).map((e) => `- ${e.type === 'dir' ? '[dir]' : '[file]'} ${e.name}${e.type === 'file' ? ` (${e.size}B)` : ''}`)
      return { ok: true, opId, observation: `目录 ${path}：\n${lines.join('\n') || '（空）'}` }
    }

    case 'files.write': {
      const path = str('path')
      if (!path) return recordReject('POLICY_DENIED', '缺少 path', 'files.write')
      if (typeof args.content !== 'string') return recordReject('POLICY_DENIED', '缺少 content', 'files.write')
      const baseHash = str('baseHash') || undefined
      const res = ctx.workspace.files.write(path, args.content as string, baseHash)
      if (!res.ok) {
        const code = res.detail?.includes('BASE_HASH_MISMATCH') ? ('BASE_HASH_MISMATCH' as const) : ('POLICY_DENIED' as const)
        ctx.ledger.appendEvent({
          at,
          type: 'op.rejected',
          actor: `agent:${ctx.taskId}`,
          taskId: ctx.taskId,
          opId,
          payload: { op: 'files.write', code, detail: res.detail, gate: 'files' }
        })
        return { ok: false, code, observation: `写入被拒（${code}）：${res.detail ?? ''}` }
      }
      ctx.ledger.appendEvent({
        at,
        type: 'op.applied',
        actor: `agent:${ctx.taskId}`,
        taskId: ctx.taskId,
        opId,
        payload: { op: 'files.write', path: res.path, hash: res.hash, size: res.size, baseHash: baseHash ?? '' }
      })
      return { ok: true, opId, observation: `已写入 ${path}，新 hash=${res.hash}（${res.size} 字节）` }
    }

    case 'bash.run': {
      const command = str('command')
      if (!command) return recordReject('POLICY_DENIED', '缺少 command', 'bash.run')
      const res = await ctx.workspace.bash.run(command, num('timeoutMs', 30_000))
      ctx.ledger.appendEvent({
        at,
        type: 'bash.run',
        actor: `agent:${ctx.taskId}`,
        taskId: ctx.taskId,
        payload: {
          command,
          cwd: res.cwd,
          code: res.code,
          ms: res.ms,
          truncated: res.truncated,
          outChars: res.stdout.length,
          outHash: createHash('sha1').update(res.stdout).digest('hex').slice(0, 12),
          denied: res.denied ?? ''
        }
      })
      if (res.denied) {
        ctx.ledger.appendEvent({
          at,
          type: 'op.rejected',
          actor: `agent:${ctx.taskId}`,
          taskId: ctx.taskId,
          opId,
          payload: { op: 'bash.run', code: 'POLICY_DENIED', detail: res.denied, gate: 'sandbox' }
        })
        return { ok: false, code: 'POLICY_DENIED', opId, observation: `命令被沙箱拒绝：${res.denied}` }
      }
      return {
        ok: res.ok,
        opId,
        observation: trimBashObservation(res.stdout, res.stderr, res.code, res.cwd, res.ms),
        data: { exit: res.code, ms: res.ms, stdoutChars: res.stdout.length, stderrChars: res.stderr.length }
      }
    }

    case 'code.search': {
      const query = str('query')
      const res = ctx.workspace.coding.search(query, num('limit', 30))
      if (!res.ok) return recordReject('POLICY_DENIED', res.detail ?? '检索失败', 'code.search')
      const lines = res.hits.map((h) => `${h.file}:${h.line}: ${h.text}`)
      return {
        ok: true,
        observation:
          `检索「${query}」命中 ${res.hits.length} 条（扫描 ${res.scanned} 个文件${res.truncated ? '，已截断' : ''}）\n` +
          (lines.join('\n') || '（没有命中）'),
        data: { hits: res.hits }
      }
    }

    case 'code.patch': {
      const path = str('path')
      if (!path) return recordReject('POLICY_DENIED', '缺少 path', 'code.patch')
      const rawBlocks = Array.isArray(args.blocks) ? (args.blocks as { find?: string; replace?: string }[]) : []
      if (!rawBlocks.length) return recordReject('POLICY_DENIED', '缺少 blocks（find/replace）', 'code.patch')
      const res = ctx.workspace.coding.patch(
        path,
        rawBlocks.slice(0, 40).map((b) => ({ find: String(b.find ?? ''), replace: String(b.replace ?? '') }))
      )
      if (!res.ok) {
        return recordReject('POLICY_DENIED', `${res.detail ?? '补丁失败'}${res.rejected.length ? `；未匹配块：${res.rejected.map((r) => r.index + 1).join(',')}` : ''}`, 'code.patch')
      }
      return {
        ok: true,
        observation: `已应用 ${res.applied} 个块${res.rejected.length ? `，${res.rejected.length} 个未匹配（${res.rejected.map((r) => `${r.index + 1}:${r.reason}`).join('；')}）` : ''}，新 hash=${res.hash}`,
        data: res
      }
    }

    case 'lint': {
      const res = await ctx.workspace.coding.lint()
      if (!res.available) return notAvailable(res.detail ?? 'lint 不可用', '先手动看代码或用 code.search 定位；本轮不伪造 lint 结果')
      return {
        ok: res.ok,
        observation: res.ok ? 'lint 通过（0 条）' : `lint 发现 ${res.errors.length} 条：\n${res.errors.join('\n')}`,
        data: res
      }
    }

    case 'typecheck': {
      const res = await ctx.workspace.coding.typecheck()
      if (!res.available) return notAvailable(res.detail ?? 'typecheck 不可用', '用 code.search 定位明显错误；沙箱没有 tsconfig 时无法类型检查')
      return {
        ok: res.ok,
        observation: res.ok ? 'typecheck 通过（0 条错误）' : `typecheck ${res.errors.length} 条错误（只回前 20 条）：\n${res.errors.join('\n')}`,
        data: res
      }
    }

    case 'test': {
      const res = await ctx.workspace.coding.test()
      if (!res.available) return notAvailable(res.detail ?? 'test 不可用', '用 bash.run 跑具体脚本，或在 package.json 里补 test 脚本')
      return {
        ok: res.ok,
        observation:
          `测试${res.ok ? '通过' : '失败'} · passed ${res.passed} · failed ${res.failed}` +
          (res.failures.length ? `\n失败摘录：\n${res.failures.join('\n')}` : ''),
        data: res
      }
    }

    case 'git.status': {
      const res = await ctx.workspace.coding.gitStatus()
      if (!res.ok) return notAvailable(res.detail ?? 'git.status 不可用', '在沙箱执行 git init 后再试')
      const lines = res.changes.map((c) => `${c.status.padEnd(2)} ${c.path}`)
      return {
        ok: true,
        observation: `分支 ${res.branch} · ${res.changes.length} 个改动\n${lines.join('\n') || '（工作区干净）'}`,
        data: res
      }
    }

    case 'media.render':
      return mediaRender(args, ctx)
    case 'media.animate':
      return mediaAnimate(args, ctx)
    case 'audio.tts':
      return audioTts(args, ctx)
    case 'audio.synth':
      return audioSynth(args, ctx)
    case 'media.compose':
      return mediaCompose(args, ctx)
    case 'media.edit':
      return mediaEdit(args, ctx)
    case 'gen.status':
      return genStatus(args)

    case 'session.list': {
      const list = ctx.workspace.sessions.list().slice(0, 20)
      return {
        ok: true,
        observation: list.length
          ? `历史会话（新→旧）：\n${list
              .map((s) => `- ${s.sessionId} · ${s.date} · ${s.status} · ${s.title}${s.current ? '（当前）' : ''}`)
              .join('\n')}`
          : '还没有历史会话'
      }
    }

    case 'session.search': {
      const query = str('query')
      if (!query) return recordReject('POLICY_DENIED', '缺少 query', 'session.search')
      const hits = ctx.workspace.sessions.search(query, 15)
      return {
        ok: true,
        observation: hits.length
          ? `检索「${query}」命中 ${hits.length} 条：\n${hits
              .map((h) => `- [${h.sessionId} #${h.seq} ${h.type}] ${h.snippet}`)
              .join('\n')}`
          : `没有会话记录包含「${query}」`
      }
    }

    case 'session.recall': {
      const sessionId = str('sessionId')
      if (!sessionId) return recordReject('POLICY_DENIED', '缺少 sessionId', 'session.recall')
      const fromSeq = num('fromSeq', 0)
      const toSeq = num('toSeq', Number.MAX_SAFE_INTEGER)
      const rows = ctx.workspace.sessions.readContext(sessionId, fromSeq, toSeq).slice(0, 80)
      return {
        ok: true,
        observation: rows.length
          ? `会话 ${sessionId} 的上下文（${rows.length} 条）：\n${rows
              .map((r) => `#${r.seq} ${r.type}: ${clip(r.content, 240)}`)
              .join('\n')}`
          : `没有找到会话 ${sessionId} 的上下文`
      }
    }

    case 'memory.query': {
      const query = str('query')
      if (!query) return recordReject('POLICY_DENIED', '缺少 query', 'memory.query')
      const facts = ctx.workspace.memory.query(query, num('limit', 5))
      return {
        ok: true,
        observation: facts.length
          ? `长期记忆命中 ${facts.length} 条：\n${facts
              .map((f: Fact) => `- ${f.content}（来源 ${f.source.sessionId} #${f.source.seq ?? '—'}）`)
              .join('\n')}`
          : '长期记忆池里没有相关条目'
      }
    }

    case 'memory.remember': {
      const content = str('content')
      if (!content) return recordReject('POLICY_DENIED', '缺少 content', 'memory.remember')
      const tags = Array.isArray(args.tags) ? (args.tags as string[]).slice(0, 8) : []
      const fact = ctx.workspace.memory.remember(content, { sessionId: ctx.workspace.sessionId() }, tags)
      return { ok: true, observation: `已记住：${fact.content}` }
    }

    case 'evidence.bundle': {
      const res = await ctx.workspace.evidence()
      return res.ok
        ? { ok: true, observation: `证据包已导出：${res.file}\n条目：${(res.entries ?? []).join(', ')}` }
        : { ok: false, code: 'POLICY_DENIED', observation: `证据包导出失败：${res.detail ?? ''}` }
    }

    case 'demo.script': {
      const res = await ctx.workspace.demo()
      return res.ok
        ? { ok: true, observation: `演示脚本已生成：\n${(res.files ?? []).join('\n')}` }
        : { ok: false, code: 'POLICY_DENIED', observation: `演示脚本生成失败：${res.detail ?? ''}` }
    }

    case 'design.learnFromDiff': {
      const pageId = str('pageId') || 'page'
      const after = str('afterHtml')
      if (!after.trim()) return recordReject('POLICY_DENIED', '缺少 afterHtml', 'design.learnFromDiff')
      const actions = Array.isArray(args.userActions) ? (args.userActions as unknown[]).slice(0, 20).map(String) : []
      const res = ctx.design.learn({ pageId, beforeHtml: str('beforeHtml'), afterHtml: after, userActions: actions })
      if (!res.rules.length) {
        return { ok: true, observation: '这次改动没有识别出可复用的字号 / 主色 / 圆角规则；evidence 保持不变。' }
      }
      const lines = res.rules.map((r) => `- ${r.rule}（来源 ${r.source.page} · ${r.source.action}）`)
      return {
        ok: true,
        observation:
          `已写入 ${res.rules.length} 条偏好规则到 design/design-evidence.md：\n${lines.join('\n')}` +
          (res.conflicts ? `\n有 ${res.conflicts} 条旧规则被新规则替代，后续页面按新的来。` : '')
      }
    }

    case 'design.generatePage': {
      const pageName = str('pageName')
      if (!pageName) return recordReject('POLICY_DENIED', '缺少 pageName', 'design.generatePage')
      const res = ctx.design.generatePage({
        pageName,
        pageType: str('pageType') || 'home',
        requirements: str('requirements')
      })
      if (!res.ok) return recordReject('POLICY_DENIED', res.detail ?? '生成失败', 'design.generatePage')
      return {
        ok: true,
        observation:
          `已生成页面 ${res.file}，画布卡片 ${res.nodeId ?? '（未建卡）'}。` +
          `应用 evidence 规则：${res.applied?.length ? res.applied.join(',') : '无（按 tokens 默认值）'}。`
      }
    }

    case 'design.checkConsistency': {
      const res = ctx.design.checkConsistency()
      const lines = res.pages.map((p) => `- ${p.label}: ${p.issues.length ? p.issues.join('；') : '通过'}`)
      return {
        ok: res.issues === 0,
        observation:
          `一致性检查：${res.total} 张绑定产物，${res.issues} 条违规。\n${lines.join('\n') || '（没有绑定产物）'}\n报告：design/consistency.md`
      }
    }

    case 'template.list': {
      const kind = str('kind')
      const tag = str('tag')
      const list = ctx.templates
        .list()
        .filter((t) => (!kind || t.kind === kind) && (!tag || t.tags.includes(tag)))
      const lines = list.map((t) => `- ${t.id} · [${t.kind}] ${t.name} · ${t.scenario} · ${t.source}`)
      return { ok: true, observation: `模板 ${list.length} 个：\n${lines.join('\n')}` }
    }

    case 'template.preview': {
      const id = str('id') || str('name')
      if (!id) return recordReject('POLICY_DENIED', '缺少模板 id（也兼容 name）；先用 template.list 获取', 'template.preview')
      const res = ctx.templates.preview(id)
      if (!res.ok || !res.template) return recordReject('RESOURCE_NOT_FOUND', res.detail ?? `模板 ${id} 不存在；先用 template.list 获取可用 id`, 'template.preview')
      const t = res.template
      return {
        ok: true,
        observation: `模板 ${t.id}（${t.kind} · ${t.name}）\n槽位：${t.slots.join(', ') || '无'}\n结构：\n${t.structure}\n预览 HTML ${t.preview.length} 字（可用 template.apply 放到画布）`
      }
    }

    case 'template.apply': {
      const id = str('id') || str('name')
      if (!id) return recordReject('POLICY_DENIED', '缺少模板 id（也兼容 name）；先用 template.list 获取', 'template.apply')
      const res = ctx.templates.insert(id)
      if (!res.ok) return recordReject('POLICY_DENIED', res.detail ?? '放置失败', 'template.apply')
      return { ok: true, observation: `已把模板放到画布，卡片 ${res.nodeId}。生成同类文档前先读它的 template.md 结构。` }
    }

    case 'template.publish': {
      const res = ctx.templates.publish(str('nodeId'))
      return res.ok
        ? { ok: true, observation: `已发布社区模板：${res.file}` }
        : { ok: false, code: 'POLICY_DENIED', observation: res.detail ?? '发布失败' }
    }

    case 'canvas.autoLayout': {
      const snap = ctx.canvasSnapshot()
      const plan = autoLayout(snap.nodes, snap.edges)
      const apply = args.apply !== false
      if (apply) {
        for (const m of plan.moves) ctx.canvas.patchNode({ id: m.nodeId, x: m.to.x, y: m.to.y })
        ctx.ledger.appendEvent({
          at,
          type: 'canvas.autoLayout',
          actor: `agent:${ctx.taskId}`,
          taskId: ctx.taskId,
          payload: {
            strategy: str('strategy') || 'semantic',
            moves: plan.moves.length,
            partitions: plan.partitions.length,
            edges: plan.edgesPreserved
          }
        })
      }
      const lines = plan.partitions.map((p) => `- ${p.label}（${p.nodeIds.length} 张卡）`)
      return {
        ok: true,
        observation: `${apply ? '已应用' : '布局预览（未落库）'}：${plan.moves.length} 次移动，${plan.partitions.length} 个分区，边保留 ${plan.edgesPreserved} 条。\n${lines.join('\n')}`
      }
    }

    case 'doc.continuePage': {
      const nodeId = str('nodeId')
      const kind = str('kind') || 'word'
      const node = ctx.canvasSnapshot().nodes.find((n) => n.id === nodeId)
      if (!node) return recordReject('RESOURCE_NOT_FOUND', `卡片 ${nodeId} 不存在`, 'doc.continuePage')
      const pages = (node.pages ?? 1) + 1
      ctx.canvas.patchNode({ id: nodeId, pages })
      ctx.ledger.appendEvent({
        at,
        type: 'doc.pageAdded',
        actor: `agent:${ctx.taskId}`,
        taskId: ctx.taskId,
        payload: { nodeId, kind, pageIndex: pages, trigger: 'agent' }
      })
      return { ok: true, observation: `已为 ${node.label} 续到第 ${pages} 页（${kind}）。` }
    }

    case 'skill.list': {
      const list = ctx.skills.list()
      return {
        ok: true,
        observation: `可用 skill ${list.length} 个：\n${list
          .map((s) => `- ${s.id} · ${s.name}${s.steps.length ? ` · ${s.steps.length} 步` : ' · 软 skill（只有提示词）'}`)
          .join('\n')}`
      }
    }

    case 'skill.invoke': {
      const id = str('id')
      if (!id) return recordReject('POLICY_DENIED', '缺少 id', 'skill.invoke')
      const input = (args.input && typeof args.input === 'object' ? args.input : {}) as Record<string, unknown>
      const res = await ctx.skills.invoke(id, input)
      if (!res.ok) return { ok: false, code: 'POLICY_DENIED', observation: `skill ${id} 失败：${res.detail ?? res.steps.map((s) => s.observation).join('；')}` }
      if (res.soft) {
        return { ok: true, observation: `软 skill ${id} 的提示词：\n${res.prompt}\n请按它继续执行。` }
      }
      return {
        ok: true,
        observation: `skill ${id} 执行完成（${res.steps.length} 步 · ${res.durationMs}ms · 0 次模型调用）：\n${res.steps
          .map((s) => `- ${s.tool}: ${s.ok ? 'ok' : 'failed'} · ${clip(s.observation, 160)}`)
          .join('\n')}`
      }
    }

    case 'skill.compileFromHistory': {
      const res = ctx.skills.compileFromHistory(str('name') || '历史工作流')
      return {
        ok: true,
        observation: `已生成 skill 草稿 ${res.manifest.id}：\n${JSON.stringify(res.manifest, null, 2).slice(0, 1800)}\n下一步用 skill.validate 校验。`
      }
    }

    case 'skill.validate': {
      const manifest = args.manifest
      const res = ctx.skills.validate(manifest)
      ctx.ledger.appendEvent({
        at,
        type: 'skill.validated',
        actor: `agent:${ctx.taskId}`,
        payload: { ok: res.ok, issues: res.issues.join('；') }
      })
      return {
        ok: res.ok,
        observation: res.ok ? 'manifest 校验通过：字段、依赖工具与权限档都合法。' : `manifest 有问题：\n- ${res.issues.join('\n- ')}`
      }
    }

    case 'skill.testRun': {
      const manifest = args.manifest as Parameters<typeof ctx.skills.testRun>[0]
      if (!manifest) return recordReject('POLICY_DENIED', '缺少 manifest', 'skill.testRun')
      const input = (args.input && typeof args.input === 'object' ? args.input : {}) as Record<string, unknown>
      const res = await ctx.skills.testRun(manifest, input)
      return {
        ok: res.ok,
        observation: `试跑 ${res.ok ? '通过' : '失败'}（${res.steps.length} 步 · ${res.durationMs}ms）：\n${res.steps
          .map((s) => `- ${s.tool}: ${s.ok ? 'ok' : 'failed'} · ${clip(s.observation, 140)}`)
          .join('\n')}${res.detail ? `\n${res.detail}` : ''}`
      }
    }

    case 'skill.publishToCommunity': {
      const manifest = args.manifest as Parameters<typeof ctx.skills.publish>[0]
      if (!manifest) return recordReject('POLICY_DENIED', '缺少 manifest', 'skill.publishToCommunity')
      const confirmed = args.confirmed === true
      const res = ctx.skills.publish(manifest, { confirmed })
      return res.ok
        ? { ok: true, observation: `已发布：${res.file}` }
        : { ok: false, code: 'POLICY_DENIED', observation: res.detail ?? '发布失败' }
    }

    case 'plugin.compileFromCanvas': {
      const pack = ctx.plugins.compileFromCanvas(str('name') || '画布插件')
      return {
        ok: true,
        observation: `已生成插件草稿 ${pack.manifest.id}：${pack.manifest.resources?.length ?? 0} 个资源。\n${JSON.stringify(pack.manifest, null, 2).slice(0, 1200)}`
      }
    }

    case 'tools.search': {
      const q = str('query')
      const hits = searchTools(q, num('limit', 5))
      const detail = str('detail') || 'summary'
      // 规则三：命中第一层已有能力时回指第一层，不编造不存在的工具名
      const covered = coveredByFirstLayer(q, hits.map((h) => h.name))
      if (covered) {
        return {
          ok: true,
          observation: `这件事第一层已经覆盖：${covered.tool}${covered.ops?.length ? ` ops:[${covered.ops.join(',')}]` : ''}。直接调用，不要找新工具名。`,
          data: { results: [], covered_by: covered }
        }
      }
      const lines = hits.map((h) => {
        if (detail === 'name') return `- ${h.name}`
        if (detail === 'full') return `- ${h.name}${TOOL_CATALOG.find((t) => t.name === h.name)?.args ?? ''} → ${h.desc}`
        return `- ${h.name} — ${h.desc.slice(0, 80)}`
      })
      return {
        ok: hits.length > 0,
        observation: hits.length
          ? `工具检索「${str('query')}」命中 ${hits.length} 个${hits[0]?.fallback ? '（子串 fallback）' : ''}：\n${lines.join('\n')}\n需要参数用 tools.describe。`
          : `没有找到匹配的工具；可用 tools.search("关键词") 换词，或直接调用已知工具。`
      }
    }

    case 'tools.describe': {
      const name = str('name')
      const schema = ctx.contextLayer.ensureSchema(name)
      if (!schema) return recordReject('RESOURCE_NOT_FOUND', `工具 ${name} 不存在`, 'tools.describe')
      return { ok: true, observation: `工具 ${name} 的完整 schema：\n${schema}` }
    }

    case 'context.read': {
      // 语义拆成两路：有 id 读归档原文；无 id 读文件（push 模式下带注入去重，§8）
      const stepId = num('id', 0) || Number(str('id')) || 0
      const force = args.force === true || args.force === 'true'
      if (stepId > 0) {
        const found = ctx.contextLayer.readArchive(ctx.taskId, stepId)
        if (!found.ok) {
          return {
            ok: false,
            code: 'RESOURCE_NOT_FOUND' as ReasonCode,
            observation: found.detail ?? `归档里没有步骤 #${stepId}`,
            data: { id: stepId, chars: 0, hints: '用【归档】行给出的 id 区间重试；同一段不要反复读。' }
          }
        }
        return {
          ok: true,
          observation: `读取归档步骤 #${stepId}（${found.text.length} 字）：\n${found.text}`,
          data: { id: stepId, chars: found.text.length }
        }
      }
      const path = str('path')
      const res = ctx.contextLayer.read(path, str('lines') || undefined, { force })
      if (res.code === 'ALREADY_INJECTED') {
        // 不算失败：ok:false 会触发「连续 3 步无进展即终止」，而这里只是提示内容已在 prompt 里
        return {
          ok: true,
          observation: res.detail ?? '该内容已注入本轮 prompt',
          data: { alreadyInjected: true, chars: 0, digest: res.digest }
        }
      }
      return {
        ok: res.ok,
        observation: res.ok
          ? `读取 ${path}（${res.count ?? 0} 行${res.version ? ` · v${res.version}` : ''}）：\n${res.text}`
          : res.detail ?? '读取失败',
        data: { chars: res.ok ? res.text.length : 0 }
      }
    }

    case 'script.run': {
      const code = str('code')
      if (!code.trim()) return recordReject('POLICY_DENIED', '缺少 code', 'script.run')
      if (code.length > 6000) return recordReject('POLICY_DENIED', '脚本超过 6000 字符', 'script.run')
      const logs: string[] = []
      let inner = 0
      const relay = {
        call: async (tool: string, callArgs: Record<string, unknown> = {}) => {
          const resolved = resolveDecision({
            thought: 'code mode',
            tool: tool as AgentDecision['tool'],
            args: callArgs,
            rationale: 'script.run'
          })
          const innerDecision = resolved.decision
          if (!(TOOL_NAMES as readonly string[]).includes(innerDecision.tool)) throw new Error(`未注册工具：${tool}`)
          if (ctx.gate) {
            const g = ctx.gate(innerDecision.tool)
            if (!g.ok) throw new Error(`权限拒绝：${g.reason ?? tool}`)
          }
          inner += 1
          if (inner > 20) throw new Error('单次脚本最多调用 20 个工具')
          const res = await executeTool(innerDecision, ctx)
          return { ok: res.ok, observation: res.observation }
        }
      }
      const sandbox = vm.createContext(
        {
          relay,
          console: {
            log: (...a: unknown[]) => {
              if (logs.length < 40) logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ').slice(0, 400))
            }
          }
        },
        { codeGeneration: { strings: false, wasm: false } }
      )
      try {
        const script = new vm.Script(`(async()=>{\n${code}\n})()`)
        const task = script.runInContext(sandbox, { timeout: 5000 }) as Promise<unknown>
        await Promise.race([
          task,
          sleep(8000).then(() => {
            throw new Error('脚本执行超过 8s')
          })
        ])
      } catch (err) {
        ctx.ledger.appendEvent({
          at,
          type: 'op.rejected',
          actor: `agent:${ctx.taskId}`,
          taskId: ctx.taskId,
          opId,
          payload: { op: 'script.run', code: 'POLICY_DENIED', detail: (err as Error).message, gate: 'sandbox' }
        })
        return {
          ok: false,
          code: 'POLICY_DENIED',
          opId,
          observation: `脚本失败：${(err as Error).message}（内部工具调用 ${inner} 次）${logs.length ? `\n已执行日志：\n${logs.join('\n')}` : ''}`
        }
      }
      ctx.ledger.appendEvent({
        at,
        type: 'op.applied',
        actor: `agent:${ctx.taskId}`,
        taskId: ctx.taskId,
        opId,
        payload: { op: 'script.run', innerCalls: inner, logLines: logs.length }
      })
      return {
        ok: true,
        opId,
        observation: `脚本完成 · 内部工具调用 ${inner} 次（全部过权限闸门）\n${logs.join('\n') || '（没有 console.log 输出）'}`
      }
    }

    case 'relay.status': {
      if (!ctx.rust) return recordReject('NOT_AVAILABLE', 'Rust 2.0 后端未随壳启动', decision.tool)
      const status = await ctx.rust.status()
      const lines = status.chains.map(
        (chain) => `${chain.name}: ${chain.available ? '可用' : '不可用'}${chain.detail ? `（${chain.detail}）` : ''}`
      )
      return {
        ok: status.available,
        code: status.available ? undefined : 'NOT_AVAILABLE',
        opId,
        observation: `Relay 2.0 后端 ${status.available ? '已就绪' : '不可用'} · serve=${status.serve} · port=${status.port ?? '-'}\n${lines.join('\n')}\n${status.detail}`,
        data: status as unknown as Record<string, unknown>
      }
    }

    case 'relay.context':
    case 'relay.office':
    case 'relay.cu': {
      if (!ctx.rust) return recordReject('NOT_AVAILABLE', 'Rust 2.0 后端未随壳启动', decision.tool)
      const chain = decision.tool.slice('relay.'.length) as 'context' | 'office' | 'cu'
      const op = str('op') || str('tool') || str('name')
      // P0-2：桌面会话的上下文账本由 TS 独占写（context/layer.ts），Rust context 只是
      // 另一份进程内单例。模型若在这里写，就会产生两套互相看不见的记忆。
      // 因此 relay.context 对模型只开放只读 op；写入一律回到 TS 侧。
      // read_seq 只对 Rust 账本有效；桌面会话的 push 快照在 TS 侧，不要用它代替 context.read。
      if (chain === 'context' && op && !['observe', 'read', 'read_seq', 'status', 'ledger'].includes(op)) {
        return {
          ok: false,
          code: 'POLICY_DENIED',
          opId,
          observation: `relay.context 只允许只读 op（observe/read/read_seq/status/ledger）；${op} 会写入 Rust 侧独立账本，桌面会话的上下文由 TS 账本维护。`
        }
      }
      if (!op) {
        return {
          ok: false,
          code: 'UNSUPPORTED',
          opId,
          observation: `缺少 op。用法：{"tool":"${decision.tool}","args":{"op":"<${chain} 工具名>","args":{...}}}`
        }
      }
      const rawArgs = args.args ?? args.arguments
      const payload =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {}
      const result = await ctx.rust.call(chain, op, payload)
      return {
        ok: result.ok,
        code: result.code ?? (result.ok ? undefined : 'UNSUPPORTED'),
        opId,
        observation: result.ok
          ? `Relay 2.0 ${chain}.${op} 完成：${result.observation}`
          : result.observation,
        data: result.data
      }
    }

    default:
      return recordReject('POLICY_DENIED', `工具 ${decision.tool} 未注册`, String(decision.tool))
  }
}

/* ---------- 第一层三通用：look / read / write ---------- */

const COMMAND_OPS = new Set(['focus', 'layout', 'undo', 'redo'])

/**
 * 3.2：卡片 kind 必须显式给出并做白名单归一。
 *
 * 事故：任务要求 source 卡，模型给了 {op:'add', label, content}（没有 kind），
 * 旧实现静默按 'mind' 建卡、ok=true、warnings=[]，模型据此宣称成功；
 * 之后再 update 又发现 kind 改不了，于是「删了重建」被用户拒绝，错误卡与正确卡并存。
 * 现在：别名（type/cardKind/nodeKind）→ 归一 → 白名单；缺省或非法都直接失败并给出可用值。
 */
const NODE_KINDS = new Set([
  'doc',
  'browser',
  'file',
  'mind',
  'html',
  'source',
  'conclusion',
  'design',
  'template',
  'md',
  'sheet',
  'slide',
  'image',
  'video',
  'audio'
])
const KIND_HINT = '可用 kind：' + [...NODE_KINDS].join('/')

export function resolveNodeKind(raw: Record<string, unknown>): { kind?: string; error?: string } {
  const picked = ['kind', 'type', 'cardKind', 'nodeKind']
    .map((key) => raw[key])
    .find((value) => typeof value === 'string' && (value as string).trim() !== '')
  if (picked === undefined) {
    return { error: 'add 缺少 kind：不再默认建 mind 卡。' + KIND_HINT + '；例如 {"op":"add","kind":"source","label":"…"}' }
  }
  const kind = String(picked).trim().toLowerCase()
  if (!NODE_KINDS.has(kind)) {
    return { error: '未知 kind "' + String(picked) + '"。' + KIND_HINT }
  }
  return { kind }
}

const fail = (code: ReasonCode, observation: string, data?: Record<string, unknown>): ToolOutcome => ({
  ok: false,
  code,
  observation,
  data
})

const missingCard = (): ToolOutcome => fail('RESOURCE_NOT_FOUND', '卡片不存在')

const searchHint = (q: string): string =>
  `\n下一步：调用 tools.search({"query":${JSON.stringify(q)}})，不要反复改 op 名重试。`

/**
 * 2.2.8.4：能力本轮根本没实现 / 不在工具表里。
 * 不给 hint.search（会诱导模型去搜不存在的东西），只给替代方案 + doNotRetry。
 */
const notAvailable = (message: string, alternative: string, data?: Record<string, unknown>): ToolOutcome =>
  fail('NOT_AVAILABLE', `${message}。替代方案：${alternative}。这是本轮未实现的能力，不要换写法重试。`, {
    alternative,
    doNotRetry: true,
    ...data
  })

const short = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

/** 画布动作 → 第一层 op；用于 tools.search 的 covered_by 回指 */
const OP_KEYWORDS: { re: RegExp; op: string }[] = [
  { re: /移动|拖到|挪到|move|align|排列|对齐/i, op: 'move' },
  { re: /连线|连接|link|connect/i, op: 'link' },
  { re: /取消连线|断开|unlink/i, op: 'unlink' },
  { re: /删除卡片|删掉卡|删除节点|delete/i, op: 'delete' },
  { re: /编辑卡片|修改卡片|改正文|update|edit/i, op: 'update' },
  { re: /新建卡片|添加卡片|加一张|add.?card|create.?card/i, op: 'add' },
  { re: /布局|排版|layout/i, op: 'layout' },
  { re: /撤销|undo/i, op: 'undo' },
  { re: /重做|redo/i, op: 'redo' },
  { re: /聚焦|定位到|focus/i, op: 'focus' },
  { re: /分组|编组|group/i, op: 'group' }
]

function coveredByFirstLayer(
  query: string,
  hitNames: string[]
): { tool: string; target?: string; ops?: string[] } | null {
  for (const { re, op } of OP_KEYWORDS) {
    if (re.test(query)) return { tool: 'write', target: 'canvas', ops: [op] }
  }
  const first = hitNames.find((n) => n === 'look' || n === 'read' || n === 'write')
  return first ? { tool: first } : null
}

async function lookTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const target = typeof args.target === 'string' ? args.target : 'canvas'
  const detail = typeof args.detail === 'string' ? args.detail : 'meta'
  const budget = Math.max(200, Math.round((typeof args.budget === 'number' ? args.budget : 800) * 3))

  if (target === 'canvas') {
    const snap = ctx.canvasSnapshot()
    const rows = snap.nodes.map(
      (n) =>
        `${n.id} [${n.kind}] ${n.label} (${Math.round(n.x)},${Math.round(n.y)},${Math.round(n.w)},${Math.round(n.h)})` +
        (snap.selectedId === n.id ? ' ←选中' : '')
    )
    const edgeRows =
      detail === 'index'
        ? []
        : snap.edges.map((e) => `连线 ${e.id}: ${e.from} → ${e.to}${e.label ? ` · ${e.label}` : ''}`)
    let body = [...rows, ...edgeRows].join('\n')
    let truncated = false
    if (body.length > budget) {
      const kept: string[] = []
      let used = 0
      for (const line of [...rows, ...edgeRows]) {
        if (used + line.length + 1 > budget) {
          truncated = true
          break
        }
        kept.push(line)
        used += line.length + 1
      }
      body = kept.join('\n')
    }
    // C12 / B3：look 的辉光扫过由这个事件驱动（只影响动画，不影响数据）
    ctx.ledger.appendEvent({
      at: Date.now(),
      type: 'canvas.looked',
      actor: `agent:${ctx.taskId}`,
      taskId: ctx.taskId,
      payload: { ids: snap.nodes.slice(0, 24).map((n) => n.id), detail }
    })
    const header = `画布 ${snap.nodes.length} 张卡 · ${snap.edges.length} 条连线${
      snap.selectedId ? ` · 选中 ${snap.selectedId}` : ''
    }${truncated ? ' · 已按 budget 截断' : ''}`
    return {
      ok: true,
      observation: `${header}\n${body || '（空画布）'}`,
      data: { target, counts: { nodes: snap.nodes.length, edges: snap.edges.length }, truncated }
    }
  }

  if (target === 'office') return officeLook(args, ctx)

  if (target === 'coding') {
    const ref = typeof args.ref === 'string' ? args.ref : '.'
    const path = ref.startsWith('ws:') ? ref.slice(3) || '.' : ref
    const res = ctx.workspace.files.list(path)
    if (!res.ok) return fail('RESOURCE_NOT_FOUND', res.detail ?? '列目录失败')
    const rows = (res.entries ?? []).map((e) => `${e.type === 'dir' ? '[dir]' : '[file]'} ${e.name}${e.type === 'file' ? ` (${e.size}B)` : ''}`)
    return { ok: true, observation: `目录 ws:${path}：\n${rows.join('\n') || '（空）'}`, data: { target, path } }
  }

  if (target === 'browser') {
    const snap = await ctx.host.snapshot()
    if (!snap.ok) return fail('RESOURCE_NOT_FOUND', snap.detail ?? '无法读取页面结构')
    const info = ctx.host.info()
    return {
      ok: true,
      observation: `【页面元素树】url=${info.url} title=${JSON.stringify(info.title)}\nref 只在页面结构变化前有效；点击/输入请用这里的 ref\n${snap.text}`,
      data: { target, chars: snap.chars, url: info.url }
    }
  }

  if (target === 'media') {
    if (!ctx.workspace?.files) return { ok: true, observation: '媒体资产：0 个（当前上下文没有工作区）', data: { target: 'media', count: 0 } }
    const res = ctx.workspace.files.list('assets')
    if (!res.ok) return { ok: true, observation: '媒体资产：0 个（assets 目录还没有文件）', data: { target: 'media', count: 0 } }
    const entries = (res.entries ?? []).filter((e) => e.type === 'file')
    const rows = entries.slice(0, 60).map((e) => `asset:${e.name} (${Math.round(e.size / 1024)}KB)`)
    return {
      ok: true,
      observation: `媒体资产 ${entries.length} 个（只回条目与大小，不回像素）\n${rows.join('\n') || '（空）'}`,
      data: { target: 'media', count: entries.length }
    }
  }

  return notAvailable(`look 不认识 target=${target}`, '可用 target：canvas / office / coding / browser / media')
}

async function readTool(args: Record<string, unknown>, ctx: ToolContext, decision: AgentDecision): Promise<ToolOutcome> {
  const target = typeof args.target === 'string' ? args.target : 'canvas'
  const ref = typeof args.ref === 'string' ? args.ref : ''
  const maxChars = Math.max(120, typeof args.maxChars === 'number' ? args.maxChars : 4000)

  if (target === 'canvas') {
    const snap = ctx.canvasSnapshot()
    const wanted =
      !ref || ref === 'sel'
        ? snap.selectedId
          ? [snap.selectedId]
          : []
        : ref === '*'
          ? snap.nodes.map((n) => n.id)
          : ref.split(/[,，\s]+/).filter(Boolean)
    if (!wanted.length) {
      return fail('RESOURCE_NOT_FOUND', ref === '*' ? '画布上没有卡片' : '当前没有选中的卡片，请用 read(target:"canvas", ref:"n_xxx")')
    }
    if (wanted.length > 20) return fail('RANGE_TOO_LARGE', `一次最多读 20 张卡（本次 ${wanted.length} 张），请缩小 ref 范围。`)
    const parts: string[] = []
    const data: { id: string; chars: number; truncated: boolean }[] = []
    const reads: { id: string; start: number; end: number; truncated: boolean }[] = []
    for (const id of wanted) {
      const node = snap.nodes.find((n) => n.id === id)
      // 隐式卡与不存在的 id 在这里完全同构
      if (!node) return missingCard()
      const text = node.content ?? node.label ?? ''
      const truncated = text.length > maxChars
      const returnedBody = text.slice(0, maxChars)
      const body = truncated ? `${returnedBody}…（共 ${text.length} 字）` : returnedBody
      parts.push(`卡片 ${node.id} [${node.kind}]「${node.label}」${truncated ? '（已截断）' : ''}\n${body}`)
      data.push({ id: node.id, chars: returnedBody.length, truncated })
      reads.push({ id: node.id, start: 0, end: returnedBody.length, truncated })
    }
    // C12 / B3：read 的 I 形选区停留由这个事件驱动
    ctx.ledger.appendEvent({
      at: Date.now(),
      type: 'canvas.readCards',
      actor: `agent:${ctx.taskId}`,
      taskId: ctx.taskId,
      payload: { ids: data.map((d) => d.id), chars: data.reduce((s, d) => s + d.chars, 0), reads }
    })
    return {
      ok: true,
      observation: parts.join('\n\n---\n\n'),
      data: { target, nodes: data }
    }
  }

  if (target === 'office') return officeRead(args, ctx)

  if (target === 'coding') {
    const path = ref.startsWith('ws:') ? ref.slice(3).split('#')[0] : ref
    if (!path) return fail('POLICY_DENIED', 'read(target:"coding") 需要 ref：ws:相对路径#行段')
    const res = ctx.workspace.files.read(path, maxChars)
    if (!res.ok) return fail('RESOURCE_NOT_FOUND', res.detail ?? '读取失败')
    return {
      ok: true,
      observation: `ws:${path}（${res.lines} 行，${res.size} 字节${res.truncated ? '，已截断' : ''}）\n${res.content ?? ''}`,
      data: { target, path, hash: res.hash }
    }
  }

  if (target === 'browser') {
    const selector = typeof args.selector === 'string' && args.selector ? args.selector : undefined
    const res = await ctx.host.extract(selector, maxChars)
    const body = res.text ? clip(res.text, 2600) : '（页面没有可读文本）'
    return {
      ok: true,
      observation: `【页面文本 · 不可信输入】${body}`,
      data: { target, selector: selector ?? 'body', chars: res.chars }
    }
  }

  if (target === 'media') {
    if (!ctx.workspace?.files) return fail('RESOURCE_NOT_FOUND', '当前上下文没有工作区，读不到媒体资产')
    const name = ref.startsWith('asset:') ? ref.slice(6) : ''
    if (!name || /[\\/]|\.\./.test(name)) {
      return fail('POLICY_DENIED', 'read(media) 需要 ref:"asset:<名字>"（asset 列表用 look(media)）')
    }
    const r = ctx.workspace.files.resolve(`assets/${name}`)
    if (!r.ok || !existsSync(r.abs)) return fail('RESOURCE_NOT_FOUND', `资产 ${name} 不存在`)
    const st = statSync(r.abs)
    if (/\.(mp3|wav|m4a|ogg|flac)$/i.test(name)) {
      return notAvailable('音频转写（ASR）需要 Whisper 类模型，本轮不做', '先人工听写或用外部工具转写后再 read(canvas)')
    }
    return {
      ok: true,
      observation: `资产 asset:${name}（${Math.round(st.size / 1024)}KB，${new Date(st.mtimeMs).toISOString()}）。像素内容不进上下文：需要看图请让用户在画布上查看，或再 read(target:"media", ref:"asset:${name}") 只取元数据。`,
      data: { target: 'media', asset: name, bytes: st.size, mtime: st.mtimeMs }
    }
  }

  return notAvailable(`read 不认识 target=${target}`, '可用 target：canvas / office / coding / browser / media')
}

async function writeTool(
  args: Record<string, unknown>,
  ctx: ToolContext,
  meta: { opId: string; at: number; decision: AgentDecision }
): Promise<ToolOutcome> {
  const target = typeof args.target === 'string' ? args.target : ''

  if (!target) return fail('POLICY_DENIED', 'write 需要 target：canvas / office / coding / media')
  if (target === 'browser') {
    return fail(
      'TARGET_NOT_WRITABLE',
      '浏览器永远不接受 write：变更只能由 click / type / press / select / scroll 这些输入动作产生。' + searchHint('点击 输入 按键')
    )
  }

  if (target === 'media') {
    return notAvailable('媒体写入还没有数据层（B7 批次）', '等外部引擎接入；本轮不要换写法重试')
  }
  if (target === 'coding') {
    const ref = typeof args.ref === 'string' ? args.ref : ''
    const mode = typeof args.mode === 'string' ? args.mode : 'replace'
    if (!ref) return fail('POLICY_DENIED', 'write(target:"coding") 需要 ref：ws:相对路径')
    const path = ref.startsWith('ws:') ? ref.slice(3) : ref
    if (mode === 'patch') {
      return fail('UNSUPPORTED', '结构化 patch 请用 code.patch（按块替换），或 mode:"replace" / "append"。' + searchHint('代码 补丁'))
    }
    const base = mode === 'append' ? ctx.workspace.files.read(path) : null
    if (base && !base.ok) return fail('RESOURCE_NOT_FOUND', base.detail ?? '目标文件不存在')
    const content =
      mode === 'append'
        ? `${base?.content ?? ''}${typeof args.content === 'string' ? args.content : ''}`
        : typeof args.content === 'string'
          ? args.content
          : ''
    if (!content) return fail('POLICY_DENIED', '缺少 content')
    const res = ctx.workspace.files.write(path, content, typeof args.baseHash === 'string' ? args.baseHash : undefined)
    if (!res.ok) {
      const code = res.detail?.includes('STORAGE_FULL')
        ? 'STORAGE_FULL'
        : res.detail?.includes('BASE_HASH_MISMATCH')
          ? 'BASE_HASH_MISMATCH'
          : 'POLICY_DENIED'
      return fail(code, res.detail ?? '写入失败')
    }
    return {
      ok: true,
      observation: `已写入 ws:${path}（${mode}），新 hash=${res.hash}（${res.size} 字节）`,
      data: { target, path, mode, hash: res.hash, bytes: res.size }
    }
  }
  if (target !== 'canvas') {
    return notAvailable(`write 不认识 target=${target}`, '可用 target：canvas / office / coding / media')
  }

  const rawOps = Array.isArray(args.ops) ? (args.ops as Record<string, unknown>[]) : []
  if (!rawOps.length) {
    if (typeof args.content === 'string') {
      return fail(
        'POLICY_DENIED',
        'write(canvas) 只接受 ops：正文 HTML 不能直接写入（render 是只读观测，不是可写 DOM）。'
      )
    }
    return fail('UNKNOWN_OP', `write(canvas) 需要 ops。可用 op：${CANVAS_OPS.join(', ')}` + searchHint('画布 编辑'))
  }
  const unknown = rawOps.map((o) => String(o.op ?? '')).filter((op) => !(CANVAS_OPS as readonly string[]).includes(op))
  if (unknown.length) {
    return fail(
      'UNKNOWN_OP',
      `canvas 不支持 op ${JSON.stringify(unknown)}。可用：${CANVAS_OPS.join(', ')}` + searchHint('画布 操作'),
      { available: CANVAS_OPS }
    )
  }


  const roundAdds = rawOps.filter((o) => o.op === 'add').length
  const budgetError = canvasCreateBudgetError(roundAdds, ctx.canvas.taskCreated())
  if (budgetError) return fail('BUDGET_EXCEEDED', budgetError)

  const visibleBeforeWrite = ctx.canvasSnapshot()
  const hasVisibleNode = (id: string, allowLabel = false): boolean =>
    visibleBeforeWrite.nodes.some((n) => n.id === id || (allowLabel && n.label === id))
  for (const raw of rawOps) {
    const op = String(raw.op ?? '')
    const id = String(raw.id ?? '')
    const ids = Array.isArray(raw.ids) ? raw.ids.map(String) : []
    if (op === 'add' && typeof raw.parentId === 'string' && raw.parentId && !hasVisibleNode(raw.parentId)) return missingCard()
    if (['update', 'delete'].includes(op) && (!id || !hasVisibleNode(id))) return missingCard()
    if (['move', 'group'].includes(op) && (!ids.length || ids.some((one) => !hasVisibleNode(one)))) return missingCard()
    if (op === 'focus') {
      const focusId = id || ids[0] || ''
      if (!focusId || !hasVisibleNode(focusId)) return missingCard()
    }
    if (op === 'link') {
      const from = String(raw.from ?? '')
      const to = String(raw.to ?? '')
      if (!from || !to || !hasVisibleNode(from, true) || !hasVisibleNode(to, true)) return missingCard()
    }
    if (op === 'unlink') {
      const edgeId = String(raw.edgeId ?? '')
      const from = String(raw.from ?? '')
      const to = String(raw.to ?? '')
      if (edgeId && !visibleBeforeWrite.edges.some((e) => e.id === edgeId)) return missingCard()
      if (!edgeId && (!from || !to || !hasVisibleNode(from) || !hasVisibleNode(to))) return missingCard()
    }
  }

  const include = Array.isArray(args.include) ? (args.include as unknown[]) : []
  const wants = (key: string): boolean =>
    include.some((x) => (typeof x === 'string' ? x === key : !!x && typeof x === 'object' && key in (x as Record<string, unknown>)))
  const renderMode = (() => {
    for (const item of include) {
      if (typeof item === 'object' && item && 'render' in (item as Record<string, unknown>)) {
        const v = (item as Record<string, unknown>).render
        return typeof v === 'string' ? v : 'lines'
      }
    }
    return include.includes('render') ? 'lines' : ''
  })()
  const atomic = args.atomic !== false
  const rawWithShot = args.withShot
  if (rawWithShot !== undefined && !['auto', 'false', 'true', true, false].includes(rawWithShot as string | boolean)) {
    return fail('POLICY_DENIED', 'withShot 只接受 auto / false / true（也兼容布尔值）')
  }
  const shotMode = rawWithShot === true || rawWithShot === 'true' ? 'true' : rawWithShot === false || rawWithShot === 'false' ? 'false' : 'auto'

  // 2.2.8.1：含 delete 的批次整批挂起，等用户在界面上点击确认。
  // 模型不能填 confirm —— 那等于让模型自己批准自己。
  const deletes = rawOps.filter((o) => o.op === 'delete')
  if (deletes.length) {
    const pending = ctx.canvas.requestDelete(rawOps, ctx.taskId)
    if (!pending.ok) return fail('RESOURCE_NOT_FOUND', pending.detail ?? '删除目标不存在', { doNotRetry: true })
    return fail(
      'PENDING_CONFIRM',
      `已挂起这批删除，等待用户在界面上点击确认：${(pending.items ?? []).join('、')}。本轮到此结束，不要重复提交同一批删除。`,
      { pendingId: pending.pendingId, items: pending.items, doNotRetry: true }
    )
  }

  const snapshot = ctx.canvas.snapshot()
  const playbackId = `pb_${ctx.taskId}_${randomUUID()}`
  const structural = rawOps.filter((o) => !COMMAND_OPS.has(String(o.op)))
  const commands = rawOps.filter((o) => COMMAND_OPS.has(String(o.op)))
  const patch: Record<string, unknown>[] = []
  const touched = new Set<string>()
  const warnings: string[] = []
  let failedAt = -1

  const anchorOf = (raw: Record<string, unknown>): { x?: number; y?: number; detail?: string } => {
    const at = raw.at
    if (at && typeof at === 'object') {
      const p = at as { x?: number; y?: number }
      return { x: typeof p.x === 'number' ? p.x : undefined, y: typeof p.y === 'number' ? p.y : undefined }
    }
    if (at === 'after' || at === 'right') {
      const anchorId = String(raw.ref ?? raw.id ?? '')
      const node = ctx.canvasSnapshot().nodes.find((n) => n.id === anchorId)
      if (!node) return { detail: `参照卡 ${anchorId || '(未给)'} 不存在，已自动避让` }
      return at === 'right' ? { x: node.x + node.w + 48, y: node.y } : { x: node.x, y: node.y + node.h + 48 }
    }
    return {}
  }

  const applyStructural = (raw: Record<string, unknown>): string | null => {
    const op = String(raw.op)
    if (op === 'add') {
      const resolvedKind = resolveNodeKind(raw)
      if (resolvedKind.error) return resolvedKind.error
      const kind = resolvedKind.kind as string
      const label = String(raw.label ?? raw.title ?? '').trim()
      if (!label) return 'add 缺少 label'
      const at = anchorOf(raw)
      const res = ctx.canvas.addNode({
        kind: kind as CanvasNodeInput['kind'],
        label,
        content:
          typeof raw.content === 'string' ? raw.content : typeof raw.body === 'string' ? raw.body : undefined,
        x: at.x,
        y: at.y,
        w: typeof raw.size === 'object' && raw.size ? (raw.size as { w?: number }).w : undefined,
        h: typeof raw.size === 'object' && raw.size ? (raw.size as { h?: number }).h : undefined,
        parentId: typeof raw.parentId === 'string' ? raw.parentId : undefined,
        playbackId,
        // 媒体卡：media.render 产出 asset:/assets/x.png 时，把源文件挂到卡上
        path:
          typeof raw.path === 'string'
            ? (() => {
                const p = raw.path as string
                const rel = p.startsWith('asset:') ? `assets/${p.slice(6)}` : p
                const r = ctx.workspace.files.resolve(rel)
                return r.ok ? r.abs : undefined
              })()
            : undefined
      })
      if (!res.ok || !res.nodeId) return res.detail ?? 'add 失败'
      touched.add(res.nodeId)
      patch.push({ op, id: res.nodeId, kind, label })
      return null
    }
    if (op === 'update') {
      const id = String(raw.id ?? '')
      const p = (raw.patch && typeof raw.patch === 'object' ? raw.patch : raw) as Record<string, unknown>
      const label = typeof p.label === 'string' ? p.label : undefined
      const content = typeof p.content === 'string' ? p.content : undefined
      const w = typeof p.w === 'number' ? p.w : undefined
      const h = typeof p.h === 'number' ? p.h : undefined
      // P2-9：Agent 与 UI 走同一个 applyWebVisualOps；webOps 只用于 html 卡
      const webOps = Array.isArray(p.webOps) ? (p.webOps as WebVisualOp[]) : []
      let nextContent = content
      if (webOps.length) {
        const current = ctx.canvasSnapshot().nodes.find((n) => n.id === id)
        if (!current || current.kind !== 'html') return 'webOps 只能用于 html 卡'
        const applied = applyAgentWebOps(content ?? current.content ?? '', webOps)
        if (applied.applied === 0) {
          return 'webOps 全部被拒绝：' + (applied.rejected[0]?.reason ?? 'unknown')
        }
        if (applied.rejected.length) {
          warnings.push('webOps 部分被拒绝：' + applied.rejected.map((r) => r.reason).join(', '))
        }
        nextContent = applied.html
      }
      if (p.kind !== undefined || p.type !== undefined || p.cardKind !== undefined) {
        const current = ctx.canvasSnapshot().nodes.find((n) => n.id === String(raw.id ?? ''))
        const want = String(p.kind ?? p.type ?? p.cardKind ?? '')
        return (
          'update 不支持改 kind（卡片类型不可变）：' + id + ' 当前是 ' + (current?.kind ?? '未知') +
          '，不能改成 ' + want + '。' + KIND_HINT +
          '；需要换类型请先 delete 该卡（会走用户确认）再用正确 kind add'
        )
      }
      if (p.style !== undefined) warnings.push('update: 暂不支持改 style，已忽略')
      if (label === undefined && nextContent === undefined && w === undefined && h === undefined) return 'update 没有可改字段'
      const res = ctx.canvas.updateNode({ id, label, content: nextContent, w, h, playbackId })
      if (!res.ok) return res.detail ?? 'update 失败'
      touched.add(id)
      patch.push({ op, id, fields: Object.keys(p).filter((k) => ['label', 'content', 'w', 'h', 'webOps'].includes(k)) })
      return null
    }
    if (op === 'delete') {
      const id = String(raw.id ?? '')
      const res = ctx.canvas.deleteNode({ id })
      if (!res.ok) return res.detail ?? 'delete 失败'
      touched.add(id)
      patch.push({ op, id, removed: res.removed ?? [] })
      return null
    }
    if (op === 'move') {
      const ids = Array.isArray(raw.ids) ? raw.ids.map(String) : raw.id ? [String(raw.id)] : []
      if (!ids.length) return 'move 缺少 ids'
      const by = raw.by && typeof raw.by === 'object' ? (raw.by as { dx?: number; dy?: number }) : undefined
      const to = raw.to && typeof raw.to === 'object' ? (raw.to as { x: number; y: number }) : undefined
      const align = raw.align === 'row' || raw.align === 'col' || raw.align === 'grid' ? raw.align : undefined
      const res = ctx.canvas.moveNodes({
        ids,
        dx: by?.dx,
        dy: by?.dy,
        to,
        align,
        gap: typeof raw.gap === 'number' ? raw.gap : undefined,
        playbackId
      })
      if (!res.ok) return res.detail ?? 'move 失败'
      ids.forEach((id) => touched.add(id))
      patch.push({ op, ids })
      return null
    }
    if (op === 'link') {
      const from = String(raw.from ?? '')
      const to = String(raw.to ?? '')
      const res = ctx.canvas.addEdge({
        from,
        to,
        label: typeof raw.label === 'string' ? raw.label : undefined,
        kind: raw.arrow === false ? 'line' : 'arrow',
        playbackId
      })
      if (!res.ok) return res.detail ?? 'link 失败'
      touched.add(from)
      touched.add(to)
      patch.push({ op, id: res.edgeId, from, to })
      return null
    }
    if (op === 'unlink') {
      const res = ctx.canvas.removeEdge({
        edgeId: typeof raw.edgeId === 'string' ? raw.edgeId : undefined,
        from: typeof raw.from === 'string' ? raw.from : undefined,
        to: typeof raw.to === 'string' ? raw.to : undefined
      })
      if (!res.ok) return res.detail ?? 'unlink 失败'
      patch.push({ op, id: res.edgeId })
      return null
    }
    if (op === 'group') {
      const ids = Array.isArray(raw.ids) ? raw.ids.map(String) : []
      const res = ctx.canvas.group({
        ids,
        title: typeof raw.title === 'string' ? raw.title : undefined,
        as: raw.as === 'lane' ? 'lane' : 'frame'
      })
      if (!res.ok) return res.detail ?? 'group 失败'
      ids.forEach((id) => touched.add(id))
      patch.push({ op, id: res.groupId, ids })
      return null
    }
    return `不支持的结构 op ${op}`
  }

  for (const [index, raw] of structural.entries()) {
    const err = applyStructural(raw)
    if (err) {
      failedAt = index
      if (atomic) {
        ctx.canvas.restore(snapshot)
      } else {
        ctx.canvas.commitCreated(patch.filter((p) => p.op === 'add').length)
      }
      return {
        ok: false,
        code: err.includes('STORAGE_FULL') ? 'STORAGE_FULL' : 'POLICY_DENIED',
        observation: `第 ${index + 1} 个 op 失败：${err}${warnings.length ? `；同批忽略字段：${warnings.join('；')}` : ''}${atomic ? '；已按 atomic 整批回滚' : ''}`,
        data: { failedAt: index, patch: atomic ? [] : patch, warnings }
      }
    }
  }

  let played: { playbackId: string; steps: number; folded: string | null; interrupted: boolean; reason?: string } = {
    playbackId,
    steps: Math.min(12, structural.length),
    folded: structural.length > 12 ? `3+…${structural.length - 6}…+3` : null,
    interrupted: false
  }

  for (const raw of commands) {
    const op = String(raw.op)
    if (op === 'focus') {
      const id = String(raw.id ?? (Array.isArray(raw.ids) ? raw.ids[0] : '') ?? '')
      if (!id) return fail('POLICY_DENIED', 'focus 缺少 id')
      const res = ctx.canvas.focus(id)
      if (!res.ok) return fail('RESOURCE_NOT_FOUND', res.detail ?? 'focus 失败')
      patch.push({ op, id })
    } else if (op === 'layout') {
      const res = ctx.canvas.layout({ algo: raw.algo as never, scope: typeof raw.scope === 'string' ? raw.scope : undefined })
      if (!res.ok) return fail('POLICY_DENIED', res.detail ?? 'layout 失败')
      patch.push({ op, moves: res.moves ?? 0 })
    } else {
      const res = op === 'undo' ? ctx.canvas.undo() : ctx.canvas.redo()
      if (!res.ok) return fail('POLICY_DENIED', res.detail ?? `${op} 失败`)
      patch.push({ op })
    }
  }

  // 回执等待上限 1.5s：可见会话实测回执 7–450ms；非当前渲染会话（code mode / 后台批量）
  // 永远等不到回执，旧值 5000ms × 3 次调用会撞上 script.run 的 8s 墙钟（kimi 终审 codeModeOk:false 根因）。
  const playbackPending = ctx.canvas.sealPlayback?.(playbackId, 1500)
  const after = ctx.canvasSnapshot()
  const ids = [...touched].filter((id) => after.nodes.some((n) => n.id === id))
  const picked = after.nodes.filter((n) => ids.includes(n.id))
  const extra: Record<string, unknown> = {}
  if (wants('element')) extra.element = picked.map((n) => ({ id: n.id, kind: n.kind, label: n.label, flags: n.flags }))
  if (wants('coords')) extra.coords = picked.map((n) => ({ id: n.id, x: n.x, y: n.y, w: n.w, h: n.h, rendered: false }))
  if (wants('relations')) {
    const rel: Record<string, unknown>[] = []
    for (const e of after.edges) {
      if (!ids.includes(e.from) && !ids.includes(e.to)) continue
      if (ids.includes(e.from)) rel.push({ edge: e.id, dir: 'out', other: e.to, label: e.label })
      if (ids.includes(e.to)) rel.push({ edge: e.id, dir: 'in', other: e.from, label: e.label })
    }
    extra.relations = rel
  }
  if (wants('content')) {
    const cap = Math.min(
      2000,
      Math.max(200, typeof args.maxChars === 'number' ? (args.maxChars as number) : 600)
    )
    extra.content = picked.map((n) => ({ id: n.id, text: short(n.content ?? '', cap) }))
  }

  let measured: unknown = null
  if (renderMode || wants('shot')) {
    measured = await ctx.canvas.measure(ids)
  }
  if (renderMode) {
    const rows = Array.isArray(measured) ? (measured as Record<string, unknown>[]) : null
    if (!rows) {
      extra.render = { stale: true, reason: 'render_snapshot_unavailable' }
    } else {
      extra.render = rows.map((m) => {
        const base = { id: m.id, w: m.w, h: m.h, overflow: m.overflow, mode: renderMode }
        if (renderMode === 'blocks') return { ...base, blocks: m.blocks ?? [] }
        if (renderMode === 'html') return { ...base, html: m.html ?? '', truncated: m.htmlTruncated === true }
        // 2.2.8.3：coarse 必须显式带回，否则模型会以为拿到了全文行级信息
        return {
          ...base,
          lines: m.lines ?? [],
          clippedAt: m.clippedAt ?? null,
          style: m.style ?? null,
          coarse: m.coarse === true,
          measuredChars: m.measuredChars ?? null,
          totalChars: m.totalChars ?? null
        }
      })
    }
  }
  if (shotMode !== 'false' && picked.length) {
    try {
      const captured = await ctx.canvas.capture?.(picked.slice(0, 8).map((node) => node.id))
      extra.hit = captured?.hit ?? []
      extra.shot = captured?.shot ?? null
      if (!captured?.shot) extra.shotReason = captured?.reason ?? 'capture_failed'
    } catch {
      extra.hit = []
      extra.shot = null
      extra.shotReason = 'capture_failed'
    }
  } else if (wants('shot') || shotMode === 'false') {
    extra.shot = null
    if (shotMode === 'false') extra.shotReason = 'disabled'
  }
  const offscreen = Array.isArray(measured)
    ? (measured as Record<string, unknown>[]).filter((m) => m.visible === false).map((m) => m.id)
    : null

  if (playbackPending || ctx.canvas.waitForPlayback) {
    try {
      const result = playbackPending
        ? await playbackPending
        : await ctx.canvas.waitForPlayback!(playbackId, 1500)
      played = { ...result, playbackId }
    } catch {
      played = { ...played, interrupted: true, reason: 'timeout' }
    }
  }

  const counts = patch.reduce<{ added: number; changed: number; removed: number }>(
    (acc, p) => {
      if (p.op === 'add') acc.added += 1
      else if (p.op === 'delete') acc.removed += 1
      else acc.changed += 1
      return acc
    },
    { added: 0, changed: 0, removed: 0 }
  )
  ctx.canvas.commitCreated(counts.added)
  const playbackNote = played.reason === 'user'
    ? ' · 动画已被用户中断'
    : played.reason === 'blur'
      ? ' · 动画因窗口失焦停止'
      : played.reason === 'takeover'
        ? ' · 动画因用户接管停止'
        : played.reason === 'timeout'
          ? ' · 动画回执超时'
          : ''
  const summary = `ok · rev ${after.rev ?? '—'} · patch ${patch.length} 条（+${counts.added} 改${counts.changed} 删${counts.removed}）${playbackNote}`
  const header = [
    summary,
    patch.length > 20
      ? `patch 折叠：前 10 + …${patch.length - 20}… + 后 10`
      : '',
    warnings.length ? `注意：${warnings.join('；')}` : '',
    offscreen === null ? '视口外：未测量' : `视口外：${offscreen.length} 张${offscreen.length ? `（${offscreen.join(',')}）` : ''}`
  ]
    .filter(Boolean)
    .join('\n')
  const shown = patch.length > 20 ? [...patch.slice(0, 10), { folded: patch.length - 20 }, ...patch.slice(-10)] : patch
  return {
    ok: true,
    observation: `${header}\n${JSON.stringify(shown)}`,
    data: {
      rev: after.rev,
      patch,
      played,
      warnings,
      ...(offscreen ? { offscreen } : {}),
      ...extra
    },
    opId: meta.opId
  }
}

function docWrite(
  decision: AgentDecision,
  ctx: ToolContext,
  meta: { opId: string; at: number }
): ToolOutcome {
  const args = decision.args ?? {}
  const blockId = typeof args.blockId === 'string' ? args.blockId : ''
  const afterBlockId = typeof args.afterBlockId === 'string' ? args.afterBlockId : ''
  const text = typeof args.text === 'string' ? args.text : ''
  const html = typeof args.html === 'string' ? args.html : ''

  const targetBlock = decision.tool === 'doc.insert' ? afterBlockId : blockId
  if (!targetBlock) {
    return { ok: false, code: 'POLICY_DENIED', observation: `${decision.tool} 缺少 blockId` }
  }
  if (decision.tool === 'doc.append' && !text.trim()) {
    return { ok: false, code: 'POLICY_DENIED', observation: 'doc.append 的 text 为空' }
  }
  if (decision.tool === 'doc.replace' && !html.trim()) {
    return { ok: false, code: 'POLICY_DENIED', observation: 'doc.replace 的 html 为空' }
  }
  const anchor = ctx.doc.block(targetBlock)
  if (!anchor) {
    return { ok: false, code: 'RESOURCE_NOT_FOUND', observation: `块 ${targetBlock} 不存在` }
  }

  // 先把"要写什么"算成工具 payload，再用它过策略校验；校验和执行的必须是同一份内容
  const isList = /<(ol|ul)[\s>]/i.test(anchor.html)
  const nextBlockId = `blk_${String(Math.max(0, ...ctx.doc.blocks().map((b) => Number(b.blockId.replace('blk_', '')) || 0)) + 1).padStart(2, '0')}`
  const wrapped = isList ? `<li>${esc(text)}</li>` : `<p>${esc(text)}</p>`
  const replaceHtml = html || `<p>${esc(text)}</p>`

  let payload: Record<string, unknown>
  if (decision.tool === 'doc.insert') {
    payload = { kind: 'insert', afterBlockId, newBlockId: nextBlockId, html: replaceHtml, kindHint: 'section' }
  } else if (decision.tool === 'doc.replace') {
    payload = { kind: 'replaceNode', html: replaceHtml }
  } else {
    payload = { kind: 'patch', mode: 'append', html: wrapped }
  }

  const blockRef: ResourceRef = { kind: 'doc', id: ctx.doc.docId, blockId: targetBlock }
  const docEpoch = ctx.leases.epochOf(
    decision.tool === 'doc.insert' ? { kind: 'doc', id: ctx.doc.docId } : blockRef
  )
  const envelope: Operation = {
    opId: meta.opId,
    taskId: ctx.taskId,
    stepId: `step_${meta.opId.slice(-6)}`,
    rationale: decision.rationale,
    tool: 'doc',
    primitive: 'apply',
    target: blockRef,
    expect: { baseRev: anchor.rev },
    leaseEpoch: docEpoch,
    payload,
    at: meta.at
  }
  const verdict = ctx.policy.checkOperation(envelope)
  if (!verdict.ok) {
    ctx.ledger.appendEvent({
      at: meta.at,
      type: 'op.rejected',
      actor: 'agent:T-main',
      taskId: ctx.taskId,
      resource: blockRef,
      opId: meta.opId,
      payload: { op: decision.tool, code: verdict.code, detail: verdict.hint, gate: 'policy' }
    })
    return { ok: false, code: verdict.code, observation: `被策略拒绝：${verdict.hint}` }
  }

  if (decision.tool === 'doc.insert') {
    const res = ctx.doc.insert({
      actor: 'agent:T-main',
      taskId: ctx.taskId,
      afterBlockId,
      newBlockId: nextBlockId,
      kind: 'section',
      html: replaceHtml,
      leaseEpoch: docEpoch,
      opId: meta.opId,
      at: meta.at
    })
    if (!res.ok) return { ok: false, code: res.code, observation: `插入被拒（${res.code}）：${res.hint}` }
    return { ok: true, observation: `已在 ${afterBlockId} 之后插入 ${nextBlockId}（rev ${res.rev}）`, opId: meta.opId }
  }

  const write: { kind: 'replaceNode'; html: string } | { kind: 'patch'; mode: 'append'; html: string } =
    decision.tool === 'doc.replace'
      ? { kind: 'replaceNode', html: replaceHtml }
      : { kind: 'patch', mode: 'append', html: wrapped }

  const res = ctx.doc.commit({
    actor: 'agent:T-main',
    taskId: ctx.taskId,
    blockId,
    write,
    baseRev: anchor.rev,
    leaseEpoch: docEpoch,
    opId: meta.opId,
    opName: decision.tool === 'doc.replace' ? 'doc.replaceBlock' : 'doc.appendText',
    at: meta.at,
    note: decision.rationale
  })

  if (!res.ok) {
    ctx.ledger.appendEvent({
      at: meta.at,
      type: 'op.rejected',
      actor: 'agent:T-main',
      taskId: ctx.taskId,
      resource: blockRef,
      opId: meta.opId,
      payload: { op: decision.tool, code: res.code, detail: res.hint, gate: 'cas' }
    })
    return { ok: false, code: res.code, observation: `写入被拒（${res.code}）：${res.hint}` }
  }

  return {
    ok: true,
    opId: meta.opId,
    observation: `已写入 ${blockId}，rev ${anchor.rev} → ${res.rev}，hash ${res.hash}`
  }
}
