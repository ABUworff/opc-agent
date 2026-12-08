import { app } from 'electron'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { DocStore } from '../main/core/docStore'
import { LeaseManager } from '../main/core/lease'
import { Ledger, blockHash } from '../main/core/ledger'
import { PolicyEngine } from '../main/core/policy'
import { FileTools } from '../main/workspace/files'
import { extractJson } from '../main/agent/llm'
import { executeTool, type CanvasOps, type ToolContext } from '../main/agent/tools'
import { AgentLoop, type LoopDeps } from '../main/agent/loop'
import * as loopInternals from '../main/agent/loop'
import * as sessionInternals from '../main/session'
import { searchTools } from '../main/context/bm25'
import { ContextLayer } from '../main/context/layer'
import { resolveDecision } from '../main/agent/router'
import { AGENT_ROUND_CREATE_CAP, AGENT_TASK_CREATE_CAP, RENDER_CAP, canvasCreateBudgetError } from '../main/agent/budget'
import { agentProjectionsEqual, projectForAgent, restoreAgentSnapshot } from '../main/agent/project'
import { htmlToPdf } from '../main/office/pdf'
import * as ffmpegInternals from '../main/media/ffmpeg'
import * as mediaInternals from '../main/agent/mediaTool'
import * as audioInternals from '../main/media/audio'
import { decisionSchema, FIRST_TIER, TOOL_NAMES, type AgentDecision } from '../shared/agent'
import { actionSchema } from '../shared/schemas'
import { DOC, type SeedBlock } from '../shared/document'
import type { CanvasSnapshot, EventRecord, Operation } from '../shared/protocol'

import { runExtraTests } from './tests'
import type { TestResult } from './tests/types'

export type { TestResult }

/** 测试夹具：自建块，不依赖产品里的初始文档 */
const TEST_SEED: SeedBlock[] = [
  { id: 'blk_01', kind: 'title', label: '标题', author: 'agent:T-main', rev: 1, html: '测试标题', position: 10 },
  { id: 'blk_02', kind: 'p', label: '正文', author: 'agent:T-main', rev: 1, html: '<p>正文</p>', position: 20 },
  { id: 'blk_03', kind: 'section', label: '章节', author: 'agent:T-main', rev: 1, html: '<h2>章节</h2><ul></ul>', position: 30 },
  { id: 'blk_04', kind: 'quote', label: '引用', author: 'user', rev: 2, html: '<p>用户写的内容</p>', position: 40 }
]

