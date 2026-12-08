/** memory_message：业务 agent 与独立 memory session 的唯一消息入口。 */
import type { MemoryMessageInput, MemoryMessageOutput, ToolDefinition } from '@opc-agent/shared';
import { MemoryMessageInputSchema } from '@opc-agent/shared';
import { handleMemoryMessage } from '../../agents/memory/agent.js';

export const tool: ToolDefinition<MemoryMessageInput, MemoryMessageOutput> = {
  name: 'memory_message', shard: 'memory', tier: 'system',
  description: '向租户独立 memory agent 发送读/写请求；写请求由 memory agent 身份执行',
  inputSchema: MemoryMessageInputSchema,
  outputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object', required: ['accepted', 'memory_session_id', 'result'],
    properties: {
      accepted: { type: 'boolean' }, memory_session_id: { type: 'string' }, result: {},
    },
    additionalProperties: false,
  },
  errors: [
    { code: 'E_MEMORY_SENSITIVE_BLOCKED', meaning: '敏感信息不得进入记忆' },
    { code: 'E_MEMORY_CATEGORY_INVALID', meaning: '记忆类别不在白名单' },
  ],
  retryable: false,
  run: async (input, ctx) => handleMemoryMessage(ctx.tenantId, ctx.sessionId, input),
};
