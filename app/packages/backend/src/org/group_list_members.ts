import type { ToolDefinition } from '@opc-agent/shared';
import { listGroupMembers, contextFromTool } from './service.js';
import { idProperty, limitProperty, objectSchema, offsetProperty, ORG_ERRORS, ORG_SHARD, orgGovernance } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'group_list_members', shard: ORG_SHARD, tier: 'specific', family: orgGovernance.family,
  description: '分页列出当前群未移除成员；群成员可读， include_removed 仅管理者可用',
  inputSchema: objectSchema({
    group_id: idProperty('目标群 id'), limit: limitProperty, offset: offsetProperty,
    include_removed: { type: 'boolean', default: false },
  }, ['group_id']),
  outputSchema: objectSchema({
    group_id: { type: 'string' },
    members: {
      type: 'array', items: {
        type: 'object',
        properties: {
          group_id: { type: 'string' }, agent_id: { type: 'string' }, role: { type: 'string' },
          joined_at: { type: 'string' }, removed_at: { type: ['string', 'null'] },
        },
        required: ['group_id', 'agent_id', 'role', 'joined_at', 'removed_at'], additionalProperties: false,
      },
    },
    total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' },
  }, ['group_id', 'members', 'total', 'limit', 'offset']),
  errors: ORG_ERRORS,
  retryable: true, risk: 'low', sideEffects: 'read', idempotent: true, approval: 'none',
  rateLimit: { per_minute: 120, concurrency: 2 }, timeoutMs: orgGovernance.timeoutMs,
  exposures: [...orgGovernance.exposures],
  run: async (input, ctx) => {
    const i = input as { group_id: string; limit?: number; offset?: number; include_removed?: boolean };
    return listGroupMembers(contextFromTool(ctx), i.group_id, i);
  },
};
