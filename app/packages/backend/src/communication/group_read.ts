import type { ToolDefinition } from '@opc-agent/shared';
import { readGroupMessages } from './service.js';
import { COMMUNICATION_SHARD, MESSAGE_ERRORS, MESSAGE_PROPERTIES, MESSAGE_REQUIRED, objectSchema, pageInput } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'group_read', shard: COMMUNICATION_SHARD, tier: 'specific', family: 'communication',
  description: '分页读取当前群历史，默认把返回的他人消息标记已读；只有群成员或管理者可读',
  inputSchema: objectSchema({
    group_id: { type: 'string', minLength: 1, maxLength: 128 },
    ...pageInput,
    mark_read: { type: 'boolean', default: true },
  }, ['group_id']),
  outputSchema: objectSchema({
    group_id: { type: 'string' }, conversation_id: { type: 'null' },
    messages: { type: 'array', items: { type: 'object', properties: MESSAGE_PROPERTIES, required: MESSAGE_REQUIRED, additionalProperties: false } },
    has_more: { type: 'boolean' }, next_cursor: { type: ['string', 'null'] }, read_count: { type: 'integer' },
  }, ['group_id', 'conversation_id', 'messages', 'has_more', 'next_cursor', 'read_count']),
  errors: MESSAGE_ERRORS,
  retryable: true, risk: 'low', sideEffects: 'write', idempotent: true, approval: 'none',
  rateLimit: { per_minute: 120, concurrency: 2 }, timeoutMs: 15_000,
  exposures: ['agent', 'internal', 'http'],
  run: async (input, ctx) => {
    const i = input as {
      group_id: string; limit?: number; offset?: number; before?: string; before_id?: string;
      before_at?: string; after_at?: string; mark_read?: boolean;
    };
    return readGroupMessages(ctx, i.group_id, {
      limit: i.limit, offset: i.offset, before: i.before, before_id: i.before_id,
      before_at: i.before_at, after_at: i.after_at, markRead: i.mark_read,
    });
  },
};
