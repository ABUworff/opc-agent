import type { ToolDefinition } from '@opc-agent/shared';
import { addGroupMember, contextFromTool } from './service.js';
import { idProperty, objectSchema, ORG_ERRORS, ORG_SHARD, orgGovernance } from './tool-contract.js';

const output = {
  group_id: { type: 'string' }, agent_id: { type: 'string' }, role: { type: 'string', enum: ['member', 'manager'] },
  joined_at: { type: 'string' }, removed_at: { type: ['string', 'null'] },
};

export const tool: ToolDefinition = {
  name: 'group_add_member', shard: ORG_SHARD, tier: 'specific', family: orgGovernance.family,
  description: '把同租户 active Agent 加入群组或恢复其成员资格；仅群 manager 或 org.manage 可操作',
  inputSchema: objectSchema({
    group_id: idProperty('目标群 id'), agent_id: idProperty('被添加的目标 Agent id'),
    role: { type: 'string', enum: ['member', 'manager'], default: 'member' },
  }, ['group_id', 'agent_id']),
  outputSchema: objectSchema(output, ['group_id', 'agent_id', 'role', 'joined_at', 'removed_at']),
  errors: ORG_ERRORS,
  retryable: false, risk: 'medium', sideEffects: 'write', idempotent: true, approval: 'policy',
  rateLimit: { per_minute: 60, concurrency: 1 }, timeoutMs: orgGovernance.timeoutMs,
  exposures: [...orgGovernance.exposures], permissions: ['org.manage', 'group.manager'],
  run: async (input, ctx) => {
    const i = input as { group_id: string; agent_id: string; role?: 'member' | 'manager' };
    return addGroupMember(contextFromTool(ctx), i.group_id, i.agent_id, i.role ?? 'member');
  },
};
