/**
 * 扩展（技能/插件）工具的显式 draft-07 契约、错误目录与治理元数据。
 *
 * 每个工具都必须有：
 * - `$schema` + `type: 'object'` 的输入/输出契约（additionalProperties 显式声明）；
 * - 非空 errors 数组（错误码真实出现在 run 的失败路径里）；
 * - risk/sideEffects/idempotent/approval/rateLimit/timeoutMs/exposures/permissions/limits。
 */
import type { ToolContext, ToolDefinition } from '@opc-agent/shared';
import type { ExtensionContext } from './common.js';
import { contextFromTool, INSTALL_STATUSES, SKILL_SCOPES } from './common.js';

export const D7 = 'http://json-schema.org/draft-07/schema#';

export type JsonSchema = Record<string, unknown>;

export function object(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return {
    $schema: D7,
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  };
}

/** 嵌套对象不带 $schema，但同样显式 type=object/additionalProperties=false。 */
function nested(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const nestedObject = nested;

export const str = (description?: string): JsonSchema =>
  ({ type: 'string', ...(description ? { description } : {}) });
export const nullableStr = (description?: string): JsonSchema =>
  ({ type: ['string', 'null'], ...(description ? { description } : {}) });
export const bool = (description?: string): JsonSchema =>
  ({ type: 'boolean', ...(description ? { description } : {}) });
export const integer = (minimum = 0, maximum?: number): JsonSchema => ({
  type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }),
});
export const stringArray = (): JsonSchema => ({ type: 'array', items: str(), uniqueItems: true });
export const enumOf = (values: readonly string[]): JsonSchema => ({ type: 'string', enum: [...values] });

export const EXTENSION_SHARD = 'extensions' as unknown as ToolDefinition['shard'];
export const EXTENSION_EXPOSURES: NonNullable<ToolDefinition['exposures']> = ['agent', 'internal', 'http'];

export const EXTENSION_ERRORS = [
  { code: 'E_INVALID_INPUT', meaning: '名称、版本、正文或分页参数不合法' },
  { code: 'E_PERMISSION_DENIED', meaning: '缺少 extensions.manage/extensions.read 或非 owner/admin 身份' },
  { code: 'E_AGENT_IDENTITY_REQUIRED', meaning: '缺少已鉴权的 Agent/owner 身份' },
  { code: 'E_AGENT_NOT_FOUND', meaning: '目标 Agent 不存在、未激活、已归档或跨租户' },
  { code: 'E_SKILL_NOT_FOUND', meaning: '技能不存在、已归档或跨租户' },
  { code: 'E_SKILL_NOT_ENABLED', meaning: '技能未启用或未批准，不能绑定' },
  { code: 'E_SKILL_LIMIT_EXCEEDED', meaning: '未归档技能达到每租户 200 个上限' },
  { code: 'E_PLUGIN_NOT_FOUND', meaning: '插件不存在、已归档或跨租户' },
  { code: 'E_PLUGIN_NOT_APPROVED', meaning: '插件安装未获审批通过，不能启用' },
  { code: 'E_PLUGIN_APPROVAL_PENDING', meaning: '插件安装审批尚未决定' },
  { code: 'E_PLUGIN_APPROVAL_NOT_APPROVED', meaning: '插件安装审批已被拒绝或过期' },
  { code: 'E_PLUGIN_APPROVAL_INVALID', meaning: '审批记录与插件/动作不匹配或不可认领' },
  { code: 'E_PLUGIN_NOT_INSTALLED', meaning: '插件尚未完成安装落地' },
  { code: 'E_PLUGIN_NOT_TRUSTED', meaning: '插件未被 owner 显式信任，不能启用' },
  { code: 'E_PLUGIN_NOT_ENABLED', meaning: '插件未启用，不能绑定到 Agent' },
  { code: 'E_PLUGIN_LIMIT_EXCEEDED', meaning: '未归档插件达到每租户 100 个上限' },
  { code: 'E_EXTENSION_UNKNOWN_TOOL', meaning: '声明的工具/权限不在当前注册表中' },
  { code: 'E_EXTENSION_PERMISSION_WIDENING', meaning: '声明通配权限或超出已声明工具范围' },
  { code: 'E_EXTENSION_IDEMPOTENT_CONFLICT', meaning: '同名同版本已存在但内容/权限不同' },
  { code: 'E_EXTENSION_SENSITIVE_BLOCKED', meaning: '输入命中敏感信息规则，原值未入库' },
] as const;

/* ------------------------------ 实体契约 ------------------------------ */

const skillProperties: Record<string, JsonSchema> = {
  id: str(),
  skill_id: str(),
  name: str(),
  version: str(),
  scope: enumOf(SKILL_SCOPES),
  content: str(),
  permissions: stringArray(),
  tools: stringArray(),
  source: nullableStr(),
  enabled: bool(),
  approved: bool(),
  created_at: str(),
  updated_at: str(),
};
export const skillEntity = nested(skillProperties, Object.keys(skillProperties));

const manifestProperties: Record<string, JsonSchema> = {
  description: nullableStr(),
  entry: nullableStr(),
  capabilities: stringArray(),
  tools: stringArray(),
  permissions: stringArray(),
  code_loaded: bool(),
};
export const pluginManifest = nested(manifestProperties, Object.keys(manifestProperties));

