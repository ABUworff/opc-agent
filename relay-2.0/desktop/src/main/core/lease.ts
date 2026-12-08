import type { ActorId, Lease, LeaseReason, ResourceRef } from '../../shared/protocol'
import { ancestors, resourceKey } from '../../shared/protocol'
import type { ReasonCode } from '../../shared/errors'
import { Ledger } from './ledger'

export type AcquireRequest = {
  resource: ResourceRef
  holder: ActorId
  mode: Lease['mode']
  reason: LeaseReason
  taskId?: string
  at?: number
}

export type AcquireOutcome = { ok: true; lease: Lease } | { ok: false; code: ReasonCode; hint: string }

let leaseSeq = 0

/**
 * 资源级租约 + 纪元。
 * 用户租约永不被抢占、永不自动过期；agent 租约在用户接管时被硬拒绝。
 */
export class LeaseManager {
  private leases = new Map<string, Lease>()

  constructor(
    private ledger: Ledger,
    private now: () => number = () => Date.now()
  ) {}

  reset(): void {
    this.leases.clear()
  }

  list(): Lease[] {
    return Array.from(this.leases.values()).sort((a, b) => a.acquiredAt - b.acquiredAt)
  }

  /**
   * 纪元按"祖先链折叠"读取：资源自身与任一祖先上的 bump 都会改变本资源的纪元。
   * 必须与 userHoldOf / holderOf 的祖先语义一致——否则「整篇接管」只 bump 文档键，
   * 块级在途 op 读到的仍是旧值，第 2 道闸门对被整篇接管的块完全失效。
   * 折叠用求和而非取最大值：计数器只增不减，求和才能保证任一祖先 bump 后取值必然改变
   * （取最大值会在「低层追上高层」时发生碰撞）。
   */
  epochOf(resource: ResourceRef): number {
    let folded = 0
    for (const key of ancestors(resource)) {
      folded += this.epochOfKey(key)
    }
    return folded
  }

  private bumpEpoch(key: string): number {
    const next = this.epochOfKey(key) + 1
    this.ledger.setEpoch(key, next)
    return next
  }

  private epochOfKey(key: string): number {
    const stored = this.ledger.epoch(key)
    if (stored === 0) {
      this.ledger.setEpoch(key, 1)
      return 1
    }
    return stored
  }

  /**
   * bump 资源键后返回折叠纪元。
   * 租约上盖的 epoch 与提交闸门读的 epoch 必须同一口径，
   * 否则折叠后租约盖章值恒小于闸门读值，所有正常写入都会被误判为旧纪元。
   */
  private bumpAndFold(resource: ResourceRef): number {
    this.bumpEpoch(resourceKey(resource))
    return this.epochOf(resource)
  }

  /** 任一祖先上的用户 exclusive 租约（整篇也会挡住某块） */
  userHoldOf(resource: ResourceRef): Lease | null {
    const keys = ancestors(resource)
    for (const lease of this.leases.values()) {
      if (lease.holder !== 'user' || lease.mode !== 'exclusive') continue
      const leaseKey = resourceKey(lease.resource)
      if (keys.includes(leaseKey)) return lease
    }
    return null
  }

  /** 该资源及其祖先上的任意 exclusive 租约 */
  holderOf(resource: ResourceRef): Lease | null {
    const keys = ancestors(resource)
    for (const lease of this.leases.values()) {
      if (lease.mode !== 'exclusive') continue
      if (keys.includes(resourceKey(lease.resource))) return lease
    }
    return null
  }

  hasUserEditLease(docId: string, blockId: string): boolean {
    for (const lease of this.leases.values()) {
      if (lease.holder !== 'user' || lease.reason !== 'user-authoring') continue
      if (lease.resource.kind === 'doc' && lease.resource.id === docId && lease.resource.blockId === blockId) return true
    }
    return false
  }

