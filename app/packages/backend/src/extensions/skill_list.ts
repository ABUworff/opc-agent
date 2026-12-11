import type { ToolDefinition } from '@opc-agent/shared';
import { SKILL_SCOPES } from './common.js';
import {
  bool, defineExtensionTool, enumOf, integer, object, skillListOutput, str,
} from './contracts.js';
import { listSkills, type ListSkillsInput } from './service.js';

export const tool: ToolDefinition<ListSkillsInput, unknown> = defineExtensionTool({
  name: 'skill_list',
  description: '分页查询当前租户技能（含声明的工具白名单、启用/批准状态）；跨租户不可见',
  inputSchema: object({
    skill_id: str(),
    name: str(),
    scope: enumOf(SKILL_SCOPES),
    enabled: bool(),
    approved: bool(),
    include_archived: bool(),
    limit: integer(1, 100),
    offset: integer(0),
  }),
  outputSchema: skillListOutput,
  read: true,
  rateLimit: { per_minute: 60, concurrency: 1 },
  limits: { max_page_size: 100 },
  run: (input, ctx) => listSkills(ctx, input),
});
