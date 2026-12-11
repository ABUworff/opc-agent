import type { ToolDefinition } from '@opc-agent/shared';
import { updateGroup, contextFromTool } from './service.js';
import { idProperty, nameProperty, objectSchema, ORG_ERRORS, ORG_SHARD, orgGovernance } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'group_update', shard: ORG_SHARD, tier: 'specific', family: orgGovernance.family,
  description: '更新群名称、群规、拉人策略或归档状态；仅群 manager / org.manage / owner 可操作',
  inputSchema: objectSchema({
    group_id: idProperty('目标群 id'), name: nameProperty,
    rules: { type: 'object', additionalProperties: true, maxProperties: 100 },
    join_policy: { type: 'string', enum: ['manager', 'all', 'members', 'member'] },
    archived: { type: 'boolean' },
  }, ['group_id']),
  outputSchema: objectSchema({
    group_id: { type: 'string' }, name: { type: 'string' },
    rules: { type: 'object', additionalProperties: true }, join_policy: { type: 'string' },
    updated_at: { type: 'string' }, archived_at: { type: ['string', 'null'] },
  }, ['group_id', 'name', 'rules', 'join_policy', 'updated_at', 'archived_at']),
  errors: ORG_ERRORS,
  retryable: false, risk: 'medium', sideEffects: 'write', idempotent: true, approval: 'policy',
  rateLimit: { per_minute: 30, concurrency: 1 }, timeoutMs: orgGovernance.timeoutMs,
  exposures: [...orgGovernance.exposures], permissions: ['org.manage', 'group.manager'],
  run: async (input, ctx) => {
    const i = input as { group_id: string } & Parameters<typeof updateGroup>[2];
    return updateGroup(contextFromTool(ctx), i.group_id, {
      name: i.name, rules: i.rules, join_policy: i.join_policy, archived: i.archived,
    });
  },
};
