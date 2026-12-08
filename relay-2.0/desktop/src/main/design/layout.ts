import type { CanvasEdgeView, CanvasNodeView, CanvasPartition } from '../../shared/protocol'

export type LayoutResult = {
  moves: { nodeId: string; from: { x: number; y: number }; to: { x: number; y: number } }[]
  partitions: CanvasPartition[]
  edgesPreserved: number
}

const GAP = 32
const PAD = 48

const kindWeight = (kind: string): number =>
  ({ design: 0, html: 1, doc: 2, file: 3, template: 4, mind: 5, source: 6, conclusion: 7 } as Record<string, number>)[kind] ?? 9

const labelOf = (nodes: CanvasNodeView[]): string => {
  const counts = new Map<string, number>()
  for (const n of nodes) {
    const tag = n.kind === 'design' ? '设计系统' : n.kind === 'html' ? '页面' : n.kind === 'template' ? '模板' : n.kind === 'doc' ? '文档' : '素材'
    counts.set(tag, (counts.get(tag) ?? 0) + 1)
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2)
  return top.map(([k, v]) => `${k} ${v}`).join(' · ') || '分区'
}

/**
 * 确定性分区布局：弱连通分量 → 每簇一个矩形分区，
 * design 卡或度最高节点当中心，簇内按 kind 权重排布，簇之间留 padding。
 */
export function autoLayout(
  nodes: CanvasNodeView[],
  edges: CanvasEdgeView[],
  strategy: 'semantic' | 'grid' | 'radial' | 'layered' = 'semantic'
): LayoutResult {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const adj = new Map<string, Set<string>>(nodes.map((n) => [n.id, new Set<string>()]))
  for (const e of edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue
    adj.get(e.from)?.add(e.to)
    adj.get(e.to)?.add(e.from)
  }
  const seen = new Set<string>()
  const clusters: string[][] = []
  for (const n of nodes) {
    if (seen.has(n.id)) continue
    const stack = [n.id]
    const group: string[] = []
    seen.add(n.id)
    while (stack.length) {
      const id = stack.pop() as string
      group.push(id)
      for (const next of adj.get(id) ?? []) {
        if (seen.has(next)) continue
        seen.add(next)
        stack.push(next)
      }
    }
    clusters.push(group)
  }
  clusters.sort((a, b) => b.length - a.length)

  const moves: LayoutResult['moves'] = []
  const partitions: CanvasPartition[] = []
  const cols = Math.max(1, Math.ceil(Math.sqrt(clusters.length)))
  let cursorY = 40
  const colWidth = 720
  clusters.forEach((group, index) => {
    const col = index % cols
    const row = Math.floor(index / cols)
    if (col === 0 && row > 0) cursorY += 520
    const baseX = 40 + col * colWidth
    const baseY = cursorY
    const members = group.map((id) => byId.get(id)).filter(Boolean) as CanvasNodeView[]
    const center = members.find((n) => n.kind === 'design') ?? members.slice().sort((a, b) => (adj.get(b.id)?.size ?? 0) - (adj.get(a.id)?.size ?? 0))[0]
    const ordered = [
      ...(center ? [center] : []),
      ...members.filter((n) => n.id !== center?.id).sort((a, b) => kindWeight(a.kind) - kindWeight(b.kind) || a.id.localeCompare(b.id))
    ]
    let x = baseX
    let y = baseY
    let rowH = 0
    const maxW = colWidth - PAD
    let maxX = baseX
    let maxY = baseY
    ordered.forEach((n, i) => {
      const w = Math.max(280, n.w)
      const h = Math.max(160, n.h)
      if (i === 0 && ordered.length > 1) {
        x = baseX
        y = baseY
      } else if (x + w > baseX + maxW) {
        x = baseX
        y += rowH + GAP
        rowH = 0
      }
      moves.push({ nodeId: n.id, from: { x: n.x, y: n.y }, to: { x, y } })
      maxX = Math.max(maxX, x + w)
      maxY = Math.max(maxY, y + h)
      rowH = Math.max(rowH, h)
      x += w + GAP
    })
    partitions.push({
      id: `p_${index + 1}`,
      label: labelOf(members),
      bounds: { x: baseX - 20, y: baseY - 36, w: maxX - baseX + 60, h: maxY - baseY + 72 },
      nodeIds: group
    })
    if (strategy === 'grid') {
      // grid 只影响列宽，这里保持同一套排布；radial/layered 作为后续策略占位
    }
  })
  return { moves, partitions, edgesPreserved: edges.length }
}
