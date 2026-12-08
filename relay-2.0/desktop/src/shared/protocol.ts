/**
 * Relay 协议层 —— 全仓库唯一类型来源。
 * 运行时校验见 schemas.ts，错误码见 errors.ts。
 */

export type ActorId = 'user' | `agent:${string}` | `tool:${string}`
export type ResourceKind = 'doc' | 'browser' | 'export'

export type ResourceRef = {
  kind: ResourceKind
  /** doc: 文档 id；browser: 标签页 id；export: 作业 id */
  id: string
  /** 仅 doc 使用：块 id */
  blockId?: string
  scope?: 'node' | 'subtree' | 'whole'
}

export function resourceKey(r: ResourceRef): string {
  if (r.kind === 'doc') return r.blockId ? `doc:${r.id}#${r.blockId}` : `doc:${r.id}#*`
  return `${r.kind}:${r.id}`
}

/** 祖先链，用于"整篇租约也会阻断某块"的判定 */
export function ancestors(r: ResourceRef): string[] {
  const key = resourceKey(r)
  if (r.kind !== 'doc' || !r.blockId) return [key]
  return [key, `${key}.subtree`, `doc:${r.id}#*`]
}

export type LeaseReason =
  | 'user-takeover'
  | 'user-authoring'
  | 'task-claim'
  | 'export'
  | 'recovery'

export type Lease = {
  leaseId: string
  resource: ResourceRef
  holder: ActorId
  epoch: number
  mode: 'exclusive' | 'shared-read'
  reason: LeaseReason
  taskId?: string
  acquiredAt: number
  expiresAt: number | null
  blocksWrites: boolean
}

export type { ReasonCode } from './errors'
import type { ReasonCode } from './errors'

export type Expectation = {
  baseRev?: number
  baseHash?: string
  baseEpoch?: number
  mustPreserve?: string[]
}

/** 唯一信封：工具只贡献 payload */
export type Operation<P = unknown> = {
  opId: string
  taskId: string
  stepId: string
  rationale: string
  tool: 'doc' | 'browser' | 'export'
  primitive: 'observe' | 'apply' | 'act'
  target: ResourceRef
  expect: Expectation
  leaseEpoch: number
  payload: P
  /** 仅内部使用：强制同一逻辑时间戳，便于并行窗口断言 */
  at?: number
}

export type ApplyResult =
  | { ok: true; rev: number; hash: string; reversible: boolean }
  | { ok: false; code: ReasonCode; hint: string }

export type BrowserPayload =
  | { kind: 'snapshot' }
  | { kind: 'navigate'; url: string; skipIfSameUrl: boolean }
  | { kind: 'extract'; mode: 'readability' | 'selection' | 'element'; selector?: string; maxChars: number }
  | { kind: 'click'; ref: string }
  | { kind: 'type'; ref: string; text: string }
  | { kind: 'press'; key: string }
  | { kind: 'hover'; ref: string }
  | { kind: 'select'; ref: string; value: string }
  | { kind: 'scroll'; dy: number }
  | { kind: 'back' }
  | { kind: 'wait'; mode: 'load' | 'networkidle' | 'selector' | 'ms'; value?: string; ms?: number; timeoutMs?: number }

export type DocPayload =
  | { kind: 'patch'; mode: 'append' | 'prepend'; html: string }
  | { kind: 'replaceNode'; html: string }
  | { kind: 'insert'; afterBlockId: string; newBlockId: string; html: string; kindHint: string }
  | { kind: 'delete' }

export type ExportPayload = { kind: 'docx'; includeSources: boolean }

