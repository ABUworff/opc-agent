/** heartbeat_register/cancel/list 的统一工具契约与身份绑定。 */
import type { ToolContext, ToolDefinition } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import {
  cancelHeartbeat, listHeartbeats, registerHeartbeat,
  type HeartbeatActor, type HeartbeatRecord,
} from '../../runtime/heartbeat-service.js';

const D7 = 'http://json-schema.org/draft-07/schema#';
type Schema = Record<string, unknown>;

function object(properties: Record<string, Schema>, required: string[] = []): Schema {
  return {
    $schema: D7, type: 'object', properties, required, additionalProperties: false,
  };
}
const str = (description?: string): Schema => ({ type: 'string', ...(description ? { description } : {}) });
const nullableNumber = (minimum: number): Schema => ({ type: ['number', 'null'], minimum });
const windows = (description: string): Schema => ({
  type: 'array', description, maxItems: 24,
  items: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$' },
});

const heartbeatProperties: Record<string, Schema> = {
  id: str(), heartbeat_id: str(),
  tenant_id: str(), agent_id: str(),
  interval_min: { type: 'integer', minimum: 5, maximum: 1440 },
  active_hours: windows('本地时区（服务器所在机器本地时间）的活跃时段；空数组表示全天，支持跨午夜'),
  quiet_hours: windows('本地时区（服务器所在机器本地时间）的免打扰时段，优先于 active_hours，支持跨午夜'),
  time_zone: { type: 'string', enum: ['local'], description: '时段语义固定为本地时区，不随 UTC 解释' },
  action: str('触发时交给 Agent 的提示词/任务模板'),
  max_runs: { type: ['integer', 'null'], minimum: 1 },
  runs: { type: 'integer', minimum: 0 },
  next_run_at: str(),
  enabled: { type: 'boolean' },
  budget: nullableNumber(0),
  last_run_at: { type: ['string', 'null'] },
  last_error: { type: ['string', 'null'] },
  created_by: { type: ['string', 'null'] },
  created_at: str(), updated_at: str(),
};
/** 心跳实体恒有字段；running/claim/disabled_reason 是条件字段，不能放进 required。 */
const heartbeatRequired = Object.keys(heartbeatProperties);
const heartbeatOptionalProperties: Record<string, Schema> = {
  running: { type: 'boolean' },
  claim: {
    type: 'object',
    description: '当前持久化 claim：崩溃后仍可从库/接口看到持有者与过期时间',
    properties: {
      holder: str('认领持有者（进程 pid@主机#启动时刻 或显式注入的标识）'),
      token: str('本次认领令牌'),
      expires_at: str('claim 过期时间（ISO8601）；过期后由下一个 tick 回收并写审计'),
      cycle_at: str('该 claim 消费的周期（认领时的 next_run_at）'),
      phase: { type: 'string', enum: ['started', 'triggered'], description: 'started=已认领未触发；triggered=触发已开始（回收不再重跑）' },
      legacy: { type: 'boolean', description: '旧库把 claim 编码在 last_error 中时的兼容标记' },
    },
    required: ['holder', 'token', 'expires_at', 'cycle_at', 'phase'],
    additionalProperties: false,
  },
  disabled_reason: { type: ['string', 'null'] },
};
const heartbeatEntity = {
  type: 'object', properties: { ...heartbeatProperties, ...heartbeatOptionalProperties },
  required: heartbeatRequired, additionalProperties: false,
};
const mutationOutput = object({
  changed: { type: 'boolean' },
  heartbeat: heartbeatEntity,
  ...heartbeatProperties,
}, ['changed', 'heartbeat', ...heartbeatRequired]);
const listOutput = object({
  heartbeats: { type: 'array', items: heartbeatEntity },
  items: { type: 'array', items: heartbeatEntity },
  total: { type: 'integer', minimum: 0 },
  count: { type: 'integer', minimum: 0 },
  limit: { type: 'integer', minimum: 1 },
  offset: { type: 'integer', minimum: 0 },
}, ['heartbeats', 'items', 'total', 'count', 'limit', 'offset']);

