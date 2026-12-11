import type { ToolDefinition } from '@opc-agent/shared';
import { createGroup, contextFromTool } from './service.js';
import { nameProperty, objectSchema, ORG_ERRORS, ORG_SHARD, orgGovernance } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'create_group',
  shard: ORG_SHARD,
  tier: 'specific',
  family: orgGovernance.family,
  description: '创建部门群或自定义协作群；已认证 Agent 自动成为群 manager，每租户最多 200 个未归档群',
  inputSchema: objectSchema({
    name: nameProperty,
    kind: { type: 'string', enum: ['department', 'custom'], default: 'custom' },
    rules: { type: 'object', additionalProperties: true, maxProperties: 100 },
    join_policy: { type: 'string', enum: ['manager', 'all', 'members', 'member'], default: 'manager' },
    department_id: { type: 'string', maxLength: 128 },
  }, ['name']),
  outputSchema: objectSchema({
    group_id: { type: 'string' },
    name: { type: 'string' },
    kind: { type: 'string' },
    role: { type: 'string' },
    created_at: { type: 'string' },
  }, ['group_id', 'name', 'kind', 'role', 'created_at']),
  errors: ORG_ERRORS,
  retryable: false,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: false,
  approval: 'policy',
  rateLimit: { per_minute: 20, concurrency: 1 },
  timeoutMs: orgGovernance.timeoutMs,
  exposures: [...orgGovernance.exposures],
  permissions: ['org.group.create'],
  limits: { max_groups_per_tenant: 200, creator_role: 'manager' },
  run: async (input, ctx) => createGroup(contextFromTool(ctx), input as Parameters<typeof createGroup>[1]),
};
