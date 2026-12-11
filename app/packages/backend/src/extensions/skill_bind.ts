import type { ToolDefinition } from '@opc-agent/shared';
import { defineExtensionTool, object, skillBindOutput, str } from './contracts.js';
import { bindSkill, type BindSkillResult } from './service.js';

export const tool: ToolDefinition<{ skill_id: string; agent_id: string }, BindSkillResult> = defineExtensionTool({
  name: 'skill_bind',
  description: '把已启用的技能绑定到 Agent；绑定只追加限制来源，不授予任何新工具（权限不放大）',
  inputSchema: object({
    skill_id: str('技能 id'),
    agent_id: str('目标 Agent id；必须存在、未归档且属于当前租户'),
  }, ['skill_id', 'agent_id']),
  outputSchema: skillBindOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 30, concurrency: 1 },
  limits: { grants_tools: false },
  run: (input, ctx) => bindSkill(ctx, input.skill_id, input.agent_id),
});
