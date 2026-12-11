/** 目标服务：统一 0..100 进度、明确完成规则、同租户父子/负责人校验。 */
import { getDb, tx } from '../data/db.js';
import {
  asNullableString, currentAgentId, fail, hasPermission, isoNow, normalizeLimit,
  normalizeOffset, recordChange, requireKnownTenantGoal, type ServiceContext, type SqlRow,
} from './common.js';
import { requireAgent } from './service.js';

export const GOAL_STATUSES = ['active', 'paused', 'done', 'canceled'] as const;
export type GoalStatus = typeof GOAL_STATUSES[number];

export interface GoalView {
  id: string;
  goal_id: string;
  title: string;
  description: string | null;
  parent_id: string | null;
  owner_agent_id: string | null;
  status: GoalStatus;
  acceptance: string | null;
  progress: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateGoalInput {
  title: string;
  description?: string | null;
  parent_id?: string | null;
  owner_agent_id?: string | null;
  acceptance?: string | null;
  progress?: number;
  status?: GoalStatus;
}

export interface UpdateGoalInput {
  goal_id: string;
  title?: string;
  description?: string | null;
  parent_id?: string | null;
  owner_agent_id?: string | null;
  status?: GoalStatus;
  acceptance?: string | null;
  progress?: number;
}

function sqlite() { return getDb().sqlite; }

export function goalRow(tenantId: string, goalId: string): SqlRow {
  const row = sqlite().prepare(`
    SELECT * FROM goals WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(goalId, tenantId) as SqlRow | undefined;
  if (!row) fail('E_GOAL_NOT_FOUND', '目标不存在或不属于当前租户');
  return row;
}

export function toGoalView(row: SqlRow): GoalView {
  const id = String(row.id);
  return {
    id, goal_id: id, title: String(row.title),
    description: asNullableString(row.description),
    parent_id: asNullableString(row.parent_id),
    owner_agent_id: asNullableString(row.owner_agent_id),
    status: String(row.status) as GoalStatus,
    acceptance: asNullableString(row.acceptance),
    progress: Number(row.progress),
    created_by: asNullableString(row.created_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function validateProgress(progress: unknown): number {
  if (typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress > 100) {
    fail('E_GOAL_PROGRESS_INVALID', 'goal.progress 必须是 0..100 的数值（统一不使用 0..1）');
  }
  return Math.round(progress * 100) / 100;
}

function validateStatus(status: unknown): GoalStatus {
  if (!GOAL_STATUSES.includes(status as GoalStatus)) {
    fail('E_INVALID_INPUT', 'goal.status 必须为 active/paused/done/canceled');
  }
  return status as GoalStatus;
}

function authorizeGoal(ctx: ServiceContext, row: SqlRow): void {
  if (ctx.trustedInternal || ['owner', 'admin', 'system'].includes(ctx.actor?.type ?? '')) return;
  const agentId = currentAgentId(ctx);
  if (!agentId) fail('E_AGENT_IDENTITY_REQUIRED', '缺少已鉴权 Agent 身份');
  const own = agentId === asNullableString(row.created_by)
    || agentId === asNullableString(row.owner_agent_id);
  if (!own && !hasPermission(ctx, 'tasks.manage')) {
    fail('E_PERMISSION_DENIED', '只能更新自己创建或负责的目标，或需要 tasks.manage 权限');
  }
}

function requireOwnerAssignment(ctx: ServiceContext, owner: string | null): void {
  requireAgent(ctx.tenantId, owner);
  if (!owner || ctx.trustedInternal || ['owner', 'admin', 'system'].includes(ctx.actor?.type ?? '')) return;
  if (owner !== currentAgentId(ctx) && !hasPermission(ctx, 'tasks.assign')) {
    fail('E_PERMISSION_DENIED', '把目标交给其他 Agent 需要 tasks.assign 权限');
  }
}

function validateParent(ctx: ServiceContext, parentId: string | null, selfId?: string): void {
  if (!parentId) return;
  if (selfId && parentId === selfId) fail('E_INVALID_INPUT', '目标不能以自身为父目标');
  const parent = goalRow(ctx.tenantId, parentId);
  if (selfId) {
    let cursor: SqlRow | undefined = parent;
    const seen = new Set<string>();
    while (cursor) {
      const id = String(cursor.id);
      if (id === selfId) fail('E_DEPENDENCY_CYCLE', '目标父子关系不能形成环');
      if (seen.has(id)) break;
      seen.add(id);
      const parentId2 = asNullableString(cursor.parent_id);
      cursor = parentId2 ? goalRow(ctx.tenantId, parentId2) : undefined;
    }
  }
}

function payload(goal: GoalView): Record<string, unknown> {
  return {
    goal_id: goal.goal_id, id: goal.goal_id, status: goal.status,
    progress: goal.progress, owner_agent_id: goal.owner_agent_id,
  };
}

export interface GoalMutationResult {
  goal: GoalView;
  goal_id: string;
  status: GoalStatus;
  noop?: boolean;
}

export function createGoal(ctx: ServiceContext, input: CreateGoalInput): GoalMutationResult {
  const title = input.title?.trim();
  if (!title) fail('E_INVALID_INPUT', '目标标题不能为空');
  const owner = input.owner_agent_id === undefined ? currentAgentId(ctx) : input.owner_agent_id;
  requireOwnerAssignment(ctx, owner);
  validateParent(ctx, input.parent_id ?? null);
  const requestedStatus = input.status ?? 'active';
  validateStatus(requestedStatus);
  let progress = validateProgress(input.progress ?? 0);
  let status = requestedStatus;
  // 明确规则：progress=100 自动完成；status=done 自动补齐 100。
  if (progress === 100) status = 'done';
  if (status === 'done') progress = 100;
  if (status !== 'done' && progress === 100) progress = 99.99;

  const id = `goal_${crypto.randomUUID()}`;
  const at = isoNow();
  const createdBy = currentAgentId(ctx);
  tx(() => {
    sqlite().prepare(`
      INSERT INTO goals
        (id, tenant_id, title, description, parent_id, owner_agent_id, status,
         acceptance, progress, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, ctx.tenantId, title, input.description ?? null, input.parent_id ?? null,
      owner, status, input.acceptance ?? null, progress, createdBy, at, at);
    const view = toGoalView(goalRow(ctx.tenantId, id));
    recordChange(ctx, {
      action: 'goal.create', entityType: 'goal', entityId: id,
      summary: `创建目标 ${title.slice(0, 120)}`,
      detail: { status, progress, owner_agent_id: owner },
      eventKind: 'goal.created', eventPayload: payload(view),
    });
  });
  const goal = toGoalView(goalRow(ctx.tenantId, id));
  return { goal, goal_id: id, status: goal.status, noop: false };
}

