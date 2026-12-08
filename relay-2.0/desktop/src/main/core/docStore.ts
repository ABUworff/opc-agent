import type { ActorId, BlockSnapshot, ResourceRef } from '../../shared/protocol'
import { resourceKey } from '../../shared/protocol'
import type { ReasonCode } from '../../shared/errors'
import { blockHash, Ledger, type BlockRow } from './ledger'
import { sanitizeDocHtml } from './docSafe'
import { LeaseManager } from './lease'

export type DocWrite =
  | { kind: 'replaceNode'; html: string }
  | { kind: 'patch'; mode: 'append' | 'prepend'; html: string }

export type CommitRequest = {
  actor: ActorId
  taskId?: string
  blockId: string
  write: DocWrite
  baseRev?: number
  baseHash?: string
  /**
   * 必填：E2 第 2 道闸门（旧纪元晚到即拒）不允许调用方省略。
   * 旧实现为可选参数，省略即静默跳过闸门，等于 F2 场景 9 的防线可被绕过。
   */
  leaseEpoch: number
  opId?: string
  at?: number
  note?: string
  gate?: string
  /** 给账本 UI 的人话摘要 */
  opName?: string
  mustPreserve?: string[]
}

export type CommitOutcome =
  | { ok: true; block: BlockRow; rev: number; hash: string }
  | { ok: false; code: ReasonCode; hint: string }

export type InsertRequest = {
  actor: ActorId
  taskId?: string
  afterBlockId: string
  newBlockId: string
  kind: string
  html: string
  /** 必填，理由同 CommitRequest.leaseEpoch */
  leaseEpoch: number
  opId?: string
  at?: number
}

const MAX_BLOCK_HTML = 12000

function textLength(html: string): number {
  return html.replace(/<[^>]*>/g, '').length
}

function appendHtml(current: string, addition: string, mode: 'append' | 'prepend'): string {
  if (mode === 'prepend') return addition + current
  const close = /<\/(ol|ul|div|blockquote|p)>/i.exec(current)
  if (close && close.index >= 0) {
    return current.slice(0, close.index) + addition + current.slice(close.index)
  }
  return current + addition
}

/**
 * 块级文档存储 + 五道防线里的第 2/3/4 道。
 * 顺序不可调换：幂等 → 纪元 → 用户租约 → CAS → 策略。
 */
export class DocStore {
  docId: string

  constructor(
    private ledger: Ledger,
    private leases: LeaseManager,
    docId: string
  ) {
    this.docId = docId
  }

  /** 多 Word 文档：切换当前文档而不重建 loop/工具闭包 */
  bindDoc(docId: string): void {
    this.docId = docId
  }

  /** 读出去之前统一清洗：历史库里可能存着终审复现过的那种带 onerror 的 HTML */
  blocks(): BlockRow[] {
    return this.ledger.blocks(this.docId).map((row) => this.toRow(row))
  }

  block(blockId: string): BlockRow | null {
    return this.ledger.block(this.docId, blockId)
  }

  snapshot(blockId: string): BlockSnapshot | null {
    const row = this.ledger.block(this.docId, blockId)
    if (!row) return null
    return this.toSnapshot(row)
  }

  private toRow(row: BlockRow): BlockRow {
    const clean = sanitizeDocHtml(row.html).html
    return clean === row.html ? row : { ...row, html: clean }
  }

  toSnapshot(row: BlockRow): BlockSnapshot {
    const safe = sanitizeDocHtml(row.html).html
    return {
      blockId: row.blockId,
      kind: row.kind,
      rev: row.rev,
      hash: row.hash,
      html: safe,
      author: (row.author as ActorId | null) ?? null,
      hasUserContent: !!row.hasUserContent
    }
  }

  /** 目标块资源（用于闸门与拒绝码） */
  private ref(blockId: string): ResourceRef {
    return { kind: 'doc', id: this.docId, blockId }
  }

