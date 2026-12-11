/** communication 工具共用 draft-07 契约片段。 */
import { objectSchema, DRAFT_07 } from '../org/tool-contract.js';
import type { ToolDefinition } from '@opc-agent/shared';
import { communicationErrorCodes } from './service.js';

export { objectSchema, DRAFT_07 };

export const COMMUNICATION_SHARD = 'communication' as unknown as ToolDefinition['shard'];

export const MESSAGE_ERRORS = communicationErrorCodes().map((code) => ({
  code,
  meaning: code === 'E_CONVERSATION_LOOP'
    ? '同一对 Agent 连续往返达到 20 轮，需第三方发言或人工介入'
    : code === 'E_MESSAGE_RATE_LIMITED'
      ? '同一 Agent 在同一群/会话超过 30 条/分钟'
      : '消息读取、发送、已读或会话校验失败',
}));

export const MESSAGE_PROPERTIES = {
  message_id: { type: 'string' }, id: { type: 'string' },
  conversation_id: { type: ['string', 'null'] }, group_id: { type: ['string', 'null'] },
  from_agent_id: { type: ['string', 'null'] }, sender_agent_id: { type: ['string', 'null'] },
  to_agent_id: { type: ['string', 'null'] }, body: { type: 'string' },
  meta: { type: 'object', additionalProperties: true }, reply_to: { type: ['string', 'null'] },
  at: { type: 'string' }, created_at: { type: 'string' },
};

export const MESSAGE_REQUIRED = [
  'message_id', 'id', 'conversation_id', 'group_id', 'from_agent_id', 'sender_agent_id',
  'to_agent_id', 'body', 'meta', 'reply_to', 'at', 'created_at',
];

export const pageInput = {
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
  offset: { type: 'integer', minimum: 0, default: 0 },
  before: { type: 'string', maxLength: 128, description: '游标消息 id，取更早消息' },
  before_id: { type: 'string', maxLength: 128, description: 'before 的别名' },
  before_at: { type: 'string', description: 'ISO 8601 时间' },
  after_at: { type: 'string', description: 'ISO 8601 时间' },
};

export const SEND_GOVERNANCE = {
  family: 'communication',
  risk: 'medium' as const,
  sideEffects: 'write' as const,
  approval: 'none' as const,
  timeoutMs: 15_000,
  exposures: ['agent', 'internal', 'http'] as Array<'agent' | 'internal' | 'http'>,
  rateLimit: { per_minute: 60, concurrency: 1 },
};
