/** 计划与步骤 DAG：步骤 key 唯一、依赖存在且无环、前置 done、全步骤完成自动 completed。 */
import { getDb, tx } from '../data/db.js';
import {
  asNullableString, currentAgentId, fail, hasPermission, isoNow, normalizeLimit,
  normalizeOffset, parseStringArray, recordChange, requireKnownTenantGoal,
  type ServiceContext, type SqlRow,
} from './common.js';
import { createTask, requireAgent, toTaskView, type TaskView } from './service.js';

export const PLAN_STATUSES = ['draft', 'active', 'completed', 'canceled'] as const;
export type PlanStatus = typeof PLAN_STATUSES[number];
export const PLAN_STEP_STATUSES = ['pending', 'doing', 'blocked', 'done', 'canceled'] as const;
export type PlanStepStatus = typeof PLAN_STEP_STATUSES[number];

export interface PlanStepInput {
  key: string;
  title: string;
  depends_on?: string[];
  acceptance?: string | null;
  status?: PlanStepStatus;
  task_id?: string | null;
  result?: string | null;
}

export interface PlanStepView {
  id: string;
  key: string;
  step_key: string;
  title: string;
  depends_on: string[];
  acceptance: string | null;
  status: PlanStepStatus;
  task_id: string | null;
  result: string | null;
  completed_at: string | null;
  updated_at: string;
}

export interface PlanView {
  id: string;
  plan_id: string;
  goal_id: string | null;
  title: string;
  owner_agent_id: string | null;
  status: PlanStatus;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  steps: PlanStepView[];
}

export interface CreatePlanInput {
  goal_id?: string | null;
  title: string;
  steps: PlanStepInput[];
  owner_agent_id?: string | null;
  status?: PlanStatus;
}

export interface UpdatePlanInput {
  plan_id: string;
  title?: string;
  goal_id?: string | null;
  owner_agent_id?: string | null;
  status?: PlanStatus;
  /** 按 key 更新或新增步骤；未提供的既有步骤保持不变，避免误删执行证据。 */
  steps?: PlanStepInput[];
}

export interface CompleteStepInput {
  plan_id: string;
  step_key: string;
  result?: string | null;
  task_id?: string | null;
  create_task?: boolean;
  task_title?: string;
  assignee_agent_id?: string | null;
}

function sqlite() { return getDb().sqlite; }

