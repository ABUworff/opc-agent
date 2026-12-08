import type { AgentDecision } from '../../shared/agent'

/**
 * Router Resolver：把「写错名字 / 写错形状」在调用内部纠正，不消耗模型回合。
 *
 * L0 精确：op 在表内直接过
 * L1 别名：旧名、常见错写、中文直译 → 置信度 1.0
 * L2 形状：同 target + 参数必填字段匹配某 op → ≥0.8
 * L3 语义：默认关闭（等 reroute 日志积累后再决定）
 *
 * 三条硬约束：
 * 1. 危险 op（delete / removeSlide / removeSheet / export / publish）只走 L0/L1；
 * 2. 不跨 target —— target 给了就锁死；
 * 3. 只纠一次 —— 纠正后仍失败就直接报错，不连环重试。
 */

export const CANVAS_OPS = [
  'add',
  'update',
  'delete',
  'move',
  'link',
  'unlink',
  'group',
  'focus',
  'layout',
  'undo',
  'redo'
] as const

const DANGEROUS = new Set(['delete', 'removeSlide', 'removeSheet', 'export', 'publish'])

/** L1 别名：只收「旧名 / 常见错写 / 中文直译」，危险 op 的别名一律不收 */
const CANVAS_OP_ALIASES: Record<string, string> = {
  addNode: 'add',
  addCard: 'add',
  create: 'add',
  createNode: 'add',
  新建: 'add',
  新建卡片: 'add',
  updateNode: 'update',
  edit: 'update',
  editNode: 'update',
  moveNodes: 'move',
  moveNode: 'move',
  drag: 'move',
  addEdge: 'link',
  linkEdge: 'link',
  connect: 'link',
  removeEdge: 'unlink',
  unlinkEdge: 'unlink',
  disconnect: 'unlink',
  groupNodes: 'group',
  autoLayout: 'layout',
  auto_layout: 'layout',
  undoLayout: 'undo',
  redoLayout: 'redo',
  移动: 'move',
  连线: 'link',
  编辑: 'update',
  布局: 'layout',
  撤销: 'undo',
  重做: 'redo',
  聚焦: 'focus'
}

export type Rerouted = { from: string; to: string; via: 'alias' | 'shape'; confidence: number }

export type ResolveResult = {
  decision: AgentDecision
  rerouted?: Rerouted
}

function legacyToolDecision(decision: AgentDecision): ResolveResult | null {
  const args = decision.args ?? {}
  const text = (key: string): string => (typeof args[key] === 'string' ? (args[key] as string) : '')
  let tool = ''
  let nextArgs: Record<string, unknown> = {}
  let target = ''

  switch (decision.tool) {
    case 'browser.snapshot':
      tool = 'look'
      target = 'look(browser)'
      nextArgs = { target: 'browser', detail: 'index' }
      break
    case 'browser.extract':
      tool = 'read'
      target = 'read(browser)'
      nextArgs = { target: 'browser', ref: 'page', selector: text('selector') || undefined, maxChars: args.maxChars }
      break
    case 'doc.read':
      tool = 'read'
      target = 'read(office)'
      nextArgs = { target: 'office', ref: text('blockId') ? `word:${text('blockId')}` : '' }
      break
    case 'doc.append':
    case 'doc.replace': {
      const id = text('blockId')
      const op = decision.tool === 'doc.append' ? 'append' : 'replace'
      tool = 'write'
      target = `write(office, ${op})`
      nextArgs = {
        target: 'office',
        ref: `word:${id}`,
        ops: [op === 'append' ? { op, text: text('text') } : { op, html: text('html') }]
      }
      break
    }
    case 'doc.insert':
      tool = 'write'
      target = 'write(office, insert)'
      nextArgs = {
        target: 'office',
        ref: `word:${text('afterBlockId')}`,
        ops: [{ op: 'insert', afterBlockId: text('afterBlockId'), html: text('html') }]
      }
      break
    case 'doc.continuePage': {
      const kind = text('kind')
      const ref = kind === 'excel' ? 'sheet:' : kind === 'ppt' ? 'slide:1' : `word:${text('nodeId')}`
      tool = 'write'
      target = 'write(office, addPage)'
      nextArgs = { target: 'office', ref, ops: [{ op: 'addPage' }] }
      break
    }
    case 'xlsx.export':
    case 'pptx.export':
      tool = 'doc.export'
      target = `doc.export(${decision.tool === 'xlsx.export' ? 'xlsx' : 'pptx'})`
      nextArgs = { format: decision.tool === 'xlsx.export' ? 'xlsx' : 'pptx', nodeId: text('nodeId') }
      break
    case 'canvas.addNode':
      tool = 'write'
      target = 'write(canvas, add)'
      nextArgs = { target: 'canvas', ops: [{ op: 'add', ...args }] }
      break
    case 'canvas.read':
      tool = 'read'
      target = 'read(canvas)'
      nextArgs = { target: 'canvas', ref: text('id') }
      break
    case 'canvas.addEdge':
      tool = 'write'
      target = 'write(canvas, link)'
      nextArgs = {
        target: 'canvas',
        ops: [{ op: 'link', from: text('from'), to: text('to'), label: text('label') || undefined, arrow: text('kind') !== 'line' }]
      }
      break
    case 'canvas.updateNode':
      tool = 'write'
      target = 'write(canvas, update)'
      nextArgs = {
        target: 'canvas',
        ops: [{
          op: 'update',
          id: text('id'),
          patch: {
            label: text('label') || text('title') || undefined,
            content: typeof args.content === 'string' ? args.content : undefined,
            x: typeof args.x === 'number' ? args.x : undefined,
            y: typeof args.y === 'number' ? args.y : undefined
          }
        }]
      }
      break
    case 'canvas.focus':
      tool = 'write'
      target = 'write(canvas, focus)'
      nextArgs = { target: 'canvas', ops: [{ op: 'focus', id: text('id') }] }
      break
    case 'canvas.autoLayout':
      tool = 'write'
      target = 'write(canvas, layout)'
      nextArgs = { target: 'canvas', ops: [{ op: 'layout', algo: text('strategy') || text('algo') || undefined, scope: text('scope') || undefined }] }
      break
    case 'files.read':
      tool = 'read'
      target = 'read(coding)'
      nextArgs = { target: 'coding', ref: `ws:${text('path')}`, maxChars: args.maxChars }
      break
    case 'files.list':
      tool = 'look'
      target = 'look(coding)'
      nextArgs = { target: 'coding', ref: `ws:${text('path') || '.'}` }
      break
    case 'files.write':
      tool = 'write'
      target = 'write(coding)'
      nextArgs = {
        target: 'coding',
        ref: `ws:${text('path')}`,
        content: args.content,
        baseHash: text('baseHash') || undefined,
        mode: 'replace'
      }
      break
    default:
      return null
  }

  return {
    decision: { ...decision, tool: tool as AgentDecision['tool'], args: nextArgs },
    rerouted: { from: decision.tool, to: target, via: 'alias', confidence: 1 }
  }
}

