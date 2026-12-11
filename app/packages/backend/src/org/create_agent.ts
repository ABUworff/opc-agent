import type { ToolDefinition } from '@opc-agent/shared';
import { createAgent, contextFromTool } from './service.js';
import { objectSchema, ORG_ERRORS, ORG_SHARD, orgGovernance } from './tool-contract.js';

export const tool: ToolDefinition = {
  name: 'create_agent',
  shard: ORG_SHARD,
  tier: 'specific',
  family: orgGovernance.family,
  description: '在当前租户创建 active Agent；默认不授予任何工具，创建动作需要老板审批，普通 Agent 还需 org.manage',
  inputSchema: objectSchema({
    name: { type: 'string', minLength: 1, maxLength: 80 },
    role: { type: 'string', minLength: 1, maxLength: 80 },
    department_id: { type: ['string', 'null'], maxLength: 128 },
    manager_id: { type: ['string', 'null'], maxLength: 128 },
    model: {
      type: 'object',
      properties: {
        provider_id: { type: 'string', maxLength: 128 },
        model: { type: 'string', maxLength: 160 },
      },
      additionalProperties: false,
    },
    tool_grants: { type: 'array', maxItems: 200, items: { type: 'string', minLength: 1, maxLength: 80 } },
    skill_ids: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 128 } },
    memory_scope: { type: 'string', enum: ['global', 'tenant', 'agent'], default: 'agent' },
    autonomy: { type: 'string', enum: ['low', 'normal', 'high'], default: 'low' },
    budget: {
      type: 'object',
      properties: {
        daily: { type: 'number', minimum: 0 },
        per_run: { type: 'number', minimum: 0 },
      },
      additionalProperties: false,
    },
    heartbeat: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        interval_min: { type: 'integer', minimum: 5, maximum: 1440 },
      },
      additionalProperties: false,
    },
    prompt: { type: 'string', maxLength: 20000 },
  }, ['name', 'role']),
  outputSchema: objectSchema({
    agent_id: { type: 'string' },
    name: { type: 'string' },
    status: { type: 'string', enum: ['active'] },
  }, ['agent_id', 'name', 'status']),
  errors: [...ORG_ERRORS, { code: 'E_APPROVAL_REQUIRED', meaning: '高风险创建 Agent 动作等待老板批准' }],
  retryable: false,
  risk: 'high',
  sideEffects: 'write',
  idempotent: false,
  approval: 'required',
  rateLimit: { per_minute: 6, concurrency: 1 },
  timeoutMs: orgGovernance.timeoutMs,
  exposures: [...orgGovernance.exposures],
  permissions: ['org.manage'],
  limits: { max_agents_per_tenant: 100, default_tool_grants: 0 },
  run: async (input, ctx) => createAgent(contextFromTool(ctx), input as Parameters<typeof createAgent>[1]),
};
