/** 任务/目标/计划服务共用的身份、权限、租户查询与变更事件出口。 */
import type { ToolActor, ToolContext } from '@opc-agent/shared';
import { getDb } from '../data/db.js';
import { emitPlatformEvent, recordAudit } from '../data/platform-repository.js';

export interface ServiceContext {
  tenantId: string;
  actor?: ToolContext['actor'];
  agentId?: string | null;
  trustedInternal?: boolean;
}

export type SqlRow = Record<string, unknown>;

export const TASK_ERROR_CODES = [
  'E_TASK_NOT_FOUND',
  'E_GOAL_NOT_FOUND',
  'E_PLAN_NOT_FOUND',
  'E_AGENT_NOT_FOUND',
  'E_PERMISSION_DENIED',
  'E_ACTOR_MISMATCH',
  'E_INVALID_TRANSITION',
  'E_DEPENDENCY_UNFINISHED',
  'E_DEPENDENCY_CYCLE',
  'E_DEPENDENCY_INVALID',
  'E_TASK_ACCEPTANCE_REQUIRED',
  'E_TASK_RESULT_REQUIRED',
  'E_IDEMPOTENT_CONFLICT',
  'E_DUE_AT_INVALID',
  'E_GOAL_PROGRESS_INVALID',
  'E_PLAN_STEP_KEY_DUPLICATE',
  'E_PLAN_STEP_NOT_FOUND',
  'E_PLAN_STEP_INVALID',
  'E_PLAN_DEPENDENCY_INVALID',
  'E_PLAN_DAG_CYCLE',
  'E_PLAN_DEPENDENCY_UNFINISHED',
  'E_PLAN_STEPS_INCOMPLETE',
  'E_INVALID_INPUT',
  'E_AGENT_IDENTITY_REQUIRED',
] as const;

export function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

export function actorOf(ctx: ServiceContext): Pick<ToolActor, 'type' | 'id'> {
  if (ctx.actor) return { type: ctx.actor.type, id: ctx.actor.id };
  if (ctx.agentId) return { type: 'agent', id: ctx.agentId };
  return { type: 'system', id: 'internal' };
}

export function currentAgentId(ctx: ServiceContext): string | null {
  if (ctx.actor?.type === 'agent') return ctx.actor.id;
  if (!ctx.actor && ctx.agentId) return ctx.agentId;
  return null;
}

/** trustedInternal 与 owner/admin 是管理身份；普通 Agent 仍需逐实体授权。 */
export function isManager(ctx: ServiceContext): boolean {
  return ctx.trustedInternal === true
    || ctx.actor?.type === 'system'
    || ctx.actor?.type === 'owner'
    || ctx.actor?.type === 'admin';
}

/** creator_agent_id 只是兼容入参；真实创建者始终取已鉴权 ctx。 */
export function assertCreatorInput(
  ctx: ServiceContext,
  requestedCreator: string | null | undefined,
): string | null {
  const creator = currentAgentId(ctx);
  if (requestedCreator !== undefined && requestedCreator !== null && requestedCreator !== creator) {
    fail('E_ACTOR_MISMATCH', 'creator_agent_id 必须与已鉴权 Agent 身份一致');
  }
  return creator;
}

/**
 * 权限来源兼容当前 platform schema：
 * - tool_grants.tool_name 可直接是 tasks.manage / tasks.assign / *；
 * - 也可在任一已授权任务工具的 conditions.permissions/scopes 中声明。
 * 不修改 policy、shared 或数据库结构。
 */
export function hasPermission(ctx: ServiceContext, permission: string): boolean {
  if (isManager(ctx)) return true;
  const agentId = currentAgentId(ctx);
  if (!agentId) return false;
  const rows = getDb().sqlite.prepare(`
    SELECT tool_name, allowed, conditions FROM tool_grants
    WHERE tenant_id = ? AND agent_id = ? AND allowed = 1
  `).all(ctx.tenantId, agentId) as Array<{ tool_name: string; allowed: number; conditions: string }>;

  for (const row of rows) {
    if (row.tool_name === permission || row.tool_name === '*') return true;
    let conditions: Record<string, unknown> = {};
    try { conditions = JSON.parse(row.conditions || '{}') as Record<string, unknown>; } catch { /* 保守空权限 */ }
    const lists = [conditions.permissions, conditions.scopes, conditions.required_permissions];
    for (const value of lists) {
      if (Array.isArray(value) && value.some((item) => item === permission || item === '*')) return true;
    }
    const short = permission.split('.')[1] ?? permission;
    if (conditions[permission] === true || conditions[short] === true) return true;
    const tasks = conditions.tasks;
    if (tasks && typeof tasks === 'object' && (tasks as Record<string, unknown>)[short] === true) return true;
  }
  return false;
}

