import type { ToolDefinition } from '@opc-agent/shared';
import { removeGroupMember, contextFromTool } from './service.js';
import { idProperty, objectSchema, ORG_ERRORS, ORG_SHARD, orgGovernance } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'group_remove_member', shard: ORG_SHARD, tier: 'specific', family: orgGovernance.family,
  description: '从群组移除成员（写 removed_at，不删除历史消息）；需要群 manager 或 org.manage',
  inputSchema: objectSchema({
    group_id: idProperty('目标群 id'), agent_id: idProperty('被移除的目标 Agent id'),
  }, ['group_id', 'agent_id']),
  outputSchema: objectSchema({
    group_id: { type: 'string' }, agent_id: { type: 'string' }, role: { type: 'string' },
    joined_at: { type: 'string' }, removed_at: { type: ['string', 'null'] },
  }, ['group_id', 'agent_id', 'role', 'joined_at', 'removed_at']),
  errors: ORG_ERRORS,
  retryable: false, risk: 'medium', sideEffects: 'write', idempotent: true, approval: 'policy',
  rateLimit: { per_minute: 60, concurrency: 1 }, timeoutMs: orgGovernance.timeoutMs,
  exposures: [...orgGovernance.exposures], permissions: ['org.manage', 'group.manager'],
  run: async (input, ctx) => {
    const i = input as { group_id: string; agent_id: string };
    return removeGroupMember(contextFromTool(ctx), i.group_id, i.agent_id);
  },
};
