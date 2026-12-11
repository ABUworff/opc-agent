/**
 * 持久化等待工具（AC-8）。首次调用只创建 waiting 记录并立即返回；
 * 后续凭 resume_token 查询终态。所有身份/session 绑定取自 ctx，不信任入参。
 */
import type { ToolContext, ToolDefinition } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import {
  cancelWait, createWait, getWait, getWaitByResumeToken, resolveWait,
  type WaitKind, type WaitRecord, type WaitTerminalStatus,
} from '../../runtime/wait-service.js';

const D7 = 'http://json-schema.org/draft-07/schema#';
type Schema = Record<string, unknown>;

function object(properties: Record<string, Schema>, required: string[] = []): Schema {
  return {
    $schema: D7, type: 'object', properties, required, additionalProperties: false,
  };
}

const str = (description?: string): Schema => ({ type: 'string', ...(description ? { description } : {}) });
const integer = (minimum: number, maximum?: number): Schema => ({
  type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }),
});
const jsonObject = (description: string): Schema => ({
  type: 'object', description, additionalProperties: true,
});

const commonProperties = {
  timeout_ms: integer(1, HARD_LIMITS.maxWaitMs),
  resume_token: str('首次创建返回的凭证；传入后只查询本 session 的等待，不重复创建'),
  idempotency_key: str('可选的幂等键；同 session 同键重复创建返回原等待'),
};

const waitOutput = object({
  status: { type: 'string', enum: ['waiting', 'event', 'completed', 'timeout', 'canceled'] },
  wait_id: str(),
  id: str('兼容 wait_id 的别名，仅部分管理结果返回'),
  resume_token: str(),
  timeout_at: str(),
  result: { description: '事件 payload、任务/Agent 结果或超时/取消说明' },
}, ['status', 'wait_id', 'resume_token']);

const WAIT_ERRORS = [
  { code: 'E_WAIT_NOT_FOUND', meaning: '等待不存在、跨租户、跨 session 或不属于当前 Agent' },
  { code: 'E_WAIT_CONFLICT', meaning: '幂等键或 resume_token 冲突，或等待已处于不同终态' },
  { code: 'E_TIMEOUT', meaning: '等待已超时；工具以 status=timeout 返回，重复查询保持幂等' },
  { code: 'E_LIMIT', meaning: 'timeout_ms 超过 24 小时或等待 payload 超过上限' },
  { code: 'E_WAIT_TIMEOUT_INVALID', meaning: 'timeout_ms/duration_ms 必须为正数且在允许范围内' },
  { code: 'E_WAIT_CONDITION_INVALID', meaning: 'filter/condition 必须是 JSON 对象' },
  { code: 'E_SESSION_MISMATCH', meaning: 'Agent、run 与 session 绑定不一致' },
  { code: 'E_AGENT_IDENTITY_REQUIRED', meaning: 'Agent 调用缺少已认证身份' },
];

interface WaitInputBase {
  timeout_ms?: number;
  resume_token?: string;
  idempotency_key?: string;
}

interface EventWaitInput extends WaitInputBase {
  event_kind: string;
  filter?: Record<string, unknown>;
}
interface TaskWaitInput extends WaitInputBase { task_id: string }
interface AgentWaitInput extends WaitInputBase { agent_id: string; run_id?: string }
interface SleepInput extends WaitInputBase { duration_ms: number }

function contextIdentity(ctx: ToolContext): { agentId: string | null; actor: NonNullable<ToolContext['actor']> | null } {
  if (ctx.actor?.type === 'agent') {
    const actorId = ctx.actor.agent_id ?? ctx.actor.id;
    if (!ctx.agentId || ctx.agentId !== actorId || ctx.actor.id !== actorId) {
      throw new Error('E_AGENT_IDENTITY_MISMATCH: actor、agentId 与已认证 Agent 不一致');
    }
    return { agentId: actorId, actor: ctx.actor };
  }
  if (ctx.agentId) {
    if (ctx.actor && ctx.actor.type !== 'system') {
      throw new Error('E_AGENT_IDENTITY_MISMATCH: 非 Agent actor 不能冒充 agentId');
    }
    return { agentId: ctx.agentId, actor: ctx.actor ?? null };
  }
  if (ctx.actor?.type === 'owner' || ctx.actor?.type === 'admin' || ctx.actor?.type === 'system') {
    return { agentId: null, actor: ctx.actor };
  }
  if (ctx.trustedInternal) return { agentId: null, actor: ctx.actor ?? null };
  throw new Error('E_AGENT_IDENTITY_REQUIRED: 等待必须绑定 Agent 或可信管理身份');
}

