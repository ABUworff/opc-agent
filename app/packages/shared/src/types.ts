/**
 * 共享领域类型 —— T1 地基
 * 依据：opc-agent_闭环方案_v2.1.md §4（数据化与 id）
 */

/** 唯一显式 id：session_id；其他实体靠 JS 日志 + trace 定位 */
export type SessionId = string;

/** 租户标识：账号阶段未启用，由系统分配占位值 */
export type TenantId = string;

export type SessionStatus =
  | 'created'
  | 'running'
  | 'awaiting_review'
  | 'delivered'
  | 'failed';

/** 模块分片标签（方案 v2.1 §3）：trace 定位三件套 session → shard → tool */
export type Shard =
  | 'trigger'
  | 'marketing'
  | 'secretary'
  | 'dev'
  | 'audit'
  | 'review'
  | 'memory'
  | 'tools'
  | 'data'
  | 'org'
  | 'communication'
  | 'tasks'
  | 'runtime'
  | 'swarm'
  | 'extensions'
  | 'network'
  | 'system';

export interface Session {
  session_id: SessionId;
  tenant_id: TenantId;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  checkpoint: string | null;
  /** business=业务会话；agent=独立 agent 上下文（§10-2） */
  kind?: 'business' | 'agent';
  /** kind=agent 时的 agent 名 */
  agent?: string | null;
  /** kind=agent 时所属业务 session */
  parent_session_id?: string | null;
}

export interface Artifact {
  session_id: SessionId;
  tenant_id: TenantId;
  type: string;
  path: string;
  created_at: string;
}

export interface EventRecord {
  session_id: SessionId;
  tenant_id: TenantId;
  type: string;
  payload: string;
  at: string;
}

/** trace 规范（工具规范 v1.0 §4.1） */
export interface TraceRecord {
  session_id: SessionId;
  tenant_id: TenantId;
  shard: Shard;
  tool: string;
  tier: 'specific' | 'general' | 'system';
  input: unknown;
  output: unknown;
  error: string | null;
  latency_ms: number;
  ok: boolean;
  at: string;
  agent_id?: string | null;
  run_id?: string | null;
}

export interface MemoryRecord {
  tenant_id: TenantId;
  key: string;
  value: string;
  at: string;
}

/** 工具运行时上下文：ctx 不暴露跨分片内部状态 */
export interface ToolContext {
  sessionId: SessionId;
  tenantId: TenantId;
  tenantDir: string;
  emit: (type: string, payload: unknown) => void;
  /** 已鉴权调用者；旧内部流程未传时由 invoke 标记为 system/internal */
  actor?: import('./tool-governance.js').ToolActor;
  agentId?: string | null;
  runId?: string | null;
  /** 内部固定工作流/可信适配器，不等同于 Agent 授权绕过租户校验 */
  trustedInternal?: boolean;
  /** 审批通过的规范化动作绑定，仅供审批恢复使用 */
  approvalId?: string | null;
}

/** 工具定义（工具规范 v1.0 §3） */
export interface ToolDefinition<I = unknown, O = unknown> {
  name: string;
  shard: Shard;
  tier: 'specific' | 'general' | 'system';
  description: string;
  inputSchema: object;
  outputSchema: object;
  errors: Array<{ code: string; meaning: string }>;
  retryable: boolean;
  /** 新增治理元数据；注册表会补全默认值，启动自检可导出完整目录 */
  family?: string;
  risk?: import('./tool-governance.js').ToolRisk;
  sideEffects?: import('./tool-governance.js').ToolGovernance['sideEffects'];
  idempotent?: boolean;
  approval?: import('./tool-governance.js').ToolApproval;
  rateLimit?: import('./tool-governance.js').ToolRateLimit;
  timeoutMs?: number;
  exposures?: import('./tool-governance.js').ToolExposure[];
  permissions?: string[];
  limits?: Record<string, number | string | boolean>;
  examples?: Array<{ input: unknown; output?: unknown; description?: string }>;
  /** 可选的动作级审批判定；未提供时使用 risk/approval 的工具级策略。 */
  needsApproval?: (input: I, ctx: ToolContext) => boolean;
  /**
   * 可选的入参纯校验：在决定「是否需要审批」之前调用，非法入参直接失败，
   * 不会先挂一条注定无法执行的审批。必须无副作用（不执行、不落库、不发事件）。
   */
  preValidateInput?: (input: I) => void;
  run: (input: I, ctx: ToolContext) => Promise<O>;
}
