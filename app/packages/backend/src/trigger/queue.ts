/**
 * T2 事件队列（方案 v2.1 §7：触发器 + 事件队列 + trace 落库）
 *
 * 设计要点：
 * - seq 在 session 内严格递增，事务内分配（借鉴 harness event_envelope 的 seq 对账）
 * - 事件先落 events 表（status=pending），再分发给 processor
 * - processor 由 T3 部门链注册，本文件不含业务逻辑（分片约束）
 * - 因果链靠 session→shard→tool trace 三件套，不引入额外 id
 * - 同一事件（tenant+session+seq）用处理占位互斥：入队自动处理与 drain 并发时
 *   handler 只执行一次；占位不落库，重启后 pending/failed 照旧重放
 * - 业务事件只接受 kind=business 的业务 session，agent/memory 内部会话拒绝注入
 */
import { EventEmitter } from 'node:events';
import type { DomainEvent, EventActor, EventKind, InjectEventInput, Session } from '@opc-agent/shared';
import { getDb, tx } from '../data/db.js';
import { writeTrace } from '../trace/tracer.js';
import { getSession } from '../session/session.js';
import { isMemorySession } from '../agents/memory/store.js';
import { scanSensitiveValue } from '../agents/audit/sensitive.js';

/** 事件处理器：T3 部门链注册，返回处理结果写入 payload */
export type EventProcessor = (event: DomainEvent) => Promise<Record<string, unknown>>;
export interface StoredEvent extends DomainEvent {
  status: 'pending' | 'processed' | 'failed';
}

class EventQueue extends EventEmitter {
  private static instance: EventQueue | null = null;
  private processor: EventProcessor | null = null;
  /**
   * 处理占位：同一事件同一时刻只允许一个 handler 在跑。入队自动处理与 drain
   * 撞上同一事件时，后到者等待占位结束并返回 false（本次没有执行 handler）。
   * 只按事件加锁：部门链 handler 内部会再入队并同步处理下一环，session 级锁会自锁。
   * 占位不落库，重启后为空，pending/failed 事件照旧重放；慢模型、失败重试语义不变。
   */
  private inFlight = new Map<string, Promise<boolean>>();

  /** 业务事件只能落在业务 session：agent/memory 内部会话走消息总线，不进事件队列 */
  private assertEventTarget(sessionId: string, tenantId: string): Session {
    // 队列层也强制校验归属，防止未来新增 HTTP/CLI 调用方绕过 routes。
    const session = getSession(sessionId, tenantId);
    if (!session) {
      throw new Error('E_SESSION_NOT_FOUND: session 不属于该租户或不存在，禁止入队');
    }
    if (session.kind !== 'business' || isMemorySession(sessionId, tenantId)) {
      const target = session.kind !== 'business' ? `kind=${session.kind}` : 'memory session';
      throw new Error(`E_SESSION_NOT_EVENT_TARGET: 目标 session 不是业务会话（${target}），禁止入队业务事件`);
    }
    return session;
  }

  static get(): EventQueue {
    if (!EventQueue.instance) EventQueue.instance = new EventQueue();
    return EventQueue.instance;
  }

  /** T3 注册唯一处理器（禁止多处理器，避免业务顺序混乱） */
  registerProcessor(processor: EventProcessor): void {
    if (this.processor) throw new Error('E_PROCESSOR_EXISTS: 事件处理器已注册，禁止覆盖');
    this.processor = processor;
  }

  hasProcessor(): boolean {
    return this.processor !== null;
  }