export function updateGoal(ctx: ServiceContext, input: UpdateGoalInput): GoalMutationResult {
  const row = goalRow(ctx.tenantId, input.goal_id);
  authorizeGoal(ctx, row);
  const current = toGoalView(row);
  if (current.status === 'done' || current.status === 'canceled') {
    const statusRequested = input.status ?? current.status;
    const progressRequested = input.progress ?? current.progress;
    const onlySame = statusRequested === current.status
      && progressRequested === current.progress
      && (input.title === undefined || input.title === current.title)
      && (input.description === undefined || input.description === current.description)
      && (input.acceptance === undefined || input.acceptance === current.acceptance)
      && (input.owner_agent_id === undefined || input.owner_agent_id === current.owner_agent_id)
      && (input.parent_id === undefined || input.parent_id === current.parent_id);
    if (!onlySame) fail('E_INVALID_TRANSITION', 'done/canceled 目标为终态，不能修改');
    return { goal: current, goal_id: current.goal_id, status: current.status, noop: true };
  }

  if (input.parent_id !== undefined) validateParent(ctx, input.parent_id, current.goal_id);
  if (input.owner_agent_id !== undefined) requireOwnerAssignment(ctx, input.owner_agent_id);
  const title = input.title === undefined ? current.title : input.title.trim();
  if (!title) fail('E_INVALID_INPUT', '目标标题不能为空');
  const description = input.description === undefined ? current.description : input.description;
  const parentId = input.parent_id === undefined ? current.parent_id : input.parent_id;
  const owner = input.owner_agent_id === undefined ? current.owner_agent_id : input.owner_agent_id;
  const acceptance = input.acceptance === undefined ? current.acceptance : input.acceptance;
  let status = input.status === undefined ? current.status : validateStatus(input.status);
  let progress = input.progress === undefined ? current.progress : validateProgress(input.progress);

  if (status === 'done') progress = 100;
  if (progress === 100) status = 'done';
  // 非 done 状态不允许保留 100；正常路径已由上面自动转 done。
  if (status !== 'done' && progress === 100) progress = 99.99;

  const changed = title !== current.title || description !== current.description
    || parentId !== current.parent_id || owner !== current.owner_agent_id
    || acceptance !== current.acceptance || status !== current.status || progress !== current.progress;
  if (!changed) return { goal: current, goal_id: current.goal_id, status: current.status, noop: true };

  const at = isoNow();
  tx(() => {
    sqlite().prepare(`
      UPDATE goals SET title = ?, description = ?, parent_id = ?, owner_agent_id = ?,
        status = ?, acceptance = ?, progress = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?
    `).run(title, description, parentId, owner, status, acceptance, progress, at,
      current.goal_id, ctx.tenantId);
    const updated = toGoalView(goalRow(ctx.tenantId, current.goal_id));
    recordChange(ctx, {
      action: 'goal.update', entityType: 'goal', entityId: current.goal_id,
      summary: `更新目标 ${current.title.slice(0, 120)}`,
      detail: { from_status: current.status, to_status: status, from_progress: current.progress, to_progress: progress },
      eventKind: 'goal.updated', eventPayload: payload(updated),
    });
    if (status === 'done' && current.status !== 'done') {
      const { emitPlatformEvent } = eventRepo;
      emitPlatformEvent(ctx.tenantId, 'goal.completed', payload(updated));
    }
    if (status === 'canceled' && current.status !== 'canceled') {
      const { emitPlatformEvent } = eventRepo;
      emitPlatformEvent(ctx.tenantId, 'goal.canceled', payload(updated));
    }
  });
  const goal = toGoalView(goalRow(ctx.tenantId, current.goal_id));
  return { goal, goal_id: goal.goal_id, status: goal.status, noop: false };
}