export function requireManagerOr(
  ctx: ServiceContext,
  allowed: boolean,
  message: string,
): void {
  if (!isManager(ctx) && !allowed) fail('E_PERMISSION_DENIED', message);
}

export function requireCanDelegate(ctx: ServiceContext, assignee: string | null | undefined): void {
  if (isManager(ctx) || !assignee) return;
  const self = currentAgentId(ctx);
  if (assignee === self) return;
  if (!hasPermission(ctx, 'tasks.assign')) {
    fail('E_PERMISSION_DENIED', '向其他 Agent 派活需要 tasks.assign 权限');
  }
}

export function requireKnownTenantGoal(tenantId: string, goalId: string | null | undefined): void {
  if (!goalId) return;
  const row = getDb().sqlite.prepare(`
    SELECT id FROM goals WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(goalId, tenantId);
  if (!row) fail('E_GOAL_NOT_FOUND', '目标不存在或不属于当前租户');
}

export function requireKnownTenantTask(tenantId: string, taskId: string): SqlRow {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM tasks WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(taskId, tenantId) as SqlRow | undefined;
  if (!row) fail('E_TASK_NOT_FOUND', '任务不存在或不属于当前租户');
  return row;
}

export function isoNow(): string {
  return new Date().toISOString();
}

export function asNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export function asString(value: unknown): string {
  return String(value ?? '');
}

export function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  try {
    const parsed = JSON.parse(String(value ?? '[]')) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export interface ChangeInput {
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  detail?: Record<string, unknown>;
  eventKind: string;
  eventPayload: Record<string, unknown>;
}

/** 必须在业务事务内调用；审计和事件与实体变更一起提交或回滚。 */
export function recordChange(ctx: ServiceContext, change: ChangeInput): void {
  const actor = actorOf(ctx);
  recordAudit({
    tenantId: ctx.tenantId,
    actor,
    action: change.action,
    entityType: change.entityType,
    entityId: change.entityId,
    summary: change.summary,
    detail: change.detail ?? {},
    risk: 'low',
  });
  emitPlatformEvent(ctx.tenantId, change.eventKind, change.eventPayload);
}

export function validIsoDate(value: string): boolean {
  // 先校验日历字段，再交给 Date.parse；JS Date 会把 2026-02-30 自动进位为 3 月 2 日。
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})(?:T(.+))?$/.exec(value);
  if (!dateMatch) return false;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return false;
  if (dateMatch[4] !== undefined) {
    const time = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(dateMatch[4]);
    if (!time) return false;
    const hour = Number(time[1]);
    const minute = Number(time[2]);
    const second = time[3] === undefined ? 0 : Number(time[3]);
    if (hour > 23 || minute > 59 || second > 59) return false;
    if (time[5] !== undefined && (Number(time[5]) > 23 || Number(time[6]) > 59)) return false;
  }
  return !Number.isNaN(Date.parse(value));
}

export function normalizeLimit(limit: number | undefined, fallback = 50): number {
  return Math.min(200, Math.max(1, Math.trunc(limit ?? fallback)));
}

export function normalizeOffset(offset: number | undefined): number {
  return Math.max(0, Math.trunc(offset ?? 0));
}

/** 通用 DAG 校验；edges 的键和值均为同租户实体 key。 */
export function assertAcyclic(nodes: Iterable<string>, edges: Map<string, string[]>): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (node: string): void => {
    if (visiting.has(node)) fail('E_DEPENDENCY_CYCLE', '依赖关系不能形成环');
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dependency of edges.get(node) ?? []) visit(dependency);
    visiting.delete(node);
    visited.add(node);
  };
  for (const node of nodes) visit(node);
}
