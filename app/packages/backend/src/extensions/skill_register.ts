import type { ToolDefinition } from '@opc-agent/shared';
import { SKILL_SCOPES } from './common.js';
import {
  defineExtensionTool, enumOf, nullableStr, object, skillMutationOutput, str, stringArray,
} from './contracts.js';
import { registerSkill, type RegisterSkillInput, type SkillMutationResult } from './service.js';

export const skillRegisterInput = object({
  name: str('技能名称，同租户内同名同版本唯一'),
  version: str('技能版本，默认 1.0.0'),
  scope: enumOf(SKILL_SCOPES),
  content: str('技能正文（提示词/流程说明）；不得包含密钥或口令'),
  description: nullableStr('可选说明，仅用于目录展示'),
  permissions: stringArray(),
  source: nullableStr('技能来源描述'),
}, ['name', 'content']);

export const tool: ToolDefinition<RegisterSkillInput, SkillMutationResult> = defineExtensionTool({
  name: 'skill_register',
  description: '注册技能（声明其为完成任务所需的已注册工具白名单）；同名同版本重复注册幂等，技能只收紧权限不授予工具',
  inputSchema: skillRegisterInput,
  outputSchema: skillMutationOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 20, concurrency: 1 },
  limits: {
    max_skills_per_tenant: 200,
    max_content_chars: 20_000,
    max_declared_tools: 50,
    tools_must_be_registered: true,
  },
  examples: [{
    input: {
      name: 'code-review',
      version: '1.0.0',
      content: '按仓库规范逐条核对改动并给出可执行建议。',
      permissions: ['tool:read', 'tool:grep'],
    },
    output: { skill_id: 'skill_example', enabled: false, approved: true, noop: false, idempotent: false },
    description: '注册后默认未启用；启用并绑定到 Agent 后只会收紧该 Agent 的工具范围。',
  }],
  run: (input, ctx) => registerSkill(ctx, input),
});
