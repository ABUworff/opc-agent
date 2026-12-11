/**
 * 通用工具层治理契约（工具补全需求 v1.0 §2/§8）。
 * 旧工具未显式声明的元数据由 normalizeToolDefinition 补保守默认值。
 */

export type ToolRisk = 'low' | 'medium' | 'high';
export type ToolApproval = 'none' | 'required' | 'policy';
export type ToolExposure = 'agent' | 'http' | 'internal';
export type ActorType = 'owner' | 'admin' | 'agent' | 'system';

export interface ToolActor {
  type: ActorType;
  /** owner/admin 的用户 id，agent 的 Agent id，system 为固定 system */
  id: string;
  /** agent 运行时必填；与 id 相同，保留字段便于审计 session 绑定 */
  agent_id?: string;
  session_id?: string;
}

export interface ToolRateLimit {
  /** 每个 Agent 每分钟最大调用数；0 表示不额外限制（仍受全局限额） */
  per_minute: number;
  /** 每个 Agent 并发执行上限；0 表示使用全局默认 */
  concurrency?: number;
}

export interface ToolGovernance {
  family: string;
  risk: ToolRisk;
  sideEffects: 'none' | 'read' | 'write' | 'external' | 'execution';
  idempotent: boolean;
  approval: ToolApproval;
  rateLimit: ToolRateLimit;
  timeoutMs: number;
  exposures: ToolExposure[];
  /** 管理/创建类工具所需权限；仅作目录与策略说明，服务端必须实际校验 */
  permissions?: string[];
  /** 工具级硬上限说明或结构化配置 */
  limits?: Record<string, number | string | boolean>;
  /** 调用示例，供 tool_describe 与 UI 使用 */
  examples?: Array<{ input: unknown; output?: unknown; description?: string }>;
}

export const DEFAULT_TOOL_GOVERNANCE: Omit<ToolGovernance, 'family'> = {
  risk: 'low',
  sideEffects: 'none',
  idempotent: false,
  approval: 'policy',
  rateLimit: { per_minute: 60, concurrency: 1 },
  timeoutMs: 30_000,
  exposures: ['agent', 'internal'],
};

/** 全局硬上限；设置页只能在这些最大值以内收紧，不能放大。 */
export const HARD_LIMITS = {
  maxAgentsPerTenant: 100,
  maxGroupsPerTenant: 200,
  maxTasksPerTenant: 10_000,
  maxMessagesPerRequest: 100,
  maxMessageBodyChars: 20_000,
  maxAgentMessagesPerMinute: 30,
  maxConversationTurns: 20,
  maxToolTurnsPerRun: 24,
  maxRunDurationMs: 10 * 60_000,
  maxWaitMs: 24 * 60 * 60_000,
  maxHeartbeatsPerAgent: 5,
  minHeartbeatIntervalMin: 5,
  maxHeartbeatIntervalMin: 1_440,
  maxSwarmAgents: 8,
  maxSwarmDepth: 3,
  maxSwarmBudget: 1_000_000,
  maxToolOutputBytes: 1024 * 1024,
  maxFetchBytes: 5 * 1024 * 1024,
  maxFetchRedirects: 5,
  defaultApprovalTtlMs: 30 * 60_000,
} as const;

export function normalizeGovernance(
  name: string,
  value: Partial<ToolGovernance> | undefined,
  tier: 'specific' | 'general' | 'system',
): ToolGovernance {
  const isSystem = tier === 'system';
  return {
    family: value?.family ?? (isSystem ? 'system' : name.split('_')[0] ?? 'general'),
    risk: value?.risk ?? (isSystem ? 'medium' : 'low'),
    sideEffects: value?.sideEffects ?? (isSystem ? 'write' : 'none'),
    idempotent: value?.idempotent ?? false,
    approval: value?.approval ?? 'policy',
    rateLimit: { ...DEFAULT_TOOL_GOVERNANCE.rateLimit, ...(value?.rateLimit ?? {}) },
    timeoutMs: value?.timeoutMs ?? DEFAULT_TOOL_GOVERNANCE.timeoutMs,
    exposures: value?.exposures ?? (isSystem ? ['internal'] : ['agent', 'internal']),
    permissions: value?.permissions,
    limits: value?.limits,
    examples: value?.examples,
  };
}
