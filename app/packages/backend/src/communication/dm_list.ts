import type { ToolDefinition } from '@opc-agent/shared';
import { listDmConversations } from './service.js';
import { COMMUNICATION_SHARD, MESSAGE_ERRORS, objectSchema } from './tool-contract.js';

const conversation = {
  type: 'object',
  properties: {
    conversation_id: { type: 'string' }, peer_agent_id: { type: 'string' },
    agent_a: { type: 'string' }, agent_b: { type: 'string' }, created_at: { type: 'string' },
    last_message_at: { type: ['string', 'null'] }, last_message_id: { type: ['string', 'null'] },
    last_message_from: { type: ['string', 'null'] }, unread_count: { type: 'integer', minimum: 0 },
  },
  required: ['conversation_id', 'peer_agent_id', 'agent_a', 'agent_b', 'created_at', 'last_message_at', 'last_message_id', 'last_message_from', 'unread_count'],
  additionalProperties: false,
};

export const tool: ToolDefinition = {
  name: 'dm_list', shard: COMMUNICATION_SHARD, tier: 'specific', family: 'communication',
  description: '只列出当前 Agent 参与的私聊会话、最后消息时间和未读数，不返回他人会话',
  inputSchema: objectSchema({
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
    offset: { type: 'integer', minimum: 0, default: 0 },
  }),
  outputSchema: objectSchema({
    agent_id: { type: 'string' },
    conversations: { type: 'array', items: conversation },
    items: { type: 'array', items: conversation },
    total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' },
  }, ['agent_id', 'conversations', 'items', 'total', 'limit', 'offset']),
  errors: MESSAGE_ERRORS,
  retryable: true, risk: 'low', sideEffects: 'read', idempotent: true, approval: 'none',
  rateLimit: { per_minute: 120, concurrency: 2 }, timeoutMs: 15_000,
  exposures: ['agent', 'internal', 'http'],
  run: async (input, ctx) => listDmConversations(ctx, input as { limit?: number; offset?: number }),
};