export type EventType =
  | 'lease.acquire'
  | 'lease.release'
  | 'lease.bump'
  | 'task.create'
  | 'task.suspend'
  | 'task.resume'
  | 'task.replan'
  | 'task.done'
  | 'task.failed'
  | 'task.cancel'
  | 'op.attempt'
  | 'op.applied'
  | 'op.rejected'
  | 'op.aborted'
  | 'block.commit'
  | 'promote.emit'
  | 'promote.consumed'
  | 'export.done'
  | 'llm.call'
  | 'prefs.change'
  | 'config.change'
  | 'permission.change'
  | 'canvas.toolbarAction'
  | 'canvas.nodeCreated'
  | 'canvas.edgeCreated'
  | 'canvas.nodeUpdated'
  | 'canvas.nodeMoved'
  | 'canvas.nodeResized'
  | 'canvas.autoLayout'
  | 'canvas.layoutUndo'
  | 'canvas.edgeRemoved'
  | 'canvas.nodeDeleted'
  | 'canvas.grouped'
  | 'canvas.privacyChanged'
  | 'canvas.undone'
  | 'canvas.redone'
  | 'canvas.looked'
  | 'canvas.readCards'
  | 'canvas.playback'
  | 'tool.rerouted'
  | 'browser.cmd'
  | 'annotate.add'
  | 'bash.run'
  | 'design.change'
  | 'design.learned'
  | 'design.pageGenerated'
  | 'design.consistency'
  | 'design.binding'
  | 'design.unbound'
  | 'design.animatedVersion'
  | 'template.applied'
  | 'template.published'
  | 'template.rejected'
  | 'doc.pageAdded'
  | 'export.bundle'
  | 'prompt.used'
  | 'skill.invoke'
  | 'skill.compiled'
  | 'skill.validated'
  | 'skill.testRun'
  | 'plugin.enabled'
  | 'plugin.disabled'
  | 'plugin.installed'
  | 'plugin.rejected'
  | 'plugin.uninstalled'
  | 'community.published'
  | 'community.scan'
  | 'cache.probe'
  | 'usage.log'
  | 'usage.export'
  | 'feedback.pushed'
  | 'feedback.injected'
  | 'feedback.subscribe'
  | 'files.imported'
  | 'download.saved'

export type EventRecord = {
  seq: number
  at: number
  type: EventType
  actor: ActorId
  taskId?: string
  resource?: ResourceRef
  opId?: string
  payload: Record<string, unknown>
}

export type BlockSnapshot = {
  blockId: string
  kind: string
  rev: number
  hash: string
  html: string
  author: ActorId | null
  hasUserContent: boolean
}

export type BrowserDigest = {
  kind: 'browser'
  url: string
  title: string
  epoch: number
  selectionText?: string
}

export type PreserveRule = {
  target: ResourceRef
  strength: 'pin' | 'prefer'
  note?: string
}

export type UserAction =
  | { type: 'navigate'; url: string; via: 'address' | 'link' | 'back'; at: number }
  | { type: 'select'; text: string; chars: number; at: number }
  | { type: 'click'; target: string; at: number }

export type PromotePacket = {
  promoteId: string
  resource: ResourceRef
  promotedBy: 'user'
  at: number
  trigger: 'release' | 'submit' | 'idle'
  before: { rev: number; hash: string; url: string; title: string }
  after: { rev: number; hash: string; url: string; title: string }
  diff: {
    kind: 'browser'
    navigations: { from: string; to: string; at: number }[]
    interactions: { type: 'click' | 'type' | 'scroll' | 'select' | 'login'; target?: string; text?: string; at: number }[]
  }
  actions: UserAction[]
  authority: { rev: number; hash: string; siblingsChanged: BlockSnapshot[] }
  preserve: PreserveRule[]
  permissions: {
    mayWrite: ('patch-sibling' | 'append' | 'rewrite-with-consent' | 'none')[]
    mayNavigate: boolean
    mayRead: boolean
    mayDeleteUserContent: false
    maxUnitsPerApply: number
  }
  directive: 'continue' | 'wait' | 'replan' | 'abort'
  resume: {
    taskId: string
    fromStepId: string
    nextStep?: string
    cursor: { url?: string; pageTitle?: string; selectionText?: string; blockId?: string; blockRev?: number }
  }
  intent: { label: string; confidence: number; source: 'user-picked' | 'inferred' }
  evidence: { screenshotRef?: string; textDigest: string; domDigest?: string }
  /** 交接当刻的思考强度（只有支持的模型才会写） */
  reasoningEffort?: string
  /** 交接当刻的画布快照：节点 / 连线 / 当前选中 */
  canvasSnapshot?: CanvasSnapshot
}

export type TaskState =
  | 'queued'
  | 'running'
  | 'suspended'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'cancelled'