  /**
   * 入队：事务内分配 seq + 落库 + trace，然后分发。
   * @param input 事件输入
   * @param sessionId 显式指定（CLI 场景）；不指定则新建 session
   * @param autoProcess 是否立即分发（演习模式 true）
   */
  async enqueue(
    input: InjectEventInput,
    sessionId: string,
    autoProcess = true
  ): Promise<DomainEvent> {
    // 归属 + 会话类型前置校验：拒绝时事件未落库、未写 trace，零副作用。
    this.assertEventTarget(sessionId, input.tenant_id);
    // 来客原始内容先于事件落库拦截。内部事件会携带审计证据/方案摘要，
    // 不能把规则编号中的 "token" 等词误判为秘密；产物正文由 audit + trace 脱敏覆盖。
    if (input.kind === 'lead.inbound' || input.kind === 'lead.outreach') {
      const sensitive = scanSensitiveValue(input.payload);
      if (sensitive.length) {
        const codes = [...new Set(sensitive.map((f) => f.rule_id))].join(',');
        throw new Error(`E_SENSITIVE_EVENT_BLOCKED: 来客内容命中敏感规则 ${codes}，事件未落库`);
      }
    }
    const event = tx(() => {
      // 事务内取 max(seq)+1，保证 session 内严格递增
      const row = getDb().sqlite
        .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM events WHERE session_id = ? AND tenant_id = ?')
        .get(sessionId, input.tenant_id) as { next_seq: number };
      const at = new Date().toISOString();
      const e: DomainEvent = {
        session_id: sessionId,
        tenant_id: input.tenant_id,
        seq: row.next_seq,
        kind: input.kind,
        actor: input.actor,
        payload: input.payload,
        at,
      };
      getDb().sqlite
        .prepare('INSERT INTO events (session_id, tenant_id, type, payload, at, seq, actor, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(e.session_id, e.tenant_id, e.kind, JSON.stringify(e.payload), e.at, e.seq, e.actor, 'pending');
      return e;
    });

    // 入队 trace：shard=trigger，定位三件套齐全
    writeTrace({
      session_id: sessionId,
      tenant_id: input.tenant_id,
      shard: 'trigger',
      tool: 'event_enqueue',
      tier: 'system',
      input: { kind: input.kind, actor: input.actor, seq: event.seq },
      output: { seq: event.seq },
      latency_ms: 0,
      ok: true,
    });

    this.emit('event', event);
    if (autoProcess) await this.process(event);
    return event;
  }

  /** 分发单个事件给 processor；无 processor 时保持 pending（T3 接入前可安全入队） */
  process(event: DomainEvent): Promise<boolean> {
    if (!this.processor) return Promise.resolve(false);
    const key = eventKey(event);
    const running = this.inFlight.get(key);
    // 已有处理占位：等待其结束（保持 drain 的处理顺序），但本次调用不重复执行 handler。
    if (running) return running.then(() => false);
    const run = this.runProcess(event).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }

  private async runProcess(event: DomainEvent): Promise<boolean> {
    const processor = this.processor;
    if (!processor) return false;
    // 占位建立后重读库内状态：drain 可能拿着入队处理前的 pending 行快照，
    // 而该事件已被自动处理完成，此时不能再跑一次 handler。
    if (this.readStatus(event) === 'processed') return false;
    const start = performance.now();
    try {
      const result = await processor(event);
      this.markStatus(event, 'processed', result);
      writeTrace({
        session_id: event.session_id,
        tenant_id: event.tenant_id,
        shard: 'trigger',
        tool: 'event_processed',
        tier: 'system',
        input: { seq: event.seq, kind: event.kind },
        output: result,
        latency_ms: Math.round(performance.now() - start),
        ok: true,
      });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.markStatus(event, 'failed', { error: message });
      writeTrace({
        session_id: event.session_id,
        tenant_id: event.tenant_id,
        shard: 'trigger',
        tool: 'event_processed',
        tier: 'system',
        input: { seq: event.seq, kind: event.kind },
        output: null,
        error: message,
        latency_ms: Math.round(performance.now() - start),
        ok: false,
      });
      return false;
    }
  }

  /** 重放 pending/failed 事件（T7 checkpoint 续跑的基础） */
  async drain(sessionId: string, tenantId: string): Promise<number> {
    // 历史版本可能把业务事件注入过 agent/memory 会话；重放同样拒绝，
    // 否则续跑会把嵌套业务链重新跑一遍。
    this.assertEventTarget(sessionId, tenantId);
    const rows = getDb().sqlite
      .prepare("SELECT * FROM events WHERE session_id = ? AND tenant_id = ? AND status IN ('pending','failed') ORDER BY seq ASC")
      .all(sessionId, tenantId) as Array<Record<string, unknown>>;
    let count = 0;
    for (const r of rows) {
      const event: DomainEvent = {
        session_id: String(r.session_id),
        tenant_id: String(r.tenant_id),
        seq: Number(r.seq),
        kind: String(r.type) as EventKind,
        actor: String(r.actor) as EventActor,
        // 注意：markStatus 会把 _result 合并进 payload；重放业务 handler 时
        // 必须剥离上次结果，不能把旧 _result 当成新的输入。
        payload: stripProcessingResult(JSON.parse(String(r.payload))),
        at: String(r.at),
      };
      // 扫描快照可能已过期：并发 drain 或入队自动处理已经接管该事件。
      // 正在处理中的由占位方负责；已处理完的不再计数，更不能把结果覆盖成 skipped。
      if (this.inFlight.has(eventKey(event))) continue;
      if (this.readStatus(event) === 'processed') continue;
      // 已有更晚的成功后继说明该失败步骤的产物已被人工/后续恢复接管，
      // 不回退重跑，避免重复方案/派活/产物。
      // 仅当该事件已经产生成功后继时跳过；不能因为存在无关的 health.ping
      // 或人工事件就阻断失败链恢复。
      const nextKind = NEXT_BUSINESS_KIND[event.kind];
      const laterProcessed = nextKind ? getDb().sqlite.prepare(`
        SELECT 1 AS x FROM events
        WHERE session_id = ? AND tenant_id = ? AND seq > ? AND type = ? AND status = 'processed'
        LIMIT 1
      `).get(sessionId, tenantId, event.seq, nextKind) : null;
      if (laterProcessed) {
        // 已有成功后继：不重复执行副作用，但把当前 pending/failed 标记为
        // 已由后续事件恢复，避免每次 drain 都重复扫描、计数不一致。
        this.markStatus(event, 'processed', {
          skipped: true, reason: 'successor_already_processed', next_kind: nextKind,
        });
        count++;
        continue;
      }
      if (await this.process(event)) count++;
    }
    return count;
  }

  /** 按 session 取事件（强制 tenant 过滤，含 seq 排序） */
  list(sessionId: string, tenantId: string, limit = 200): StoredEvent[] {
    const rows = getDb().sqlite
      .prepare('SELECT * FROM events WHERE session_id = ? AND tenant_id = ? ORDER BY seq ASC, id ASC LIMIT ?')
      .all(sessionId, tenantId, limit) as Array<Record<string, unknown>>;
    return rows.map(toStoredEvent);
  }

  /**
   * 按类型取该 session 的完整事件序列（强制 tenant 过滤，无固定窗口截断）。
   * trigger 是 events 的所有者：调用方（如复核去重）只关心“有没有这类事件”，
   * 不在本层做任何业务判断，也不允许调用方恢复裸 SQL 或靠 list 的大 limit 猜窗口。
   */
  listByKind(sessionId: string, tenantId: string, kind: EventKind): StoredEvent[] {
    if (!sessionId || !tenantId) {
      throw new Error('E_MISSING_FILTER: listByKind 必须同时指定 session_id 与 tenant_id');
    }
    const rows = getDb().sqlite
      .prepare('SELECT * FROM events WHERE session_id = ? AND tenant_id = ? AND type = ? ORDER BY seq ASC, id ASC')
      .all(sessionId, tenantId, kind) as Array<Record<string, unknown>>;
    return rows.map(toStoredEvent);
  }

  private readStatus(event: DomainEvent): string | null {
    const row = getDb().sqlite
      .prepare('SELECT status FROM events WHERE session_id = ? AND tenant_id = ? AND seq = ?')
      .get(event.session_id, event.tenant_id, event.seq) as { status: string } | undefined;
    return row?.status ?? null;
  }

  private markStatus(event: DomainEvent, status: string, result: Record<string, unknown>): void {
    tx(() => {
      getDb().sqlite
        .prepare('UPDATE events SET status = ?, payload = ? WHERE session_id = ? AND tenant_id = ? AND seq = ?')
        .run(status, JSON.stringify({ ...event.payload, _result: result }), event.session_id, event.tenant_id, event.seq);
    });
  }
}

export const eventQueue = EventQueue.get();

const NEXT_BUSINESS_KIND: Partial<Record<EventKind, EventKind>> = {
  'lead.inbound': 'marketing.plan_ready',
  'lead.outreach': 'marketing.plan_ready',
  'marketing.plan_ready': 'secretary.dispatched',
  'secretary.dispatched': 'dev.artifact_ready',
};

function stripProcessingResult(payload: Record<string, unknown>): Record<string, unknown> {
  const { _result: _ignored, ...input } = payload;
  return input;
}

/** 库行 → 事件协议：list/listByKind 共用，避免两处映射漂移 */
function toStoredEvent(r: Record<string, unknown>): StoredEvent {
  return {
    session_id: String(r.session_id),
    tenant_id: String(r.tenant_id),
    seq: Number(r.seq),
    kind: String(r.type) as EventKind,
    actor: String(r.actor) as EventActor,
    payload: JSON.parse(String(r.payload)),
    at: String(r.at),
    status: String(r.status) as StoredEvent['status'],
  };
}

/** 处理占位键：tenant + session + seq 才能唯一标识一条事件 */
function eventKey(event: Pick<DomainEvent, 'tenant_id' | 'session_id' | 'seq'>): string {
  return `${event.tenant_id}\u0000${event.session_id}\u0000${event.seq}`;
}
