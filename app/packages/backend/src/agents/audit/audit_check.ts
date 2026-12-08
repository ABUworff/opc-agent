/**
 * audit_check 工具（校验分片，tier=specific，只读语义，可重试）。
 * 真实读取方案/草稿/规则/样例并执行四层；不修改内容、不放行失败项。
 * 审核记录是追加证据，不属于内容写入；重试以 conclusion_hash 去重。
 */
import type { AuditApproval, AuditConclusion, ToolDefinition } from '@opc-agent/shared';
import { AuditCheckInputSchema, AuditCheckOutputSchema } from '@opc-agent/shared';
import { runAudit } from './engine.js';

interface In {
  plan_path: string;
  artifacts: Array<{ draft_path: string; final_path: string }>;
  tasks?: Record<string, unknown>[];
  dispatch_seq?: number;
  purpose?: 'artifact' | 'plan' | 'memory' | 'tool_input';
  timeout_ms?: number;
}
interface Out { conclusion: AuditConclusion; approval: AuditApproval | null }

export const tool: ToolDefinition<In, Out> = {
  name: 'audit_check',
  shard: 'audit',
  tier: 'specific',
  description: '四层校验：硬规则、经验规则、历史样例、模型结论；输出逐层证据与写入门禁记录',
  inputSchema: AuditCheckInputSchema,
  outputSchema: AuditCheckOutputSchema,
  errors: [
    { code: 'E_CROSS_TENANT', meaning: '方案或草稿越出租户目录' },
    { code: 'E_AUDIT_DRAFT_PATH_INVALID', meaning: '草稿不在本租户 audit/staging' },
    { code: 'E_AUDIT_FINAL_PATH_INVALID', meaning: '正式产物不在本租户 artifacts' },
    { code: 'E_AUDIT_RECORD_CORRUPT', meaning: '审核记录损坏，fail-closed' },
    { code: 'E_MODEL_TIMEOUT', meaning: '模型层超时，转人工' },
  ],
  retryable: true,
  run: async (input, ctx) => {
    const result = await runAudit(input, {
      sessionId: ctx.sessionId,
      tenantId: ctx.tenantId,
    });
    if (result.conclusion.passed && !result.approval) {
      throw new Error('E_AUDIT_APPROVAL_MISSING: 通过结论未生成记录，禁止放行');
    }
    return result;
  },
};