export type StepView = {
  id: string
  title: string
  meta: string
  state: 'queued' | 'running' | 'done' | 'blocked' | 'skipped'
}

/** 完成判定的一条断言：任务是否达成目标，靠这些可复算的事实，而不是"走到最后一步" */
export type Criterion = {
  id: string
  label: string
  pass: boolean
  detail: string
}

export type TaskVerdict = {
  taskId: string
  goal: string
  state: 'done' | 'failed'
  criteria: Criterion[]
  passed: number
  total: number
}

export type Verdict = {
  ok: boolean
  at: number
  tasks: TaskVerdict[]
  passed: number
  total: number
}

export type TaskView = {
  taskId: string
  title: string
  goal: string
  priority: number
  resumePolicy: 'auto' | 'after-promote' | 'manual'
  state: TaskState
  writes: string[]
  steps: StepView[]
  suspend?: {
    reason: 'lease-user' | 'await-promote' | 'dependency' | 'crash'
    stepId?: string
    byResource?: string
    at: number
  }
  verdict?: TaskVerdict
}

export type LeaseView = {
  leaseId: string
  key: string
  holder: ActorId
  mode: Lease['mode']
  reason: LeaseReason
  epoch: number
  taskId?: string
  blocksWrites: boolean
}

export type BlockView = {
  id: string
  kind: string
  html: string
  author: ActorId | null
  rev: number
  hash: string
  placeholder?: string
  editable: boolean
  hasUserContent: boolean
}

export type Counters = {
  nav: number
  llm: number
  dropped: number
  parallel: number
}

/** 用户授权的三档模型：只读 / 部分批准 / 完全批准 */
export type PermissionMode = 'readonly' | 'partial' | 'auto'

export type PermissionCategory = 'browser' | 'doc' | 'canvas' | 'export' | 'files' | 'bash'

export type AgentPermissions = {
  mode: PermissionMode
  /** partial 档下自动放行的工具类别；未勾选的类别执行前询问用户 */
  allowlist: PermissionCategory[]
}

/** 画布节点的结构化视图：给 agent 读，不暴露渲染细节 */
export type CanvasNodeView = {
  id: string
  kind:
    | 'doc'
    | 'browser'
    | 'file'
    | 'mind'
    | 'html'
    | 'source'
    | 'conclusion'
    | 'design'
    | 'template'
    | 'md'
    | 'sheet'
    | 'slide'
    | 'image'
    | 'video'
    | 'audio'
  label: string
  x: number
  y: number
  w: number
  h: number
  contentDigest?: string
  /** 卡片正文（给渲染层反向同步用，截断后传输） */
  content?: string
  /** 文件卡持久化所需的沙箱文件元数据 */
  file?: ProjectFile
  /** 媒体卡绝对路径（无 file 元数据时用它播放） */
  path?: string
  /** user | agent:T-main */
  author?: string
  parentId?: string
  collapsed?: boolean
  /** 文档续页：当前页数（Word / PPT / Excel） */
  pages?: number
  /** 画布绝对坐标（viewport 偏移 + world × zoom + pan 的当轮快照） */
  absolute?: { x: number; y: number; w: number; h: number }
  /** 一致性检查标记：need-regen / violation / ok */
  flags?: string[]
  /**
   * 卡片级隐私：数据照常落盘、参与布局与导出，但工具/Agent 的投影里永远不出现。
   * 该字段本身也不进投影（见 main/agent/project.ts 的白名单赋值）。
   */
  implicit?: boolean
  /** 卡片初始内容类型（md / sheet / slide 等）留给渲染层分派时参考 */
  meta?: Record<string, unknown>
}

export type CanvasEdgeView = {
  id: string
  from: string
  to: string
  label?: string
  kind: 'arrow' | 'line' | 'design-binding'
  fromSide?: 'top' | 'right' | 'bottom' | 'left'
  toSide?: 'top' | 'right' | 'bottom' | 'left'
}

export type CanvasPartition = {
  id: string
  label: string
  bounds: { x: number; y: number; w: number; h: number }
  nodeIds: string[]
}

