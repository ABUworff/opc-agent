import { TraceWriteToolInput } from '@opc-agent/shared';
import type { ToolDefinition, Shard } from '@opc-agent/shared';
import { writeTrace } from '../../trace/tracer.js';

export const tool: ToolDefinition = {
  name: 'trace_write',
  shard: 'system',
  tier: 'system',
  description: '写一条全量 trace（SQLite + JSONL 旁挂），系统工具重试 2 次必须成功',
  inputSchema: TraceWriteToolInput,
  outputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['ok'],
    properties: { ok: { type: 'boolean' }, at: { type: 'string' } },
    additionalProperties: false,
  },
  errors: [{ code: 'E_DB_NOT_INITIALIZED', meaning: '数据库未初始化' }],
  retryable: true,
  run: async (input) => {
    const i = input as Parameters<typeof writeTrace>[0];
    const rec = writeTrace({ ...i, shard: i.shard as Shard });
    return { ok: true, at: rec.at };
  },
};
