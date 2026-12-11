/** request_approval：Agent 主动登记人工动作审批；本工具本身不执行被申请的动作。 */
import {
  RequestApprovalInputSchema,
  RequestApprovalOutputSchema,
  type ToolDefinition,
} from '@opc-agent/shared';
import { requestManualApproval } from '../../approvals/approval-service.js';

interface RequestApprovalInput {
  action: string;
  summary: string;
  payload: Record<string, unknown>;
  risk?: 'low' | 'medium' | 'high';
  expires_in_ms?: number;
}

interface RequestApprovalOutput {
  approval_id: string;
  status: 'pending';
  summary: string;
  action_key: string;
}

type PlatformToolDefinition<I, O> = Omit<ToolDefinition<I, O>, 'shard'> & { shard: 'platform' };

export const tool: PlatformToolDefinition<RequestApprovalInput, RequestApprovalOutput> = {
  name: 'request_approval',
  shard: 'platform',
  tier: 'general',
  family: 'approval',
  description: '为即将执行的动作请求 owner/admin 人工批准；只创建审批单，不执行该动作，Agent 不能自批',
  inputSchema: RequestApprovalInputSchema,
  outputSchema: RequestApprovalOutputSchema,
  errors: [
    { code: 'E_APPROVAL_REQUEST_INVALID', meaning: 'action/summary/payload 或 TTL 不合法' },
    { code: 'E_APPROVAL_INPUT_INVALID', meaning: '动作输入不是可序列化 JSON' },
    { code: 'E_APPROVAL_PAYLOAD_TOO_LARGE', meaning: '脱敏后的 payload 超过 1 MiB' },
    { code: 'E_AGENT_IDENTITY_REQUIRED', meaning: 'Agent 调用缺少已认证身份' },
    { code: 'E_TENANT_MISMATCH', meaning: '租户上下文不一致' },
  ],
  retryable: false,
  risk: 'low',
  sideEffects: 'write',
  idempotent: true,
  approval: 'none',
  rateLimit: { per_minute: 30, concurrency: 1 },
  timeoutMs: 10_000,
  exposures: ['agent', 'http', 'internal'],
  permissions: ['approval.request'],
  limits: {
    payload_bytes: 1024 * 1024,
    default_ttl_ms: 30 * 60_000,
    min_ttl_ms: 1,
  },
  examples: [{
    input: {
      action: 'pwsh',
      summary: '运行项目测试脚本',
      payload: { command: 'npm', args: ['test'] },
      risk: 'high',
    },
    output: {
      approval_id: 'approval_example',
      status: 'pending',
      summary: '运行项目测试脚本',
      action_key: 'pwsh:example',
    },
    description: '登记高风险命令审批；相同运行中的相同动作重复请求会复用 pending 审批。',
  }],
  run: async (input, ctx) => {
    const agentId = ctx.agentId ?? ctx.actor?.agent_id
      ?? (ctx.actor?.type === 'agent' ? ctx.actor.id : null);
    return requestManualApproval({
      tenantId: ctx.tenantId,
      action: input.action,
      summary: input.summary,
      payload: input.payload,
      risk: input.risk,
      expiresInMs: input.expires_in_ms,
      agentId,
      sessionId: ctx.sessionId,
      runId: ctx.runId ?? null,
      actor: ctx.actor,
      trustedInternal: ctx.trustedInternal,
      shard: 'platform',
    });
  },
};
