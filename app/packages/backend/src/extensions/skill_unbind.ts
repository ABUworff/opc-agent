import type { ToolDefinition } from '@opc-agent/shared';
import { defineExtensionTool, object, skillUnbindOutput, str } from './contracts.js';
import { unbindSkill, type UnbindSkillResult } from './service.js';

export const tool: ToolDefinition<{ skill_id: string; agent_id: string }, UnbindSkillResult> = defineExtensionTool({
  name: 'skill_unbind',
  description: '解除技能与 Agent 的绑定；解绑幂等，立即停止该技能对该 Agent 的工具范围限制',
  inputSchema: object({
    skill_id: str('技能 id'),
    agent_id: str('目标 Agent id'),
  }, ['skill_id', 'agent_id']),
  outputSchema: skillUnbindOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 30, concurrency: 1 },
  limits: { revokes: 'skill_binding_only' },
  run: (input, ctx) => unbindSkill(ctx, input.skill_id, input.agent_id),
});
