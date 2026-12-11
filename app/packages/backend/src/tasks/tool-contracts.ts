/** 任务分片工具的共用 draft-07 契约、元数据与上下文适配。 */
import type { ToolContext, ToolDefinition } from '@opc-agent/shared';
import type { ServiceContext } from './common.js';

export const D7 = 'http://json-schema.org/draft-07/schema#';

type JsonSchema = Record<string, unknown>;

export function object(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return {
    $schema: D7,
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  };
}

/** 嵌套对象不带 $schema，但同样显式 type=object/additionalProperties=false。 */
function nested(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const str = (description?: string): JsonSchema => ({ type: 'string', ...(description ? { description } : {}) });
export const nullableStr = (description?: string): JsonSchema => ({ type: ['string', 'null'], ...(description ? { description } : {}) });
export const bool = (description?: string): JsonSchema => ({ type: 'boolean', ...(description ? { description } : {}) });
export const integer = (minimum = 0, maximum?: number): JsonSchema => ({
  type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }),
});
export const stringArray = (): JsonSchema => ({ type: 'array', items: str(), uniqueItems: true });
export const statusEnum = (values: readonly string[]): JsonSchema => ({ type: 'string', enum: [...values] });

export const TASK_STATUS_VALUES = ['todo', 'doing', 'blocked', 'done', 'canceled'] as const;
export const PRIORITY_VALUES = ['low', 'normal', 'high', 'urgent'] as const;
export const GOAL_STATUS_VALUES = ['active', 'paused', 'done', 'canceled'] as const;
export const PLAN_STATUS_VALUES = ['draft', 'active', 'completed', 'canceled'] as const;
export const STEP_STATUS_VALUES = ['pending', 'doing', 'blocked', 'done', 'canceled'] as const;
export const PLAN_STEP_STATUS_VALUES = STEP_STATUS_VALUES;

const taskProperties: Record<string, JsonSchema> = {
  id: str(), task_id: str(), title: str(), description: nullableStr(),
  status: statusEnum(TASK_STATUS_VALUES), priority: statusEnum(PRIORITY_VALUES),
  creator_agent_id: nullableStr(), assignee_agent_id: nullableStr(), goal_id: nullableStr(),
  parent_task_id: nullableStr(), due_at: nullableStr(), acceptance: nullableStr(), result: nullableStr(),
  depends_on: stringArray(), version: integer(1), created_at: str(), updated_at: str(),
  completed_at: nullableStr(), canceled_at: nullableStr(),
};
const taskRequired = Object.keys(taskProperties);
export const taskEntity = nested(taskProperties, taskRequired);

const goalProperties: Record<string, JsonSchema> = {
  id: str(), goal_id: str(), title: str(), description: nullableStr(), parent_id: nullableStr(),
  owner_agent_id: nullableStr(), status: statusEnum(GOAL_STATUS_VALUES), acceptance: nullableStr(),
  progress: { type: 'number', minimum: 0, maximum: 100 }, created_by: nullableStr(),
  created_at: str(), updated_at: str(),
};
export const goalEntity = nested(goalProperties, Object.keys(goalProperties));

const stepProperties: Record<string, JsonSchema> = {
  id: str(), key: str(), step_key: str(), title: str(), depends_on: stringArray(),
  acceptance: nullableStr(), status: statusEnum(STEP_STATUS_VALUES), task_id: nullableStr(),
  result: nullableStr(), completed_at: nullableStr(), updated_at: str(),
};
export const stepEntity = nested(stepProperties, Object.keys(stepProperties));

const planProperties: Record<string, JsonSchema> = {
  id: str(), plan_id: str(), goal_id: nullableStr(), title: str(), owner_agent_id: nullableStr(),
  status: statusEnum(PLAN_STATUS_VALUES), created_by: nullableStr(), created_at: str(), updated_at: str(),
  steps: { type: 'array', items: stepEntity },
};
export const planEntity = nested(planProperties, Object.keys(planProperties));

export const taskMutationOutput = object({
  id: str(), task_id: str(), status: statusEnum(TASK_STATUS_VALUES), task: taskEntity,
  noop: bool(), idempotent: bool(),
}, ['id', 'task_id', 'status', 'task', 'noop', 'idempotent']);

export const taskListOutput = object({
  tasks: { type: 'array', items: taskEntity }, total: integer(), limit: integer(1), offset: integer(),
}, ['tasks', 'total', 'limit', 'offset']);

export const goalMutationOutput = object({
  id: str(), goal_id: str(), status: statusEnum(GOAL_STATUS_VALUES), goal: goalEntity, noop: bool(),
}, ['id', 'goal_id', 'status', 'goal', 'noop']);

export const goalListOutput = object({
  goals: { type: 'array', items: goalEntity }, total: integer(), limit: integer(1), offset: integer(),
}, ['goals', 'total', 'limit', 'offset']);

export const planMutationOutput = object({
  id: str(), plan_id: str(), status: statusEnum(PLAN_STATUS_VALUES), plan: planEntity, noop: bool(),
}, ['id', 'plan_id', 'status', 'plan', 'noop']);

export const planGetOutput = object({ plan: planEntity }, ['plan']);
export const planListOutput = object({
  plans: { type: 'array', items: planEntity }, total: integer(), limit: integer(1), offset: integer(),
}, ['plans', 'total', 'limit', 'offset']);

