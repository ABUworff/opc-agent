/**
 * Agent 工具授权与执行策略。
 * 默认拒绝；内部固定工作流只能由 invoke 的 trustedInternal 入口显式标记。
 * 这里不决定“某个动作是否业务上合理”，只处理身份、授权、频率、审批绑定与预算。
 */
import type { ToolDefinition, ToolActor } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import { getDb } from '../data/db.js';

export interface PolicyDecision {
  allowed: boolean;
  code?: string;
  message?: string;
  approvalRequired: boolean;
  approvalId?: string | null;
  rateLimitPerMinute: number;
}

export interface PolicyContext {
  tenantId: string;
  sessionId: string;
  actor?: ToolActor;
  agentId?: string | null;
  trustedInternal?: boolean;
  approvalId?: string | null;
  runId?: string | null;
}

const runtimeCounts = new Map<string, number[]>();
const activeCalls = new Map<string, number>();

export function resetPolicyRuntime(): void {
  runtimeCounts.clear();
  activeCalls.clear();
}

export function authenticateAgent(tenantId: string, agentId: string, sessionId?: string): Record<string, unknown> {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM agents WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(agentId, tenantId) as Record<string, unknown> | undefined;
  if (!row) throw new Error('E_AGENT_NOT_FOUND: Agent 不存在、已归档或不属于当前租户');
  if (row.status !== 'active') throw new Error('E_AGENT_DISABLED: Agent 已停用');
  if (sessionId && row.session_id && row.session_id !== sessionId) {
    throw new Error('E_AGENT_SESSION_MISMATCH: Agent 身份与持久化 Session 不匹配');
  }
  return row;
}

