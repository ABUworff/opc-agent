/** 平台管理写入的共用审计与事件出口；所有调用必须提供已鉴权 actor。 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { ToolActor } from '@opc-agent/shared';
import { getDb } from './db.js';

export interface AuditInput {
  tenantId: string;
  actor: Pick<ToolActor, 'type' | 'id'>;
  action: string;
  entityType: string;
  entityId?: string | null;
  summary: string;
  detail?: Record<string, unknown>;
  risk?: 'low' | 'medium' | 'high';
}

export function recordAudit(input: AuditInput): void {
  getDb().sqlite.prepare(`
    INSERT INTO audit_log
      (tenant_id, actor_type, actor_id, action, entity_type, entity_id, summary, detail, risk, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.tenantId, input.actor.type, input.actor.id, input.action,
    input.entityType, input.entityId ?? null, input.summary.slice(0, 1000),
    JSON.stringify(input.detail ?? {}), input.risk ?? 'low', new Date().toISOString(),
  );
}

export interface PlatformEvent {
  id: number;
  tenant_id: string;
  kind: string;
  payload: Record<string, unknown>;
  created_at: string;
}

const emitter = new EventEmitter();
emitter.setMaxListeners(1000);

/** 全量（跨租户）频道名；租户频道使用 `tenant:<id>`，两者不会冲突。 */
const ALL_EVENTS_CHANNEL = 'all';

/** 先持久化再广播；SSE 断线方可用 last-event-id 补拉。 */
export function emitPlatformEvent(tenantId: string, kind: string, payload: Record<string, unknown>): PlatformEvent {
  const at = new Date().toISOString();
  const result = getDb().sqlite.prepare(`
    INSERT INTO platform_events (tenant_id, kind, payload, created_at) VALUES (?, ?, ?, ?)
  `).run(tenantId, kind, JSON.stringify(payload), at);
  const event: PlatformEvent = {
    id: Number(result.lastInsertRowid), tenant_id: tenantId, kind, payload, created_at: at,
  };
  emitter.emit(`tenant:${tenantId}`, event);
  // 持久化之后追加全量频道广播：运行期桥接器（如 runtime/wait-bridge）按 kind 消费。
  // 保持既有 tenant 频道订阅与返回值不变；全量频道监听器异常不得影响事件生产者，
  // 因此由订阅方自行保证不抛（桥接器内部串行队列 + 错误出口）。
  emitter.emit(ALL_EVENTS_CHANNEL, event);
  return event;
}

export function subscribePlatformEvents(tenantId: string, listener: (event: PlatformEvent) => void): () => void {
  const key = `tenant:${tenantId}`;
  emitter.on(key, listener);
  return () => emitter.off(key, listener);
}

/**
 * 订阅全部租户的平台事件（持久化之后广播）。
 * 调用方必须自行按 `event.tenant_id` 做隔离；监听器抛异常会冒泡到 emitPlatformEvent，
 * 因此只允许不抛的消费者（运行期桥接器内部用串行队列吞掉并记录错误）。
 */
export function subscribeAllPlatformEvents(listener: (event: PlatformEvent) => void): () => void {
  emitter.on(ALL_EVENTS_CHANNEL, listener);
  return () => emitter.off(ALL_EVENTS_CHANNEL, listener);
}

export function listPlatformEvents(tenantId: string, afterId = 0, limit = 100): PlatformEvent[] {
  const rows = getDb().sqlite.prepare(`
    SELECT * FROM platform_events WHERE tenant_id = ? AND id > ? ORDER BY id ASC LIMIT ?
  `).all(tenantId, afterId, Math.min(Math.max(limit, 1), 500)) as Array<Record<string, unknown>>;
  return rows.map(parseEvent);
}

function parseEvent(row: Record<string, unknown>): PlatformEvent {
  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(String(row.payload)) as Record<string, unknown>; } catch { /* 保留空对象 */ }
  return {
    id: Number(row.id), tenant_id: String(row.tenant_id), kind: String(row.kind),
    payload, created_at: String(row.created_at),
  };
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}