export function planRow(tenantId: string, planId: string): SqlRow {
  const row = sqlite().prepare(`
    SELECT * FROM plans WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(planId, tenantId) as SqlRow | undefined;
  if (!row) fail('E_PLAN_NOT_FOUND', '计划不存在或不属于当前租户');
  return row;
}

function stepRows(tenantId: string, planId: string): SqlRow[] {
  return sqlite().prepare(`
    SELECT * FROM plan_steps WHERE tenant_id = ? AND plan_id = ? ORDER BY rowid ASC
  `).all(tenantId, planId) as SqlRow[];
}

export function toStepView(row: SqlRow): PlanStepView {
  const key = String(row.step_key);
  return {
    id: String(row.id), key, step_key: key, title: String(row.title),
    depends_on: parseStringArray(row.depends_on),
    acceptance: asNullableString(row.acceptance),
    status: String(row.status) as PlanStepStatus,
    task_id: asNullableString(row.task_id),
    result: asNullableString(row.result),
    completed_at: asNullableString(row.completed_at),
    updated_at: String(row.updated_at),
  };
}

export function getPlan(ctx: ServiceContext, planId: string): PlanView {
  const row = planRow(ctx.tenantId, planId);
  return {
    id: String(row.id), plan_id: String(row.id),
    goal_id: asNullableString(row.goal_id),
    title: String(row.title),
    owner_agent_id: asNullableString(row.owner_agent_id),
    status: String(row.status) as PlanStatus,
    created_by: asNullableString(row.created_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    steps: stepRows(ctx.tenantId, planId).map(toStepView),
  };
}

function authorizePlan(ctx: ServiceContext, row: SqlRow): void {
  if (ctx.trustedInternal || ['owner', 'admin', 'system'].includes(ctx.actor?.type ?? '')) return;
  const agentId = currentAgentId(ctx);
  if (!agentId) fail('E_AGENT_IDENTITY_REQUIRED', '缺少已鉴权 Agent 身份');
  const own = agentId === asNullableString(row.created_by)
    || agentId === asNullableString(row.owner_agent_id);
  if (!own && !hasPermission(ctx, 'tasks.manage')) {
    fail('E_PERMISSION_DENIED', '只能更新自己创建或负责的计划，或需要 tasks.manage 权限');
  }
}

function validateOwner(ctx: ServiceContext, owner: string | null): void {
  requireAgent(ctx.tenantId, owner);
  if (!owner || ctx.trustedInternal || ['owner', 'admin', 'system'].includes(ctx.actor?.type ?? '')) return;
  if (owner !== currentAgentId(ctx) && !hasPermission(ctx, 'tasks.assign')) {
    fail('E_PERMISSION_DENIED', '把计划交给其他 Agent 需要 tasks.assign 权限');
  }
}

function validateStatus(status: unknown): PlanStatus {
  if (!PLAN_STATUSES.includes(status as PlanStatus)) {
    fail('E_INVALID_INPUT', 'plan.status 必须为 draft/active/completed/canceled');
  }
  return status as PlanStatus;
}

function validateStepStatus(status: unknown): PlanStepStatus {
  if (!PLAN_STEP_STATUSES.includes(status as PlanStepStatus)) {
    fail('E_PLAN_STEP_INVALID', '步骤状态必须为 pending/doing/blocked/done/canceled');
  }
  return status as PlanStepStatus;
}

interface NormalizedStep {
  key: string;
  title: string;
  depends_on: string[];
  acceptance: string | null;
  status: PlanStepStatus;
  task_id: string | null;
  result: string | null;
}

function normalizeSteps(inputs: PlanStepInput[], existing?: Map<string, PlanStepView>): Map<string, NormalizedStep> {
  if (!Array.isArray(inputs)) fail('E_PLAN_STEP_INVALID', 'steps 必须是数组');
  const result = new Map<string, NormalizedStep>();
  for (const input of inputs) {
    const key = String(input.key ?? '').trim();
    if (!key || !/^[A-Za-z0-9_.:-]{1,128}$/.test(key)) {
      fail('E_PLAN_STEP_INVALID', '步骤 key 需为 1..128 位字母、数字或 _.:-');
    }
    if (result.has(key)) fail('E_PLAN_STEP_KEY_DUPLICATE', `步骤 key 重复：${key}`);
    const old = existing?.get(key);
    const title = input.title === undefined ? old?.title : String(input.title ?? '').trim();
    if (!title) fail('E_PLAN_STEP_INVALID', `步骤 ${key} 的 title 不能为空`);
    const dependsOn = input.depends_on === undefined ? (old?.depends_on ?? []) : [...new Set(input.depends_on.map(String))];
    const status = input.status === undefined ? (old?.status ?? 'pending') : validateStepStatus(input.status);
    const taskId = input.task_id === undefined ? (old?.task_id ?? null) : (input.task_id ?? null);
    result.set(key, {
      key, title, depends_on: dependsOn,
      acceptance: input.acceptance === undefined ? (old?.acceptance ?? null) : (input.acceptance ?? null),
      status, task_id: taskId,
      // 完成证据不能通过显式 null 在更新时被清空。
      result: input.result === undefined || input.result === null
        ? (old?.result ?? null) : input.result,
    });
  }
  return result;
}

/** 对“更新后的完整步骤集合”验证依赖存在性和 DAG；错误码保持 plan 语义。 */
function validateDag(steps: Map<string, NormalizedStep> | Map<string, PlanStepView>): void {
  for (const [key, step] of steps) {
    for (const dependency of step.depends_on) {
      if (dependency === key) fail('E_PLAN_DAG_CYCLE', `步骤 ${key} 不能依赖自身`);
      if (!steps.has(dependency)) {
        fail('E_PLAN_DEPENDENCY_INVALID', `步骤 ${key} 的依赖 ${dependency} 不存在`);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string): void => {
    if (visiting.has(key)) fail('E_PLAN_DAG_CYCLE', `计划步骤依赖形成环：${key}`);
    if (visited.has(key)) return;
    visiting.add(key);
    for (const dependency of steps.get(key)!.depends_on) visit(dependency);
    visiting.delete(key);
    visited.add(key);
  };
  for (const key of steps.keys()) visit(key);
}

function validateLinkedTask(ctx: ServiceContext, taskId: string | null): void {
  if (!taskId) return;
  const task = sqlite().prepare(`
    SELECT id FROM tasks WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(taskId, ctx.tenantId);
  if (!task) fail('E_TASK_NOT_FOUND', '关联任务不存在或不属于当前租户');
}

function allDone(steps: PlanStepView[]): boolean {
  return steps.length > 0 && steps.every((step) => step.status === 'done');
}

function assertDependenciesDone(step: PlanStepView, steps: Map<string, PlanStepView>): void {
  const unfinished = step.depends_on.filter((key) => steps.get(key)?.status !== 'done');
  if (unfinished.length) {
    fail('E_PLAN_DEPENDENCY_UNFINISHED', `前置步骤尚未全部 done：${unfinished.join(',')}`);
  }
}

function planPayload(plan: PlanView): Record<string, unknown> {
  return { plan_id: plan.plan_id, id: plan.plan_id, status: plan.status, goal_id: plan.goal_id };
}

function stepPayload(planId: string, step: PlanStepView): Record<string, unknown> {
  return {
    plan_id: planId, step_key: step.key, status: step.status, task_id: step.task_id,
  };
}

function insertStep(tenantId: string, planId: string, step: NormalizedStep, at: string): void {
  sqlite().prepare(`
    INSERT INTO plan_steps
      (id, tenant_id, plan_id, step_key, title, depends_on, acceptance, status,
       task_id, result, completed_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    `pstep_${crypto.randomUUID()}`, tenantId, planId, step.key, step.title,
    JSON.stringify(step.depends_on), step.acceptance, step.status, step.task_id,
    step.result, step.status === 'done' ? at : null, at,
  );
}

export interface PlanMutationResult {
  plan: PlanView;
  plan_id: string;
  status: PlanStatus;
  noop?: boolean;
}

export function createPlan(ctx: ServiceContext, input: CreatePlanInput): PlanMutationResult {
  const title = input.title?.trim();
  if (!title) fail('E_INVALID_INPUT', '计划标题不能为空');
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    fail('E_PLAN_STEP_INVALID', '计划至少需要一个步骤');
  }
  requireKnownTenantGoal(ctx.tenantId, input.goal_id);
  const owner = input.owner_agent_id === undefined ? currentAgentId(ctx) : input.owner_agent_id;
  validateOwner(ctx, owner);
  const normalized = normalizeSteps(input.steps);
  validateDag(normalized);
  for (const step of normalized.values()) validateLinkedTask(ctx, step.task_id);
  let status = input.status ?? 'draft';
  validateStatus(status);
  if (status === 'completed' && ![...normalized.values()].every((s) => s.status === 'done')) {
    fail('E_PLAN_STEPS_INCOMPLETE', '只有全部步骤 done 的计划才能标记 completed');
  }
  if ([...normalized.values()].every((s) => s.status === 'done')) status = 'completed';
  for (const step of normalized.values()) {
    if (step.status === 'done' && !step.result && !step.acceptance) {
      fail('E_PLAN_STEP_INVALID', `步骤 ${step.key} 标记 done 时需要 result 或 acceptance 作为证据`);
    }
    if (step.status === 'doing' || step.status === 'done') {
      for (const dependency of step.depends_on) {
        if (normalized.get(dependency)?.status !== 'done') {
          fail('E_PLAN_DEPENDENCY_UNFINISHED', `步骤 ${step.key} 的前置 ${dependency} 尚未 done`);
        }
      }
    }
  }

  const id = `plan_${crypto.randomUUID()}`;
  const at = isoNow();
  const createdBy = currentAgentId(ctx);
  tx(() => {
    sqlite().prepare(`
      INSERT INTO plans (id, tenant_id, goal_id, title, owner_agent_id, status, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, ctx.tenantId, input.goal_id ?? null, title, owner, status, createdBy, at, at);
    for (const step of normalized.values()) insertStep(ctx.tenantId, id, step, at);
    const plan = getPlan(ctx, id);
    recordChange(ctx, {
      action: 'plan.create', entityType: 'plan', entityId: id,
      summary: `创建计划 ${title.slice(0, 120)}`,
      detail: { status, steps: plan.steps.length, goal_id: plan.goal_id },
      eventKind: 'plan.created', eventPayload: planPayload(plan),
    });
  });
  const plan = getPlan(ctx, id);
  return { plan, plan_id: id, status: plan.status, noop: false };
}

