/**
 * Session 对象（方案 v2.1 §4.1：唯一显式 id = session_id）
 * 不启真进程：Session 是进程内对象，靠消息总线流转。
 */
import crypto from 'node:crypto';
import type { Session, SessionStatus } from '@opc-agent/shared';
import { getDb, tx } from '../data/db.js';

function now(): string {
  return new Date().toISOString();
}

export function createSession(tenantId: string): Session {
  const sessionId = crypto.randomUUID();
  const ts = now();
  tx(() => {
    getDb().sqlite
      .prepare('INSERT INTO sessions (session_id, tenant_id, status, created_at, updated_at, checkpoint) VALUES (?, ?, ?, ?, ?, NULL)')
      .run(sessionId, tenantId, 'created', ts, ts);
  });
  return { session_id: sessionId, tenant_id: tenantId, status: 'created', created_at: ts, updated_at: ts, checkpoint: null };
}

export function getSession(sessionId: string, tenantId?: string): Session | null {
  const sql = tenantId
    ? 'SELECT * FROM sessions WHERE session_id = ? AND tenant_id = ?'
    : 'SELECT * FROM sessions WHERE session_id = ?';
  const row = tenantId
    ? getDb().sqlite.prepare(sql).get(sessionId, tenantId)
    : getDb().sqlite.prepare(sql).get(sessionId);
  return row ? mapRow(row) : null;
}

/**
 * 业务会话列表：只列 kind='business' 且排除 memory- 内部会话（独立 agent session 与记忆会话
 * 不混入业务列表）。GET /api/sessions 的只读聚合，路由层不再自己拼 SQL。
 */
export function listBusinessSessions(tenantId: string, limit = 20): Session[] {
  const rows = getDb().sqlite.prepare(`
    SELECT session_id, tenant_id, status, created_at, updated_at, checkpoint, kind, agent, parent_session_id
    FROM sessions
    WHERE tenant_id = ? AND kind = 'business' AND session_id NOT LIKE 'memory-%'
    ORDER BY updated_at DESC LIMIT ?
  `).all(tenantId, Math.min(200, Math.max(1, Math.trunc(limit)))) as Array<Record<string, unknown>>;
  return rows.map(mapRow);
}

export function updateStatus(sessionId: string, tenantId: string, status: SessionStatus): Session | null {
  const ts = now();
  tx(() => {
    getDb().sqlite
      .prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE session_id = ? AND tenant_id = ?')
      .run(status, ts, sessionId, tenantId);
  });
  return getSession(sessionId, tenantId);
}

export function writeCheckpoint(sessionId: string, tenantId: string, checkpoint: string): Session | null {
  const ts = now();
  tx(() => {
    getDb().sqlite
      .prepare('UPDATE sessions SET checkpoint = ?, updated_at = ? WHERE session_id = ? AND tenant_id = ?')
      .run(checkpoint, ts, sessionId, tenantId);
  });
  return getSession(sessionId, tenantId);
}

function mapRow(row: unknown): Session {
  const r = row as Record<string, unknown>;
  return {
    session_id: String(r.session_id),
    tenant_id: String(r.tenant_id),
    status: String(r.status) as SessionStatus,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    checkpoint: r.checkpoint ? String(r.checkpoint) : null,
    kind: (r.kind ? String(r.kind) : 'business') as 'business' | 'agent',
    agent: r.agent ? String(r.agent) : null,
    parent_session_id: r.parent_session_id ? String(r.parent_session_id) : null,
  };
}
