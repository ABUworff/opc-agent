/**
 * §10-2 独立 agent session 注册表。
 * 每个业务 session 下的每个 agent 拥有独立 session 行（kind=agent），
 * 作为该 agent 上下文/trace/消息的归属；业务事件 seq 不受影响。
 */
import crypto from 'node:crypto';
import { getDb, tx } from '../data/db.js';
import { getSession } from '../session/session.js';

export type AgentName = 'marketing' | 'secretary' | 'dev' | 'audit';

export interface AgentSessionRow {
  session_id: string;
  tenant_id: string;
  agent: string;
  parent_session_id: string;
  status: string;
  created_at: string;
}

/** 幂等创建/获取某个业务 session 下指定 agent 的独立 session。 */
export function ensureAgentSession(
  businessSessionId: string,
  tenantId: string,
  agent: AgentName,
): AgentSessionRow {
  if (!getSession(businessSessionId, tenantId)) {
    throw new Error('E_SESSION_NOT_FOUND: 业务 session 不属于该租户或不存在，无法创建 agent session');
  }
  const existing = findAgentSession(businessSessionId, tenantId, agent);
  if (existing) return existing;

  const now = new Date().toISOString();
  const agentSessionId = crypto.randomUUID();
  tx(() => {
    // 唯一索引兜底并发创建：两个请求同时插入时只有一个生效。
    getDb().sqlite.prepare(`
      INSERT OR IGNORE INTO sessions
        (session_id, tenant_id, status, created_at, updated_at, checkpoint, kind, agent, parent_session_id)
      VALUES (?, ?, 'created', ?, ?, NULL, 'agent', ?, ?)
    `).run(agentSessionId, tenantId, now, now, agent, businessSessionId);
  });
  const created = findAgentSession(businessSessionId, tenantId, agent);
  if (!created) throw new Error('E_AGENT_SESSION_CREATE_FAILED');
  return created;
}

export function findAgentSession(
  businessSessionId: string,
  tenantId: string,
  agent: AgentName,
): AgentSessionRow | null {
  const row = getDb().sqlite.prepare(`
    SELECT session_id, tenant_id, agent, parent_session_id, status, created_at
    FROM sessions
    WHERE tenant_id = ? AND parent_session_id = ? AND agent = ? AND kind = 'agent'
    LIMIT 1
  `).get(tenantId, businessSessionId, agent) as Record<string, unknown> | undefined;
  return row ? mapRow(row) : null;
}

export function listAgentSessions(businessSessionId: string, tenantId: string): AgentSessionRow[] {
  const rows = getDb().sqlite.prepare(`
    SELECT session_id, tenant_id, agent, parent_session_id, status, created_at
    FROM sessions
    WHERE tenant_id = ? AND parent_session_id = ? AND kind = 'agent'
    ORDER BY created_at ASC
  `).all(tenantId, businessSessionId) as Array<Record<string, unknown>>;
  return rows.map(mapRow);
}

function mapRow(r: Record<string, unknown>): AgentSessionRow {
  return {
    session_id: String(r.session_id),
    tenant_id: String(r.tenant_id),
    agent: String(r.agent),
    parent_session_id: String(r.parent_session_id),
    status: String(r.status),
    created_at: String(r.created_at),
  };
}
