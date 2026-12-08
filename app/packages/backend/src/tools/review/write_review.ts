/** write_review 注册入口：实际投递由 T7 review agent 在 write_artifact 后调用。 */
import type { ToolDefinition } from '@opc-agent/shared';

export const tool: ToolDefinition<{ session_id: string; artifact_paths: string[] }, { ok: true }> = {
  name: 'write_review', shard: 'review', tier: 'specific',
  description: 'T7 复核投递由部门链在审核写入后自动执行；此入口禁止绕过产物哈希直接复制',
  inputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#', type: 'object',
    required: ['session_id', 'artifact_paths'], additionalProperties: false,
    properties: {
      session_id: { type: 'string' },
      artifact_paths: { type: 'array', minItems: 1, items: { type: 'string' } },
    },
  },
  outputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#', type: 'object',
    required: ['ok'], properties: { ok: { const: true } }, additionalProperties: false,
  },
  errors: [{ code: 'E_REVIEW_USE_DEPARTMENT_FLOW', meaning: '禁止绕过审核/哈希直接投递' }],
  retryable: false,
  run: async () => {
    throw new Error('E_REVIEW_USE_DEPARTMENT_FLOW: write_review 由开发链在审计通过后调用，不接受外部直接复制');
  },
};
