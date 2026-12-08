import { ToolSearchInput } from '@opc-agent/shared';
import type { ToolDefinition } from '@opc-agent/shared';
import { listTools } from '../registry.js';

export const tool: ToolDefinition = {
  name: 'tool_search',
  shard: 'system',
  tier: 'system',
  description: '按关键词或分片查当前可用工具列表，避免 agent 乱调',
  inputSchema: ToolSearchInput,
  outputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['tools'],
    properties: { tools: { type: 'array', items: { type: 'object' } } },
    additionalProperties: false,
  },
  errors: [],
  retryable: true,
  run: async (input) => {
    const { keyword, shard } = input as { keyword?: string; shard?: string };
    const tools = listTools(keyword, shard).map((t) => ({
      name: t.name,
      shard: t.shard,
      tier: t.tier,
      description: t.description,
      retryable: t.retryable,
    }));
    return { tools };
  },
};
