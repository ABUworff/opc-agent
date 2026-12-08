/**
 * 部门链编排（方案 v2.1 §3/§5）
 * 来客 → 营销出方案 → 秘书派活 → 开发出产物 → 停（等 T5 校验 / T7 人工复核）
 *
 * 分片约束：编排器只做事件路由与产物串联，不含任何部门业务逻辑。
 * 每个 handler 只处理自己的事件类型，靠队列事件流转接力。
 */
import type { DomainEvent, EventKind, ArtifactManifest } from '@opc-agent/shared';
import { eventQueue } from '../trigger/queue.js';
import { dispatchToAgent, AGENT_BY_KIND, getLastArtifacts } from './runtime.js';
import { writeTrace } from '../trace/tracer.js';
import { getDb } from '../data/db.js';

/** 终态产物从持久化 agent 出站消息读取（§10-2），不再使用进程内 Map。 */
export { getLastArtifacts };

/**
 * 处理器：注册到 T2 事件队列。
 * 对每个事件：调对应 handler → 把产出作为 payload 发下一环事件 → 若无下一环则记录终态。
 */
export async function departmentProcessor(event: DomainEvent): Promise<Record<string, unknown>> {
  const agent = AGENT_BY_KIND[event.kind];
  if (!agent) {
    // 终态事件：不在本链处理业务逻辑，但 dev.artifact_ready 需保存产物供人工复核。
    // 产物已由 runtime 写入 agent_messages（持久化），这里不再维护进程内 Map。
    if (event.kind === 'dev.artifact_ready') {
      // T7：artifact_ready 已由队列持久化后再投递复核，保证事件顺序为
      // secretary.dispatched → dev.artifact_ready → review.requested。
      const manifest = event.payload.manifest as Partial<ArtifactManifest> | undefined;
      // 复核包只能绑定本 session 的正式产物；manifest 缺失/空清单一律 fail-closed，
      // 不能静默跳过（否则伪造事件会被当成“无复核需求”混过去）。
      if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.files) || manifest.files.length === 0) {
        throw new Error('E_REVIEW_MANIFEST_INVALID: dev.artifact_ready 缺少可复核的 manifest.files');
      }
      const { createReviewPackage } = await import('./review.js');
      const { latestAuditRecord } = await import('./audit/approval-store.js');
      const auditRecord = await latestAuditRecord(event.tenant_id, event.session_id);
      const auditHash = auditRecord?.approval?.conclusion_hash ?? 'see-audit-records';
      const reviews = await createReviewPackage(event, manifest as ArtifactManifest, auditHash);
      return { reviewed: true, review_count: reviews.length };
    }
    return { skipped: true, reason: 'no_handler_for_kind', kind: event.kind };
  }

  // §10-2：不直接调用部门函数，而是派发到该 agent 的独立 session（消息持久化）。
  const result = await dispatchToAgent(agent, event);

  // 下一环映射：营销→秘书→开发→停
  const next: Partial<Record<EventKind, EventKind>> = {
    'lead.inbound': 'marketing.plan_ready',
    'lead.outreach': 'marketing.plan_ready',
    'marketing.plan_ready': 'secretary.dispatched',
    'secretary.dispatched': 'dev.artifact_ready',
  };
  const nextKind = next[event.kind];

  if (nextKind) {
    // 续跑幂等：同 session 已存在同类型后继时不再重复派发。
    // 只在 handler 成功后检查；若上次在 enqueue 前崩溃，本次仍可补发。
    const existing = getDb().sqlite.prepare(`
      SELECT COUNT(*) AS n FROM events
      WHERE session_id = ? AND tenant_id = ? AND type = ? AND seq > ?
    `).get(event.session_id, event.tenant_id, nextKind, event.seq) as { n: number };
    if (existing.n > 0) {
      writeTrace({
        session_id: event.session_id, tenant_id: event.tenant_id,
        shard: 'system', tool: 'workflow_dispatch_skipped_duplicate', tier: 'system',
        input: { seq: event.seq, kind: event.kind, nextKind },
        output: { existing_next_events: existing.n }, latency_ms: 0, ok: true,
      });
      return { ...result, duplicate_dispatch_skipped: true };
    }
    // 发下一环事件：seq 由队列事务分配，形成真实流转链
    await eventQueue.enqueue({
      tenant_id: event.tenant_id,
      session_id: event.session_id,
      kind: nextKind,
      actor: 'system',
      payload: result,
    }, event.session_id);
  }

  writeTrace({
    session_id: event.session_id,
    tenant_id: event.tenant_id,
    shard: 'dev',
    tool: 'workflow_step',
    tier: 'system',
    input: { seq: event.seq, kind: event.kind },
    output: { nextKind: nextKind ?? null },
    latency_ms: 0,
    ok: true,
  });

  return result;
}

/** 注册部门链到 T2 队列（幂等：已注册则跳过） */
export function registerWorkflow(): void {
  if (!eventQueue.hasProcessor()) {
    eventQueue.registerProcessor(departmentProcessor);
  }
}