export type CanvasSnapshot = {
  nodes: CanvasNodeView[]
  edges: CanvasEdgeView[]
  selectedId?: string
  activeTool?: string
  partitions?: CanvasPartition[]
  /** 画布结构版本号：每次结构性变更 +1，供 write 的返回体与 agent 判断新鲜度 */
  rev?: number
}

export type PrimaryAction = {
  label: string
  icon: string
  act:
    | 'start'
    | 'pause'
    | 'resume'
    | 'cancel'
    | 'retry'
    | 'takeover'
    | 'handoff'
    | 'revealExport'
    | 'openSettings'
    | null
  disabled?: boolean
  /** 开始任务时需要把输入框里的目标带过去 */
  goal?: string
}

export type BrowserSelection = {
  row: number
  text: string
  chars: number
}

/** 一个真实浏览器标签：id 由「会话 id + 序号」组成，归当前会话所有 */
export type BrowserTabView = {
  id: string
  title: string
  url: string
  active: boolean
}

export type BrowserViewState = {
  live: boolean
  page: 'search' | 'detail' | 'web'
  url: string
  title: string
  takenOver: boolean
  agentActive: boolean
  agentNote: string
  resumed: boolean
  dropped: number
  selection: BrowserSelection | null
  intentLabel: string
  epoch: number
  /** 十二-1：真实浏览器标签条（按会话隔离） */
  tabs: BrowserTabView[]
  activeTabId: string
  nativeBounds?: { x: number; y: number; width: number; height: number } | null
}

export type ScenarioStep = { id: string; title: string; hint: string }

export type ToolchainId = 'node' | 'python' | 'pwsh' | 'git' | 'npm'

export type Toolchain = {
  id: ToolchainId
  available: boolean
  path: string
  version: string
  source: 'system' | 'bundled' | 'user-override' | 'missing'
  verifiedAt: number
}

export type EnvironmentState = {
  toolchains: Toolchain[]
  checking: boolean
  lastCheckAt: number
  issues: { tool: string; message: string; fix?: string }[]
}

export type WorkspaceView = {
  sessionId: string
  date: string
  title: string
  status: string
  dir: string
  sandboxDir: string
  evidenceDir: string
  dbPath: string
}

export type SessionItem = {
  sessionId: string
  date: string
  title: string
  status: string
  createdAt: number
  current: boolean
}

export type MemoryFactView = { content: string; sessionId: string; createdAt: number }

export type { AgentInfo } from './agent'
import type { AgentInfo } from './agent'
import type { CacheView, DesignLanguage, DesignSummary, PluginView, SkillView, TemplateView } from './design'

/** Planner 每次推进前给出的决策：下一步做什么、为什么、卡在哪 */
export type PlannerTrace = {
  action: string
  narrative: number
  blocked: boolean
  rationale: string
  evidence: string[]
  taskId?: string
}

/** 会话级 token 统计（面板 / 圆环 / CSV 共用同一份数据） */
export type UsageStats = {
  calls: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  avgTtftMs: number
  cacheHitRate: number
  /** 当前配置的上下文窗口 */
  contextLength: number
  /** 当前上下文占用：最近一次请求的 promptTokens，不是会话累计消耗 */
  contextUsed: number
  /** 最近一次请求的 promptTokens */
  lastPromptTokens: number
  /** 会话累计 promptTokens，仅用于消耗统计，不参与占用进度条 */
  totalPromptTokens: number
  /** 最近一次请求的分项占比（0–1），用于环形详情卡 */
  breakdown: { system: number; tools: number; messages: number; connectors: number; skills: number }
  byModel: {
    model: string
    calls: number
    promptTokens: number
    completionTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    avgTtftMs: number
  }[]
  /** 是否有真实服务商缓存字段 */
  measured: boolean
}

