import { SendMessageInput } from '@opc-agent/shared';
import type { ToolDefinition } from '@opc-agent/shared';
import { bus } from '../../session/bus.js';

export const tool: ToolDefinition = {
  name: 'send_message',
  shard: 'system',
  tier: 'system',
  description: '进程内消息总线投递：写 events 表并 emit 给订阅者',
  inputSchema: SendMessageInput,
  outputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['session_id', 'type', 'at'],
    properties: {
      session_id: { type: 'string' },
      type: { type: 'string' },
      at: { type: 'string' },
    },
    additionalProperties: false,
  },
  errors: [{ code: 'E_DB_NOT_INITIALIZED', meaning: '数据库未初始化' }],
  retryable: true,
  run: async (input) => {
    const { session_id, tenant_id, type, payload } = input as {
      session_id: string; tenant_id: string; type: string; payload: unknown;
    };
    const msg = bus.emitEvent(session_id, tenant_id, type, payload);
    return { session_id: msg.session_id, type: msg.type, at: msg.at };
  },
};