export function updatePlan(ctx: ServiceContext, input: UpdatePlanInput): PlanMutationResult {
  const row = planRow(ctx.tenantId, input.plan_id);
  authorizePlan(ctx, row);
  const current = getPlan(ctx, input.plan_id);
  if (current.status === 'completed' || current.status === 'canceled') {
    const same = (input.status === undefined || input.status === current.status)
      && (input.title === undefined || input.title === current.title)
      && (input.goal_id === undefined || input.goal_id === current.goal_id)
      && (input.owner_agent_id === undefined || input.owner_agent_id === current.owner_agent_id)
      && (input.steps === undefined || input.steps.every((s) => {
        const old = current.steps.find((x) => x.key === s.key);
        return old && (s.title === undefined || s.title === old.title)
          && (s.depends_on === undefined || JSON.stringify([...s.depends_on].sort()) === JSON.stringify([...old.depends_on].sort()))
          && (s.acceptance === undefined || (s.acceptance ?? null) === old.acceptance)
          && (s.status === undefined || s.status === old.status)
          && (s.task_id === undefined || (s.task_id ?? null) === old.task_id);
      }));
    if (!same) fail('E_INVALID_TRANSITION', 'completed/canceled 计划为终态，不能修改');
    return { plan: current, plan_id: current.plan_id, status: current.status, noop: true };
  }

  if (input.goal_id !== undefined) requireKnownTenantGoal(ctx.tenantId, input.goal_id);
  if (input.owner_agent_id !== undefined) validateOwner(ctx, input.owner_agent_id);
  const title = input.title === undefined ? current.title : input.title.trim();
  if (!title) fail('E_INVALID_INPUT', '计划标题不能为空');
  const goalId = input.goal_id === undefined ? current.goal_id : input.goal_id;
  const owner = input.owner_agent_id === undefined ? current.owner_agent_id : input.owner_agent_id;
  const requestedStatus = input.status === undefined ? current.status : validateStatus(input.status);
  if (current.status === 'draft' && requestedStatus === 'completed') {
    // 下面根据步骤统一判定；若未全完成会给出明确错误。
  }
  if (current.status === 'active' && requestedStatus === 'draft') {
    fail('E_INVALID_TRANSITION', 'active 计划不能退回 draft');
  }
  if (current.status === 'draft' && requestedStatus === 'canceled') {
    // draft 可直接取消。
  }

  const oldMap = new Map(current.steps.map((step) => [step.key, step]));
  const updates = input.steps?.length ? normalizeSteps(input.steps, oldMap) : new Map<string, NormalizedStep>();
  const merged = new Map<string, NormalizedStep>();
  for (const old of current.steps) {
    merged.set(old.key, {
      key: old.key, title: old.title, depends_on: old.depends_on,
      acceptance: old.acceptance, status: old.status, task_id: old.task_id, result: old.result,
    });
  }
  for (const [key, step] of updates) merged.set(key, step);
  validateDag(merged);
  for (const step of updates.values()) validateLinkedTask(ctx, step.task_id);

  for (const step of updates.values()) {
    const old = oldMap.get(step.key);
    if (old && (old.status === 'done' || old.status === 'canceled')) {
      const metadataChanged = step.title !== old.title
        || JSON.stringify([...step.depends_on].sort()) !== JSON.stringify([...old.depends_on].sort())
        || step.acceptance !== old.acceptance
        || step.status !== old.status
        || step.task_id !== old.task_id
        || step.result !== old.result;
      if (metadataChanged) fail('E_INVALID_TRANSITION', `步骤 ${step.key} 已处于终态，不能修改依赖、验收、结果、状态或关联任务`);
    }
    if (step.status === 'done' && old?.status !== 'done') {
      if (!step.result && !old?.result && !step.acceptance && !old?.acceptance) {
        fail('E_PLAN_STEP_INVALID', `步骤 ${step.key} 完成时需要 result 或 acceptance 作为证据`);
      }
    }
    if (step.status === 'doing' || step.status === 'done') {
      // 使用更新后的完整依赖图检查，防止同一次 update 先改依赖再绕过门禁。
      for (const dependency of step.depends_on) {
        if (merged.get(dependency)?.status !== 'done') {
          fail('E_PLAN_DEPENDENCY_UNFINISHED', `步骤 ${step.key} 的前置 ${dependency} 尚未 done`);
        }
      }
    }
  }

  const nextSteps = [...merged.values()];
  const everyDone = nextSteps.length > 0 && nextSteps.every((step) => step.status === 'done');
  let status = requestedStatus;
  if (everyDone) status = 'completed';
  if (status === 'completed' && !everyDone) fail('E_PLAN_STEPS_INCOMPLETE', '只有全部步骤 done 的计划才能标记 completed');

  const planChanged = title !== current.title || goalId !== current.goal_id
    || owner !== current.owner_agent_id || status !== current.status;
  const stepsChanged = [...updates.values()].some((step) => {
    const old = oldMap.get(step.key);
    if (!old) return true;
    return step.title !== old.title || step.status !== old.status
      || step.acceptance !== old.acceptance || step.task_id !== old.task_id
      || step.result !== old.result
      || JSON.stringify([...step.depends_on].sort()) !== JSON.stringify([...old.depends_on].sort());
  });
  if (!planChanged && !stepsChanged) {
    return { plan: current, plan_id: current.plan_id, status: current.status, noop: true };
  }

  const at = isoNow();
  tx(() => {
    sqlite().prepare(`
      UPDATE plans SET title = ?, goal_id = ?, owner_agent_id = ?, status = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?
    `).run(title, goalId, owner, status, at, current.plan_id, ctx.tenantId);

    for (const step of updates.values()) {
      const old = oldMap.get(step.key);
      if (!old) {
        insertStep(ctx.tenantId, current.plan_id, step, at);
        continue;
      }
      const becameDone = step.status === 'done' && old.status !== 'done';
      const result = step.result ?? old.result ?? (becameDone ? step.acceptance ?? old.acceptance : old.result);
      sqlite().prepare(`
        UPDATE plan_steps SET title = ?, depends_on = ?, acceptance = ?, status = ?,
          task_id = ?, result = ?, completed_at = ?, updated_at = ?
        WHERE tenant_id = ? AND plan_id = ? AND step_key = ?
      `).run(
        step.title, JSON.stringify(step.depends_on), step.acceptance, step.status,
        step.task_id, result,
        step.status === 'done' ? (old.completed_at ?? at) : null,
        at, ctx.tenantId, current.plan_id, step.key,
      );
    }
    const updated = getPlan(ctx, current.plan_id);
    recordChange(ctx, {
      action: 'plan.update', entityType: 'plan', entityId: current.plan_id,
      summary: `更新计划 ${current.title.slice(0, 120)}`,
      detail: { from_status: current.status, to_status: status, steps: input.steps?.map((s) => s.key) ?? [] },
      eventKind: 'plan.updated', eventPayload: planPayload(updated),
    });
    for (const step of updated.steps) {
      const old = oldMap.get(step.key);
      if (old && old.status !== 'done' && step.status === 'done') {
        eventRepo.emitPlatformEvent(ctx.tenantId, 'plan.step_completed', stepPayload(current.plan_id, step));
      }
    }
    if (status === 'completed' && current.status !== 'completed') {
      eventRepo.emitPlatformEvent(ctx.tenantId, 'plan.completed', planPayload(updated));
    }
  });
  const plan = getPlan(ctx, current.plan_id);
  return { plan, plan_id: plan.plan_id, status: plan.status, noop: false };
}

