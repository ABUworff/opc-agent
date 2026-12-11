/**
 * 扩展分片（技能/插件）共用的身份、权限与校验助手。
 *
 * 边界（对齐 AC-2 / AC-11 / NFR-1）：
 * - 所有查询强制带 tenant_id；跨租户目标统一按“不存在”处理，不形成存在性探测。
 * - 操作者身份只来自已鉴权 ctx，不接受 input.actor/created_by/owner 等入参。
 * - 管理动作需要 owner/admin/可信内部身份或显式 `extensions.manage` 授权；
 *   `plugin_trust` 更严格，只允许 owner/admin/可信内部身份。
 * - 敏感值（凭据、令牌、密码字段）不回显也不落库，错误只给规则编号。
 */
import type { ToolActor, ToolContext } from '@opc-agent/shared';
import { getDb } from '../data/db.js';
import { scanSensitiveValue } from '../agents/audit/sensitive.js';

export interface ExtensionContext {
  tenantId: string;
  sessionId?: string;
  actor?: ToolContext['actor'];
  agentId?: string | null;
  trustedInternal?: boolean;
}

export type SqlRow = Record<string, unknown>;

export const SKILL_SCOPES = ['tenant', 'agent'] as const;
export const INSTALL_STATUSES = ['pending_approval', 'installed', 'rejected'] as const;

export const MAX_SKILLS_PER_TENANT = 200;
export const MAX_PLUGINS_PER_TENANT = 100;
export const MAX_SKILL_CONTENT_CHARS = 20_000;
export const MAX_DECLARED_TOOLS = 50;
export const MAX_PAGE_SIZE = 100;

export function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

export function contextFromTool(ctx: ToolContext): ExtensionContext {
  return {
    tenantId: ctx.tenantId,
    sessionId: ctx.sessionId,
    actor: ctx.actor,
    agentId: ctx.agentId,
    trustedInternal: ctx.trustedInternal,
  };
}

export function actorOf(ctx: ExtensionContext): Pick<ToolActor, 'type' | 'id'> {
  if (ctx.actor) return { type: ctx.actor.type, id: ctx.actor.id };
  if (ctx.agentId) return { type: 'agent', id: ctx.agentId };
  return { type: 'system', id: 'internal' };
}

export function currentAgentId(ctx: ExtensionContext): string | null {
  if (ctx.actor?.type === 'agent') return ctx.actor.id;
  if (ctx.actor) return null;
  return ctx.agentId ?? null;
}

/** owner/admin/system/可信内部流程属于平台管理身份。 */
export function isPlatformManager(ctx: ExtensionContext): boolean {
  return ctx.trustedInternal === true
    || ctx.actor?.type === 'system'
    || ctx.actor?.type === 'owner'
    || ctx.actor?.type === 'admin';
}

/**
 * 权限来源兼容现有 platform schema：
 * - tool_grants.tool_name 可直接是 `extensions.manage` / `extensions.read` / `*`；
 * - 也可在任一已授权工具的 conditions.permissions/scopes/required_permissions 中声明。
 * 不修改 policy、shared 或数据库结构。
 */
export function hasExtensionsPermission(ctx: ExtensionContext, permission: string): boolean {
  if (isPlatformManager(ctx)) return true;
  const agentId = currentAgentId(ctx);
  if (!agentId) return false;
  const rows = getDb().sqlite.prepare(`
    SELECT tool_name, conditions FROM tool_grants
    WHERE tenant_id = ? AND agent_id = ? AND allowed = 1
  `).all(ctx.tenantId, agentId) as Array<{ tool_name: string; conditions: string }>;

  for (const row of rows) {
    if (row.tool_name === permission || row.tool_name === '*') return true;
    let conditions: Record<string, unknown> = {};
    try { conditions = JSON.parse(row.conditions || '{}') as Record<string, unknown>; } catch { /* 保守拒绝 */ }
    for (const value of [conditions.permissions, conditions.scopes, conditions.required_permissions]) {
      if (Array.isArray(value) && value.some((item) => item === permission || item === '*')) return true;
    }
    const extensions = conditions.extensions && typeof conditions.extensions === 'object'
      && !Array.isArray(conditions.extensions)
      ? conditions.extensions as Record<string, unknown>
      : {};
    const short = permission.split('.')[1] ?? permission;
    if (conditions[permission] === true || extensions[short] === true) return true;
  }
  return false;
}

export function requireExtensionRead(ctx: ExtensionContext): void {
  if (hasExtensionsPermission(ctx, 'extensions.read') || hasExtensionsPermission(ctx, 'extensions.manage')) return;
  fail('E_PERMISSION_DENIED', '查看扩展目录需要 extensions.read/extensions.manage 或 owner/admin 身份');
}

export function requireExtensionManage(ctx: ExtensionContext, message: string): void {
  if (hasExtensionsPermission(ctx, 'extensions.manage')) return;
  fail('E_PERMISSION_DENIED', message);
}

/** 信任属于 owner 决策，不接受 Agent 自我提权。 */
export function requireOwnerTrust(ctx: ExtensionContext): void {
  if (isPlatformManager(ctx)) return;
  fail('E_PERMISSION_DENIED', '插件的信任标志只能由 owner/admin 或可信内部身份设置');
}

export function requireActiveAgent(tenantId: string, agentId: string): SqlRow {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM agents
    WHERE id = ? AND tenant_id = ? AND archived_at IS NULL AND status = 'active'
  `).get(agentId, tenantId) as SqlRow | undefined;
  if (!row) fail('E_AGENT_NOT_FOUND', 'Agent 不存在、未激活、已归档或不属于当前租户');
  return row;
}

export function normalizeName(value: unknown): string {
  const name = String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 80) fail('E_INVALID_INPUT', '名称长度必须为 1..80');
  return name;
}

export function normalizeVersion(value: unknown): string {
  const version = String(value ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/.test(version)) {
    fail('E_INVALID_INPUT', 'version 必须是 1..32 位字母数字（可含 . _ + -），且以字母数字开头');
  }
  return version;
}

export function normalizeRequiredText(value: unknown, field: string, max: number): string {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) fail('E_INVALID_INPUT', `${field} 长度必须为 1..${max}`);
  return text;
}

export function normalizeLimit(value: number | undefined, fallback = 50): number {
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(value ?? fallback)));
}

export function normalizeOffset(value: number | undefined): number {
  return Math.max(0, Math.trunc(value ?? 0));
}

export function isoNow(): string {
  return new Date().toISOString();
}

/** SQLite 里 permissions/manifest 都是 JSON 文本；解析失败按空数组处理，不扩大权限。 */
export function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  try {
    const parsed = JSON.parse(String(value ?? '[]')) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(value ?? '{}')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

/** 技能正文/插件清单不得携带密钥、令牌或密码字段；命中只回报规则编号。 */
export function assertNoSensitiveExtensionInput(value: unknown): void {
  const findings = scanSensitiveValue(value)
    .filter((finding) => finding.category === 'credential' || finding.rule_id === 'SECRET_FIELD');
  if (!findings.length) return;
  const codes = [...new Set(findings.map((finding) => finding.rule_id))].join(',');
  fail('E_EXTENSION_SENSITIVE_BLOCKED', `输入命中敏感信息规则：${codes}；原值未入库`);
}
