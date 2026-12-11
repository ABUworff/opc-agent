import type { ToolDefinition } from '@opc-agent/shared';
import { sendGroupMessage } from './service.js';
import { COMMUNICATION_SHARD, MESSAGE_ERRORS, SEND_GOVERNANCE, objectSchema } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'group_send', shard: COMMUNICATION_SHARD, tier: 'specific', family: SEND_GOVERNANCE.family,
  description: '以当前已认证 Agent 身份向所在群发送消息；被移出群、超速率或连续对话循环时拒绝',
  inputSchema: objectSchema({
    group_id: { type: 'string', minLength: 1, maxLength: 128 },
    body: { type: 'string', minLength: 1, maxLength: 20000 },
    reply_to: { type: 'string', maxLength: 128 },
    meta: { type: 'object', additionalProperties: true, maxProperties: 100 },
  }, ['group_id', 'body']),
  outputSchema: objectSchema({
    message_id: { type: 'string' }, id: { type: 'string' },
    conversation_id: { type: ['string', 'null'] }, group_id: { type: ['string', 'null'] },
    from_agent_id: { type: 'string' }, to_agent_id: { type: ['string', 'null'] },
    at: { type: 'string' }, created_at: { type: 'string' }, replayed: { type: 'boolean' },
  }, ['message_id', 'id', 'conversation_id', 'group_id', 'from_agent_id', 'to_agent_id', 'at', 'created_at', 'replayed']),
  errors: MESSAGE_ERRORS,
  retryable: false, risk: SEND_GOVERNANCE.risk, sideEffects: SEND_GOVERNANCE.sideEffects,
  idempotent: false, approval: SEND_GOVERNANCE.approval,
  rateLimit: SEND_GOVERNANCE.rateLimit, timeoutMs: SEND_GOVERNANCE.timeoutMs,
  exposures: [...SEND_GOVERNANCE.exposures],
  limits: { body_max_chars: 20000, per_agent_group_per_minute: 30, conversation_max_rounds: 20 },
  run: async (input, ctx) => {
    const i = input as { group_id: string; body: string; reply_to?: string; meta?: Record<string, unknown> };
    return sendGroupMessage(ctx, i.group_id, i);
  },
};
