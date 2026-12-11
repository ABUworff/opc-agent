/** Swarm 分片工具的共用 draft-07 契约、治理元数据与实体视图。 */
import type { ToolDefinition } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import {
  MEMBER_STATUSES, SWARM_STATUSES, contextFromTool,
  type MemberView, type SwarmContext, type SwarmCounts, type SwarmView,
} from './service.js';

export const D7 = 'http://json-schema.org/draft-07/schema#';

type Schema = Record<string, unknown>;

export function object(properties: Record<string, Schema>, required: string[] = []): Schema {
  return { $schema: D7, type: 'object', properties, required, additionalProperties: false };
}

/** 嵌套对象不带 $schema，但同样显式 type=object 且 additionalProperties=false。 */
export function nested(properties: Record<string, Schema>, required: string[] = []): Schema {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const str = (description?: string): Schema => ({ type: 'string', ...(description ? { description } : {}) });
export const nullableStr = (description?: string): Schema => ({
  type: ['string', 'null'], ...(description ? { description } : {}),
});
export const bool = (description?: string): Schema => ({ type: 'boolean', ...(description ? { description } : {}) });
export const integer = (minimum = 0, maximum?: number): Schema => ({
  type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }),
});
export const number = (minimum: number, maximum?: number): Schema => ({
  type: 'number', minimum, ...(maximum === undefined ? {} : { maximum }),
});
export const enumOf = (values: readonly string[]): Schema => ({ type: 'string', enum: [...values] });

export const swarmStatusEnum = enumOf(SWARM_STATUSES);
export const memberStatusEnum = enumOf(MEMBER_STATUSES);

const swarmProperties: Record<string, Schema> = {
  swarm_id: str(), id: str('swarm_id 的别名'), goal: str(), status: swarmStatusEnum,
  depth: integer(0), max_agents: integer(1), max_depth: integer(0),
  budget: { type: ['number', 'null'] }, used_budget: { type: 'number', minimum: 0 },
  parent_agent_id: nullableStr(), parent_swarm_id: nullableStr('父 Swarm；根 Swarm 为 null'),
  session_id: str('该 Swarm 的协调 Session（sessions.kind=agent）'),
  cancel_requested: bool(), result: { type: ['object', 'null'], description: '终态汇总结果；未结束为 null' },
  created_at: str(), updated_at: str(), completed_at: nullableStr(),
};
export const swarmEntity = nested({
  ...swarmProperties,
}, Object.keys(swarmProperties));

const memberProperties: Record<string, Schema> = {
  member_id: str(), id: str('member_id 的别名'), swarm_id: str(), name: str(), role: str(), task: str(),
  status: memberStatusEnum, depth: integer(1),
  agent_id: nullableStr(), task_id: nullableStr(), session_id: nullableStr(),
  run_id: nullableStr('该成员真实 agent_runs.id'), result: nullableStr(), error: nullableStr(),
  created_at: str(), updated_at: str(), completed_at: nullableStr(),
};
export const memberEntity = nested({ ...memberProperties }, Object.keys(memberProperties));

const countsProperties: Record<string, Schema> = {
  total: integer(0), pending: integer(0), running: integer(0),
  completed: integer(0), failed: integer(0), canceled: integer(0),
};
export const countsEntity = nested({ ...countsProperties }, Object.keys(countsProperties));

export const membersArray: Schema = { type: 'array', items: memberEntity };

export const SWARM_ERRORS = [
  { code: 'E_SWARM_NOT_FOUND', meaning: 'Swarm 不存在、跨租户或不属于当前 Agent' },
  { code: 'E_SWARM_INVALID', meaning: 'goal/members/role/budget 等入参不合法' },
  { code: 'E_SWARM_LIMIT_EXCEEDED', meaning: '成员数/深度/预算/存活数超过硬上限；入参不能覆盖硬限制' },
  { code: 'E_SWARM_CAPACITY_EXCEEDED', meaning: '本次成员数超过该 Swarm 的 max_agents' },
  { code: 'E_SWARM_DEPTH_EXCEEDED', meaning: '嵌套深度超过硬上限 3 或父 Swarm 的 max_depth' },
  { code: 'E_SWARM_BUDGET_EXCEEDED', meaning: '成员预算合计或请求预算超过 Swarm 预算上限' },
  { code: 'E_SWARM_RECURSION_DENIED', meaning: 'Swarm 成员 Agent 再次创建 Swarm（禁止递归生成）' },
  { code: 'E_SWARM_TOOL_NOT_ALLOWED', meaning: 'member_tools 声明了只读模板之外的（写类）工具；成员授权不能提升，超集显式失败' },
  { code: 'E_SWARM_TERMINAL', meaning: 'Swarm 已完成/失败/取消，不能继续派生或写入' },
  { code: 'E_AGENT_LIMIT_EXCEEDED', meaning: '新增成员 Agent 会超过每租户 Agent 上限' },
  { code: 'E_SWARM_TIMEOUT', meaning: 'swarm_wait 在 wait_ms 内未等到全部成员终态，返回真实未完成状态' },
  { code: 'E_AGENT_IDENTITY_REQUIRED', meaning: '调用缺少已认证 Agent 或可信管理身份' },
  { code: 'E_AGENT_IDENTITY_MISMATCH', meaning: 'actor/agentId 与已认证 Agent 不一致' },
  { code: 'E_SESSION_NOT_FOUND', meaning: 'Agent 调用的 session 不存在或不属于当前租户' },
];