import * as eventRepo from '../data/platform-repository.js';

export interface ListGoalsInput {
  goal_id?: string;
  status?: string | string[];
  owner_agent_id?: string | null;
  parent_id?: string | null;
  limit?: number;
  offset?: number;
}

export function listGoals(ctx: ServiceContext, input: ListGoalsInput): {
  goals: GoalView[]; total: number; limit: number; offset: number;
} {
  const where = ['tenant_id = ?', 'archived_at IS NULL'];
  const params: unknown[] = [ctx.tenantId];
  if (input.goal_id) {
    goalRow(ctx.tenantId, input.goal_id);
    where.push('id = ?'); params.push(input.goal_id);
  }
  if (input.status) {
    const statuses = Array.isArray(input.status) ? input.status : [input.status];
    for (const status of statuses) validateStatus(status);
    where.push(`status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  if (input.owner_agent_id !== undefined) {
    if (input.owner_agent_id === null) where.push('owner_agent_id IS NULL');
    else { where.push('owner_agent_id = ?'); params.push(input.owner_agent_id); }
  }
  if (input.parent_id !== undefined) {
    if (input.parent_id === null) where.push('parent_id IS NULL');
    else { where.push('parent_id = ?'); params.push(input.parent_id); }
  }
  const clause = where.join(' AND ');
  const total = Number((sqlite().prepare(`SELECT COUNT(*) AS n FROM goals WHERE ${clause}`).get(...params) as { n: number }).n);
  const limit = normalizeLimit(input.limit);
  const offset = normalizeOffset(input.offset);
  const rows = sqlite().prepare(`
    SELECT * FROM goals WHERE ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SqlRow[];
  return { goals: rows.map(toGoalView), total, limit, offset };
}

export { requireKnownTenantGoal };