import * as eventRepo from '../data/platform-repository.js';

export interface CompleteStepResult {
  plan: PlanView;
  step: PlanStepView;
  plan_id: string;
  step_key: string;
  status: PlanStepStatus;
  task_id?: string | null;
  task?: TaskView | null;
  noop?: boolean;
  idempotent?: boolean;
}

export function completePlanStep(ctx: ServiceContext, input: CompleteStepInput): CompleteStepResult {
  const row = planRow(ctx.tenantId, input.plan_id);
  authorizePlan(ctx, row);
  const current = getPlan(ctx, input.plan_id);
  const old = current.steps.find((step) => step.key === input.step_key);
  if (!old) fail('E_PLAN_STEP_NOT_FOUND', `计划步骤不存在：${input.step_key}`);
  if (current.status === 'canceled') fail('E_INVALID_TRANSITION', '已取消计划不能完成步骤');

  if (old.status === 'done') {
    if (input.result !== undefined && input.result !== null && input.result !== old.result) {
      fail('E_IDEMPOTENT_CONFLICT', '步骤已完成且 result 与原结果不同');
    }
    if (input.task_id !== undefined && input.task_id !== null && input.task_id !== old.task_id) {
      fail('E_IDEMPOTENT_CONFLICT', '步骤已完成且关联 task_id 与原关联不同');
    }
    let priorTask: TaskView | null = null;
    if (old.task_id) {
      const taskRow = sqlite().prepare(`
        SELECT * FROM tasks WHERE id = ? AND tenant_id = ?
      `).get(old.task_id, ctx.tenantId) as SqlRow | undefined;
      if (taskRow) priorTask = toTaskView(ctx.tenantId, taskRow);
    }
    return {
      plan: current, step: old, plan_id: current.plan_id, step_key: old.key,
      status: 'done', task_id: old.task_id, task: priorTask, noop: true, idempotent: true,
    };
  }
  if (old.status === 'canceled' || old.status === 'blocked') {
    fail('E_INVALID_TRANSITION', `步骤状态 ${old.status} 不能直接完成`);
  }
  const byKey = new Map(current.steps.map((step) => [step.key, step]));
  assertDependenciesDone(old, byKey);

  let linkedTaskId = input.task_id === undefined ? old.task_id : input.task_id;
  if (input.task_id) validateLinkedTask(ctx, input.task_id);
  const result = input.result ?? old.result ?? old.acceptance;
  if (!result || !String(result).trim()) {
    fail('E_PLAN_STEP_INVALID', '完成步骤需要 result，或步骤已有 acceptance/result 作为证据');
  }
  const at = isoNow();
  let planStatus: PlanStatus = current.status;
  const remainingDone = current.steps.map((step) => step.key === old.key
    ? { ...step, status: 'done' as const }
    : step);
  const willAllDone = remainingDone.every((step) => step.status === 'done');
  if (willAllDone) planStatus = 'completed';
  else if (planStatus === 'draft') planStatus = 'active';

  let linkedTask: TaskView | null = null;
  tx(() => {
    // 自动建任务与步骤完成处于同一事务；任何后续失败都会一起回滚，避免孤立任务。
    if (input.create_task && !linkedTaskId) {
      const created = createTask(ctx, {
        title: input.task_title ?? old.title,
        description: `计划 ${current.title} / 步骤 ${old.key}`,
        assignee_agent_id: input.assignee_agent_id === undefined ? current.owner_agent_id : input.assignee_agent_id,
        goal_id: current.goal_id,
        acceptance: old.acceptance,
        idempotency_key: `plan-step:${current.plan_id}:${old.key}`,
      });
      linkedTaskId = created.task_id;
      linkedTask = created.task;
    } else if (linkedTaskId) {
      const taskRow = sqlite().prepare(`
        SELECT * FROM tasks WHERE id = ? AND tenant_id = ?
      `).get(linkedTaskId, ctx.tenantId) as SqlRow | undefined;
      if (taskRow) linkedTask = toTaskView(ctx.tenantId, taskRow);
    }
    const changed = sqlite().prepare(`
      UPDATE plan_steps SET status = 'done', result = ?, task_id = ?,
        completed_at = ?, updated_at = ?
      WHERE tenant_id = ? AND plan_id = ? AND step_key = ? AND status != 'done'
    `).run(result, linkedTaskId, at, at, ctx.tenantId, current.plan_id, old.key);
    if (changed.changes !== 1) fail('E_IDEMPOTENT_CONFLICT', '步骤状态已被其他调用改变');
    sqlite().prepare(`
      UPDATE plans SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?
    `).run(planStatus, at, current.plan_id, ctx.tenantId);
    const plan = getPlan(ctx, current.plan_id);
    const step = plan.steps.find((s) => s.key === old.key)!;
    recordChange(ctx, {
      action: 'plan.step.complete', entityType: 'plan_step', entityId: old.id,
      summary: `完成计划步骤 ${old.key}`,
      detail: { plan_id: current.plan_id, step_key: old.key, task_id: linkedTaskId, plan_status: planStatus },
      eventKind: 'plan.step_completed', eventPayload: stepPayload(current.plan_id, step),
    });
    eventRepo.emitPlatformEvent(ctx.tenantId, 'plan.updated', planPayload(plan));
    if (planStatus === 'completed' && current.status !== 'completed') {
      eventRepo.emitPlatformEvent(ctx.tenantId, 'plan.completed', planPayload(plan));
    }
  });
  const plan = getPlan(ctx, current.plan_id);
  const step = plan.steps.find((s) => s.key === old.key)!;
  return {
    plan, step, plan_id: plan.plan_id, step_key: step.key,
    status: 'done', task_id: step.task_id, task: linkedTask, noop: false, idempotent: false,
  };
}

export interface ListPlansInput {
  plan_id?: string;
  goal_id?: string;
  status?: string | string[];
  owner_agent_id?: string | null;
  limit?: number;
  offset?: number;
}

export function listPlans(ctx: ServiceContext, input: ListPlansInput): {
  plans: PlanView[]; total: number; limit: number; offset: number;
} {
  const where = ['tenant_id = ?', 'archived_at IS NULL'];
  const params: unknown[] = [ctx.tenantId];
  if (input.plan_id) {
    planRow(ctx.tenantId, input.plan_id);
    where.push('id = ?'); params.push(input.plan_id);
  }
  if (input.goal_id) { where.push('goal_id = ?'); params.push(input.goal_id); }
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
  const clause = where.join(' AND ');
  const total = Number((sqlite().prepare(`SELECT COUNT(*) AS n FROM plans WHERE ${clause}`).get(...params) as { n: number }).n);
  const limit = normalizeLimit(input.limit);
  const offset = normalizeOffset(input.offset);
  const rows = sqlite().prepare(`
    SELECT id FROM plans WHERE ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as Array<{ id: string }>;
  return { plans: rows.map((row) => getPlan(ctx, row.id)), total, limit, offset };
}

export { requireAgent, allDone };