const ERRORS = [
  { code: 'E_HEARTBEAT_NOT_FOUND', meaning: '心跳不存在、跨租户、跨 Agent 或 session 不匹配' },
  { code: 'E_HEARTBEAT_INTERVAL_INVALID', meaning: 'interval_min 必须是 5..1440 的整数' },
  { code: 'E_HEARTBEAT_HOURS_INVALID', meaning: 'active_hours/quiet_hours 不是 HH:MM-HH:MM（本地时区）格式或起止时间无效' },
  { code: 'E_HEARTBEAT_ACTION_INVALID', meaning: 'action 为空或超过 4000 字' },
  { code: 'E_HEARTBEAT_MAX_RUNS_INVALID', meaning: 'max_runs 必须为正整数或 null' },
  { code: 'E_HEARTBEAT_BUDGET_INVALID', meaning: 'budget 必须为非负数字或 null' },
  { code: 'E_LIMIT', meaning: '每个 Agent 的启用心跳超过 5 个' },
  { code: 'E_BUDGET_EXHAUSTED', meaning: '该心跳自身触发的运行用量（budget_usage.run_id → agent_runs.input.heartbeat_id）已达到心跳预算' },
  { code: 'E_HEARTBEAT_MAX_RUNS', meaning: '已达到 max_runs，心跳自动停用' },
  { code: 'E_AGENT_NOT_FOUND', meaning: 'Agent 不存在或跨租户' },
  { code: 'E_AGENT_DISABLED', meaning: 'Agent 已停用，不能注册或触发心跳' },
];

function identity(ctx: ToolContext): { agentId: string; actor: HeartbeatActor } {
  if (ctx.actor?.type === 'agent') {
    const id = ctx.actor.agent_id ?? ctx.actor.id;
    if (!ctx.agentId || ctx.agentId !== id || ctx.actor.id !== id) {
      throw new Error('E_AGENT_IDENTITY_MISMATCH: actor 与 agentId 不一致');
    }
    return { agentId: id, actor: ctx.actor };
  }
  if (ctx.agentId && (!ctx.actor || ctx.actor.type === 'system')) {
    return { agentId: ctx.agentId, actor: ctx.actor ?? { type: 'agent', id: ctx.agentId, agent_id: ctx.agentId } };
  }
  throw new Error('E_AGENT_IDENTITY_REQUIRED: 心跳工具必须由已认证 Agent 调用；管理操作走服务/API');
}

function managerIdentity(ctx: ToolContext): HeartbeatActor | null {
  if (ctx.actor && ['owner', 'admin', 'system'].includes(ctx.actor.type)) return ctx.actor;
  if (!ctx.actor && ctx.trustedInternal) return { type: 'system', id: 'heartbeat-internal' };
  return null;
}

function output(record: HeartbeatRecord, changed: boolean): Record<string, unknown> {
  return { ...record, changed, heartbeat: record };
}

