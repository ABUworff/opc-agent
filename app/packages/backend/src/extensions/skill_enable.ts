import type { ToolDefinition } from '@opc-agent/shared';
import { defineExtensionTool, object, skillStateOutput, str } from './contracts.js';
import { setSkillEnabled } from './service.js';

export const tool: ToolDefinition<{ skill_id: string }, unknown> = defineExtensionTool({
  name: 'skill_enable',
  description: '启用技能；启用前再次确认其声明的工具仍在注册表中，启用后对所有已绑定 Agent 立即生效',
  inputSchema: object({ skill_id: str('技能 id') }, ['skill_id']),
  outputSchema: skillStateOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 30, concurrency: 1 },
  limits: { requires_registered_tools: true },
  run: (input, ctx) => setSkillEnabled(ctx, input.skill_id, true),
});
