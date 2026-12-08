import { CheckpointWriteInput } from '@opc-agent/shared';
import type { ToolDefinition } from '@opc-agent/shared';
import { writeCheckpoint } from '../../session/session.js';

export const tool: ToolDefinition = {
  name: 'checkpoint_write',
  shard: 'system',
  tier: 'system',
  description: '写 session checkpoint（续跑依据，T7 使用）',
  inputSchema: CheckpointWriteInput,
  outputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['ok'],
    properties: { ok: { type: 'boolean' } },
    additionalProperties: false,
  },
  errors: [
    { code: 'E_SESSION_NOT_FOUND', meaning: 'session 或租户不存在' },
    { code: 'E_DB_NOT_INITIALIZED', meaning: '数据库未初始化' },
  ],
  retryable: true,
  run: async (input) => {
    const { session_id, tenant_id, checkpoint } = input as {
      session_id: string; tenant_id: string; checkpoint: string;
    };
    const s = writeCheckpoint(session_id, tenant_id, checkpoint);
    if (!s) throw new Error('E_SESSION_NOT_FOUND');
    return { ok: true };
  },
};
