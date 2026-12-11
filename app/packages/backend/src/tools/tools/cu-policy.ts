/** CU 持久化权限/急停策略；不依赖 Electron，可供 API 与工具共同调用。 */
import type { CuPermission } from './cu-adapter.js';
import { getDb } from '../../data/db.js';
import { emitPlatformEvent, recordAudit } from '../../data/platform-repository.js';

const LEVELS: CuPermission[] = ['disabled', 'readonly', 'manual', 'auto'];

export function normalizePermission(value: string): CuPermission {
  if (!LEVELS.includes(value as CuPermission)) throw new Error('E_PERMISSION_DENIED: 非法 CU 权限级别');
  return value as CuPermission;
}

export function getSessionPermission(tenantId: string, sessionId: string, agentId = ''): CuPermission {
  const row = getDb().sqlite.prepare(`
    SELECT permission FROM cu_permissions WHERE tenant_id=? AND session_id=? AND agent_id=?
  `).get(tenantId, sessionId, agentId) as { permission: string } | undefined;
  // 自主 Agent 不给默认 manual；owner 控制台仍可显式选择。
  return normalizePermission(row?.permission ?? (agentId ? 'readonly' : 'manual'));
}

export function setSessionPermission(input: {
  tenantId: string; sessionId: string; agentId?: string; permission: string;
  actor: { type: string; id: string }; reason?: string;
}): CuPermission {
  if (input.actor.type === 'agent') throw new Error('E_PERMISSION_DENIED: Agent 不能自行提升 CU 权限');
  const permission = normalizePermission(input.permission);
  const at = new Date().toISOString();
  getDb().sqlite.prepare(`
    INSERT INTO cu_permissions (tenant_id,session_id,agent_id,permission,updated_by,updated_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(tenant_id,session_id,agent_id) DO UPDATE SET
      permission=excluded.permission,updated_by=excluded.updated_by,updated_at=excluded.updated_at
  `).run(input.tenantId, input.sessionId, input.agentId ?? '', permission, input.actor.id, at);
  recordAudit({
    tenantId: input.tenantId, actor: { type: input.actor.type as 'owner', id: input.actor.id },
    action: 'cu.permission_changed', entityType: 'cu_session', entityId: input.sessionId,
    summary: `CU 权限设为 ${permission}`, detail: { agent_id: input.agentId ?? '', reason: input.reason ?? '' }, risk: 'high',
  });
  emitPlatformEvent(input.tenantId, 'cu.permission_changed', { session_id: input.sessionId, agent_id: input.agentId ?? '', permission });
  return permission;
}

export function isStopped(tenantId?: string, sessionId?: string): boolean {
  const global = getDb().sqlite.prepare('SELECT stopped FROM cu_stops WHERE scope_key=?').get('global') as { stopped: number } | undefined;
  if (global?.stopped) return true;
  if (tenantId && sessionId) {
    const row = getDb().sqlite.prepare('SELECT stopped FROM cu_stops WHERE scope_key=?').get(`${tenantId}:${sessionId}`) as { stopped: number } | undefined;
    return Boolean(row?.stopped);
  }
  return false;
}

export function setStopped(input: {
  tenantId?: string; sessionId?: string; stopped: boolean; reason?: string;
  actor: { type: string; id: string };
}): void {
  const scopeKey = input.tenantId && input.sessionId ? `${input.tenantId}:${input.sessionId}` : 'global';
  const at = new Date().toISOString();
  getDb().sqlite.prepare(`
    INSERT INTO cu_stops (scope_key,tenant_id,session_id,stopped,reason,updated_by,updated_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(scope_key) DO UPDATE SET stopped=excluded.stopped,
      reason=excluded.reason,updated_by=excluded.updated_by,updated_at=excluded.updated_at
  `).run(scopeKey, input.tenantId ?? null, input.sessionId ?? null, input.stopped ? 1 : 0,
    input.reason ?? null, input.actor.id, at);
  if (input.tenantId) {
    recordAudit({
      tenantId: input.tenantId, actor: { type: input.actor.type as 'owner', id: input.actor.id },
      action: input.stopped ? 'cu.estop' : 'cu.resume', entityType: 'cu_session', entityId: input.sessionId ?? 'global',
      summary: input.stopped ? 'CU 急停' : 'CU 恢复', detail: { reason: input.reason ?? '', scope: scopeKey }, risk: 'high',
    });
    emitPlatformEvent(input.tenantId, input.stopped ? 'cu.stopped' : 'cu.resumed', { session_id: input.sessionId ?? null, scope: scopeKey });
  }
}
