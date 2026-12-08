import type { EventRecord } from '../../../shared/protocol'

export function escapeHtml(str: string): string {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

export function actorMeta(actor: string | null | undefined): { key: string; label: string; tone: string } {
  if (!actor) return { key: 'none', label: '未写入', tone: 'none' }
  if (actor === 'user') return { key: 'user', label: '你', tone: 'user' }
  if (actor.startsWith('agent')) return { key: 'agent', label: actor.replace('agent:', 'Agent '), tone: 'agent' }
  if (actor.startsWith('tool')) return { key: 'tool', label: actor.replace('tool:', ''), tone: 'tool' }
  return { key: 'none', label: actor, tone: 'none' }
}

export function stateLabel(s: string): string {
  return (
    {
      queued: '排队',
      running: '运行中',
      suspended: '已挂起',
      blocked: '阻塞',
      done: '完成',
      failed: '失败',
      cancelled: '取消',
      skipped: '跳过'
    } as Record<string, string>
  )[s] || s
}

export function stepTone(state: string): string {
  if (state === 'suspended' || state === 'blocked') return 'danger'
  if (state === 'done') return 'success'
  if (state === 'running') return 'agent'
  return 'muted'
}

export function stepIconName(s: string): string {
  if (s === 'done') return 'check'
  if (s === 'blocked') return 'lock'
  if (s === 'skipped') return 'chevron-right'
  return 'circle'
}

export function fmtTime(at: number, startedAt: number): string {
  const d = Math.max(0, at - startedAt) / 1000
  const m = Math.floor(d / 60)
  const s = d % 60
  return `+${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`
}

export function relTime(at: number, now: number): string {
  const d = Math.max(0, (now - at) / 1000)
  return d < 0.1 ? '刚刚' : `${d.toFixed(1)}s`
}

export function laneOf(actor: string): 'user' | 'agent' | null {
  if (actor === 'user') return 'user'
  if (actor.startsWith('agent:')) return 'agent'
  return null
}

export function parallelClusters(events: EventRecord[]): { at: number; actors: string[] }[] {
  // 只有不同 taskId 在同一时间窗（1s）内出现 op.applied 才算并行
  const applied = events.filter((e) => e.type === 'op.applied' && !!e.taskId)
  const clusters: { at: number; actors: Set<string> }[] = []
  for (const e of applied) {
    const c = clusters.find((x) => Math.abs(x.at - e.at) <= 1000)
    if (c) c.actors.add(e.taskId!)
    else clusters.push({ at: e.at, actors: new Set([e.taskId!]) })
  }
  return clusters
    .filter((c) => c.actors.size >= 2)
    .map((c) => ({ at: c.at, actors: Array.from(c.actors) }))
    .sort((a, b) => a.at - b.at)
}

export function eventDetail(e: EventRecord): string {
  const p = e.payload || {}
  const str = (k: string): string => (p[k] == null ? '' : String(p[k]))
  switch (e.type) {
    case 'block.commit':
      return `rev ${str('rev')} · baseRev ${str('baseRev')} · ${str('hash')}${p.inserted ? ' · insertBlock' : ''}${p.note ? ` · ${str('note')}` : ''}`
    case 'op.applied':
      return `${str('op') || 'op'}${p.navigateCount ? ` · navigate=${str('navigateCount')}` : ''}${p.baseRev != null ? ` · baseRev ${str('baseRev')}` : ''}${p.skippedNavigate ? ' · 跳过导航' : ''}${p.digest ? ` · ${str('digest')}` : ''}`
    case 'op.attempt':
      return `${str('tool') || str('op') || 'step'} · ${str('rationale') || str('op')}${p.status ? ` · ${str('status')}` : ''}${p.code ? ` · ${str('code')}` : ''}`
    case 'op.rejected':
      return `${str('op') || 'op'} · ${str('code')}${p.detail ? ` · ${str('detail')}` : ''}`
    case 'op.aborted':
      return `${e.opId || 'op'} · ${str('reason') || 'aborted'}`
    case 'task.suspend':
      return `${str('reason')} · ${str('stepId')} · ${str('gate')}`
    case 'task.failed':
      return `${str('code') || ''}${p.detail ? ` · ${str('detail')}` : ''}`
    case 'task.done':
      return `${str('summary')}${p.steps ? ` · ${str('steps')} 步` : ''}`
    case 'task.replan':
      return `${str('blockedStep')} → ${str('strategy')}`
    case 'promote.emit':
      return `${str('promoteId')} · ${str('intent')} · directive ${str('directive')}`
    case 'promote.consumed':
      return `${str('promoteId')} · directive ${str('directive')}`
    case 'llm.call':
      return `${str('purpose')} · ${str('tokens')} tokens${p.scripted ? ' · 离线脚本' : ''}`
    case 'lease.acquire':
      return `${str('mode')} · ${str('reason')} · epoch ${str('epoch')}${p.blocksWrites ? ' · blocksWrites' : ''}`
    case 'lease.release':
      return `epoch ${str('epoch')}`
    case 'lease.bump':
      return `epoch → ${str('epoch')} · ${str('reason')}`
    case 'export.done':
      return `${str('file')} · 来源 ${str('sources')}`
    case 'prefs.change':
      return `${str('key')}: ${str('from')} → ${str('to')}`
    case 'config.change':
      return `${str('model')}${p.baseUrl ? ` · ${str('baseUrl')}` : ''}`
    case 'permission.change':
      return Object.keys(p)
        .map((k) => `${k}=${p[k] ? 'on' : 'off'}`)
        .join(' · ')
    case 'canvas.toolbarAction':
      return `${str('tool')}${p.selectedId ? ` · ${str('selectedId')}` : ''}`
    case 'browser.cmd':
      return `${str('cmd')}${p.value ? ` · ${str('value')}` : ''}${p.ok === false ? ' · 未执行' : ''}`
    case 'annotate.add':
      return `${str('note')} · ${str('text') || str('selector')}`
    case 'canvas.nodeCreated':
      return `${str('kind')} · ${str('label')} · ${str('author')}`
    case 'canvas.edgeCreated':
      return `${str('from')} → ${str('to')}${p.label ? ` · ${str('label')}` : ''}`
    case 'canvas.nodeUpdated':
      return `${str('nodeId')}${p.label ? ` · ${str('label')}` : ''}`
    default:
      return Object.keys(p)
        .map((k) => `${k}=${JSON.stringify(p[k])}`)
        .join(' ')
  }
}
