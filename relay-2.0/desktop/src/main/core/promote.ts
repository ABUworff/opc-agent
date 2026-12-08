import type { BlockSnapshot, PromotePacket, ResourceRef, UserAction } from '../../shared/protocol'
import { resourceKey } from '../../shared/protocol'
import { shortHash } from './ledger'

export type BuildPacketInput = {
  promoteId: string
  at: number
  resource: ResourceRef
  docId: string
  before: { url: string; title: string; epoch: number }
  after: { url: string; title: string; epoch: number }
  actions: UserAction[]
  selectionText: string
  screenshotRef?: string
  /** 用户在 UI 里主动选择的意图；为空表示由动作序列推断 */
  intentLabel?: string
  /** 交接当刻真实页面快照压缩成的结构摘要 */
  domDigest?: string
  fromStepId: string
  task: { id: string; state: string; goal: string }
  blocks: BlockSnapshot[]
  reasoningEffort?: string
  canvasSnapshot?: PromotePacket['canvasSnapshot']
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)
const round2 = (n: number): number => Math.round(n * 100) / 100

/** 交接物不是文本，是契约：模型读这些结构化字段决定下一步 */
export function buildPromotePacket(input: BuildPacketInput): PromotePacket {
  const userBlocks = input.blocks.filter((b) => b.hasUserContent || b.author === 'user')

  // 导航序列：每条的 from 取上一跳地址，形成真实路径
  let cursorUrl = input.before.url
  const navigations = input.actions
    .filter((a): a is Extract<UserAction, { type: 'navigate' }> => a.type === 'navigate')
    .map((a) => {
      const from = cursorUrl
      cursorUrl = a.url
      return { from, to: a.url, at: a.at }
    })

  const interactions = input.actions
    .filter((a) => a.type === 'click' || a.type === 'select')
    .map((a) =>
      a.type === 'click'
        ? { type: 'click' as const, target: a.target, at: a.at }
        : { type: 'select' as const, text: a.text, at: a.at }
    )

  const preserve: PromotePacket['preserve'] = userBlocks.map((b) => ({
    target: { kind: 'doc', id: input.docId, blockId: b.blockId },
    strength: 'pin' as const,
    note: `块 ${b.blockId}（${b.kind}，rev ${b.rev}）里有你写的内容，不要覆盖`
  }))
  const pagePinned = Boolean(input.selectionText) || navigations.length > 0
  if (pagePinned) {
    preserve.push({
      target: input.resource,
      strength: 'prefer',
      note: `停在「${input.after.title || input.after.url}」，交接后从当前地址继续`
    })
  }

  const mayWrite: PromotePacket['permissions']['mayWrite'] = userBlocks.length
    ? ['append']
    : ['append', 'rewrite-with-consent']

  const taskRunning = input.task.state === 'running' || input.task.state === 'paused'
  // 用户手改过内容 = 和 agent 的假设可能冲突，先停下来对齐，而不是直接 continue
  const directive: PromotePacket['directive'] = !taskRunning
    ? 'wait'
    : userBlocks.length
      ? 'wait'
      : navigations.length && input.after.url !== input.before.url
        ? 'replan'
        : 'continue'

  const picked = input.intentLabel?.trim() || ''
  const inferredLabel = input.selectionText
    ? '基于选中的内容继续'
    : navigations.length
      ? '从新打开的页面继续'
      : interactions.length
        ? '沿用页面上的操作继续'
        : '在当前页面继续'
  // 置信度只由可观测证据决定：用户手选只是加权，不等于 100%
  const evidenceScore = Math.min(
    1,
    (input.selectionText ? 0.45 : 0) +
      Math.min(0.2, navigations.length * 0.1) +
      Math.min(0.2, interactions.length * 0.08) +
      Math.min(0.1, input.actions.length * 0.02)
  )
  const confidence = round2(
    picked ? Math.min(0.95, 0.55 + evidenceScore * 0.4) : Math.min(0.98, 0.42 + evidenceScore * 0.5)
  )

  const afterHash = shortHash(`${input.after.url}\n${input.after.title}\n${input.selectionText}`)
  const beforeHash = shortHash(`${input.before.url}\n${input.before.title}`)
  const actionTrace = input.actions.map((a) => (a.type === 'navigate' ? a.url : a.type === 'select' ? a.text : a.target))
  const textDigest = input.selectionText
    ? clip(input.selectionText, 500)
    : clip(
        `${input.after.title || input.after.url}${actionTrace.length ? ` · 用户动作 ${actionTrace.length} 次：${actionTrace.join(' → ')}` : ''}`,
        500
      )

  return {
    promoteId: input.promoteId,
    resource: input.resource,
    promotedBy: 'user',
    at: input.at,
    trigger: 'release',
    before: {
      rev: input.before.epoch,
      hash: beforeHash,
      url: input.before.url,
      title: input.before.title
    },
    after: {
      rev: input.after.epoch,
      hash: afterHash,
      url: input.after.url,
      title: input.after.title
    },
    diff: {
      kind: 'browser',
      navigations,
      interactions
    },
    actions: input.actions,
    authority: {
      rev: input.after.epoch,
      hash: afterHash,
      siblingsChanged: userBlocks
    },
    preserve,
    permissions: {
      mayWrite,
      mayNavigate: !pagePinned,
      mayRead: true,
      mayDeleteUserContent: false,
      maxUnitsPerApply: Math.max(1, Math.min(4, Math.max(1, input.actions.length)))
    },
    directive,
    resume: {
      taskId: input.task.id,
      fromStepId: input.fromStepId,
      cursor: {
        url: input.after.url,
        pageTitle: input.after.title,
        selectionText: input.selectionText,
        blockId: userBlocks[0]?.blockId,
        blockRev: userBlocks[0]?.rev
      }
    },
    intent: { label: picked || inferredLabel, confidence, source: picked ? 'user-picked' : 'inferred' },
    evidence: {
      screenshotRef: input.screenshotRef,
      textDigest,
      domDigest: input.domDigest
    },
    reasoningEffort: input.reasoningEffort,
    canvasSnapshot: input.canvasSnapshot
  }
}

export function packetResourceKey(p: PromotePacket): string {
  return resourceKey(p.resource)
}
