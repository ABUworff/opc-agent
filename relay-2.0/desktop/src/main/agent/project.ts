import type { CanvasEdgeView, CanvasNodeView, CanvasPartition, CanvasSnapshot } from '../../shared/protocol'

/** Agent 侧画布投影：字段、节点、关系统计和几何都只走白名单。 */
const TOOL_FIELDS = [
  'id',
  'kind',
  'label',
  'x',
  'y',
  'w',
  'h',
  'contentDigest',
  'content',
  'file',
  'author',
  'parentId',
  'collapsed',
  'pages',
  'absolute',
  'flags'
] as const

type ToolField = (typeof TOOL_FIELDS)[number]

function whitelist(node: CanvasNodeView): CanvasNodeView | null {
  if (node.implicit === true) return null
  const out: Record<string, unknown> = {}
  for (const key of TOOL_FIELDS as readonly ToolField[]) {
    const value = node[key]
    if (value !== undefined) out[key] = value
  }
  return out as CanvasNodeView
}

function projectEdge(edge: CanvasEdgeView): CanvasEdgeView {
  return {
    id: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    ...(edge.label !== undefined ? { label: edge.label } : {}),
    ...(edge.fromSide !== undefined ? { fromSide: edge.fromSide } : {}),
    ...(edge.toSide !== undefined ? { toSide: edge.toSide } : {})
  }
}

function visiblePartitions(
  nodes: CanvasNodeView[],
  partitions: CanvasPartition[] | undefined,
  visible: Set<string>
): CanvasPartition[] {
  const out: CanvasPartition[] = []
  for (const part of partitions ?? []) {
    const nodeIds = part.nodeIds.filter((id) => visible.has(id))
    if (!nodeIds.length) continue
    const members = nodes.filter((n) => nodeIds.includes(n.id))
    if (!members.length) continue
    const minX = Math.min(...members.map((n) => n.x))
    const minY = Math.min(...members.map((n) => n.y))
    const maxX = Math.max(...members.map((n) => n.x + n.w))
    const maxY = Math.max(...members.map((n) => n.y + n.h))
    out.push({ id: part.id, label: part.label, bounds: { x: minX, y: minY, w: maxX - minX, h: maxY - minY }, nodeIds })
  }
  return out
}

export type ProjectedCanvas = CanvasSnapshot & { counts: { nodes: number; edges: number } }

export function projectForAgent(state: CanvasSnapshot): ProjectedCanvas {
  const nodes: CanvasNodeView[] = []
  for (const node of state.nodes) {
    const projected = whitelist(node)
    if (projected) nodes.push(projected)
  }
  const visible = new Set(nodes.map((n) => n.id))
  const edges = state.edges.filter((e) => visible.has(e.from) && visible.has(e.to)).map(projectEdge)
  const partitions = visiblePartitions(nodes, state.partitions, visible)
  return {
    nodes,
    edges,
    ...(state.selectedId && visible.has(state.selectedId) ? { selectedId: state.selectedId } : {}),
    ...(state.activeTool !== undefined ? { activeTool: state.activeTool } : {}),
    ...(partitions.length ? { partitions } : {}),
    ...(state.rev !== undefined ? { rev: state.rev } : {}),
    counts: { nodes: nodes.length, edges: edges.length }
  }
}

export function findVisible(state: CanvasSnapshot, id: string): CanvasNodeView | null {
  const node = state.nodes.find((n) => n.id === id)
  if (!node || node.implicit === true) return null
  return whitelist(node)
}

export function agentProjectionsEqual(a: CanvasSnapshot, b: CanvasSnapshot): boolean {
  return JSON.stringify(projectForAgent(a)) === JSON.stringify(projectForAgent(b))
}

/** Agent 撤销只恢复显式状态，当前隐式节点及其内容不被快照回滚。 */
export function restoreAgentSnapshot(target: CanvasSnapshot, current: CanvasSnapshot): CanvasSnapshot {
  const implicitIds = new Set(current.nodes.filter((n) => n.implicit === true).map((n) => n.id))
  const nodes = [
    ...target.nodes.filter((n) => !implicitIds.has(n.id)).map((n) => structuredClone(n)),
    ...current.nodes.filter((n) => implicitIds.has(n.id)).map((n) => structuredClone(n))
  ]
  const ids = new Set(nodes.map((n) => n.id))
  const edges = target.edges
    .filter((e) => ids.has(e.from) && ids.has(e.to) && !implicitIds.has(e.from) && !implicitIds.has(e.to))
    .map((e) => structuredClone(e))
  const visible = new Set(nodes.filter((n) => !implicitIds.has(n.id)).map((n) => n.id))
  const partitions = visiblePartitions(nodes, target.partitions, visible)
  return {
    nodes,
    edges,
    ...(target.selectedId && visible.has(target.selectedId) ? { selectedId: target.selectedId } : {}),
    ...(target.activeTool !== undefined ? { activeTool: target.activeTool } : {}),
    ...(partitions.length ? { partitions } : {}),
    ...(target.rev !== undefined ? { rev: target.rev } : {})
  }
}
