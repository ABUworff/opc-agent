import type { ToolDefinition } from '@opc-agent/shared';
import { markDmRead } from './service.js';
import { COMMUNICATION_SHARD, MESSAGE_ERRORS, objectSchema } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'dm_mark_read', shard: COMMUNICATION_SHARD, tier: 'specific', family: 'communication',
  description: '幂等标记自己的私聊已读；可指定 conversation_id/peer_agent_id，或用 message_id 标记到该消息为止',
  inputSchema: objectSchema({
    conversation_id: { type: 'string', maxLength: 128 },
    peer_agent_id: { type: 'string', maxLength: 128 },
    message_id: { type: 'string', maxLength: 128 },
  }),
  outputSchema: objectSchema({
    conversation_id: { type: 'string' }, read_count: { type: 'integer', minimum: 0 },
    last_read_message_id: { type: ['string', 'null'] }, at: { type: 'string' },
  }, ['conversation_id', 'read_count', 'last_read_message_id', 'at']),
  errors: MESSAGE_ERRORS,
  retryable: false, risk: 'low', sideEffects: 'write', idempotent: true, approval: 'none',
  rateLimit: { per_minute: 120, concurrency: 1 }, timeoutMs: 15_000,
  exposures: ['agent', 'internal', 'http'],
  run: async (input, ctx) => {
    const i = input as { conversation_id?: string; peer_agent_id?: string; message_id?: string };
    return markDmRead(ctx, { conversationId: i.conversation_id, peerAgentId: i.peer_agent_id }, i.message_id);
  },
};
