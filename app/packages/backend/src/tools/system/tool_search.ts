import { ToolSearchInput } from '@opc-agent/shared';
import type { ToolDefinition } from '@opc-agent/shared';
import { listTools, listGrantedTools } from '../registry.js';

export const tool: ToolDefinition = {
  name: 'tool_search',
  shard: 'system',
  tier: 'system',
  description: '按关键词或分片查当前 Agent 已获授权的工具；内部系统可查完整目录',
  inputSchema: ToolSearchInput,
  outputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['tools'],
    properties: {
      tools: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name', 'description', 'risk', 'approval'],
          properties: {
            name: { type: 'string' }, shard: { type: 'string' }, tier: { type: 'string' },
            description: { type: 'string' }, retryable: { type: 'boolean' },
            family: { type: 'string' }, risk: { type: 'string' }, approval: { type: 'string' },
          },
        },
      },
    },
    additionalProperties: false,
  },
  errors: [{ code: 'E_AGENT_IDENTITY_REQUIRED', meaning: '缺少已认证 Agent 身份' }],
  retryable: true,
  exposures: ['agent', 'internal'],
  risk: 'low',
  sideEffects: 'read',
  idempotent: true,
  approval: 'none',
  run: async (input, ctx) => {
    const { keyword, shard } = input as { keyword?: string; shard?: string };
    const tools = ctx.agentId && !ctx.trustedInternal
      ? listGrantedTools(ctx.tenantId, ctx.agentId, keyword).filter((t) => !shard || t.shard === shard)
      : listTools(keyword, shard);
    return {
      tools: tools.map((t) => ({
        name: t.name,
        shard: t.shard,
        tier: t.tier,
        description: t.description,
        retryable: t.retryable,
        family: t.family ?? t.shard,
        risk: t.risk ?? 'low',
        approval: t.approval ?? 'policy',
      })),
    };
  },
};