export type AppState = {
  step: number
  playing: boolean
  busy: boolean
  startedAt: number
  now: number
  /** 接管期间 50ms 心跳；H#9 用采样间隔证明界面与调度仍活着 */
  heartbeatAt: number
  blocks: BlockView[]
  tasks: TaskView[]
  leases: LeaseView[]
  events: EventRecord[]
  counters: Counters
  packet: PromotePacket | null
  browser: BrowserViewState
  primary: PrimaryAction
  scenario: ScenarioStep[]
  fx: { blockId: string; kind: 'agent' | 'user' | 'lock'; at: number } | null
  typing: { blockId: string; text: string } | null
  intro: boolean
  exportPath: string | null
  dbPath: string
  goal: string
  /** 该会话是否发过第一条消息；false 时中间容器显示新会话落地页，发送后才进画布 */
  started?: boolean
  doc: { id: string; title: string; file: string }
  /** 多 Word 文档：每张 doc 卡对应一份独立文档，current 指向当前编辑的那份 */
  docs?: { id: string; title: string; file: string; current: boolean }[]
  ui: { dock: 'timeline' | 'ledger' | 'packet' | 'usage' | null; at: number }
  planner: PlannerTrace
  verdict: Verdict | null
  agent: AgentInfo
  permissions: AgentPermissions
  canvas: CanvasSnapshot
  /** 2.2.8.1：含删除的批次已挂起，等用户点确认（模型不参与「同意」） */
  pendingConfirm?: { id: string; items: string[]; expiresAt: number } | null
  /** 首次外发内容前的隐私说明待确认 */
  pendingPrivacy?: { id: string; capability: string; prompt: string; expiresAt: number } | null
  environment: EnvironmentState
  workspace: WorkspaceView
  sessions: SessionItem[]
  memory: { count: number; facts: MemoryFactView[] }
  /** A 层：design 六件套与一致性结果 */
  design: DesignSummary
  /** 八-1：当前设计语言包（底栏胶囊与设计卡共用） */
  designLanguage: DesignLanguage
  /** A 层：内置 + 社区模板 */
  templates: TemplateView[]
  /** B 层：skills 与 plugins */
  skills: SkillView[]
  plugins: PluginView[]
  /** C 层：静态层缓存实测 */
  cache: CacheView
  /** 七-2：token 统计（面板 / 圆环） */
  usageStats: UsageStats
  /** 八-0B：design-only MCP server 的连接信息 */
  mcp: { httpUrl: string; stdioCommand: string; running: boolean; error: string }
}

export type ProjectFile = {
  name: string
  path: string
  kind: 'image' | 'docx' | 'audio' | 'video' | 'other'
  size: number
  mtime: number
}