const pluginProperties: Record<string, JsonSchema> = {
  id: str(),
  plugin_id: str(),
  name: str(),
  version: str(),
  source: str(),
  description: nullableStr(),
  manifest: pluginManifest,
  permissions: stringArray(),
  tools: stringArray(),
  trusted: bool(),
  approved: bool(),
  enabled: bool(),
  install_status: enumOf(INSTALL_STATUSES),
  approval_id: nullableStr(),
  created_at: str(),
  updated_at: str(),
};
export const pluginEntity = nested(pluginProperties, Object.keys(pluginProperties));

/* ------------------------------ 工具输出契约 ------------------------------ */

export const skillMutationOutput = object({
  skill_id: str(),
  skill: skillEntity,
  enabled: bool(),
  approved: bool(),
  noop: bool(),
  idempotent: bool(),
}, ['skill_id', 'skill', 'enabled', 'approved', 'noop', 'idempotent']);

export const skillListOutput = object({
  skills: { type: 'array', items: skillEntity },
  total: integer(),
  limit: integer(1),
  offset: integer(),
}, ['skills', 'total', 'limit', 'offset']);

export const skillStateOutput = object({
  skill_id: str(),
  skill: skillEntity,
  enabled: bool(),
  approved: bool(),
  noop: bool(),
}, ['skill_id', 'skill', 'enabled', 'approved', 'noop']);

export const skillBindOutput = object({
  skill_id: str(),
  agent_id: str(),
  bound: bool(),
  noop: bool(),
}, ['skill_id', 'agent_id', 'bound', 'noop']);

export const skillUnbindOutput = object({
  skill_id: str(),
  agent_id: str(),
  revoked: bool(),
  noop: bool(),
}, ['skill_id', 'agent_id', 'revoked', 'noop']);

export const pluginInstallOutput = object({
  plugin_id: str(),
  plugin: pluginEntity,
  install_status: enumOf(INSTALL_STATUSES),
  approval_id: str(),
  noop: bool(),
}, ['plugin_id', 'plugin', 'install_status', 'approval_id', 'noop']);

export const pluginInstallApplyOutput = object({
  plugin_id: str(),
  plugin: pluginEntity,
  install_status: enumOf(INSTALL_STATUSES),
  approval_id: str(),
  noop: bool(),
  idempotent: bool(),
}, ['plugin_id', 'plugin', 'install_status', 'approval_id', 'noop', 'idempotent']);

export const pluginStateOutput = object({
  plugin_id: str(),
  plugin: pluginEntity,
  install_status: enumOf(INSTALL_STATUSES),
  approved: bool(),
  trusted: bool(),
  enabled: bool(),
  revoked_agents: integer(),
  noop: bool(),
}, ['plugin_id', 'plugin', 'install_status', 'approved', 'trusted', 'enabled', 'revoked_agents', 'noop']);

export const pluginBindOutput = object({
  plugin_id: str(),
  agent_id: str(),
  granted: stringArray(),
  already: stringArray(),
  preexisting: stringArray(),
  noop: bool(),
}, ['plugin_id', 'agent_id', 'granted', 'already', 'preexisting', 'noop']);

export const pluginUnbindOutput = object({
  plugin_id: str(),
  agent_id: str(),
  revoked: stringArray(),
  noop: bool(),
}, ['plugin_id', 'agent_id', 'revoked', 'noop']);

export const pluginListOutput = object({
  plugins: { type: 'array', items: pluginEntity },
  total: integer(),
  limit: integer(1),
  offset: integer(),
}, ['plugins', 'total', 'limit', 'offset']);

/* ------------------------------ 定义助手 ------------------------------ */

export interface ExtensionToolSpec<I, O> {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  risk?: 'low' | 'medium' | 'high';
  sideEffects?: 'none' | 'read' | 'write' | 'external' | 'execution';
  idempotent?: boolean;
  approval?: 'none' | 'required' | 'policy';
  rateLimit?: { per_minute: number; concurrency?: number };
  timeoutMs?: number;
  permissions?: string[];
  limits?: Record<string, number | string | boolean>;
  examples?: Array<{ input: unknown; output?: unknown; description?: string }>;
  read?: boolean;
  run: (input: I, ctx: ExtensionContext) => O | Promise<O>;
}

export function defineExtensionTool<I, O>(spec: ExtensionToolSpec<I, O>): ToolDefinition<I, O> {
  const read = spec.read === true;
  const timeoutMs = spec.timeoutMs ?? 10_000;
  return {
    name: spec.name,
    shard: EXTENSION_SHARD,
    tier: 'specific',
    family: spec.name.startsWith('skill_') ? 'skills' : 'plugins',
    description: spec.description,
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    errors: [...EXTENSION_ERRORS],
    retryable: read,
    risk: spec.risk ?? (read ? 'low' : 'medium'),
    sideEffects: spec.sideEffects ?? (read ? 'read' : 'write'),
    idempotent: spec.idempotent ?? read,
    approval: spec.approval ?? 'none',
    rateLimit: spec.rateLimit ?? { per_minute: read ? 60 : 30, concurrency: 1 },
    timeoutMs,
    exposures: [...EXTENSION_EXPOSURES],
    permissions: spec.permissions ?? [read ? 'extensions.read' : 'extensions.manage'],
    limits: spec.limits ?? { timeoutMs },
    ...(spec.examples ? { examples: spec.examples } : {}),
    run: async (input: I, ctx: ToolContext) => spec.run(input, contextFromTool(ctx)),
  };
}
