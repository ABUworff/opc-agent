import type { ToolDefinition } from '@opc-agent/shared';
import { sendDmMessage } from './service.js';
import { COMMUNICATION_SHARD, MESSAGE_ERRORS, SEND_GOVERNANCE, objectSchema } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'dm_send', shard: COMMUNICATION_SHARD, tier: 'specific', family: SEND_GOVERNANCE.family,
  description: '向同租户另一个 active Agent 发送私聊；发送者只取已认证 ctx，可选 idempotency_key 安全重放',
  inputSchema: objectSchema({
    to_agent_id: { type: 'string', minLength: 1, maxLength: 128 },
    body: { type: 'string', minLength: 1, maxLength: 20000 },
    reply_to: { type: 'string', maxLength: 128 },
    meta: { type: 'object', additionalProperties: true, maxProperties: 100 },
    idempotency_key: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
  }, ['to_agent_id', 'body']),
  outputSchema: objectSchema({
    message_id: { type: 'string' }, id: { type: 'string' },
    conversation_id: { type: 'string' }, group_id: { type: ['string', 'null'] },
    from_agent_id: { type: 'string' }, to_agent_id: { type: ['string', 'null'] },
    at: { type: 'string' }, created_at: { type: 'string' }, replayed: { type: 'boolean' },
  }, ['message_id', 'id', 'conversation_id', 'group_id', 'from_agent_id', 'to_agent_id', 'at', 'created_at', 'replayed']),
  errors: MESSAGE_ERRORS,
  retryable: false, risk: SEND_GOVERNANCE.risk, sideEffects: SEND_GOVERNANCE.sideEffects,
  idempotent: true, approval: SEND_GOVERNANCE.approval,
  rateLimit: SEND_GOVERNANCE.rateLimit, timeoutMs: SEND_GOVERNANCE.timeoutMs,
  exposures: [...SEND_GOVERNANCE.exposures],
  limits: { body_max_chars: 20000, per_agent_conversation_per_minute: 30, conversation_max_rounds: 20 },
  run: async (input, ctx) => {
    const i = input as {
      to_agent_id: string; body: string; reply_to?: string; meta?: Record<string, unknown>;
      idempotency_key?: string;
    };
    return sendDmMessage(ctx, i.to_agent_id, i);
  },
};