export const heartbeatRegister: ToolDefinition<{
  agent_id?: string; interval_min: number; action: string;
  active_hours?: string[]; quiet_hours?: string[]; max_runs?: number | null; budget?: number | null;
}, Record<string, unknown>> = {
  name: 'heartbeat_register',
  shard: 'runtime',
  tier: 'specific',
  family: 'runtime',
  description: '为当前已认证 Agent 注册持久化心跳；仅调度 Agent 运行，不直接执行工具。active_hours/quiet_hours 按服务器本地时区解释，budget 只累计该心跳自身触发的运行用量',
  inputSchema: object({
    agent_id: str('兼容字段；若提供必须等于当前 Agent，不能为他人注册'),
    interval_min: { type: 'integer', minimum: 5, maximum: HARD_LIMITS.maxHeartbeatIntervalMin },
    action: str('触发时发送给 Agent 的提示词或任务模板，最长 4000 字'),
    active_hours: windows('本地时区活跃时段（HH:MM-HH:MM）；空数组表示全天，支持跨午夜'),
    quiet_hours: windows('本地时区免打扰时段；支持跨午夜且优先于活跃时段'),
    max_runs: { type: ['integer', 'null'], minimum: 1 },
    budget: {
      ...nullableNumber(0),
      description: '该心跳自身触发的运行累计用量上限（不计 Agent 历史/其他任务用量）；null 表示不限',
    },
  }, ['interval_min', 'action']),
  outputSchema: mutationOutput,
  errors: ERRORS,
  retryable: false,
  risk: 'low',
  sideEffects: 'write',
  idempotent: false,
  approval: 'none',
  rateLimit: { per_minute: 12, concurrency: 1 },
  timeoutMs: 5_000,
  exposures: ['agent', 'http', 'internal'],
  permissions: ['runtime.heartbeat'],
  limits: { max_per_agent: 5, max_action_chars: 4000 },
  run: async (input, ctx) => {
    const current = identity(ctx);
    if (input.agent_id && input.agent_id !== current.agentId) {
      throw new Error('E_AGENT_IDENTITY_MISMATCH: 不能为其他 Agent 注册心跳');
    }
    const mutation = registerHeartbeat({
      tenantId: ctx.tenantId,
      agentId: current.agentId,
      intervalMin: input.interval_min,
      action: input.action,
      activeHours: input.active_hours ?? [],
      quietHours: input.quiet_hours ?? [],
      maxRuns: input.max_runs ?? null,
      budget: input.budget ?? null,
      actor: current.actor,
    });
    // 服务层返回的是「心跳 + mutation 包络」；工具输出只能回填纯心跳实体，否则会多出 heartbeat/changed 两个字段而违反输出契约。
    return output(mutation.heartbeat, mutation.changed);
  },
};

export const heartbeatCancelTool: ToolDefinition<{ heartbeat_id: string }, Record<string, unknown>> = {
  name: 'heartbeat_cancel',
  shard: 'runtime',
  tier: 'specific',
  family: 'runtime',
  description: '停用当前 Agent 的心跳；owner/admin 可通过管理服务停用任意心跳',
  inputSchema: object({ heartbeat_id: str() }, ['heartbeat_id']),
  outputSchema: mutationOutput,
  errors: ERRORS,
  retryable: false,
  risk: 'low',
  sideEffects: 'write',
  idempotent: true,
  approval: 'none',
  rateLimit: { per_minute: 30, concurrency: 1 },
  timeoutMs: 5_000,
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    const manager = managerIdentity(ctx);
    const actor = manager ?? identity(ctx).actor;
    const mutation = cancelHeartbeat(ctx.tenantId, input.heartbeat_id, actor);
    if (!manager && mutation.agent_id !== identity(ctx).agentId) {
      throw new Error('E_HEARTBEAT_NOT_FOUND: 心跳不属于当前 Agent');
    }
    return output(mutation.heartbeat, mutation.changed);
  },
};

export const heartbeatListTool: ToolDefinition<{
  agent_id?: string; enabled?: boolean | null; limit?: number; offset?: number;
}, Record<string, unknown>> = {
  name: 'heartbeat_list',
  shard: 'runtime',
  tier: 'specific',
  family: 'runtime',
  description: '列出心跳；普通 Agent 仅能查看自己的心跳，owner/admin 可查看租户全部',
  inputSchema: object({
    agent_id: str('兼容过滤字段；普通 Agent 只能是自己'),
    enabled: { type: ['boolean', 'null'] },
    limit: { type: 'integer', minimum: 1, maximum: 500 },
    offset: { type: 'integer', minimum: 0 },
  }),
  outputSchema: listOutput,
  errors: ERRORS,
  retryable: true,
  risk: 'low',
  sideEffects: 'read',
  idempotent: true,
  approval: 'none',
  rateLimit: { per_minute: 120, concurrency: 2 },
  timeoutMs: 5_000,
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    const manager = managerIdentity(ctx);
    const current = manager ? (input.agent_id ?? null) : identity(ctx).agentId;
    if (!manager && input.agent_id && input.agent_id !== current) {
      throw new Error('E_HEARTBEAT_NOT_FOUND: 不能查询其他 Agent 的心跳');
    }
    return listHeartbeats(ctx.tenantId, {
      agentId: current,
      enabled: input.enabled,
      limit: input.limit ?? 100,
      offset: input.offset ?? 0,
    });
  },
};

export const tools = [heartbeatRegister, heartbeatCancelTool, heartbeatListTool];
