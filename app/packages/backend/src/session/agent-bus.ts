/**
 * §10-2 持久化 agent 消息总线。
 * 每个 agent 的输入/输出都写入 SQLite（不依赖进程内 EventEmitter），
 * 重启后可按 agent session 恢复；查询强制 tenant + business_session 过滤。
 */
import { getDb, tx } from '../data/db.js';

export type AgentMessageDirection = 'in' | 'out';
export type AgentMessageStatus = 'pending' | 'processed' | 'failed';

export interface AgentMessage {
  id: number;
  tenant_id: string;
  business_session_id: string;
  agent_session_id: string;
  agent: string;
  direction: AgentMessageDirection;
  event_seq: number;
  kind: string;
  payload: Record<string, unknown>;
  status: AgentMessageStatus;
  error: string | null;
  at: string;
}

export interface PostMessageInput {
  tenantId: string;
  businessSessionId: string;
  agentSessionId: string;
  agent: string;
  direction: AgentMessageDirection;
  eventSeq: number;
  kind: string;
  payload: Record<string, unknown>;
  status: AgentMessageStatus;
}

/**
 * 写入入站消息。同一 (tenant, business session, agent, event_seq) 的入站消息只保留一条：
 * 未处理时重放覆盖为 pending；已处理则保持 processed，由调用方直接复用出站结果，
 * 避免重启/续跑重复执行副作用。
 */
export function postInboundMessage(input: PostMessageInput): AgentMessage {
  const at = new Date().toISOString();
  tx(() => {
    getDb().sqlite.prepare(`
      INSERT INTO agent_messages
        (tenant_id, business_session_id, agent_session_id, agent, direction, event_seq, kind, payload, status, error, at)
      VALUES (?, ?, ?, ?, 'in', ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(tenant_id, business_session_id, agent, event_seq, direction) DO UPDATE SET
        payload = excluded.payload,
        kind = excluded.kind,
        at = excluded.at,
        status = CASE WHEN agent_messages.status = 'processed' THEN 'processed' ELSE 'pending' END,
        error = CASE WHEN agent_messages.status = 'processed' THEN agent_messages.error ELSE NULL END
    `).run(
      input.tenantId, input.businessSessionId, input.agentSessionId, input.agent,
      input.eventSeq, input.kind, JSON.stringify(input.payload), input.status, at,
    );
  });
  return findMessage(input.tenantId, input.businessSessionId, input.agent, input.eventSeq, 'in')!;
}

/** 写入出站结果；同一入站事件的输出原位更新。 */
export function postOutboundMessage(input: PostMessageInput): AgentMessage {
  const at = new Date().toISOString();
  tx(() => {
    getDb().sqlite.prepare(`
      INSERT INTO agent_messages
        (tenant_id, business_session_id, agent_session_id, agent, direction, event_seq, kind, payload, status, error, at)
      VALUES (?, ?, ?, ?, 'out', ?, ?, ?, 'processed', NULL, ?)
      ON CONFLICT(tenant_id, business_session_id, agent, event_seq, direction) DO UPDATE SET
        payload = excluded.payload,
        status = 'processed',
        error = NULL,
        at = excluded.at
    `).run(
      input.tenantId, input.businessSessionId, input.agentSessionId, input.agent,
      input.eventSeq, input.kind, JSON.stringify(input.payload), at,
    );
  });
  return findMessage(input.tenantId, input.businessSessionId, input.agent, input.eventSeq, 'out')!;
}

export function markInboundStatus(
  tenantId: string,
  businessSessionId: string,
  agent: string,
  eventSeq: number,
  status: AgentMessageStatus,
  error: string | null,
): void {
  tx(() => {
    getDb().sqlite.prepare(`
      UPDATE agent_messages SET status = ?, error = ?, at = ?
      WHERE tenant_id = ? AND business_session_id = ? AND agent = ? AND event_seq = ? AND direction = 'in'
    `).run(status, error, new Date().toISOString(), tenantId, businessSessionId, agent, eventSeq);
  });
}

export function findMessage(
  tenantId: string,
  businessSessionId: string,
  agent: string,
  eventSeq: number,
  direction: AgentMessageDirection,
): AgentMessage | null {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM agent_messages
    WHERE tenant_id = ? AND business_session_id = ? AND agent = ? AND event_seq = ? AND direction = ?
    LIMIT 1
  `).get(tenantId, businessSessionId, agent, eventSeq, direction) as Record<string, unknown> | undefined;
  return row ? mapMessage(row) : null;
}

export function listAgentMessages(
  tenantId: string,
  businessSessionId: string,
  options: { agent?: string; direction?: AgentMessageDirection } = {},
): AgentMessage[] {
  const where = ['tenant_id = ?', 'business_session_id = ?'];
  const params: unknown[] = [tenantId, businessSessionId];
  if (options.agent) { where.push('agent = ?'); params.push(options.agent); }
  if (options.direction) { where.push('direction = ?'); params.push(options.direction); }
  const rows = getDb().sqlite.prepare(`
    SELECT * FROM agent_messages WHERE ${where.join(' AND ')} ORDER BY id ASC
  `).all(...params) as Array<Record<string, unknown>>;
  return rows.map(mapMessage);
}

/** 仅按 agent session 取消息（trace/排障用，仍强制 tenant）。 */
export function listMessagesForAgentSession(tenantId: string, agentSessionId: string): AgentMessage[] {
  const rows = getDb().sqlite.prepare(`
    SELECT * FROM agent_messages WHERE tenant_id = ? AND agent_session_id = ? ORDER BY id ASC
  `).all(tenantId, agentSessionId) as Array<Record<string, unknown>>;
  return rows.map(mapMessage);
}

function mapMessage(r: Record<string, unknown>): AgentMessage {
  return {
    id: Number(r.id),
    tenant_id: String(r.tenant_id),
    business_session_id: String(r.business_session_id),
    agent_session_id: String(r.agent_session_id),
    agent: String(r.agent),
    direction: String(r.direction) as AgentMessageDirection,
    event_seq: Number(r.event_seq),
    kind: String(r.kind),
    payload: parsePayload(r.payload),
    status: String(r.status) as AgentMessageStatus,
    error: r.error ? String(r.error) : null,
    at: String(r.at),
  };
}

function parsePayload(value: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
