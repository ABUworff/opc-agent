import type { ToolDefinition } from '@opc-agent/shared';
import { defineExtensionTool, object, skillStateOutput, str } from './contracts.js';
import { setSkillEnabled } from './service.js';

export const tool: ToolDefinition<{ skill_id: string }, unknown> = defineExtensionTool({
  name: 'skill_disable',
  description: '停用技能；立即解除该技能对所有 Agent 的工具范围限制（不再作为限制来源生效）',
  inputSchema: object({ skill_id: str('技能 id') }, ['skill_id']),
  outputSchema: skillStateOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 30, concurrency: 1 },
  limits: { affects_bound_agents: true },
  run: (input, ctx) => setSkillEnabled(ctx, input.skill_id, false),
});