function rewriteCanvasOp(decision: AgentDecision, op: string, via: 'alias' | 'shape', confidence: number): ResolveResult {
  const next: AgentDecision = {
    ...decision,
    args: { ...decision.args, op }
  }
  return {
    decision: next,
    rerouted: { from: String(decision.args.op ?? ''), to: `write(canvas, ${op})`, via, confidence }
  }
}

export function resolveDecision(decision: AgentDecision): ResolveResult {
  const legacy = legacyToolDecision(decision)
  if (legacy) return legacy
  if (decision.tool !== 'write') return { decision }
  const target = typeof decision.args.target === 'string' ? decision.args.target : ''
  if (target !== 'canvas') return { decision }

  // 批量写法：错名写在 ops[].op 里（真实模型最常这么写）
  if (Array.isArray(decision.args.ops)) {
    const ops = decision.args.ops as Record<string, unknown>[]
    let changedFrom = ''
    let changedTo = ''
    const next = ops.map((one) => {
      const op = typeof one.op === 'string' ? one.op : ''
      if (!op || (CANVAS_OPS as readonly string[]).includes(op)) return one
      const alias = CANVAS_OP_ALIASES[op]
      if (!alias || DANGEROUS.has(alias) || DANGEROUS.has(op)) return one
      if (!changedFrom) {
        changedFrom = op
        changedTo = alias
      }
      return { ...one, op: alias }
    })
    if (changedFrom) {
      return {
        decision: { ...decision, args: { ...decision.args, ops: next } },
        rerouted: { from: changedFrom, to: `write(canvas, ${changedTo})`, via: 'alias', confidence: 1 }
      }
    }
  }

  const rawOp = typeof decision.args.op === 'string' ? decision.args.op : ''
  if (!rawOp) {
    // L2 形状：没有 op，但有 kind + label → add
    const hasKind = typeof decision.args.kind === 'string'
    const hasLabel = typeof decision.args.label === 'string' || typeof decision.args.title === 'string'
    if (hasKind && hasLabel) return rewriteCanvasOp(decision, 'add', 'shape', 0.9)
    return { decision }
  }
  if ((CANVAS_OPS as readonly string[]).includes(rawOp)) return { decision }

  const alias = CANVAS_OP_ALIASES[rawOp]
  if (alias && !DANGEROUS.has(alias) && !DANGEROUS.has(rawOp)) {
    return rewriteCanvasOp(decision, alias, 'alias', 1)
  }
  return { decision }
}
