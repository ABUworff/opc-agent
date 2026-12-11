/** 任务真实后端：租户隔离、状态机、依赖 DAG、验收、结果幂等与审计事件。 */
import { getDb, tx } from '../data/db.js';
import {
  asNullableString, assertAcyclic, assertCreatorInput,
  fail, hasPermission, isoNow, normalizeLimit, normalizeOffset,
  recordChange, requireCanDelegate, requireKnownTenantGoal, requireKnownTenantTask,
  type ServiceContext, type SqlRow,
} from './common.js';

export const TASK_STATUSES = ['todo', 'doing', 'blocked', 'done', 'canceled'] as const;
export type TaskStatus = typeof TASK_STATUSES[number];
export const TASK_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

const TRANSITIONS: Record<TaskStatus, ReadonlySet<TaskStatus>> = {
  // todo 可直接完成，但必须通过依赖与验收检查；也允许开始、阻塞或取消。
  todo: new Set<TaskStatus>(['doing', 'blocked', 'done', 'canceled']),
  doing: new Set<TaskStatus>(['blocked', 'done', 'canceled']),
  blocked: new Set<TaskStatus>(['doing', 'canceled']),
  done: new Set<TaskStatus>(),
  canceled: new Set<TaskStatus>(),
};

export interface TaskView {
  id: string;
  task_id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: string;
  creator_agent_id: string | null;
  assignee_agent_id: string | null;
  goal_id: string | null;
  parent_task_id: string | null;
  due_at: string | null;
  acceptance: string | null;
  result: string | null;
  depends_on: string[];
  version: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  canceled_at: string | null;
}

export interface CreateTaskInput {
  title: string;
  description?: string | null;
  assignee_agent_id?: string | null;
  creator_agent_id?: string | null;
  priority?: string;
  due_at?: string | null;
  depends_on?: string[];
  goal_id?: string | null;
  parent_task_id?: string | null;
  acceptance?: string | null;
  idempotency_key?: string | null;
}

export interface UpdateTaskInput {
  task_id: string;
  title?: string;
  description?: string | null;
  status?: TaskStatus;
  priority?: string;
  assignee_agent_id?: string | null;
  due_at?: string | null;
  goal_id?: string | null;
  acceptance?: string | null;
  result?: string | null;
  depends_on?: string[];
}

export interface CompleteTaskInput {
  task_id: string;
  result?: string | null;
  acceptance?: string | null;
}

export interface ListTasksInput {
  task_id?: string;
  status?: string | string[];
  assignee_agent_id?: string | null;
  creator_agent_id?: string | null;
  goal_id?: string;
  priority?: string;
  due_before?: string;
  due_after?: string;
  limit?: number;
  offset?: number;
}

function db(): ReturnType<typeof getDb>['sqlite'] {
  return getDb().sqlite;
}