  acquire(req: AcquireRequest): AcquireOutcome {
    const key = resourceKey(req.resource)
    const at = req.at ?? this.now()

    if (req.mode === 'shared-read') {
      const epoch = this.epochOf(req.resource)
      const lease: Lease = {
        leaseId: `ls_${++leaseSeq}`,
        resource: req.resource,
        holder: req.holder,
        epoch,
        mode: 'shared-read',
        reason: req.reason,
        taskId: req.taskId,
        acquiredAt: at,
        expiresAt: null,
        blocksWrites: false
      }
      this.leases.set(lease.leaseId, lease)
      this.ledger.appendEvent({
        at,
        type: 'lease.acquire',
        actor: req.holder,
        taskId: req.taskId,
        resource: req.resource,
        payload: { mode: lease.mode, reason: lease.reason, epoch, blocksWrites: false }
      })
      return { ok: true, lease }
    }

    if (req.holder !== 'user') {
      const user = this.userHoldOf(req.resource)
      if (user) {
        return { ok: false, code: 'LEASE_HELD_BY_USER', hint: `${resourceKey(user.resource)} 正由用户持有` }
      }
      const holder = this.holderOf(req.resource)
      if (holder && holder.holder !== req.holder) {
        return { ok: false, code: 'LEASE_CONFLICT', hint: `${resourceKey(holder.resource)} 已被 ${holder.holder} 持有` }
      }
    }

    const same = Array.from(this.leases.values()).find(
      (l) => resourceKey(l.resource) === key && l.holder === req.holder && l.mode === 'exclusive'
    )
    if (same) return { ok: true, lease: same }

    if (req.holder === 'user') {
      // 用户接管：先丢弃该资源上的其它写者（在途 op 由提交闸门 epoch 兜底）
      for (const lease of Array.from(this.leases.values())) {
        const lk = resourceKey(lease.resource)
        if (lk === key || lk.startsWith(`${key}.`) || (key.endsWith('#*') && lk.startsWith(`${key.slice(0, -1)}#`))) {
          this.leases.delete(lease.leaseId)
        }
      }
    }

    const epoch = this.bumpAndFold(req.resource)
    const lease: Lease = {
      leaseId: `ls_${++leaseSeq}`,
      resource: req.resource,
      holder: req.holder,
      epoch,
      mode: 'exclusive',
      reason: req.reason,
      taskId: req.taskId,
      acquiredAt: at,
      expiresAt: null,
      blocksWrites: req.holder === 'user'
    }
    this.leases.set(lease.leaseId, lease)
    this.ledger.appendEvent({
      at,
      type: 'lease.acquire',
      actor: req.holder,
      taskId: req.taskId,
      resource: req.resource,
      payload: {
        mode: lease.mode,
        reason: lease.reason,
        epoch: lease.epoch,
        blocksWrites: lease.blocksWrites
      }
    })
    return { ok: true, lease }
  }

  /** 接管：abort 由调用方负责；这里做 epoch++ 后授予用户 exclusive */
  takeover(resource: ResourceRef, at?: number): Lease {
    const ts = at ?? this.now()
    const key = resourceKey(resource)
    for (const lease of Array.from(this.leases.values())) {
      if (resourceKey(lease.resource) === key) this.leases.delete(lease.leaseId)
    }
    const epoch = this.bumpAndFold(resource)
    this.ledger.appendEvent({
      at: ts,
      type: 'lease.bump',
      actor: 'user',
      resource,
      payload: { epoch, reason: 'user-takeover' }
    })
    const lease: Lease = {
      leaseId: `ls_${++leaseSeq}`,
      resource,
      holder: 'user',
      epoch,
      mode: 'exclusive',
      reason: 'user-takeover',
      acquiredAt: ts,
      expiresAt: null,
      blocksWrites: true
    }
    this.leases.set(lease.leaseId, lease)
    this.ledger.appendEvent({
      at: ts,
      type: 'lease.acquire',
      actor: 'user',
      resource,
      payload: { mode: 'exclusive', reason: 'user-takeover', epoch, blocksWrites: true }
    })
    return lease
  }

  release(leaseId: string, at?: number): Lease | null {
    const lease = this.leases.get(leaseId)
    if (!lease) return null
    this.leases.delete(leaseId)
    const ts = at ?? this.now()
    const epoch = this.bumpAndFold(lease.resource)
    this.ledger.appendEvent({
      at: ts,
      type: 'lease.release',
      actor: lease.holder,
      taskId: lease.taskId,
      resource: lease.resource,
      payload: { epoch }
    })
    return lease
  }

  releaseByHolder(resource: ResourceRef, holder: ActorId, at?: number): Lease | null {
    const key = resourceKey(resource)
    const found = Array.from(this.leases.values()).find(
      (l) => resourceKey(l.resource) === key && l.holder === holder
    )
    return found ? this.release(found.leaseId, at) : null
  }

  releaseAllBy(holder: ActorId, at?: number): void {
    for (const lease of Array.from(this.leases.values())) {
      if (lease.holder === holder) this.release(lease.leaseId, at)
    }
  }
}
