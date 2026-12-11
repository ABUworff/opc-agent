import type { ToolDefinition } from '@opc-agent/shared';
import { readDmMessages } from './service.js';
import { COMMUNICATION_SHARD, MESSAGE_ERRORS, MESSAGE_PROPERTIES, MESSAGE_REQUIRED, objectSchema, pageInput } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'dm_read', shard: COMMUNICATION_SHARD, tier: 'specific', family: 'communication',
  description: '按 conversation_id 或 peer_agent_id 读取自己的私聊；都不传时列出自己的全部私聊消息，默认标记已读',
  inputSchema: objectSchema({
    conversation_id: { type: 'string', maxLength: 128 },
    peer_agent_id: { type: 'string', maxLength: 128 },
    ...pageInput,
    mark_read: { type: 'boolean', default: true },
  }, []),
  outputSchema: objectSchema({
    conversation_id: { type: ['string', 'null'] }, peer_agent_id: { type: ['string', 'null'] },
    messages: { type: 'array', items: { type: 'object', properties: MESSAGE_PROPERTIES, required: MESSAGE_REQUIRED, additionalProperties: false } },
    has_more: { type: 'boolean' }, next_cursor: { type: ['string', 'null'] }, read_count: { type: 'integer' },
  }, ['conversation_id', 'peer_agent_id', 'messages', 'has_more', 'next_cursor', 'read_count']),
  errors: MESSAGE_ERRORS,
  retryable: true, risk: 'low', sideEffects: 'write', idempotent: true, approval: 'none',
  rateLimit: { per_minute: 120, concurrency: 2 }, timeoutMs: 15_000,
  exposures: ['agent', 'internal', 'http'],
  run: async (input, ctx) => {
    const i = input as {
      conversation_id?: string; peer_agent_id?: string; limit?: number; before?: string;
      before_id?: string; before_at?: string; after_at?: string; mark_read?: boolean;
    };
    return readDmMessages(
      ctx,
      { conversationId: i.conversation_id, peerAgentId: i.peer_agent_id },
      { ...i, markRead: i.mark_read },
    );
  },
};
