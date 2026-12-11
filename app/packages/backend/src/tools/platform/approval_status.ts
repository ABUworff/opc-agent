/** approval_status：查询审批详情；Agent 仅限本人发起的审批，owner/admin 可查本租户。 */
import {
  ApprovalStatusInputSchema,
  ApprovalStatusOutputSchema,
  type ToolDefinition,
} from '@opc-agent/shared';
import { getApproval } from '../../approvals/approval-service.js';
import { scanSensitiveValue } from '../../agents/audit/sensitive.js';

interface ApprovalStatusInput {
  approval_id: string;
}

type PlatformToolDefinition<I, O> = Omit<ToolDefinition<I, O>, 'shard'> & { shard: 'platform' };

export const tool: PlatformToolDefinition<ApprovalStatusInput, ReturnType<typeof getApproval>> = {
  name: 'approval_status',
  shard: 'platform',
  tier: 'general',
  family: 'approval',
  description: '按 approval_id 查询审批状态、动作哈希、决定者、过期时间与执行状态；不能查询其他 Agent 的审批',
  inputSchema: ApprovalStatusInputSchema,
  outputSchema: ApprovalStatusOutputSchema,
  errors: [
    { code: 'E_APPROVAL_NOT_FOUND', meaning: '审批不存在、不属于当前租户，或 Agent 无权查看' },
    { code: 'E_AGENT_IDENTITY_REQUIRED', meaning: 'Agent 调用缺少已认证身份' },
  ],
  retryable: true,
  risk: 'low',
  sideEffects: 'read',
  idempotent: true,
  approval: 'none',
  rateLimit: { per_minute: 120, concurrency: 2 },
  timeoutMs: 10_000,
  exposures: ['agent', 'http', 'internal'],
  permissions: ['approval.read_own'],
  limits: { max_summary_chars: 1000 },
  examples: [{
    input: { approval_id: 'approval_example' },
    description: '查询本 Agent 发起的审批；owner/admin 可查询当前租户任意审批。',
  }],
  run: async (input, ctx) => {
    const approval = getApproval(ctx.tenantId, input.approval_id);
    const isOwnerOrAdmin = ctx.actor?.type === 'owner' || ctx.actor?.type === 'admin';
    if (!isOwnerOrAdmin) {
      const agentId = ctx.agentId ?? ctx.actor?.agent_id
        ?? (ctx.actor?.type === 'agent' ? ctx.actor.id : null);
      if (!agentId || approval.agent_id !== agentId) {
        // 与跨租户一致，不暴露审批是否存在。
        throw new Error('E_APPROVAL_NOT_FOUND: 审批不存在或无权查看');
      }
    }
    return withoutSensitiveFields(approval);
  },
};

/**
 * invoke 的输出扫描把“敏感字段名 + 非空值”也视为风险，即使值已打码。
 * 对外查询视图直接移除这些字段；数据库内部恢复记录仍保留打码后的 payload。
 */
function withoutSensitiveFields<T>(value: T): T {
  const sensitivePaths = new Set(
    scanSensitiveValue(value).map((finding) => finding.field).filter(Boolean) as string[],
  );
  if (!sensitivePaths.size) return value;
  const root = structuredClone(value) as unknown;
  for (const path of sensitivePaths) {
    const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
    let cursor: unknown = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (Array.isArray(cursor)) cursor = cursor[Number(parts[i])];
      else if (cursor && typeof cursor === 'object') {
        cursor = (cursor as Record<string, unknown>)[parts[i]];
      } else { cursor = undefined; break; }
    }
    const last = parts.at(-1);
    if (!last || !cursor || typeof cursor !== 'object') continue;
    if (Array.isArray(cursor)) delete cursor[Number(last)];
    else delete (cursor as Record<string, unknown>)[last];
  }
  return root as T;
}