export function requireAgent(tenantId: string, agentId: string | null | undefined): void {
  if (!agentId) return;
  const row = db().prepare(`
    SELECT id FROM agents WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(agentId, tenantId);
  if (!row) fail('E_AGENT_NOT_FOUND', '负责 Agent 不存在、已归档或不属于当前租户');
}

function requireDueAt(value: string | null | undefined): void {
  if (value === undefined || value === null) return;
  const { validIsoDate } = dateHelper;
  if (!validIsoDate(value)) fail('E_DUE_AT_INVALID', 'due_at 必须是合法 ISO8601 日期/时间');
}

// 保持日期校验只有一个实现入口，避免与 common 的导出形成循环依赖。
import * as dateHelper from './common.js';

function requirePriority(value: string | undefined): void {
  if (value !== undefined && !TASK_PRIORITIES.includes(value as typeof TASK_PRIORITIES[number])) {
    fail('E_INVALID_INPUT', 'priority 必须为 low/normal/high/urgent');
  }
}

export function taskDependencies(tenantId: string, taskId: string): string[] {
  const rows = db().prepare(`
    SELECT depends_on_task_id FROM task_dependencies
    WHERE tenant_id = ? AND task_id = ? ORDER BY depends_on_task_id ASC
  `).all(tenantId, taskId) as Array<{ depends_on_task_id: string }>;
  return rows.map((r) => r.depends_on_task_id);
}

export function toTaskView(tenantId: string, row: SqlRow): TaskView {
  const id = String(row.id);
  return {
    id,
    task_id: id,
    title: String(row.title),
    description: asNullableString(row.description),
    status: String(row.status) as TaskStatus,
    priority: String(row.priority),
    creator_agent_id: row.creator_agent_id ? String(row.creator_agent_id) : null,
    assignee_agent_id: asNullableString(row.assignee_agent_id),
    goal_id: asNullableString(row.goal_id),
    parent_task_id: asNullableString(row.parent_task_id),
    due_at: asNullableString(row.due_at),
    acceptance: asNullableString(row.acceptance),
    result: asNullableString(row.result),
    depends_on: taskDependencies(tenantId, id),
    version: Number(row.version ?? 1),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    completed_at: asNullableString(row.completed_at),
    canceled_at: asNullableString(row.canceled_at),
  };
}

export function getTask(ctx: ServiceContext, taskId: string): TaskView {
  const row = requireKnownTenantTask(ctx.tenantId, taskId);
  return toTaskView(ctx.tenantId, row);
}

function authorizeTask(ctx: ServiceContext, row: SqlRow): void {
  const agentId = ctx.actor?.type === 'agent' ? ctx.actor.id : (!ctx.actor ? ctx.agentId : null);
  if (ctx.trustedInternal || ctx.actor?.type === 'owner' || ctx.actor?.type === 'admin' || ctx.actor?.type === 'system') return;
  if (!agentId) fail('E_AGENT_IDENTITY_REQUIRED', '缺少已鉴权 Agent 身份');
  const own = agentId === asNullableString(row.creator_agent_id)
    || agentId === asNullableString(row.assignee_agent_id);
  if (!own && !hasPermission(ctx, 'tasks.manage')) {
    fail('E_PERMISSION_DENIED', '只能更新自己创建或负责的任务，或需要 tasks.manage 权限');
  }
}

function validateDependencySet(tenantId: string, taskId: string, dependsOn: string[]): string[] {
  const unique = [...new Set(dependsOn.map(String))];
  if (unique.includes(taskId)) fail('E_DEPENDENCY_INVALID', '任务不能依赖自身');
  for (const dependencyId of unique) {
    if (!dependencyId) fail('E_DEPENDENCY_INVALID', '依赖任务 id 不能为空');
    const exists = db().prepare(`
      SELECT id FROM tasks WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
    `).get(dependencyId, tenantId);
    if (!exists) fail('E_TASK_NOT_FOUND', `依赖任务 ${dependencyId} 不存在或不属于当前租户`);
  }

  const all = db().prepare(`
    SELECT id FROM tasks WHERE tenant_id = ? AND archived_at IS NULL
  `).all(tenantId) as Array<{ id: string }>;
  const edges = new Map<string, string[]>();
  for (const row of all) edges.set(row.id, []);
  const links = db().prepare(`
    SELECT task_id, depends_on_task_id FROM task_dependencies WHERE tenant_id = ?
  `).all(tenantId) as Array<{ task_id: string; depends_on_task_id: string }>;
  for (const link of links) {
    const list = edges.get(link.task_id) ?? [];
    list.push(link.depends_on_task_id);
    edges.set(link.task_id, list);
  }
  edges.set(taskId, unique);
  assertAcyclic(edges.keys(), edges);
  return unique;
}

function assertDependenciesDone(tenantId: string, taskId: string): void {
  const pending = db().prepare(`
    SELECT td.depends_on_task_id AS id, t.status
    FROM task_dependencies td
    LEFT JOIN tasks t ON t.id = td.depends_on_task_id AND t.tenant_id = td.tenant_id
    WHERE td.tenant_id = ? AND td.task_id = ?
  `).all(tenantId, taskId) as Array<{ id: string; status: string | null }>;
  const blocked = pending.filter((row) => row.status !== 'done').map((row) => row.id);
  if (blocked.length) {
    fail('E_DEPENDENCY_UNFINISHED', `依赖任务尚未全部 done：${blocked.join(',')}`);
  }
}

function assertTransition(current: TaskStatus, next: TaskStatus): void {
  if (current === next) return;
  if (!TASK_STATUSES.includes(next)) fail('E_INVALID_TRANSITION', '未知任务状态');
  if (!TRANSITIONS[current]?.has(next)) {
    fail('E_INVALID_TRANSITION', `任务状态不允许从 ${current} 转换到 ${next}`);
  }
}

function taskEventPayload(view: TaskView): Record<string, unknown> {
  return {
    task_id: view.task_id,
    id: view.task_id,
    status: view.status,
    assignee_agent_id: view.assignee_agent_id,
    priority: view.priority,
    goal_id: view.goal_id,
  };
}

function insertDependencies(tenantId: string, taskId: string, dependsOn: string[], at: string): void {
  const insert = db().prepare(`
    INSERT INTO task_dependencies (tenant_id, task_id, depends_on_task_id, created_at)
    VALUES (?, ?, ?, ?)
  `);
  for (const dependencyId of dependsOn) insert.run(tenantId, taskId, dependencyId, at);
}

export interface TaskMutationResult {
  task: TaskView;
  task_id: string;
  status: TaskStatus;
  idempotent?: boolean;
  noop?: boolean;
}

export function createTask(ctx: ServiceContext, input: CreateTaskInput): TaskMutationResult {
  const title = String(input.title ?? '').trim();
  if (!title) fail('E_INVALID_INPUT', '任务标题不能为空');
  const creator = assertCreatorInput(ctx, input.creator_agent_id);
  const assignee = input.assignee_agent_id ?? null;
  requireAgent(ctx.tenantId, assignee);
  requireCanDelegate(ctx, assignee);
  requireKnownTenantGoal(ctx.tenantId, input.goal_id);
  requirePriority(input.priority);
  requireDueAt(input.due_at);
  if (input.parent_task_id) {
    const parent = db().prepare(`
      SELECT id FROM tasks WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
    `).get(input.parent_task_id, ctx.tenantId);
    if (!parent) fail('E_TASK_NOT_FOUND', '父任务不存在或不属于当前租户');
  }

  const key = input.idempotency_key ?? null;
  // SQLite 唯一索引中的 NULL 互不相等；系统/owner 创建者用空串落库，保证幂等键真正唯一。
  const creatorKey = creator ?? '';
  if (key) {
    const prior = db().prepare(`
      SELECT * FROM tasks
      WHERE tenant_id = ? AND idempotency_key = ? AND archived_at IS NULL
        AND (creator_agent_id = ? OR (? = '' AND creator_agent_id IS NULL))
    `).get(ctx.tenantId, key, creatorKey, creatorKey) as SqlRow | undefined;
    if (prior) {
      if (String(prior.title) !== title || asNullableString(prior.assignee_agent_id) !== assignee) {
        fail('E_IDEMPOTENT_CONFLICT', '相同 idempotency_key 的标题或负责人与原任务不一致');
      }
      const view = toTaskView(ctx.tenantId, prior);
      return { task: view, task_id: view.task_id, status: view.status, idempotent: true, noop: true };
    }
  }

  const id = `task_${cryptoRandom()}`;
  const dependsOn = validateDependencySet(ctx.tenantId, id, input.depends_on ?? []);
  const at = isoNow();
  const priority = input.priority ?? 'normal';
  const acceptance = input.acceptance ?? null;

  tx(() => {
    db().prepare(`
      INSERT INTO tasks
        (id, tenant_id, title, description, status, priority, creator_agent_id,
         assignee_agent_id, goal_id, parent_task_id, due_at, acceptance, result,
         idempotency_key, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?)
    `).run(
      id, ctx.tenantId, title, input.description ?? null, priority, creatorKey,
      assignee, input.goal_id ?? null, input.parent_task_id ?? null,
      input.due_at ?? null, acceptance, key, at, at,
    );
    insertDependencies(ctx.tenantId, id, dependsOn, at);
    recordChange(ctx, {
      action: 'task.create', entityType: 'task', entityId: id,
      summary: `创建任务 ${title.slice(0, 120)}`,
      detail: { status: 'todo', priority, assignee_agent_id: assignee },
      eventKind: 'task.created',
      eventPayload: {
        task_id: id, id, status: 'todo', assignee_agent_id: assignee,
        priority, goal_id: input.goal_id ?? null,
      },
    });
  });

  const view = getTask(ctx, id);
  return { task: view, task_id: id, status: view.status, idempotent: false, noop: false };
}

function cryptoRandom(): string {
  // 与 platform-repository.newId 同格式，但避免额外依赖 randomUUID 的导入风格差异。
  return globalThis.crypto.randomUUID();
}

export function updateTask(ctx: ServiceContext, input: UpdateTaskInput): TaskMutationResult {
  const currentRow = requireKnownTenantTask(ctx.tenantId, input.task_id);
  authorizeTask(ctx, currentRow);
  const current = toTaskView(ctx.tenantId, currentRow);
  const nextStatus = input.status ?? current.status;
  if (!TASK_STATUSES.includes(nextStatus)) fail('E_INVALID_TRANSITION', '未知任务状态');
  assertTransition(current.status, nextStatus);

  if (input.priority !== undefined) requirePriority(input.priority);
  if (input.due_at !== undefined) requireDueAt(input.due_at);
  if (input.goal_id !== undefined) requireKnownTenantGoal(ctx.tenantId, input.goal_id);
  if (input.assignee_agent_id !== undefined) {
    requireAgent(ctx.tenantId, input.assignee_agent_id);
    if (input.assignee_agent_id !== current.assignee_agent_id) {
      requireCanDelegate(ctx, input.assignee_agent_id);
    }
  }

  const nextAssignee = input.assignee_agent_id === undefined
    ? current.assignee_agent_id : input.assignee_agent_id;
  const nextAcceptance = input.acceptance === undefined ? current.acceptance : input.acceptance;
  const nextTitle = input.title === undefined ? current.title : input.title.trim();
  if (!nextTitle) fail('E_INVALID_INPUT', '任务标题不能为空');
  const nextResult = input.result === undefined ? current.result : input.result;
  // 先按原始输入判断终态是否被修改，避免终态上的非法依赖先抛别的错误。
  let nextDepends = input.depends_on === undefined
    ? current.depends_on : [...new Set(input.depends_on.map(String))];

  const terminal = current.status === 'done' || current.status === 'canceled';
  const terminalChanged = terminal && (
    nextStatus !== current.status
    || (input.title !== undefined && input.title !== current.title)
    || (input.description !== undefined && input.description !== current.description)
    || (input.priority !== undefined && input.priority !== current.priority)
    || (input.assignee_agent_id !== undefined && input.assignee_agent_id !== current.assignee_agent_id)
    || (input.due_at !== undefined && input.due_at !== current.due_at)
    || (input.goal_id !== undefined && input.goal_id !== current.goal_id)
    || (input.acceptance !== undefined && input.acceptance !== current.acceptance)
    || (input.result !== undefined && input.result !== current.result)
    || (input.depends_on !== undefined && [...nextDepends].sort().join('|') !== [...current.depends_on].sort().join('|'))
  );
  if (terminalChanged) fail('E_INVALID_TRANSITION', 'done/canceled 为终态，不能修改任务内容或状态');

  if (input.depends_on !== undefined) {
    nextDepends = validateDependencySet(ctx.tenantId, current.task_id, input.depends_on);
  }
  if (nextStatus === 'done') {
    if (!nextAcceptance || !nextAcceptance.trim()) {
      fail('E_TASK_ACCEPTANCE_REQUIRED', '完成任务时必须提供 acceptance 或已有验收标准');
    }
  }
  if (nextStatus === 'doing' || nextStatus === 'done') {
    // 若本次同时替换依赖，使用已验证的 nextDepends 直接检查，避免读取旧关联。
    const statuses = new Map<string, string>();
    if (nextDepends.length) {
      const rows = db().prepare(`
        SELECT id, status FROM tasks WHERE tenant_id = ? AND id IN (${nextDepends.map(() => '?').join(',')})
      `).all(ctx.tenantId, ...nextDepends) as Array<{ id: string; status: string }>;
      for (const row of rows) statuses.set(row.id, row.status);
      const blocked = nextDepends.filter((id) => statuses.get(id) !== 'done');
      if (blocked.length) fail('E_DEPENDENCY_UNFINISHED', `依赖任务尚未全部 done：${blocked.join(',')}`);
    }
  }

  const changed = nextStatus !== current.status
    || nextTitle !== current.title
    || (input.description !== undefined && input.description !== current.description)
    || (input.priority !== undefined && input.priority !== current.priority)
    || (input.assignee_agent_id !== undefined && input.assignee_agent_id !== current.assignee_agent_id)
    || (input.due_at !== undefined && input.due_at !== current.due_at)
    || (input.goal_id !== undefined && input.goal_id !== current.goal_id)
    || (input.acceptance !== undefined && input.acceptance !== current.acceptance)
    || (input.result !== undefined && input.result !== current.result)
    || (input.depends_on !== undefined && [...nextDepends].sort().join('|') !== [...current.depends_on].sort().join('|'));

  if (!changed) return { task: current, task_id: current.task_id, status: current.status, noop: true };

  const at = isoNow();
  const description = input.description === undefined ? current.description : input.description;
  const priority = input.priority ?? current.priority;
  const dueAt = input.due_at === undefined ? current.due_at : input.due_at;
  const goalId = input.goal_id === undefined ? current.goal_id : input.goal_id;
  const acceptance = input.acceptance === undefined ? current.acceptance : input.acceptance;
  let result = current.result;
  let completedAt = current.completed_at;
  let canceledAt = current.canceled_at;
  if (nextStatus === 'done') {
    result = nextResult ?? current.result ?? acceptance;
    completedAt = at;
  }
  if (nextStatus === 'canceled') canceledAt = at;

  tx(() => {
    db().prepare(`
      UPDATE tasks SET title = ?, description = ?, status = ?, priority = ?,
        assignee_agent_id = ?, goal_id = ?, due_at = ?, acceptance = ?, result = ?,
        version = version + 1, updated_at = ?, completed_at = ?, canceled_at = ?
      WHERE id = ? AND tenant_id = ?
    `).run(
      nextTitle, description, nextStatus, priority, nextAssignee, goalId, dueAt,
      acceptance, result, at, completedAt, canceledAt, current.task_id, ctx.tenantId,
    );
    if (input.depends_on !== undefined) {
      db().prepare('DELETE FROM task_dependencies WHERE tenant_id = ? AND task_id = ?')
        .run(ctx.tenantId, current.task_id);
      insertDependencies(ctx.tenantId, current.task_id, nextDepends, at);
    }
    const updated = getTask(ctx, current.task_id);
    recordChange(ctx, {
      action: nextStatus === current.status ? 'task.update' : `task.${nextStatus}`,
      entityType: 'task', entityId: current.task_id,
      summary: `更新任务状态 ${current.status} -> ${nextStatus}`,
      detail: { from: current.status, to: nextStatus, fields: Object.keys(input).filter((k) => k !== 'task_id') },
      eventKind: 'task.updated', eventPayload: taskEventPayload(updated),
    });
    if (nextStatus === 'done' && current.status !== 'done') {
      // 完成是独立语义事件；审计仍只有一条，避免重复审计。
      const { emitPlatformEvent } = eventRepository;
      emitPlatformEvent(ctx.tenantId, 'task.completed', taskEventPayload(updated));
    }
    if (nextStatus === 'canceled' && current.status !== 'canceled') {
      const { emitPlatformEvent } = eventRepository;
      emitPlatformEvent(ctx.tenantId, 'task.canceled', taskEventPayload(updated));
    }
  });

  const view = getTask(ctx, current.task_id);
  return { task: view, task_id: view.task_id, status: view.status, noop: false };
}

import * as eventRepository from '../data/platform-repository.js';

export function completeTask(ctx: ServiceContext, input: CompleteTaskInput): TaskMutationResult {
  const row = requireKnownTenantTask(ctx.tenantId, input.task_id);
  authorizeTask(ctx, row);
  const current = toTaskView(ctx.tenantId, row);
  const requestedResult = input.result === undefined ? null : input.result;

  // 重复完成优先做幂等判定；不同结果冲突，相同结果不产生第二次副作用。
  if (current.status === 'done') {
    if (requestedResult !== null && requestedResult !== current.result) {
      fail('E_IDEMPOTENT_CONFLICT', '任务已完成且 result 与原完成结果不同');
    }
    return { task: current, task_id: current.task_id, status: 'done', idempotent: true, noop: true };
  }
  if (current.status === 'canceled') fail('E_INVALID_TRANSITION', '已取消任务不能完成');
  if (current.status === 'blocked') fail('E_INVALID_TRANSITION', 'blocked 任务必须先恢复 doing 才能完成');

  const acceptance = input.acceptance === undefined ? current.acceptance : input.acceptance;
  if (!acceptance || !acceptance.trim()) {
    fail('E_TASK_ACCEPTANCE_REQUIRED', '完成任务时必须提供 acceptance 或已有验收标准');
  }
  assertDependenciesDone(ctx.tenantId, current.task_id);
  const result = requestedResult ?? current.result ?? acceptance;
  const at = isoNow();

  tx(() => {
    const changed = db().prepare(`
      UPDATE tasks SET status = 'done', acceptance = ?, result = ?,
        completed_at = ?, updated_at = ?, version = version + 1
      WHERE id = ? AND tenant_id = ? AND status != 'done'
    `).run(acceptance, result, at, at, current.task_id, ctx.tenantId);
    if (changed.changes !== 1) fail('E_IDEMPOTENT_CONFLICT', '任务完成状态已被其他调用改变');
    const updated = getTask(ctx, current.task_id);
    recordChange(ctx, {
      action: 'task.complete', entityType: 'task', entityId: current.task_id,
      summary: `完成任务 ${current.title.slice(0, 120)}`,
      detail: { from: current.status, to: 'done', result_saved: true },
      eventKind: 'task.completed', eventPayload: taskEventPayload(updated),
    });
    eventRepository.emitPlatformEvent(ctx.tenantId, 'task.updated', taskEventPayload(updated));
  });
  const view = getTask(ctx, current.task_id);
  return { task: view, task_id: view.task_id, status: 'done', idempotent: false, noop: false };
}

export function cancelTask(ctx: ServiceContext, taskId: string): TaskMutationResult {
  const row = requireKnownTenantTask(ctx.tenantId, taskId);
  authorizeTask(ctx, row);
  const current = toTaskView(ctx.tenantId, row);
  if (current.status === 'canceled') {
    return { task: current, task_id: current.task_id, status: 'canceled', idempotent: true, noop: true };
  }
  if (current.status === 'done') fail('E_INVALID_TRANSITION', '已完成任务不能取消');
  assertTransition(current.status, 'canceled');
  const at = isoNow();
  tx(() => {
    db().prepare(`
      UPDATE tasks SET status = 'canceled', canceled_at = ?, updated_at = ?, version = version + 1
      WHERE id = ? AND tenant_id = ?
    `).run(at, at, taskId, ctx.tenantId);
    const updated = getTask(ctx, taskId);
    recordChange(ctx, {
      action: 'task.cancel', entityType: 'task', entityId: taskId,
      summary: `取消任务 ${current.title.slice(0, 120)}`,
      detail: { from: current.status, to: 'canceled' },
      eventKind: 'task.canceled', eventPayload: taskEventPayload(updated),
    });
    eventRepository.emitPlatformEvent(ctx.tenantId, 'task.updated', taskEventPayload(updated));
  });
  const view = getTask(ctx, taskId);
  return { task: view, task_id: taskId, status: 'canceled', noop: false };
}

export interface TaskListResult {
  tasks: TaskView[];
  total: number;
  limit: number;
  offset: number;
}

export function listTasks(ctx: ServiceContext, input: ListTasksInput): TaskListResult {
  const where = ['tenant_id = ?', 'archived_at IS NULL'];
  const params: unknown[] = [ctx.tenantId];
  if (input.task_id) {
    // 单实体读取与 update/complete 保持一致：不存在和跨租户均为 E_TASK_NOT_FOUND。
    requireKnownTenantTask(ctx.tenantId, input.task_id);
    where.push('id = ?'); params.push(input.task_id);
  }
  if (input.status) {
    const statuses = Array.isArray(input.status) ? input.status : [input.status];
    for (const status of statuses) {
      if (!TASK_STATUSES.includes(status as TaskStatus)) fail('E_INVALID_INPUT', '任务状态过滤值非法');
    }
    where.push(`status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  for (const [column, value] of [
    ['assignee_agent_id', input.assignee_agent_id],
    ['goal_id', input.goal_id],
  ] as const) {
    if (value !== undefined) {
      if (value === null) where.push(`${column} IS NULL`);
      else { where.push(`${column} = ?`); params.push(value); }
    }
  }
  if (input.creator_agent_id !== undefined) {
    if (input.creator_agent_id === null) where.push("COALESCE(creator_agent_id, '') = ''");
    else { where.push('creator_agent_id = ?'); params.push(input.creator_agent_id); }
  }
  if (input.priority) {
    requirePriority(input.priority);
    where.push('priority = ?'); params.push(input.priority);
  }
  if (input.due_before) {
    if (!dateHelper.validIsoDate(input.due_before)) fail('E_DUE_AT_INVALID', 'due_before 必须是 ISO8601');
    where.push('due_at <= ?'); params.push(input.due_before);
  }
  if (input.due_after) {
    if (!dateHelper.validIsoDate(input.due_after)) fail('E_DUE_AT_INVALID', 'due_after 必须是 ISO8601');
    where.push('due_at >= ?'); params.push(input.due_after);
  }
  const clause = where.join(' AND ');
  const total = Number((db().prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${clause}`).get(...params) as { n: number }).n);
  const limit = normalizeLimit(input.limit);
  const offset = normalizeOffset(input.offset);
  const rows = db().prepare(`
    SELECT * FROM tasks WHERE ${clause}
    ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SqlRow[];
  return {
    tasks: rows.map((row) => toTaskView(ctx.tenantId, row)),
    total, limit, offset,
  };
}

/** 供计划服务复用：创建关联任务时仍走同一身份、权限、依赖与审计逻辑。 */
export function createTaskInternal(ctx: ServiceContext, input: CreateTaskInput): TaskMutationResult {
  return createTask(ctx, input);
}