  commit(req: CommitRequest): CommitOutcome {
    const blockRef = this.ref(req.blockId)
    const at = req.at ?? Date.now()

    let outcome: CommitOutcome | null = null

    const tx = this.ledger.db.transaction(() => {
      const current = this.ledger.block(this.docId, req.blockId)
      if (!current) {
        outcome = { ok: false, code: 'RESOURCE_NOT_FOUND', hint: `${req.blockId} 不存在` }
        return
      }

      // 1. 幂等：同一个 opId 只落库一次
      if (req.opId && this.ledger.opApplied(req.opId)) {
        outcome = { ok: false, code: 'DUPLICATE_OP', hint: `opId ${req.opId} 已应用` }
        return
      }

      // 2. 纪元闸门：接管前发出的旧动作，即使晚到也拒绝。无条件执行，不可省略。
      {
        const epoch = this.leases.epochOf(blockRef)
        if (req.leaseEpoch !== epoch) {
          outcome = {
            ok: false,
            code: 'STALE_LEASE_EPOCH',
            hint: `op 纪元 ${req.leaseEpoch} ≠ 当前纪元 ${epoch}`
          }
          return
        }
      }

      // 3. 用户租约硬拒绝
      if (req.actor !== 'user') {
        const userLease = this.leases.userHoldOf(blockRef)
        if (userLease) {
          outcome = {
            ok: false,
            code: 'LEASE_HELD_BY_USER',
            hint: `${resourceKey(userLease.resource)} 归用户所有`
          }
          return
        }
      }

      // 4. 块级 CAS（只认 blockRev / baseHash，不拿 docRev 近似）
      if (req.baseRev !== undefined && req.baseRev !== current.rev) {
        outcome = {
          ok: false,
          code: 'BASE_REV_MISMATCH',
          hint: `baseRev ${req.baseRev} ≠ 当前 rev ${current.rev}`
        }
        return
      }
      if (req.baseHash !== undefined && req.baseHash !== current.hash) {
        outcome = {
          ok: false,
          code: 'BASE_HASH_MISMATCH',
          hint: `baseHash ${req.baseHash} ≠ 当前 ${current.hash}`
        }
        return
      }

      // 5. 策略：不得覆盖用户内容、不得超尺寸、保留规则
      // 写库前清洗：文档块只允许排版用 HTML（见 shared/docsafe.ts）
      const nextHtml = sanitizeDocHtml(
        req.write.kind === 'patch'
          ? appendHtml(current.html, req.write.html, req.write.mode)
          : req.write.html
      ).html

      if (current.hasUserContent && req.actor !== 'user') {
        outcome = {
          ok: false,
          code: 'PRESERVE_VIOLATION',
          hint: `${req.blockId} 含用户内容，Agent 不得改写`
        }
        return
      }
      if (nextHtml.length > MAX_BLOCK_HTML) {
        outcome = { ok: false, code: 'POLICY_DENIED', hint: `块内容超过 ${MAX_BLOCK_HTML} 字符上限` }
        return
      }
      for (const needle of req.mustPreserve ?? []) {
        if (needle && !nextHtml.includes(needle)) {
          outcome = { ok: false, code: 'PRESERVE_VIOLATION', hint: `必须保留「${needle}」` }
          return
        }
      }

      const nextRev = current.rev + 1
      const nextHash = blockHash(nextHtml)
      const next: BlockRow = {
        ...current,
        html: nextHtml,
        rev: nextRev,
        hash: nextHash,
        author: req.actor,
        hasUserContent: current.hasUserContent || req.actor === 'user' ? 1 : 0,
        updatedAt: at
      }
      this.ledger.upsertBlock(next)
      if (req.opId) this.ledger.markOp(req.opId, at)
      this.ledger.bumpDocRev()

      this.ledger.appendEvent({
        at,
        type: 'block.commit',
        actor: req.actor,
        taskId: req.taskId,
        resource: blockRef,
        opId: req.opId,
        payload: {
          rev: nextRev,
          baseRev: current.rev,
          hash: nextHash,
          chars: textLength(nextHtml),
          note: req.note ?? null,
          gate: req.gate ?? null
        }
      })
      if (req.opId) {
        this.ledger.appendEvent({
          at,
          type: 'op.applied',
          actor: req.actor,
          taskId: req.taskId,
          resource: blockRef,
          opId: req.opId,
          payload: {
            op: req.opName ?? 'doc.replaceBlock',
            baseRev: current.rev,
            rev: nextRev,
            hash: nextHash
          }
        })
      }
      outcome = { ok: true, block: next, rev: nextRev, hash: nextHash }
    })

    tx()
    return outcome ?? { ok: false, code: 'POLICY_DENIED', hint: '未执行' }
  }

  insert(req: InsertRequest): CommitOutcome {
    const at = req.at ?? Date.now()
    let outcome: CommitOutcome | null = null

    const tx = this.ledger.db.transaction(() => {
      if (req.opId && this.ledger.opApplied(req.opId)) {
        outcome = { ok: false, code: 'DUPLICATE_OP', hint: `opId ${req.opId} 已应用` }
        return
      }
      const docRef: ResourceRef = { kind: 'doc', id: this.docId }
      if (req.leaseEpoch !== this.leases.epochOf(docRef)) {
        outcome = { ok: false, code: 'STALE_LEASE_EPOCH', hint: '文档纪元已变化' }
        return
      }
      if (req.actor !== 'user') {
        const userLease = this.leases.userHoldOf(docRef)
        if (userLease) {
          outcome = { ok: false, code: 'LEASE_HELD_BY_USER', hint: '文档由用户持有' }
          return
        }
      }
      if (this.ledger.block(this.docId, req.newBlockId)) {
        outcome = { ok: false, code: 'POLICY_DENIED', hint: `${req.newBlockId} 已存在` }
        return
      }
      if (!this.ledger.block(this.docId, req.afterBlockId)) {
        outcome = { ok: false, code: 'RESOURCE_NOT_FOUND', hint: `${req.afterBlockId} 不存在` }
        return
      }
      const safeHtml = sanitizeDocHtml(req.html).html
      if (safeHtml.length > MAX_BLOCK_HTML) {
        outcome = { ok: false, code: 'POLICY_DENIED', hint: '块内容超限' }
        return
      }

      const row = this.ledger.insertBlockAfter(this.docId, req.afterBlockId, {
        docId: this.docId,
        blockId: req.newBlockId,
        kind: req.kind,
        html: safeHtml,
        author: req.actor,
        rev: 1,
        hash: blockHash(safeHtml),
        hasUserContent: req.actor === 'user' ? 1 : 0,
        updatedAt: at
      })
      if (req.opId) this.ledger.markOp(req.opId, at)
      this.ledger.bumpDocRev()

      const newRef = this.ref(req.newBlockId)
      this.ledger.appendEvent({
        at,
        type: 'block.commit',
        actor: req.actor,
        taskId: req.taskId,
        resource: newRef,
        opId: req.opId,
        payload: {
          rev: 1,
          baseRev: 0,
          hash: row.hash,
          chars: textLength(row.html),
          inserted: true,
          after: req.afterBlockId
        }
      })
      if (req.opId) {
        this.ledger.appendEvent({
          at,
          type: 'op.applied',
          actor: req.actor,
          taskId: req.taskId,
          resource: newRef,
          opId: req.opId,
          payload: { op: 'doc.insertBlock', after: req.afterBlockId }
        })
      }
      outcome = { ok: true, block: row, rev: 1, hash: row.hash }
    })

    tx()
    return outcome ?? { ok: false, code: 'POLICY_DENIED', hint: '未执行' }
  }
}