function timeoutFor(input: WaitInputBase, fallback: number, maximum = HARD_LIMITS.maxWaitMs): number {
  const value = input.timeout_ms ?? fallback;
  if (!Number.isInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`E_WAIT_TIMEOUT_INVALID: timeout_ms 必须是 1..${maximum} 的整数`);
  }
  return value;
}

async function pollOrCreate(
  input: WaitInputBase,
  ctx: ToolContext,
  create: () => ReturnType<typeof createWait>,
): Promise<Record<string, unknown>> {
  const identity = contextIdentity(ctx);
  if (input.resume_token) {
    let wait = getWaitByResumeToken(ctx.tenantId, input.resume_token, ctx.sessionId, identity.agentId);
    if (wait.status === 'waiting' && Date.parse(wait.timeout_at) <= Date.now()) {
      const resolved = await resolveWait(ctx.tenantId, wait.id, 'timeout', {
        reason: 'timeout', timeout_at: wait.timeout_at,
      }, input.resume_token);
      wait = resolved.wait;
    }
    return pollOutput(wait);
  }
  const created = create();
  return {
    status: 'waiting',
    wait_id: created.wait_id,
    resume_token: created.resume_token,
    timeout_at: created.timeout_at,
  };
}

function pollOutput(wait: WaitRecord): Record<string, unknown> {
  if (wait.status === 'waiting') {
    return {
      status: 'waiting',
      wait_id: wait.id,
      resume_token: wait.resume_token,
      timeout_at: wait.timeout_at,
    };
  }
  const status = wait.status as WaitTerminalStatus;
  return {
    status,
    wait_id: wait.id,
    resume_token: wait.resume_token,
    result: wait.result,
  };
}

function defineWaitTool<I extends WaitInputBase>(spec: {
  name: string;
  description: string;
  inputSchema: Schema;
  run: (input: I, ctx: ToolContext) => Promise<Record<string, unknown>>;
}): ToolDefinition<I, Record<string, unknown>> {
  return {
    name: spec.name,
    shard: 'runtime' as ToolDefinition['shard'],
    tier: 'specific',
    family: 'runtime',
    description: spec.description,
    inputSchema: spec.inputSchema,
    outputSchema: waitOutput,
    errors: WAIT_ERRORS,
    retryable: false,
    risk: 'low',
    sideEffects: 'write',
    idempotent: true,
    approval: 'none',
    rateLimit: { per_minute: 120, concurrency: 4 },
    timeoutMs: 5_000,
    exposures: ['agent', 'http', 'internal'],
    permissions: ['runtime.wait'],
    limits: { max_timeout_ms: HARD_LIMITS.maxWaitMs, max_sleep_ms: 60_000 },
    examples: [{
      input: { timeout_ms: 60_000, filter: { task_id: 'task_123' } },
      output: { status: 'waiting', wait_id: 'wait_example', resume_token: 'wrt_example', timeout_at: '2026-12-09T00:00:00.000Z' },
      description: '首次调用立即返回；使用同一 resume_token 再查终态。',
    }],
    run: spec.run,
  };
}

function createFor(
  input: WaitInputBase,
  ctx: ToolContext,
  kind: WaitKind,
  condition: Record<string, unknown>,
  timeoutMs: number,
  resumeState?: Record<string, unknown>,
) {
  const identity = contextIdentity(ctx);
  return createWait({
    tenantId: ctx.tenantId,
    agentId: identity.agentId,
    sessionId: ctx.sessionId,
    runId: ctx.runId ?? null,
    kind,
    condition,
    timeoutMs,
    idempotencyKey: input.idempotency_key ?? null,
    resumeState: resumeState ?? { tool_run_id: ctx.runId ?? null },
    actor: identity.actor,
  });
}

export const waitForEvent = defineWaitTool<EventWaitInput>({
  name: 'wait_for_event',
  description: '按 event_kind 与精确 filter 创建持久化事件等待，不阻塞；resume_token 用于幂等查询和恢复',
  inputSchema: object({
    event_kind: str('事件类别，例如 task.completed、agent.message'),
    filter: jsonObject('每个字段都必须与事件 payload/filter 精确相等'),
    ...commonProperties,
  }, ['event_kind']),
  run: async (input, ctx) => pollOrCreate(input, ctx, () => createFor(
    input, ctx, 'event',
    { event_kind: input.event_kind, filter: input.filter ?? {} },
    timeoutFor(input, 30 * 60_000),
  )),
});