/** 服务视图 → 工具输出（严格匹配 swarmEntity，不夹带未声明字段）。 */
export function swarmOut(view: SwarmView): Record<string, unknown> {
  return {
    swarm_id: view.swarm_id,
    id: view.swarm_id,
    goal: view.goal,
    status: view.status,
    depth: view.depth,
    max_agents: view.max_agents,
    max_depth: view.max_depth,
    budget: view.budget,
    used_budget: view.used_budget,
    parent_agent_id: view.parent_agent_id,
    parent_swarm_id: view.parent_swarm_id,
    session_id: view.session_id,
    cancel_requested: view.cancel_requested,
    result: view.result,
    created_at: view.created_at,
    updated_at: view.updated_at,
    completed_at: view.completed_at,
  };
}

export function memberOut(member: MemberView): Record<string, unknown> {
  return {
    member_id: member.member_id,
    id: member.member_id,
    swarm_id: member.swarm_id,
    name: member.name,
    role: member.role,
    task: member.task,
    status: member.status,
    depth: member.depth,
    agent_id: member.agent_id,
    task_id: member.task_id,
    session_id: member.session_id,
    run_id: member.run_id,
    result: member.result,
    error: member.error,
    created_at: member.created_at,
    updated_at: member.updated_at,
    completed_at: member.completed_at,
  };
}

export function countsOut(counts: SwarmCounts): SwarmCounts {
  return {
    total: counts.total,
    pending: counts.pending,
    running: counts.running,
    completed: counts.completed,
    failed: counts.failed,
    canceled: counts.canceled,
  };
}

export interface SwarmToolSpec<I, O> {
  name: string;
  description: string;
  inputSchema: Schema;
  outputSchema: Schema;
  read?: boolean;
  risk?: 'low' | 'medium';
  idempotent?: boolean;
  timeoutMs?: number;
  rateLimit?: { per_minute: number; concurrency?: number };
  /** 审批级别：默认 none；spawn 会真实创建 Agent/任务/运行，必须走审批中心。 */
  approval?: 'none' | 'policy' | 'required';
  permissions?: string[];
  limits?: Record<string, number | string | boolean>;
  examples?: Array<{ input: unknown; output?: unknown; description?: string }>;
  run: (input: I, ctx: SwarmContext) => O | Promise<O>;
}

export function defineSwarmTool<I, O>(spec: SwarmToolSpec<I, O>): ToolDefinition<I, O> {
  const read = spec.read === true;
  return {
    name: spec.name,
    shard: 'swarm',
    tier: 'specific',
    family: 'swarm',
    description: spec.description,
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    errors: SWARM_ERRORS,
    // 只读工具可重试；写类与取消类不自动重试，由调用方按幂等语义重放。
    retryable: read,
    risk: spec.risk ?? (read ? 'low' : 'medium'),
    sideEffects: read ? 'read' : 'write',
    idempotent: spec.idempotent ?? read,
    // 审批由统一执行器（invoke → policy → approval-service）落地，这里只声明级别：
    // 自主 Agent 调用 spawn 会得到 E_APPROVAL_REQUIRED；owner/trustedInternal 直接执行。
    approval: spec.approval ?? 'none',
    rateLimit: spec.rateLimit ?? { per_minute: 60, concurrency: 4 },
    timeoutMs: spec.timeoutMs ?? 15_000,
    exposures: ['agent', 'internal', 'http'],
    permissions: spec.permissions ?? [read ? 'swarm.read' : 'swarm.write'],
    limits: spec.limits ?? {
      max_members: HARD_LIMITS.maxSwarmAgents,
      max_depth: HARD_LIMITS.maxSwarmDepth,
      max_budget: HARD_LIMITS.maxSwarmBudget,
    },
    examples: spec.examples,
    run: async (input: I, ctx) => spec.run(input, contextFromTool(ctx)),
  };
}