export type AppAction =
  | { type: 'start'; goal: string }
  | { type: 'startSideTask'; goal: string }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'cancel' }
  | { type: 'retry' }
  | { type: 'answer'; text: string }
  | { type: 'reset' }
  | { type: 'takeover' }
  | { type: 'handoff' }
  | { type: 'handoff:confirm'; promoteId: string; directive: 'continue' | 'wait' | 'replan' | 'abort'; preserve: PromotePacket['preserve']; nextStep: string }
  | { type: 'handoff:cancel'; promoteId: string }
  | { type: 'export' }
  | { type: 'setIntent'; value: string }
  | { type: 'dismissIntro' }
  | { type: 'revealExport' }
  | { type: 'saveConfig'; config: Record<string, unknown> }
  | { type: 'testConfig'; config: Record<string, unknown> }
  | { type: 'clearKey' }
  | { type: 'setPermissions'; permissions: Partial<AgentPermissions> }
  | { type: 'openUrl'; url: string }
  | { type: 'openExternal'; url: string }
  | { type: 'openPath'; path: string }
  | { type: 'browser:newTab'; url?: string }
  | { type: 'browser:closeTab'; tabId: string }
  | { type: 'browser:switchTab'; tabId: string }
  | { type: 'browserCmd'; cmd: BrowserCommand; value?: string }
  | { type: 'canvas:sync'; canvas: CanvasSnapshot }
  | {
      type: 'canvas:create'
      kind:
        | 'doc'
        | 'mind'
        | 'html'
        | 'source'
        | 'conclusion'
        | 'design'
        | 'template'
        | 'md'
        | 'sheet'
        | 'slide'
        | 'image'
        | 'video'
        | 'audio'
        | 'file'
      x?: number
      y?: number
      /** 图 / 视频 / 音频 / 文件：由主进程拉起文件选择；取消则不建卡 */
      path?: string
      templateId?: string
      parentId?: string
      openWith?: 'system'
    }
  | { type: 'canvas:setImplicit'; nodeId: string; implicit: boolean }
  | {
      type: 'canvas:edgeCreated'
      from: string
      to: string
      label?: string
      fromSide?: 'top' | 'right' | 'bottom' | 'left'
      toSide?: 'top' | 'right' | 'bottom' | 'left'
    }
  /** 多 Word 文档：切换到某个 docId 作为当前编辑目标 */
  | { type: 'doc:switch'; docId: string }
  /** 用户在 UI 点击确认 / 拒绝挂起的删除批次 */
  | { type: 'canvas:confirmDelete'; pendingId: string; approve: boolean }
  | { type: 'media:ackPrivacy'; pendingId: string; approve: boolean }
  | { type: 'file:import'; paths?: string[]; x?: number; y?: number }
  | { type: 'models:list'; baseUrl?: string }
  | {
      type: 'canvas:nodeMoved'
      nodeId: string
      from: { x: number; y: number }
      to: { x: number; y: number }
      absolute?: { x: number; y: number; w: number; h: number }
    }
  | {
      type: 'canvas:nodeResized'
      nodeId: string
      from: { x: number; y: number; w: number; h: number }
      to: { x: number; y: number; w: number; h: number }
      absolute?: { x: number; y: number; w: number; h: number }
    }
  | { type: 'prefs:change'; key: string; from: string; to: string }
  | { type: 'annotate:start'; note: string }
  | { type: 'session:switch'; sessionId: string }
  | { type: 'session:trash'; sessionId: string }
  | { type: 'session:rename'; sessionId: string; title: string }
  | { type: 'session:reveal'; sessionId: string }
  | { type: 'environment:check' }
  | { type: 'runtime:clean' }
  | { type: 'preview'; path?: string }
  | { type: 'evidence' }
  | { type: 'demo' }
  | { type: 'design:refresh' }
  | { type: 'design:open'; doc?: string }
  | { type: 'design:readFile'; doc: string }
  | { type: 'design:writeFile'; doc: string; content: string }
  | { type: 'design:setLanguage'; presetId?: string; language?: unknown }
  | { type: 'canvas:autoLayout'; scope?: 'all' | 'selected'; strategy?: 'semantic' | 'grid' | 'radial' | 'layered'; apply?: boolean }
  | { type: 'canvas:undoLayout' }
  | { type: 'canvas:animateCopy'; nodeId: string }
  | { type: 'deployPreview'; nodeId: string }
  | { type: 'template:insert'; templateId: string }
  | { type: 'template:import' }
  | { type: 'template:exportZip'; templateId: string }
  | { type: 'template:exportBinary'; templateId: string }
  | { type: 'exportBundle'; format: 'mcp' | 'context' | 'zip' | 'evidence' }
  | { type: 'startFromPrompt'; goal: string; prompt: string; intent: 'regenerate' | 'animate' | 'deploy'; nodeId?: string }
  | { type: 'skill:invoke'; id: string; input: Record<string, unknown> }
  | { type: 'skill:enable'; id: string; enabled: boolean }
  | { type: 'plugin:enable'; id: string; enabled: boolean }
  | { type: 'plugin:uninstall'; id: string }
  | { type: 'plugin:install' }
  | { type: 'plugin:exportDev' }
  | { type: 'doc:continuePage'; nodeId: string; kind: 'word' | 'ppt' | 'excel' }
  | { type: 'sound:choose'; category: 'taskDone' | 'approval' | 'failed' }
  | { type: 'sound:play'; category: 'taskDone' | 'approval' | 'failed' }
  | { type: 'usage:export' }
  | { type: 'feedback:push'; text: string }
  | { type: 'cache:probe'; rounds?: number }

export type BrowserCommand =
  | 'back'
  | 'forward'
  | 'reload'
  | 'stop'
  | 'zoom-reset'
  | 'zoom-in'
  | 'zoom-out'
  | 'print'
  | 'find'
  | 'screenshot'
  | 'devtools'
  | 'clear-data'
  | 'device'
  | 'downloads'
  | 'history'
  | 'app-settings'

export type ActionResult = {
  ok: boolean
  message?: string
  tone?: 'info' | 'success' | 'danger' | 'warn'
  /** 被拒时回传账本里权威的内容，供渲染层立刻回滚 DOM */
  data?: Record<string, unknown>
}
