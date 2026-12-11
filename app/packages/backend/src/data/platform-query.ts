/** 平台只读资源的白名单查询；不接受调用方拼接 SQL/排序字段。 */
import { getDb } from './db.js';

export interface ListQuery {
  tenantId: string;
  resource: string;
  filters?: Record<string, unknown>;
  limit?: number;
  offset?: number;
  includeArchived?: boolean;
}

interface ResourceSpec {
  table: string;
  columns: string[];
  filterable: string[];
  order?: string;
  softDelete?: string;
}

const RESOURCES: Record<string, ResourceSpec> = {
  agents: { table: 'agents', columns: ['*'], filterable: ['status', 'department_id', 'manager_id', 'role'], softDelete: 'archived_at', order: 'created_at ASC' },
  departments: { table: 'departments', columns: ['*'], filterable: ['parent_id', 'manager_agent_id'], softDelete: 'archived_at', order: 'name ASC' },
  groups: { table: 'groups', columns: ['*'], filterable: ['kind'], softDelete: 'archived_at', order: 'updated_at DESC' },
  messages: { table: 'messages', columns: ['*'], filterable: ['group_id', 'conversation_id', 'from_agent_id', 'to_agent_id', 'kind', 'reply_to'], softDelete: 'deleted_at', order: 'created_at ASC, id ASC' },
  tasks: { table: 'tasks', columns: ['*'], filterable: ['status', 'priority', 'assignee_agent_id', 'creator_agent_id', 'goal_id', 'parent_task_id'], softDelete: 'archived_at', order: 'updated_at DESC' },
  goals: { table: 'goals', columns: ['*'], filterable: ['status', 'owner_agent_id', 'parent_id'], softDelete: 'archived_at', order: 'updated_at DESC' },
  plans: { table: 'plans', columns: ['*'], filterable: ['status', 'goal_id', 'owner_agent_id'], softDelete: 'archived_at', order: 'updated_at DESC' },
  plan_steps: { table: 'plan_steps', columns: ['*'], filterable: ['plan_id', 'status', 'task_id'], order: 'rowid ASC' },
  waits: { table: 'waits', columns: ['id', 'tenant_id', 'agent_id', 'session_id', 'run_id', 'kind', 'condition_json', 'status', 'timeout_at', 'created_at', 'resolved_at', 'result'], filterable: ['status', 'agent_id', 'session_id', 'kind'], order: 'created_at DESC' },
  heartbeats: { table: 'heartbeats', columns: ['*'], filterable: ['agent_id', 'enabled'], order: 'next_run_at ASC' },
  swarms: { table: 'swarms', columns: ['*'], filterable: ['status', 'parent_agent_id'], order: 'created_at DESC' },
  swarm_members: { table: 'swarm_members', columns: ['*'], filterable: ['swarm_id', 'agent_id', 'status'], order: 'created_at ASC' },
  approvals: { table: 'approvals', columns: ['id', 'tenant_id', 'agent_id', 'session_id', 'run_id', 'action', 'action_key', 'action_hash', 'summary', 'payload', 'risk', 'status', 'requested_at', 'expires_at', 'decided_at', 'decided_by', 'decision_reason', 'execution_status', 'executed_at'], filterable: ['status', 'agent_id', 'action', 'session_id', 'execution_status'], order: 'requested_at DESC' },
  skills: { table: 'skills', columns: ['*'], filterable: ['name', 'enabled', 'approved'], softDelete: 'archived_at', order: 'updated_at DESC' },
  plugins: { table: 'plugins', columns: ['id', 'tenant_id', 'name', 'version', 'source', 'manifest', 'permissions', 'trusted', 'approved', 'enabled', 'install_status', 'approval_id', 'created_at', 'updated_at'], filterable: ['name', 'enabled', 'approved', 'install_status'], softDelete: 'archived_at', order: 'updated_at DESC' },
  tool_grants: { table: 'tool_grants', columns: ['*'], filterable: ['agent_id', 'tool_name', 'allowed'], order: 'tool_name ASC' },
  audit_log: { table: 'audit_log', columns: ['*'], filterable: ['actor_id', 'action', 'entity_type', 'entity_id', 'risk'], order: 'id DESC' },
  budget_usage: { table: 'budget_usage', columns: ['*'], filterable: ['agent_id', 'run_id', 'session_id', 'kind'], order: 'id DESC' },
  agent_runs: { table: 'agent_runs', columns: ['id', 'tenant_id', 'agent_id', 'session_id', 'status', 'turn', 'max_turns', 'budget', 'used_budget', 'error', 'result', 'created_at', 'updated_at', 'started_at', 'finished_at'], filterable: ['agent_id', 'session_id', 'status'], order: 'updated_at DESC' },
  owner_requests: { table: 'owner_requests', columns: ['*'], filterable: ['status', 'agent_id', 'kind'], order: 'created_at DESC' },
  users: { table: 'users', columns: ['id', 'tenant_id', 'name', 'role', 'preferences', 'created_at'], filterable: ['role'], order: 'created_at ASC' },
};

const jsonColumns = new Set(['meta', 'rules', 'condition_json', 'resume_state', 'result', 'payload', 'resume_state', 'permissions', 'manifest', 'preferences', 'detail', 'input', 'state']);

export function listPlatform(query: ListQuery): { items: Array<Record<string, unknown>>; total: number; limit: number; offset: number } {
  const spec = RESOURCES[query.resource];
  if (!spec) throw new Error('E_RESOURCE_NOT_FOUND: 不支持的平台资源');
  const where = ['tenant_id = ?'];
  const params: unknown[] = [query.tenantId];
  for (const [key, value] of Object.entries(query.filters ?? {})) {
    if ((key !== 'id' && !spec.filterable.includes(key)) || value === undefined || value === '') continue;
    if (key === 'enabled' || key === 'allowed' || key === 'approved') {
      where.push(`${key} = ?`);
      params.push(value === true || value === '1' || value === 'true' ? 1 : 0);
    } else {
      where.push(`${key} = ?`);
      params.push(String(value));
    }
  }
  if (spec.softDelete && !query.includeArchived) where.push(`${spec.softDelete} IS NULL`);
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const offset = Math.max(query.offset ?? 0, 0);
  const db = getDb().sqlite;
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${spec.table} WHERE ${where.join(' AND ')}`).get(...params) as { n: number }).n);
  const rows = db.prepare(`SELECT ${spec.columns.join(', ')} FROM ${spec.table}
    WHERE ${where.join(' AND ')} ORDER BY ${spec.order ?? 'rowid DESC'} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as Array<Record<string, unknown>>;
  return { items: rows.map(parseRow), total, limit, offset };
}

export function getPlatform(tenantId: string, resource: string, id: string): Record<string, unknown> | null {
  const result = listPlatform({ tenantId, resource, filters: { id }, limit: 1, includeArchived: true });
  return result.items[0] ?? null;
}

function parseRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null) { out[key] = null; continue; }
    if (jsonColumns.has(key) && typeof value === 'string') {
      try { out[key] = JSON.parse(value); } catch { out[key] = value; }
    } else if (key === 'enabled' || key === 'allowed' || key === 'approved' || key === 'trusted') {
      out[key] = Boolean(value);
    } else out[key] = value;
  }
  return out;
}

export function resourceNames(): string[] {
  return Object.keys(RESOURCES);
}