export const planStepCompleteOutput = object({
  plan_id: str(), step_key: str(), status: statusEnum(STEP_STATUS_VALUES),
  task_id: nullableStr(),
  plan: planEntity, step: stepEntity, task: { anyOf: [taskEntity, { type: 'null' }] },
  noop: bool(), idempotent: bool(),
}, ['plan_id', 'step_key', 'status', 'task_id', 'plan', 'step', 'task', 'noop', 'idempotent']);

export const COMMON_ERRORS = [
  { code: 'E_TASK_NOT_FOUND', meaning: '任务不存在或跨租户不可见' },
  { code: 'E_GOAL_NOT_FOUND', meaning: '目标不存在或跨租户不可见' },
  { code: 'E_PLAN_NOT_FOUND', meaning: '计划不存在或跨租户不可见' },
  { code: 'E_AGENT_NOT_FOUND', meaning: '负责人 Agent 不存在或跨租户不可见' },
  { code: 'E_PERMISSION_DENIED', meaning: '无权管理该实体、跨 Agent 派活或缺少 tasks.manage/tasks.assign' },
  { code: 'E_ACTOR_MISMATCH', meaning: 'creator_agent_id 与已鉴权身份不一致' },
  { code: 'E_INVALID_TRANSITION', meaning: '非法状态转换或修改终态实体' },
  { code: 'E_DEPENDENCY_UNFINISHED', meaning: '任务前置依赖尚未全部 done' },
  { code: 'E_DEPENDENCY_CYCLE', meaning: '任务依赖形成环' },
  { code: 'E_DEPENDENCY_INVALID', meaning: '任务依赖为空、自依赖或不存在' },
  { code: 'E_TASK_ACCEPTANCE_REQUIRED', meaning: '任务缺少验收标准' },
  { code: 'E_IDEMPOTENT_CONFLICT', meaning: '幂等键或重复完成结果与原记录不同' },
  { code: 'E_DUE_AT_INVALID', meaning: '截止时间或时间过滤不是合法 ISO8601' },
  { code: 'E_GOAL_PROGRESS_INVALID', meaning: '目标进度不在 0..100' },
  { code: 'E_PLAN_STEP_KEY_DUPLICATE', meaning: '计划步骤 key 重复' },
  { code: 'E_PLAN_STEP_NOT_FOUND', meaning: '计划步骤不存在' },
  { code: 'E_PLAN_STEP_INVALID', meaning: '步骤内容、状态或完成证据不合法' },
  { code: 'E_PLAN_DEPENDENCY_INVALID', meaning: '步骤依赖的 key 不存在' },
  { code: 'E_PLAN_DAG_CYCLE', meaning: '计划步骤依赖形成环' },
  { code: 'E_PLAN_DEPENDENCY_UNFINISHED', meaning: '计划步骤前置依赖未全部 done' },
  { code: 'E_PLAN_STEPS_INCOMPLETE', meaning: '仍有步骤未完成，不能 completed' },
  { code: 'E_INVALID_INPUT', meaning: '标题、状态或分页参数不合法' },
];

interface ToolSpec<I, O> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  risk?: 'low' | 'medium';
  idempotent?: boolean;
  read?: boolean;
  run: (input: I, ctx: ServiceContext) => O | Promise<O>;
}

export function defineTaskTool<I, O>(spec: ToolSpec<I, O>): ToolDefinition<I, O> {
  const read = spec.read === true;
  return {
    name: spec.name,
    // shared 的 Shard 联合尚未包含 tasks；运行时沿用注册表已声明的 tasks 分片。
    shard: 'tasks' as ToolDefinition['shard'],
    tier: 'specific',
    family: spec.name.startsWith('goal_') || spec.name.startsWith('create_goal')
      ? 'goals' : spec.name.startsWith('plan_') || spec.name.startsWith('create_plan') ? 'plans' : 'tasks',
    description: spec.description,
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    errors: COMMON_ERRORS,
    retryable: read,
    risk: spec.risk ?? (read ? 'low' : 'medium'),
    sideEffects: read ? 'read' : 'write',
    idempotent: spec.idempotent ?? read,
    approval: 'none',
    rateLimit: { per_minute: 60, concurrency: 1 },
    timeoutMs: 10_000,
    exposures: ['agent', 'internal', 'http'],
    permissions: [read ? 'tasks.read' : 'tasks.write'],
    limits: { maxPageSize: 200, progressMin: 0, progressMax: 100, timeoutMs: 10_000 },
    run: async (input, ctx: ToolContext) => spec.run(input, {
      tenantId: ctx.tenantId,
      actor: ctx.actor,
      agentId: ctx.agentId,
      trustedInternal: ctx.trustedInternal,
    }),
  };
}

export function taskMutationOutputValue<T extends {
  task_id: string; status: string; task: unknown; noop?: boolean; idempotent?: boolean;
}>(result: T) {
  return {
    id: result.task_id,
    task_id: result.task_id,
    status: result.status,
    task: result.task,
    noop: result.noop === true,
    idempotent: result.idempotent === true,
  };
}

export function goalMutationOutputValue<T extends {
  goal_id: string; status: string; goal: unknown; noop?: boolean;
}>(result: T) {
  return {
    id: result.goal_id, goal_id: result.goal_id, status: result.status,
    goal: result.goal, noop: result.noop === true,
  };
}

export function planMutationOutputValue<T extends {
  plan_id: string; status: string; plan: unknown; noop?: boolean;
}>(result: T) {
  return {
    id: result.plan_id, plan_id: result.plan_id, status: result.status,
    plan: result.plan, noop: result.noop === true,
  };
}