export const waitForTask = defineWaitTool<TaskWaitInput>({
  name: 'wait_for_task',
  description: '等待指定任务完成/取消；返回 waiting 后立即释放当前工具调用，不轮询阻塞',
  inputSchema: object({
    task_id: str('要等待的任务 id'),
    filter: jsonObject('可选附加精确匹配字段（兼容事件过滤）'),
    ...commonProperties,
  }, ['task_id']),
  run: async (input, ctx) => pollOrCreate(input, ctx, () => createFor(
    input, ctx, 'task', { task_id: input.task_id },
    timeoutFor(input, 60 * 60_000), { task_id: input.task_id },
  )),
});

export const waitForAgent = defineWaitTool<AgentWaitInput>({
  name: 'wait_for_agent',
  description: '等待指定 Agent 的回复或运行完成；可选用 run_id 限定目标运行',
  inputSchema: object({
    agent_id: str('目标 Agent id；普通 Agent 只能等待与自己相关的事件，事件匹配仍按 condition 精确过滤'),
    run_id: str('可选目标 Agent run id（不是当前调用者的 runId）'),
    filter: jsonObject('可选附加精确匹配字段'),
    ...commonProperties,
  }, ['agent_id']),
  run: async (input, ctx) => pollOrCreate(input, ctx, () => createFor(
    input, ctx, 'agent',
    { agent_id: input.agent_id, ...(input.run_id ? { run_id: input.run_id } : {}) },
    timeoutFor(input, 60 * 60_000), { target_agent_id: input.agent_id, target_run_id: input.run_id ?? null },
  )),
});

export const sleep = defineWaitTool<SleepInput>({
  name: 'sleep',
  description: '创建最多 60 秒的可恢复定时等待；不占用线程睡眠，超时后凭 resume_token 查询',
  inputSchema: object({
    duration_ms: { ...integer(1, 60_000), description: '睡眠/等待时长，最大 60000ms；到期由持久化扫描恢复' },
    ...commonProperties,
  }, ['duration_ms']),
  run: async (input, ctx) => {
    if (!Number.isInteger(input.duration_ms) || input.duration_ms < 1 || input.duration_ms > 60_000) {
      throw new Error('E_WAIT_TIMEOUT_INVALID: duration_ms 必须是 1..60000 的整数');
    }
    return pollOrCreate(input, ctx, () => createFor(
      input, ctx, 'sleep', { duration_ms: input.duration_ms }, input.duration_ms,
    ));
  },
});

export const waitCancel: ToolDefinition<{ wait_id: string }, Record<string, unknown>> = {
  name: 'wait_cancel',
  shard: 'runtime' as ToolDefinition['shard'],
  tier: 'specific',
  family: 'runtime',
  description: '取消一个等待；Agent 只能取消自己的等待，owner/admin 可取消任意等待',
  inputSchema: object({ wait_id: str() }, ['wait_id']),
  outputSchema: object({
    changed: { type: 'boolean' },
    wait_id: str(),
    status: str(),
  }, ['changed', 'wait_id', 'status']),
  errors: WAIT_ERRORS,
  retryable: false,
  risk: 'low',
  sideEffects: 'write',
  idempotent: true,
  approval: 'none',
  rateLimit: { per_minute: 60, concurrency: 1 },
  timeoutMs: 5_000,
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    // 取消接口复用按 session/token 校验的读取路径，避免通过 wait_id 探测他人记录。
    const identity = contextIdentity(ctx);
    const manager = identity.actor?.type === 'owner' || identity.actor?.type === 'admin'
      || identity.actor?.type === 'system' || (!identity.agentId && ctx.trustedInternal);
    let waitId = input.wait_id;
    if (!manager) {
      const token = getWait(ctx.tenantId, input.wait_id).resume_token;
      waitId = getWaitByResumeToken(ctx.tenantId, token, ctx.sessionId, identity.agentId).id;
    } else {
      waitId = getWait(ctx.tenantId, input.wait_id).id;
    }
    const result = await cancelWait(ctx.tenantId, waitId, identity.actor);
    return { changed: result.changed, wait_id: result.wait.id, status: result.wait.status };
  },
};

export const tools = [waitForEvent, waitForTask, waitForAgent, sleep, waitCancel];
