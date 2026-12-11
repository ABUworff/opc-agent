/** org 工具共用的显式 draft-07 构造器与错误目录。 */
import type { ToolDefinition } from '@opc-agent/shared';

export const DRAFT_07 = 'http://json-schema.org/draft-07/schema#' as const;

export function objectSchema(
  properties: Record<string, unknown>,
  required: string[] = [],
  additionalProperties: boolean = false,
): Record<string, unknown> {
  return { $schema: DRAFT_07, type: 'object', properties, required, additionalProperties };
}

export const idProperty = (description = '实体 id') => ({ type: 'string', minLength: 1, maxLength: 128, description });
export const nameProperty = { type: 'string', minLength: 1, maxLength: 80 };
export const limitProperty = { type: 'integer', minimum: 1, maximum: 100, default: 50 };
export const offsetProperty = { type: 'integer', minimum: 0, default: 0 };

export const ORG_ERRORS = [
  { code: 'E_INVALID_INPUT', meaning: '输入字段、名称或 JSON 对象不合法' },
  { code: 'E_FORBIDDEN', meaning: '当前身份无权执行组织/群管理操作' },
  { code: 'E_AGENT_IDENTITY_REQUIRED', meaning: '缺少已认证 Agent 身份' },
  { code: 'E_AGENT_NOT_FOUND', meaning: '目标 Agent 不存在、未激活、已归档或跨租户' },
  { code: 'E_AGENT_NAME_CONFLICT', meaning: '同租户 Agent 名称重复' },
  { code: 'E_AGENT_LIMIT_EXCEEDED', meaning: '未归档 Agent 达到每租户 100 个上限' },
  { code: 'E_DEPARTMENT_NOT_FOUND', meaning: '部门不存在、已归档或跨租户' },
  { code: 'E_DEPARTMENT_NAME_CONFLICT', meaning: '同租户未归档部门名称重复' },
  { code: 'E_DEPARTMENT_LIMIT_EXCEEDED', meaning: '未归档部门达到每租户 100 个上限' },
  { code: 'E_GROUP_NOT_FOUND', meaning: '群组不存在、已归档或跨租户' },
  { code: 'E_GROUP_LIMIT_EXCEEDED', meaning: '未归档群组达到每租户 200 个上限' },
  { code: 'E_GROUP_MEMBER_NOT_FOUND', meaning: '目标成员不在群中' },
  { code: 'E_GROUP_MEMBER_REQUIRED', meaning: '操作者不是群成员或已被移出群' },
  { code: 'E_SKILL_NOT_FOUND', meaning: '技能不存在、不可用或跨租户' },
  { code: 'E_SENSITIVE_INPUT_BLOCKED', meaning: '组织档案或群规命中敏感信息规则，原值未入库' },
];

export const ORG_SHARD = 'org' as unknown as ToolDefinition['shard'];
export const ORG_EXPOSURES: NonNullable<ToolDefinition['exposures']> = ['agent', 'internal', 'http'];

export const orgGovernance = {
  family: 'org',
  exposures: ORG_EXPOSURES,
  timeoutMs: 15_000,
} as const;