export async function runSelfTest(): Promise<TestResult[]> {
  const results: TestResult[] = []
  const check = (name: string, pass: boolean, detail: string) => results.push({ name, pass, detail })
  const file = join(app.getPath('temp'), `relay-selftest-${Date.now()}.db`)

  const ledger = new Ledger(file)
  const leases = new LeaseManager(ledger)
  const doc = new DocStore(ledger, leases, DOC.id)
  const policy = new PolicyEngine()

  ledger.reset(TEST_SEED, DOC.id)
  leases.reset()

  // 1. 工具注册表封闭：模型不能自己发明工具
  const banned = {
    opId: 'op_bad',
    taskId: 'T1',
    stepId: 's1',
    rationale: 'test',
    tool: 'shell',
    primitive: 'act',
    target: { kind: 'doc', id: DOC.id, blockId: 'blk_03' },
    expect: {},
    leaseEpoch: 0,
    payload: {}
  } as unknown as Operation
  const denied = policy.checkOperation(banned)
  check('未知工具被拒绝', !denied.ok && denied.code === 'POLICY_DENIED', denied.ok ? '未拒绝' : denied.code)

  // 2. 快照确定性 + 敏感性
  const h1 = blockHash('<p>abc</p>')
  const h2 = blockHash('<p>abc</p>')
  const h3 = blockHash('<p>abd</p>')
  check('hash 确定性与敏感性', h1 === h2 && h1 !== h3, `${h1} / ${h2} / ${h3}`)

  const importRoot = join(app.getPath('temp'), `relay-import-${Date.now()}`)
  const importSource = join(importRoot, 'source')
  const importSandbox = join(importRoot, 'sandbox')
  mkdirSync(importSource, { recursive: true })
  const mdText = '# 导入标题\n\nabc'
  const txtText = 'plain text'
  const mdPath = join(importSource, 'note.md')
  const txtPath = join(importSource, 'note.txt')
  const exePath = join(importSource, 'bad.exe')
  const bigPath = join(importSource, 'big.txt')
  const quotaPath = join(importSource, 'quota.txt')
  writeFileSync(mdPath, mdText)
  writeFileSync(txtPath, txtText)
  writeFileSync(exePath, 'no')
  writeFileSync(bigPath, 'x'.repeat(65))
  writeFileSync(quotaPath, 'q'.repeat(40))
  const importTools = new FileTools(() => importSandbox, { maxFileBytes: 64, maxTotalBytes: 50 })
  const imported = await importTools.importFiles([mdPath, txtPath, exePath, bigPath])
  const quota = await importTools.importFiles([quotaPath])
  const mdImport = imported[0]
  const txtImport = imported[1]
  const importPass =
    imported.length === 4 &&
    mdImport.ok &&
    // C15：md 不再落成 file 卡（那是「导入只有卡片没有内容」的根因），改为可编辑的 md 卡
    mdImport.cardKind === 'md' &&
    mdImport.content === mdText &&
    mdImport.hash === createHash('sha256').update(mdText).digest('hex') &&
    mdImport.file.path.startsWith(join(importSandbox, 'files')) &&
    existsSync(mdImport.file.path) &&
    txtImport.ok &&
    txtImport.cardKind === 'source' &&
    txtImport.content === txtText &&
    !imported[2].ok &&
    imported[2].detail.includes('格式不支持') &&
    !imported[3].ok &&
    imported[3].detail.includes('文件过大') &&
    !quota[0].ok &&
    quota[0].detail.includes('沙箱容量已满')
  check('文件导入复制、hash 与限额', importPass, imported.map((r) => (r.ok ? r.file.name : r.detail)).join(' | '))
  rmSync(importRoot, { recursive: true, force: true })

  // 3. 块级 CAS（纪元必填，先取当前纪元）
  const casRef = { kind: 'doc' as const, id: DOC.id, blockId: 'blk_03' }
  const cas = doc.commit({
    actor: 'agent:T-main',
    blockId: 'blk_03',
    write: { kind: 'replaceNode', html: '<h2>x</h2>' },
    baseRev: 999,
    leaseEpoch: leases.epochOf(casRef)
  })
  check('旧 baseRev 被拒', !cas.ok && cas.code === 'BASE_REV_MISMATCH', cas.ok ? '通过' : cas.code)

  // 4. 幂等
  const ref = { kind: 'doc' as const, id: DOC.id, blockId: 'blk_03' }
  const lease = leases.acquire({ resource: ref, holder: 'agent:T-main', mode: 'exclusive', reason: 'task-claim', taskId: 'T-main' })
  const epoch = lease.ok ? lease.lease.epoch : 0
  const base = doc.block('blk_03')!.rev
  const first = doc.commit({
    actor: 'agent:T-main',
    blockId: 'blk_03',
    write: { kind: 'replaceNode', html: '<h2>幂等</h2>' },
    baseRev: base,
    leaseEpoch: epoch,
    opId: 'op_dup'
  })
  const second = doc.commit({
    actor: 'agent:T-main',
    blockId: 'blk_03',
    write: { kind: 'replaceNode', html: '<h2>幂等</h2>' },
    baseRev: base + 1,
    leaseEpoch: epoch,
    opId: 'op_dup'
  })
  check('opId 幂等', first.ok && !second.ok && second.code === 'DUPLICATE_OP', second.ok ? '重复写入' : second.code)

  // 5. 接管前旧动作晚到
  const beforeTakeover = doc.block('blk_03')!.rev
  leases.releaseAllBy('agent:T-main')
  leases.takeover({ kind: 'browser', id: 'tab_1' })
  const stale = doc.commit({
    actor: 'agent:T-main',
    blockId: 'blk_03',
    write: { kind: 'replaceNode', html: '<h2>晚到</h2>' },
    baseRev: beforeTakeover,
    leaseEpoch: epoch,
    opId: 'op_stale'
  })
  check('旧纪元禁止落库', !stale.ok && stale.code === 'STALE_LEASE_EPOCH', stale.ok ? '写入成功' : stale.code)

  // 6. 用户租约硬拒绝
  const userLease = leases.acquire({
    resource: { kind: 'doc', id: DOC.id, blockId: 'blk_04' },
    holder: 'user',
    mode: 'exclusive',
    reason: 'user-authoring'
  })
  const uEpoch = userLease.ok ? userLease.lease.epoch : 0
  const blocked = doc.commit({
    actor: 'agent:T-main',
    blockId: 'blk_04',
    write: { kind: 'replaceNode', html: '覆盖' },
    leaseEpoch: uEpoch
  })
  check('用户租约阻断 Agent', !blocked.ok && blocked.code === 'LEASE_HELD_BY_USER', blocked.ok ? '写入成功' : blocked.code)

  // 7. 用户内容保留
  leases.releaseAllBy('user')
  const preserve = doc.commit({
    actor: 'agent:T-main',
    blockId: 'blk_04',
    write: { kind: 'replaceNode', html: '覆盖' },
    leaseEpoch: leases.epochOf({ kind: 'doc', id: DOC.id, blockId: 'blk_04' })
  })
  check('用户内容禁改写', !preserve.ok && preserve.code === 'PRESERVE_VIOLATION', preserve.ok ? '写入成功' : preserve.code)

  // 8. mustPreserve
  const pin = doc.commit({
    actor: 'agent:T-main',
    blockId: 'blk_03',
    write: { kind: 'replaceNode', html: '新内容' },
    mustPreserve: ['必须出现这句话'],
    leaseEpoch: leases.epochOf({ kind: 'doc', id: DOC.id, blockId: 'blk_03' })
  })
  check('mustPreserve 断言', !pin.ok && pin.code === 'PRESERVE_VIOLATION', pin.ok ? '写入成功' : pin.code)

  // 9. 整篇租约阻断块写入
  leases.acquire({ resource: { kind: 'doc', id: DOC.id }, holder: 'user', mode: 'exclusive', reason: 'user-takeover' })
  const whole = doc.commit({
    actor: 'agent:T-main',
    blockId: 'blk_03',
    write: { kind: 'replaceNode', html: 'x' },
    leaseEpoch: leases.epochOf({ kind: 'doc', id: DOC.id, blockId: 'blk_03' })
  })
  check('整篇租约阻断块', !whole.ok && whole.code === 'LEASE_HELD_BY_USER', whole.ok ? '写入成功' : whole.code)

  // 10. 被拒后内容不变（渲染层回滚的依据）
  const beforeReject = doc.block('blk_03')!
  leases.releaseAllBy('user')
  const rejectedWrite = doc.commit({
    actor: 'agent:T-main',
    blockId: 'blk_03',
    write: { kind: 'replaceNode', html: '这段不该落库' },
    mustPreserve: ['不存在的句子'],
    leaseEpoch: leases.epochOf({ kind: 'doc', id: DOC.id, blockId: 'blk_03' })
  })
  const afterReject = doc.block('blk_03')!
  check(
    '被拒后内容与 hash 不变',
    !rejectedWrite.ok && afterReject.html === beforeReject.html && afterReject.hash === beforeReject.hash,
    `${rejectedWrite.ok ? '写入成功' : rejectedWrite.code} · hash ${afterReject.hash}`
  )

  // ---------- 模型决策解析 ----------
  const goodDecision = {
    thought: '打开搜索页',
    tool: 'browser.navigate',
    args: { url: 'https://example.com' },
    rationale: '打开搜索页',
    expect: { kind: 'selector_exists', value: '#q' }
  }
  const createAction = actionSchema.safeParse({ type: 'canvas:create', kind: 'source', x: 40, y: 40 })
  const importAction = actionSchema.safeParse({ type: 'file:import', paths: ['C:\\fixture.md'], x: 40, y: 40 })
  check(
    '决策与用户动作 schema 校验通过',
    decisionSchema.safeParse(goodDecision).success && createAction.success && importAction.success,
    `${createAction.success}/${importAction.success}`
  )
  check(
    '决策 schema 拒绝未知工具',
    !decisionSchema.safeParse({ ...goodDecision, tool: 'shell.exec' }).success,
    'shell.exec'
  )
  check(
    '决策 schema 拒绝空 thought',
    !decisionSchema.safeParse({ ...goodDecision, thought: '' }).success,
    'empty'
  )

  const fenced = extractJson('```json\n{"a":1}\n```')
  check('围栏 JSON 可解析', (fenced as { a?: number }).a === 1, JSON.stringify(fenced))
  const prefixed = extractJson('下面是决策：{"b":2} 请执行')
  check('带前后缀 JSON 可解析', (prefixed as { b?: number }).b === 2, JSON.stringify(prefixed))
  let threw = false
  try {
    extractJson('完全不是 JSON')
  } catch {
    threw = true
  }
  check('非 JSON 输出会报错', threw, 'threw')

  const lastPromptTokensOf = (sessionInternals as unknown as { lastPromptTokensOf?: (events: EventRecord[]) => number }).lastPromptTokensOf
  const usageEvents = [
    { type: 'llm.call', payload: { promptTokens: 120 } },
    { type: 'llm.call', payload: { promptTokens: 35 } }
  ] as unknown as EventRecord[]
  check(
    '上下文占用只取最近一次请求',
    typeof lastPromptTokensOf === 'function' && lastPromptTokensOf(usageEvents) === 35 && lastPromptTokensOf([]) === 0,
    typeof lastPromptTokensOf === 'function' ? String(lastPromptTokensOf(usageEvents)) : 'lastPromptTokensOf 未实现'
  )
  const clipRetryContent = (loopInternals as unknown as { clipRetryContent?: (content: string) => string }).clipRetryContent
  const retryEcho = typeof clipRetryContent === 'function' ? clipRetryContent('x'.repeat(1200)) : ''
  check('JSON 重试回显最多 500 字', retryEcho.length > 0 && retryEcho.length <= 501, `${retryEcho.length} chars`)

  const canvasTaskIdOf = (sessionInternals as unknown as { canvasTaskIdOf?: (author: string, taskId: string) => string | undefined }).canvasTaskIdOf
  const sideCanvasTaskId = typeof canvasTaskIdOf === 'function' ? canvasTaskIdOf('agent:T-side-test', 'T-side-test') : ''
  const userCanvasTaskId = typeof canvasTaskIdOf === 'function' ? canvasTaskIdOf('user', 'T-main') : 'not-a-function'
  check(
    '侧线画布事件保留自己的 taskId',
    sideCanvasTaskId === 'T-side-test' && userCanvasTaskId === undefined,
    JSON.stringify({ sideCanvasTaskId, userCanvasTaskId })
  )

  const canvasNodes: CanvasSnapshot['nodes'] = []
  const canvasEdges: CanvasSnapshot['edges'] = []
  const undoStack: { nodes: CanvasSnapshot['nodes']; edges: CanvasSnapshot['edges'] }[] = []
  const snapCanvas = () => ({ nodes: structuredClone(canvasNodes), edges: structuredClone(canvasEdges) })
  const restoreCanvas = (snap: { nodes: CanvasSnapshot['nodes']; edges: CanvasSnapshot['edges'] }) => {
    canvasNodes.splice(0, canvasNodes.length, ...structuredClone(snap.nodes))
    canvasEdges.splice(0, canvasEdges.length, ...structuredClone(snap.edges))
  }
  const canvasOps = {
    addNode: (input: { kind: CanvasSnapshot['nodes'][number]['kind']; label: string; content?: string; x?: number; y?: number }) => {
      const id = `node_${canvasNodes.length + 1}`
      canvasNodes.push({ id, kind: input.kind, label: input.label, content: input.content ?? '', x: input.x ?? 40, y: input.y ?? 40, w: 320, h: 200, author: 'agent:T-test' })
      return { ok: true, nodeId: id }
    },
    updateNode: (input: { id: string; label?: string; content?: string }) => {
      const node = canvasNodes.find((n) => n.id === input.id)
      if (!node) return { ok: false, detail: '卡片不存在' }
      if (input.label !== undefined) node.label = input.label
      if (input.content !== undefined) node.content = input.content
      return { ok: true }
    },
    addEdge: (input: { from: string; to: string; label?: string }) => {
      const id = `edge_${canvasEdges.length + 1}`
      canvasEdges.push({ id, from: input.from, to: input.to, label: input.label, kind: 'arrow' })
      return { ok: true, edgeId: id }
    },
    removeEdge: (input: { edgeId?: string }) => {
      const index = canvasEdges.findIndex((e) => e.id === input.edgeId)
      if (index < 0) return { ok: false, detail: '没有找到这条连线' }
      canvasEdges.splice(index, 1)
      return { ok: true, edgeId: input.edgeId }
    },
    deleteNode: (input: { id: string }) => {
      const index = canvasNodes.findIndex((n) => n.id === input.id)
      if (index < 0) return { ok: false, detail: '卡片不存在' }
      canvasNodes.splice(index, 1)
      return { ok: true, removed: [input.id] }
    },
    moveNodes: (input: { ids: string[]; dx?: number; dy?: number; to?: { x: number; y: number } }) => {
      for (const id of input.ids) {
        const node = canvasNodes.find((n) => n.id === id)
        if (!node) continue
        if (input.to) {
          node.x = input.to.x
          node.y = input.to.y
        } else {
          node.x += input.dx ?? 0
          node.y += input.dy ?? 0
        }
      }
      return { ok: true, moved: input.ids }
    },
    group: (input: { ids: string[] }) => ({ ok: input.ids.length >= 2, groupId: 'group_1' }),
    setImplicit: () => ({ ok: true }),
    snapshot: snapCanvas,
    restore: restoreCanvas,
    taskCreated: () => 0,
    commitCreated: () => undefined,
    undo: () => {
      const prev = undoStack.pop()
      if (!prev) return { ok: false, detail: '没有可撤销的操作' }
      restoreCanvas(prev)
      return { ok: true }
    },
    redo: () => ({ ok: false, detail: '没有可重做的操作' }),
    layout: () => ({ ok: true, moves: 0, partitions: 0 }),
    measure: async () => null,
    focus: () => ({ ok: true }),
    patchNode: () => ({ ok: true }),
    // 2.2.8.1：删除不给模型 confirm，改为挂起；这里记录 pending 供断言
    requestDelete: (ops: Record<string, unknown>[]) => {
      pendingDeleteOps = structuredClone(ops)
      return { ok: true, pendingId: 'pc_test', items: ops.map((o) => `${String(o.id ?? '')}`) }
    }
  } as unknown as CanvasOps
  let pendingDeleteOps: Record<string, unknown>[] | null = null
  const takePendingDelete = (): Record<string, unknown>[] | null => {
    const ops = pendingDeleteOps
    pendingDeleteOps = null
    return ops
  }
  const canvasCtx = {
    taskId: 'T-test',
    doc,
    leases,
    policy,
    ledger,
    canvas: canvasOps,
    canvasSnapshot: () => projectForAgent({ nodes: canvasNodes, edges: canvasEdges, rev: 1 })
  } as unknown as ToolContext
  const toolDecision = (tool: string, args: Record<string, unknown>): AgentDecision => ({
    thought: '验证画布工具契约',
    tool: tool as AgentDecision['tool'],
    args,
    rationale: '回归测试'
  })
  check('公开工具恰好 61', TOOL_NAMES.length === 61, String(TOOL_NAMES.length))
  check('第一层只有四个入口', FIRST_TIER.join(',') === 'look,read,write,tools.search', FIRST_TIER.join(','))
  const legacyCases = [
    ['browser.snapshot', {}, 'look'],
    ['browser.extract', { maxChars: 100 }, 'read'],
    ['doc.read', { blockId: 'blk_01' }, 'read'],
    ['doc.append', { blockId: 'blk_01', text: 'x' }, 'write'],
    ['doc.replace', { blockId: 'blk_01', html: '<p>x</p>' }, 'write'],
    ['doc.insert', { afterBlockId: 'blk_01', html: '<p>x</p>' }, 'write'],
    ['doc.continuePage', { nodeId: 'n1', kind: 'word' }, 'write'],
    ['xlsx.export', { nodeId: 'n1' }, 'doc.export'],
    ['pptx.export', { nodeId: 'n1' }, 'doc.export'],
    ['canvas.addNode', { kind: 'mind', label: 'x' }, 'write'],
    ['canvas.read', { id: 'n1' }, 'read'],
    ['canvas.addEdge', { from: 'n1', to: 'n2' }, 'write'],
    ['canvas.updateNode', { id: 'n1', label: 'x' }, 'write'],
    ['canvas.focus', { id: 'n1' }, 'write'],
    ['canvas.autoLayout', { strategy: 'grid' }, 'write'],
    ['files.read', { path: 'a.txt' }, 'read'],
    ['files.list', { path: '.' }, 'look'],
    ['files.write', { path: 'a.txt', content: 'x' }, 'write']
  ] as const
  for (const [tool, args, wanted] of legacyCases) {
    const resolved = resolveDecision(toolDecision(tool, args))
    check(
      `旧名 ${tool} 保留`,
      resolved.decision.tool === wanted && resolved.rerouted?.via === 'alias',
      `${resolved.decision.tool} / ${resolved.rerouted?.via ?? 'no-reroute'}`
    )
  }
  const addWithTitle = await executeTool(toolDecision('canvas.addNode', { kind: 'mind', title: '工具总览', content: '# 标题\n\n完整正文' }), canvasCtx)
  const addedLabel = canvasNodes[0]?.label
  const missingLabel = await executeTool(toolDecision('canvas.addNode', { kind: 'mind', content: '没有标题' }), canvasCtx)
  const updatedWithTitle = await executeTool(toolDecision('canvas.updateNode', { id: 'node_1', title: '更新后的标题' }), canvasCtx)
  const noOpUpdate = await executeTool(toolDecision('canvas.updateNode', { id: 'node_1', unknown: '无效字段' }), canvasCtx)
  check(
    '画布标题参数不静默丢失',
    addWithTitle.ok && addedLabel === '工具总览' && updatedWithTitle.ok && canvasNodes[0]?.label === '更新后的标题' && !missingLabel.ok && !noOpUpdate.ok,
    `${canvasNodes[0]?.label ?? 'missing'} · ${missingLabel.observation} · ${noOpUpdate.observation}`
  )
  const fullRead = await executeTool(toolDecision('canvas.read', { id: 'node_1' }), canvasCtx)
  check('画布可按 id 读回全文', fullRead.ok && fullRead.observation.includes('更新后的标题') && fullRead.observation.includes('完整正文'), fullRead.observation)

  // B1/B2：第一层三通用
  const lookCanvas = await executeTool(toolDecision('look', { target: 'canvas' }), canvasCtx)
  check(
    'look(canvas) 只回条目与 meta',
    lookCanvas.ok && lookCanvas.observation.includes('1 张卡') && lookCanvas.observation.includes('node_1'),
    lookCanvas.observation.slice(0, 80)
  )
  const readCanvas = await executeTool(toolDecision('read', { target: 'canvas', ref: 'node_1' }), canvasCtx)
  check('read(canvas, ref) 回正文而不是 JSON', readCanvas.ok && readCanvas.observation.includes('完整正文') && !readCanvas.observation.includes('"file"'), readCanvas.observation.slice(0, 60))
  const rangedText = `第一行\n第二行\n${'界'.repeat(140)}`
  canvasNodes.push({ id: 'n_read_ranges', kind: 'mind', label: '读取范围', content: rangedText, x: 420, y: 40, w: 320, h: 200, author: 'agent:T-test' })
  const rangedRead = await executeTool(toolDecision('read', { target: 'canvas', ref: 'n_read_ranges', maxChars: 120 }), canvasCtx)
  const rangedEvent = [...ledger.events()].reverse().find((event) => event.type === 'canvas.readCards')
  const rangedReads = (rangedEvent?.payload.reads ?? []) as { id: string; start: number; end: number; truncated: boolean }[]
  const rangedData = (rangedRead.data as { nodes?: { id: string; chars: number; truncated: boolean }[] }).nodes?.[0]
  check(
    'read 事件范围等于实际返回正文',
    rangedRead.ok && rangedReads[0]?.id === 'n_read_ranges' && rangedReads[0]?.start === 0 && rangedReads[0]?.end === 120 && rangedReads[0]?.truncated && rangedData?.chars === 120,
    JSON.stringify({ reads: rangedReads, data: rangedData })
  )
  const fullRangedRead = await executeTool(toolDecision('canvas.read', { id: 'n_read_ranges' }), canvasCtx)
  const fullRangedEvent = [...ledger.events()].reverse().find((event) => event.type === 'canvas.readCards')
  const fullRanges = (fullRangedEvent?.payload.reads ?? []) as { id: string; start: number; end: number; truncated: boolean }[]
  check(
    '旧名读取也发完整范围事件',
    fullRangedRead.ok && fullRanges[0]?.end === rangedText.length && fullRanges[0]?.truncated === false,
    JSON.stringify(fullRanges)
  )
  // L1 别名：addNode → add，且 rerouted 回传
  const aliased = resolveDecision(toolDecision('write', { target: 'canvas', ops: [{ op: 'addNode', kind: 'md', label: '别名建卡' }] }))
  const writeAlias = await executeTool(aliased.decision, canvasCtx)
  check(
    'write(canvas) 别名自动路由',
    writeAlias.ok && aliased.rerouted?.via === 'alias' && canvasNodes.some((n) => n.label === '别名建卡'),
    `${aliased.rerouted?.to ?? 'no-reroute'} · ${writeAlias.observation.slice(0, 40)}`
  )
  // include 未写就不出现（键不存在，不是空数组）
  const writeNoInclude = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'node_1', patch: { label: '改名' } }] }), canvasCtx)
  const writeWithElement = await executeTool(
    toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'node_1', patch: { label: '再改名' } }], include: ['element'] }),
    canvasCtx
  )
  check(
    'include 按需返回',
    writeNoInclude.ok && !('element' in (writeNoInclude.data ?? {})) && Array.isArray((writeWithElement.data as { element?: unknown[] }).element),
    `${JSON.stringify(Object.keys(writeNoInclude.data ?? {}))} / ${JSON.stringify(Object.keys(writeWithElement.data ?? {}))}`
  )
  const captureCalls: string[][] = []
  ;(canvasOps as unknown as { capture: (ids: string[]) => Promise<unknown> }).capture = async (ids: string[]) => {
    captureCalls.push([...ids])
    return {
      hit: ids.map((id) => ({ id, kind: 'mind', label: id, rect: { x: 1, y: 2, w: 300, h: 200 }, textLen: 12 })),
      shot: { asset: 'shots/test.png', w: 320, h: 220, bytes: 1234 }
    }
  }
  const shotTrue = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'node_1', patch: { label: '截图开启' } }], withShot: 'true' }), canvasCtx)
  const callsAfterTrue = captureCalls.length
  const shotFalse = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'node_1', patch: { label: '截图关闭' } }], withShot: 'false' }), canvasCtx)
  check(
    'withShot true 返回 hit/shot 且 false 不截图',
    shotTrue.ok && (shotTrue.data as { shot?: { asset?: string } }).shot?.asset === 'shots/test.png' && Array.isArray((shotTrue.data as { hit?: unknown[] }).hit) && shotFalse.ok && captureCalls.length === callsAfterTrue,
    JSON.stringify({ trueData: shotTrue.data, callsAfterTrue, callsAfterFalse: captureCalls.length })
  )
  ;(canvasOps as unknown as { waitForPlayback: (playbackId: string, timeoutMs: number) => Promise<unknown> }).waitForPlayback = async () => ({ steps: 3, folded: null, interrupted: true, reason: 'user' })
  const interruptedWrite = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'node_1', patch: { label: '真实中断回执' } }], withShot: 'false' }), canvasCtx)
  check(
    '工具返回真实播放中断状态',
    interruptedWrite.ok && interruptedWrite.observation.includes('动画已被用户中断') && (interruptedWrite.data as { played?: { interrupted?: boolean; reason?: string } }).played?.interrupted === true && (interruptedWrite.data as { played?: { reason?: string } }).played?.reason === 'user',
    JSON.stringify((interruptedWrite.data as { played?: unknown }).played)
  )
  const playbackIds: string[] = []
  ;(canvasOps as unknown as { waitForPlayback: (playbackId: string, timeoutMs: number) => Promise<unknown> }).waitForPlayback = async (playbackId: string) => {
    playbackIds.push(playbackId)
    return { steps: 1, folded: null, interrupted: false, reason: 'completed' }
  }
  const firstPlaybackWrite = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'node_1', patch: { label: '播放批次一' } }], withShot: 'false' }), canvasCtx)
  const secondPlaybackWrite = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'node_1', patch: { label: '播放批次二' } }], withShot: 'false' }), canvasCtx)
  const firstPlayed = (firstPlaybackWrite.data as { played?: { playbackId?: string } }).played
  const secondPlayed = (secondPlaybackWrite.data as { played?: { playbackId?: string } }).played
  check(
    '每次画布写入使用独立播放 ID',
    playbackIds.length === 2 &&
      new Set(playbackIds).size === 2 &&
      playbackIds.every((id) => id && id !== 'T-test') &&
      firstPlayed?.playbackId === playbackIds[0] &&
      secondPlayed?.playbackId === playbackIds[1],
    JSON.stringify({ playbackIds, firstPlayed, secondPlayed })
  )
  ;(canvasOps as unknown as { waitForPlayback: (playbackId: string, timeoutMs: number) => Promise<unknown> }).waitForPlayback = async () => ({ steps: 0, folded: null, interrupted: true, reason: 'timeout' })
  const timeoutPlaybackWrite = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'node_1', patch: { label: '播放超时' } }], withShot: 'false' }), canvasCtx)
  check(
    '播放超时不冒充用户中断',
    timeoutPlaybackWrite.ok && !timeoutPlaybackWrite.observation.includes('动画已被用户中断') && (timeoutPlaybackWrite.data as { played?: { reason?: string } }).played?.reason === 'timeout',
    timeoutPlaybackWrite.observation
  )
  ;(canvasOps as unknown as { sealPlayback: (playbackId: string, timeoutMs: number) => Promise<unknown> }).sealPlayback = async () => ({ steps: 1, folded: null, interrupted: false, reason: 'completed' })
  ;(canvasOps as unknown as { waitForPlayback: (playbackId: string, timeoutMs: number) => Promise<unknown> }).waitForPlayback = async () => ({ steps: 0, folded: null, interrupted: true, reason: 'timeout' })
  const earlyAckWrite = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'node_1', patch: { label: '封版前注册回执' } }], withShot: 'false' }), canvasCtx)
  check(
    '批次封版前先注册等待避免早到回执丢失',
    earlyAckWrite.ok && (earlyAckWrite.data as { played?: { reason?: string } }).played?.reason === 'completed',
    JSON.stringify((earlyAckWrite.data as { played?: unknown }).played)
  )
  delete (canvasOps as unknown as { sealPlayback?: unknown }).sealPlayback
  const nineAdds = Array.from({ length: 9 }, (_, index) => ({ op: 'add', kind: 'mind', label: `截图批量 ${index + 1}` }))
  const shotNine = await executeTool(toolDecision('write', { target: 'canvas', ops: nineAdds, withShot: true }), canvasCtx)
  check('每次 write 最多截 8 个目标', shotNine.ok && captureCalls.at(-1)?.length === 8, JSON.stringify(captureCalls.at(-1)))
  const searchCovered = await executeTool(toolDecision('tools.search', { query: '移动卡片' }), canvasCtx)
  check(
    'tools.search 命中第一层时回指',
    searchCovered.ok && (searchCovered.data as { covered_by?: { tool?: string } })?.covered_by?.tool === 'write',
    JSON.stringify((searchCovered.data as { covered_by?: unknown })?.covered_by ?? null)
  )
  // 2.2.8.4：本轮未实现的能力必须是 NOT_AVAILABLE + doNotRetry，而不是可检索的 UNSUPPORTED
  const mediaWrite = await executeTool(toolDecision('write', { target: 'media', ops: [] }), canvasCtx)
  check(
    '未实现能力回 NOT_AVAILABLE',
    !mediaWrite.ok && mediaWrite.code === 'NOT_AVAILABLE' && (mediaWrite.data as { doNotRetry?: boolean })?.doNotRetry === true,
    `${mediaWrite.code} / doNotRetry=${String((mediaWrite.data as { doNotRetry?: boolean })?.doNotRetry)}`
  )
  const docAdd = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'add', kind: 'doc', label: '第二份文档' }] }), canvasCtx)
  check('允许新建独立 Word 文档', docAdd.ok && canvasNodes.some((n) => n.kind === 'doc' && n.label === '第二份文档'), docAdd.observation)
  const bodyAdd = await executeTool(
    toolDecision('write', { target: 'canvas', ops: [{ op: 'add', kind: 'source', label: '正文别名', body: 'canonical-ok' }] }),
    canvasCtx
  )
  const bodyNode = canvasNodes.find((n) => n.label === '正文别名')
  check('真实模型 body 别名写入正文', bodyAdd.ok && bodyNode?.content === 'canonical-ok', JSON.stringify(bodyNode?.content))
  const beforeBudgetCount = canvasNodes.length
  const budgetResult = await executeTool(
    toolDecision('write', {
      target: 'canvas',
      ops: Array.from({ length: 61 }, (_, i) => ({ op: 'add', kind: 'source', label: `预算 ${i + 1}` }))
    }),
    canvasCtx
  )
  check(
    '单轮第 61 张在写入前拒绝',
    !budgetResult.ok && budgetResult.code === 'BUDGET_EXCEEDED' && budgetResult.observation.includes('60') && canvasNodes.length === beforeBudgetCount,
    `${budgetResult.code} / ${budgetResult.observation} / nodes=${canvasNodes.length}`
  )
  check(
    '单任务第 2001 张拒绝且渲染闸独立',
    canvasCreateBudgetError(1, AGENT_TASK_CREATE_CAP - 1) === null &&
      canvasCreateBudgetError(1, AGENT_TASK_CREATE_CAP)?.includes('2000') === true &&
      RENDER_CAP === 3000 &&
      AGENT_ROUND_CREATE_CAP === 60,
    `${canvasCreateBudgetError(1, AGENT_TASK_CREATE_CAP)} / render=${RENDER_CAP}`
  )
  const privacyFixture: CanvasSnapshot = {
    nodes: [
      { id: 'n_public', kind: 'mind', label: '公开', x: 0, y: 0, w: 300, h: 200 },
      { id: 'n_private', kind: 'mind', label: '秘密', x: 900, y: 900, w: 300, h: 200, implicit: true }
    ],
    edges: [{ id: 'e_private', from: 'n_public', to: 'n_private', kind: 'arrow', label: undefined }],
    selectedId: 'n_private',
    partitions: [{ id: 'g', label: '分组', bounds: { x: 0, y: 0, w: 1200, h: 1100 }, nodeIds: ['n_public', 'n_private'] }]
  }
  const projectedPrivacy = projectForAgent(privacyFixture)
  const hasUndefined = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false
    if (Array.isArray(value)) return value.some((item) => hasUndefined(item))
    return Object.entries(value).some(([, item]) => item === undefined || hasUndefined(item))
  }
  check(
    '隐式投影无占位半边和分区泄露',
    projectedPrivacy.nodes.length === 1 &&
      projectedPrivacy.edges.length === 0 &&
      !('selectedId' in projectedPrivacy) &&
      !hasUndefined(projectedPrivacy) &&
      projectedPrivacy.partitions?.[0]?.nodeIds.join(',') === 'n_public' &&
      projectedPrivacy.partitions?.[0]?.bounds.w === 300,
    JSON.stringify(projectedPrivacy)
  )
  const onlyPrivateEdit: CanvasSnapshot = {
    ...privacyFixture,
    nodes: privacyFixture.nodes.map((n) => (n.id === 'n_private' ? { ...n, content: '用户隐式编辑' } : n))
  }
  check('纯隐式编辑不推进 Agent 投影版本', agentProjectionsEqual(privacyFixture, onlyPrivateEdit), JSON.stringify(projectForAgent(onlyPrivateEdit)))
  const restoredPrivacy = restoreAgentSnapshot(privacyFixture, onlyPrivateEdit)
  check(
    'Agent 撤销不回滚用户隐式内容',
    restoredPrivacy.nodes.find((n) => n.id === 'n_private')?.content === '用户隐式编辑' &&
      restoredPrivacy.nodes.find((n) => n.id === 'n_public')?.label === '公开',
    JSON.stringify(restoredPrivacy)
  )
  canvasNodes.push({ id: 'n_private', kind: 'mind', label: '秘密', x: 900, y: 900, w: 300, h: 200, implicit: true, author: 'user' })
  const privateRead = await executeTool(toolDecision('read', { target: 'canvas', ref: 'n_private' }), canvasCtx)
  const missingRead = await executeTool(toolDecision('read', { target: 'canvas', ref: 'n_missing' }), canvasCtx)
  check('隐式与不存在读取逐字节一致', JSON.stringify(privateRead) === JSON.stringify(missingRead), `${JSON.stringify(privateRead)} / ${JSON.stringify(missingRead)}`)
  const privateWrite = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'n_private', patch: { label: 'x' } }] }), canvasCtx)
  const missingWrite = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'update', id: 'n_missing', patch: { label: 'x' } }] }), canvasCtx)
  check(
    '隐式与不存在写入逐字节一致',
    privateWrite.code === 'RESOURCE_NOT_FOUND' && JSON.stringify(privateWrite) === JSON.stringify(missingWrite),
    `${JSON.stringify(privateWrite)} / ${JSON.stringify(missingWrite)}`
  )
  const userEdgeAction = actionSchema.safeParse({ type: 'canvas:edgeCreated', from: 'node_1', to: 'node_2', fromSide: 'right', toSide: 'left' })
  check('用户连线 action 可通过 schema', userEdgeAction.success, userEdgeAction.success ? 'ok' : userEdgeAction.error.issues[0]?.message ?? 'schema 未注册')
  const handoffConfirm = actionSchema.safeParse({
    type: 'handoff:confirm',
    promoteId: 'pr_test',
    directive: 'replan',
    preserve: [{ target: { kind: 'doc', id: DOC.id, blockId: 'blk_02' }, strength: 'pin', note: '保留用户正文' }],
    nextStep: '从用户修改后的现场继续'
  })
  const handoffCancel = actionSchema.safeParse({ type: 'handoff:cancel', promoteId: 'pr_test' })
  check('可编辑交接确认与取消动作可通过 schema', handoffConfirm.success && handoffCancel.success, `${handoffConfirm.success} / ${handoffCancel.success}`)
  const writeBrowser = await executeTool(toolDecision('write', { target: 'browser', ops: [] }), canvasCtx)
  check('write(browser) 恒不可写', !writeBrowser.ok && writeBrowser.code === 'TARGET_NOT_WRITABLE', String(writeBrowser.code))
  let legacyDocAppend: { ok: boolean; observation: string }
  try {
    legacyDocAppend = await executeTool(toolDecision('doc.append', { blockId: 'blk_02', text: '旧名追加' }), canvasCtx)
  } catch (err) {
    legacyDocAppend = { ok: false, observation: (err as Error).message }
  }
  check(
    '旧 Word 写入经 office 不递归',
    legacyDocAppend.ok && doc.block('blk_02')?.html.includes('旧名追加') === true,
    legacyDocAppend.observation.slice(0, 120)
  )
  const delPending = await executeTool(toolDecision('write', { target: 'canvas', ops: [{ op: 'delete', id: 'node_1' }] }), canvasCtx)
  const held = takePendingDelete()
  const stillThere = canvasNodes.some((n) => n.id === 'node_1')
  // 模型自己填 confirm:true 不再被执行（挂起语义只认用户点击）
  const delSelfConfirm = await executeTool(
    toolDecision('write', { target: 'canvas', ops: [{ op: 'delete', id: 'node_1', confirm: true }] }),
    canvasCtx
  )
  const held2 = takePendingDelete()
  check(
    '删除挂起等用户点击（模型不能自批）',
    !delPending.ok &&
      delPending.code === 'PENDING_CONFIRM' &&
      stillThere &&
      Array.isArray(held) &&
      !delSelfConfirm.ok &&
      delSelfConfirm.code === 'PENDING_CONFIRM' &&
      Array.isArray(held2),
    `${delPending.code} / self-confirm=${delSelfConfirm.code} / stillThere=${stillThere}`
  )
  const previewHits = searchTools('preview 预览 页面 实时', 10).map((h) => h.name)
  const addNodeHits = searchTools('addNode 画布 新建 卡片', 10).map((h) => h.name)
  check('多关键词检索保留具体工具', previewHits.includes('template.preview') && addNodeHits.includes('write') && !addNodeHits.includes('canvas.addNode'), `${previewHits.join(',')} / ${addNodeHits.join(',')}`)
  // B1 回归基线：中文多词查询在旧分词下恒为 0 命中
  const cjkHits = searchTools('画布 卡片', 10).map((h) => h.name)
  check('中文多词检索可命中', cjkHits.length > 0, cjkHits.join(',') || '0 命中')
  // B1：第一层索引只播 4 行，且 write 那行写全画布动作
  const indexText = new ContextLayer(join(app.getPath('temp'), `relay-ctx-${Date.now()}`), join(app.getPath('temp'), 'sandbox')).index()
  const indexRows = indexText
    .split('\n')
    .filter((l) => /^(look|read|write|tools\.search) — /.test(l))
  check(
    '第一层索引只播 4 行',
    indexRows.length === 4 && indexRows.some((l) => l.startsWith('write — ') && l.includes('移动') && l.includes('撤销')),
    indexRows.map((l) => l.slice(0, 24)).join(' / ')
  )
  check('临时广播不跨任务继承', indexText.includes('工具索引') && !indexText.includes('本任务已发现'), '新任务索引无已发现段')

  const makeLoop = (): AgentLoop =>
    new AgentLoop({
      doc: { blocks: () => [{ rev: 1 }] },
      canvasOps: () => canvasOps,
      ledger,
      onStatus: () => undefined,
      onUpdate: () => undefined
    } as unknown as LoopDeps)
  const cardOnlyLoop = makeLoop()
  cardOnlyLoop.steps.push({ index: 1, thought: '建卡', tool: 'canvas.addNode', rationale: '产出卡片', status: 'ok', result: 'ok', verify: '', at: Date.now(), durationMs: 0 })
  await (cardOnlyLoop as unknown as { finalize: (achieved: boolean, summary: string) => Promise<void> }).finalize(true, '一张卡片')
  const readOnlyLoop = makeLoop()
  readOnlyLoop.steps.push({ index: 1, thought: '读取并回答', tool: 'read', rationale: '只读任务', status: 'ok', result: '正文', verify: '', at: Date.now(), durationMs: 0 })
  await (readOnlyLoop as unknown as { finalize: (achieved: boolean, summary: string) => Promise<void> }).finalize(true, '已读取并回答')
  const unachievedLoop = makeLoop()
  await (unachievedLoop as unknown as { finalize: (achieved: boolean, summary: string) => Promise<void> }).finalize(false, '目标未完成')
  check(
    '正常完成的只读任务成功且显式未完成仍失败',
    cardOnlyLoop.status === 'done' && readOnlyLoop.status === 'done' && unachievedLoop.status === 'failed',
    `${cardOnlyLoop.status} / ${readOnlyLoop.status} / ${unachievedLoop.status}`
  )

  // 2.2 必修：PDF 导出回归（Electron 特有 API，最容易升级后静默坏）
  const pdfPath = join(app.getPath('temp'), `relay-selftest-${Date.now()}.pdf`)
  const pdf = await htmlToPdf('<h1>PDF 回归</h1><p>hello relay</p>', pdfPath)
  let pdfHead = ''
  let pdfBytes = pdf.bytes ?? 0
  if (pdf.ok && existsSync(pdfPath)) {
    const buf = readFileSync(pdfPath)
    pdfBytes = buf.length
    pdfHead = buf.subarray(0, 5).toString('latin1')
    rmSync(pdfPath, { force: true })
  }
  check('导出 PDF 可产出真文件', pdf.ok && pdfBytes > 5120 && pdfHead === '%PDF-', `${pdfBytes} bytes / ${pdfHead || pdf.detail || ''}`)

  const bundledFfmpegPath = (ffmpegInternals as unknown as { bundledFfmpegPath?: (input: { packaged: boolean; resourcesPath: string; cwd: string; platform: string }) => string }).bundledFfmpegPath
  const packagedFfmpeg = typeof bundledFfmpegPath === 'function' ? bundledFfmpegPath({ packaged: true, resourcesPath: 'C:/Program Files/Relay/resources', cwd: 'C:/Users/example', platform: 'win32' }) : ''
  check(
    '安装版 ffmpeg 使用 asar.unpacked 路径',
    packagedFfmpeg === 'C:/Program Files/Relay/resources/app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg.exe',
    packagedFfmpeg || 'bundledFfmpegPath 未实现'
  )
  const buildComposeArgs = (mediaInternals as unknown as { buildComposeArgs?: (input: { video: string; audio?: string; subtitle?: string; transition?: string; out: string }) => { args: string[]; warning?: string } }).buildComposeArgs
  const composed = typeof buildComposeArgs === 'function' ? buildComposeArgs({ video: 'v.mp4', audio: 'a.mp3', subtitle: 's.srt', out: 'o.mp4' }) : null
  check(
    '媒体合成保留字幕且不静默截尾',
    !!composed && composed.args.includes('s.srt') && composed.args.includes('mov_text') && !composed.args.includes('-shortest') && !!composed.warning,
    composed ? `${composed.args.join(' ')} / ${composed.warning ?? '无告警'}` : 'buildComposeArgs 未实现'
  )
  const buildEditArgs = (mediaInternals as unknown as { buildEditArgs?: (input: { source: string; out: string; trim?: number[]; speed?: number; size?: { w: number; h: number } }) => string[] }).buildEditArgs
  const edited = typeof buildEditArgs === 'function' ? buildEditArgs({ source: 'v.mp4', out: 'o.mp4', speed: 1.5, size: { w: 640, h: 360 } }).join(' ') : ''
  check('媒体编辑包含缩放与音频变速', edited.includes('scale=640:360') && edited.includes('atempo=1.5000'), edited || 'buildEditArgs 未实现')
  const splitTtsText = (audioInternals as unknown as { splitTtsText?: (text: string, maxChars?: number) => string[] }).splitTtsText
  const ttsParts = typeof splitTtsText === 'function' ? splitTtsText('第一段。'.repeat(1000) + '第二段。'.repeat(1000), 3000) : []
  check('TTS 长文按 3000 字以内分段', ttsParts.length > 1 && ttsParts.every((part) => part.length > 0 && part.length <= 3000), `${ttsParts.length} 段 / ${ttsParts.map((p) => p.length).join(',')}`)

  // B7.2 / B7.6：媒体单帧与音效（真文件）
  const mediaSandbox = join(app.getPath('temp'), `relay-media-${Date.now()}`)
  const mediaFiles = new FileTools(() => mediaSandbox)
  const mediaCtx = {
    taskId: 'T-media',
    ledger,
    canvas: canvasOps,
    canvasSnapshot: () => ({ nodes: [], edges: [], rev: 1 }),
    workspace: { files: mediaFiles }
  } as unknown as ToolContext
  const rendered = await executeTool(
    toolDecision('media.render', {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><rect width="200" height="120" fill="#0f6e56"/><text x="20" y="70" fill="white" font-size="24">Relay</text></svg>',
      w: 200,
      h: 120,
      dpr: 2
    }),
    mediaCtx
  )
  const renderedBytes = Number((rendered.data as { bytes?: number })?.bytes ?? 0)
  // 留证据：设置 RELAY_MEDIA_DIR 时把渲染产物复制出去，供人工读图
  if (process.env.RELAY_MEDIA_DIR) {
    const dir = process.env.RELAY_MEDIA_DIR
    mkdirSync(dir, { recursive: true })
    const asset = (rendered.data as { asset?: string })?.asset?.replace('asset:', '')
    if (asset) copyFileSync(join(mediaSandbox, 'assets', asset), join(dir, 'media-render.png'))
  }
  check('media.render 出真 PNG', rendered.ok && renderedBytes > 1000, `${renderedBytes} bytes / ${(rendered.data as { w?: number })?.w}×${(rendered.data as { h?: number })?.h}`)
  const synth = await executeTool(toolDecision('audio.synth', { preset: 'ding', seconds: 0.5 }), mediaCtx)
  const synthPath = (synth.data as { asset?: string })?.asset?.replace('asset:', '')
  const synthFile = synthPath ? join(mediaSandbox, 'assets', synthPath) : ''
  const wavHead = synthFile && existsSync(synthFile) ? readFileSync(synthFile).subarray(0, 4).toString('latin1') : ''
  check('audio.synth 出真 WAV', synth.ok && wavHead === 'RIFF', `${wavHead} / ${(synth.data as { bytes?: number })?.bytes} bytes`)

  const renderedAsset = (rendered.data as { asset?: string })?.asset?.replace('asset:', '') ?? ''
  const synthAsset = synthPath
  const sourceVideo = join(mediaSandbox, 'assets', 'source.mp4')
  const sourceMade = await ffmpegInternals.runFfmpeg([
    '-y', '-loop', '1', '-i', join(mediaSandbox, 'assets', renderedAsset), '-i', synthFile,
    '-t', '0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sourceVideo
  ])
  const composeOutcome = await executeTool(toolDecision('media.compose', { video: 'asset:source.mp4', audio: `asset:${synthAsset}` }), mediaCtx)
  const composedAsset = (composeOutcome.data as { asset?: string })?.asset?.replace('asset:', '') ?? ''
  const composedBytes = composedAsset && existsSync(join(mediaSandbox, 'assets', composedAsset)) ? statSync(join(mediaSandbox, 'assets', composedAsset)).size : 0
  check('media.compose 实测产出 MP4', sourceMade.ok && composeOutcome.ok && composedBytes > 1000, `${composedBytes} bytes / ${composeOutcome.observation.slice(-100)}`)
  const editOutcome = await executeTool(toolDecision('media.edit', { asset: `asset:${composedAsset}`, speed: 1.25, size: { w: 640, h: 360 } }), mediaCtx)
  const editedAsset = (editOutcome.data as { asset?: string })?.asset?.replace('asset:', '') ?? ''
  const editedBytes = editedAsset && existsSync(join(mediaSandbox, 'assets', editedAsset)) ? statSync(join(mediaSandbox, 'assets', editedAsset)).size : 0
  check('media.edit 实测缩放变速产出 MP4', editOutcome.ok && editedBytes > 1000, `${editedBytes} bytes / ${editOutcome.observation}`)
  rmSync(mediaSandbox, { recursive: true, force: true })

  // 分区回归：每个施工分区独立文件（src/main/tests/*），互不冲突
  results.push(...(await runExtraTests()))

  ledger.close()
  return results
}