export async function decideToolPolicy(tool: ToolDefinition, ctx: PolicyContext, input?: unknown): Promise<PolicyDecision> {
  const base: PolicyDecision = {
    allowed: true,
    approvalRequired: false,
    rateLimitPerMinute: tool.rateLimit?.per_minute ?? 60,
  };
  // 旧固定业务链/系统任务：调用方由代码内部传入 trustedInternal，不接受 HTTP 伪造。
  if (ctx.trustedInternal && (!ctx.actor || ctx.actor.type === 'system' || ctx.actor.type === 'agent')) {
    return { ...base, approvalRequired: false };
  }
  // 老板/管理员通过本地 HTTP 明确执行已开放工具；HTTP 入口另做 exposure 白名单。
  if (!ctx.agentId && ctx.actor && (ctx.actor.type === 'owner' || ctx.actor.type === 'admin')) {
    if (!tool.exposures?.includes('http')) {
      return { allowed: false, code: 'E_TOOL_NOT_EXPOSED', message: '该工具未对 HTTP/owner 开放', approvalRequired: false, rateLimitPerMinute: 0 };
    }
    return { ...base, approvalRequired: false };
  }
  if (!ctx.agentId || !ctx.actor || ctx.actor.type !== 'agent') {
    return { allowed: false, code: 'E_AGENT_IDENTITY_REQUIRED', message: '自主工具调用必须绑定已认证 Agent', approvalRequired: false, rateLimitPerMinute: 0 };
  }
  if (ctx.actor.id !== ctx.agentId || (ctx.actor.agent_id && ctx.actor.agent_id !== ctx.agentId)) {
    return { allowed: false, code: 'E_AGENT_IDENTITY_MISMATCH', message: '调用者与 Agent 身份不一致', approvalRequired: false, rateLimitPerMinute: 0 };
  }
  let agent: Record<string, unknown>;
  try { agent = authenticateAgent(ctx.tenantId, ctx.agentId, ctx.sessionId); }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { allowed: false, code: message.split(':')[0], message, approvalRequired: false, rateLimitPerMinute: 0 };
  }

  const grant = getDb().sqlite.prepare(`
    SELECT * FROM tool_grants WHERE tenant_id = ? AND agent_id = ? AND tool_name = ?
  `).get(ctx.tenantId, ctx.agentId, tool.name) as Record<string, unknown> | undefined;
  if (!grant || !Number(grant.allowed)) {
    return {
      allowed: false, code: 'E_TOOL_NOT_GRANTED',
      message: `Agent ${ctx.agentId} 未被显式授权工具 ${tool.name}`,
      approvalRequired: false, rateLimitPerMinute: 0,
    };
  }

  // 技能/插件权限只可能收紧，不可能通过 grant 放大。
  const restricted = getDb().sqlite.prepare(`
    SELECT s.permissions FROM agent_skills ash
    JOIN skills s ON s.id = ash.skill_id AND s.tenant_id = ash.tenant_id
    WHERE ash.tenant_id = ? AND ash.agent_id = ? AND ash.enabled = 1 AND s.enabled = 1 AND s.approved = 1
  `).all(ctx.tenantId, ctx.agentId) as Array<{ permissions: string }>;
  for (const row of restricted) {
    let perms: string[] = [];
    try { perms = JSON.parse(row.permissions) as string[]; } catch { perms = []; }
    // 技能声明工具白名单时，必须包含当前工具；空数组表示不额外扩展/限制。
    if (perms.length && !perms.includes(`tool:${tool.name}`) && !perms.includes('*')) {
      return { allowed: false, code: 'E_TOOL_BLOCKED_BY_SKILL', message: '启用技能的权限范围不包含该工具', approvalRequired: false, rateLimitPerMinute: 0 };
    }
  }

  const perMinute = Math.max(1, Math.min(
    HARD_LIMITS.maxAgentMessagesPerMinute * 100,
    Number(grant.rate_limit_per_minute ?? tool.rateLimit?.per_minute ?? 60),
  ));
  const hasActionGate = typeof tool.needsApproval === 'function';
  const actionNeedsApproval = hasActionGate
    ? tool.needsApproval!(input, {
      sessionId: ctx.sessionId, tenantId: ctx.tenantId,
      tenantDir: '', emit: () => {}, agentId: ctx.agentId, actor: ctx.actor,
      runId: ctx.runId, trustedInternal: ctx.trustedInternal,
    })
    : tool.approval === 'required' || (tool.risk === 'high' && tool.sideEffects !== 'read');
  // 显式动作级 gate 优先于“high 一律审批”，使 CU observe 等只读 op 不被误拦。
  const riskApproval = hasActionGate ? false : (tool.risk === 'high' && tool.sideEffects !== 'read');
  // 工具声明的 approval:'required' 是下限，授权行只能收紧/放宽到下限之上，不能把必需审批关掉。
  const declaredRequired = tool.approval === 'required';
  const approvalRequired = (grant.approval_required === null || grant.approval_required === undefined
    ? actionNeedsApproval || riskApproval
    : Boolean(grant.approval_required) || riskApproval) || declaredRequired;
  if (approvalRequired && !ctx.approvalId) {
    return { allowed: true, approvalRequired: true, rateLimitPerMinute: perMinute };
  }
  if (ctx.approvalId) {
    // 审批必须绑定同一 Agent、Session、Run 与动作；不能在同租户跨会话兑换。
    const approval = getDb().sqlite.prepare(`
      SELECT * FROM approvals WHERE id = ? AND tenant_id = ? AND agent_id = ?
        AND action = ? AND status = 'approved'
        AND execution_status NOT IN ('completed', 'failed')
        AND (session_id IS NULL OR session_id = ?)
        AND (run_id IS NULL OR run_id = ?)
    `).get(ctx.approvalId, ctx.tenantId, ctx.agentId, tool.name, ctx.sessionId, ctx.runId ?? null) as Record<string, unknown> | undefined;
    const { approvalActionHash } = await import('../approvals/approval-service.js');
    if (approval && approval.action_hash !== approvalActionHash(tool.name, input)) {
      return { allowed: false, code: 'E_APPROVAL_ACTION_MISMATCH', message: '审批绑定的工具参数与本次动作不一致', approvalRequired: true, rateLimitPerMinute: perMinute };
    }
    if (!approval) {
      return { allowed: false, code: 'E_APPROVAL_INVALID', message: '审批不存在、未批准、已使用或不属于该动作', approvalRequired: true, rateLimitPerMinute: perMinute };
    }
  }

  const since = Date.now() - 60_000;
  const key = `${ctx.tenantId}:${ctx.agentId}:${tool.name}`;
  const recent = (runtimeCounts.get(key) ?? []).filter((t) => t > since);
  if (recent.length >= perMinute) {
    return { allowed: false, code: 'E_RATE_LIMITED', message: `工具 ${tool.name} 超过每分钟 ${perMinute} 次限制`, approvalRequired: false, rateLimitPerMinute: perMinute };
  }
  recent.push(Date.now());
  runtimeCounts.set(key, recent);

  // 日预算与单次预算：未设置时使用全局安全上限，不代表无限预算。
  const dailyLimit = Number(agent.budget_daily ?? 1_000_000);
  const used = getDb().sqlite.prepare(`
    SELECT COALESCE(SUM(cost), 0) AS cost FROM budget_usage
    WHERE tenant_id = ? AND agent_id = ? AND at >= ?
  `).get(ctx.tenantId, ctx.agentId, new Date(new Date().setHours(0, 0, 0, 0)).toISOString()) as { cost: number };
  if (Number(used.cost) >= dailyLimit) {
    return { allowed: false, code: 'E_BUDGET_EXHAUSTED', message: 'Agent 当日预算已用尽', approvalRequired: false, rateLimitPerMinute: perMinute };
  }
  return { allowed: true, approvalRequired: false, approvalId: ctx.approvalId, rateLimitPerMinute: perMinute };
}

export function acquireConcurrency(ctx: PolicyContext, tool: ToolDefinition): () => void {
  if (!ctx.agentId || ctx.trustedInternal) return () => {};
  const key = `${ctx.tenantId}:${ctx.agentId}:${tool.name}`;
  const max = Math.max(1, tool.rateLimit?.concurrency ?? 1);
  const current = activeCalls.get(key) ?? 0;
  if (current >= max) throw new Error('E_CONCURRENCY_LIMITED: 同一 Agent 的该工具已达到并发上限');
  activeCalls.set(key, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (activeCalls.get(key) ?? 1) - 1;
    if (n <= 0) activeCalls.delete(key); else activeCalls.set(key, n);
  };
}

export function consumeApproval(approvalId: string, tenantId: string, result: unknown): boolean {
  const update = getDb().sqlite.prepare(`
    UPDATE approvals SET execution_status = 'completed', execution_result = ?, executed_at = ?
    WHERE id = ? AND tenant_id = ? AND status = 'approved' AND execution_status = 'not_started'
  `).run(JSON.stringify(result ?? null).slice(0, 200_000), new Date().toISOString(), approvalId, tenantId);
  return update.changes === 1;
}
