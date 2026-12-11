/**
 * 技能与插件真实服务（AC-11 / FR-10 / TR-9.1 / TR-9.2）。
 *
 * 设计约束：
 * - 所有读写强制 tenant_id；跨租户与不存在统一为 *_NOT_FOUND，不做存在性区分。
 * - 插件安装只登记 pending 记录 + 审批中心 pending 审批，绝不执行任何插件代码；
 *   只有 owner 决定批准的审批被 `plugin_install_apply` 认领后，install_status 才变 installed。
 * - 默认不信任：`plugin_enable` 同时要求 approved + installed + trusted，trusted 只能由
 *   owner/admin/可信内部身份通过 `plugin_trust` 设置。
 * - 权限不放大：技能/插件声明的工具与权限必须存在于当前注册表；权限必须落在已声明工具范围内，
 *   禁止 `*`。绑定只会写 tool_grants 里带 `source: plugin` 标记的行，禁用/解绑只撤销这些行。
 * - 不实现运行时任意代码热加载：manifest 里的 entry 只是元数据，`code_loaded` 恒为 false。
 */
import { getDb, tx } from '../data/db.js';
import { emitPlatformEvent, newId, recordAudit } from '../data/platform-repository.js';
import { toolNames } from '../tools/registry.js';
import {
  ApprovalError,
  claimApprovalExecution,
  completeApprovalExecution,
  getApproval,
  requestManualApproval,
  type ClaimApprovalExecutionResult,
} from '../approvals/approval-service.js';
import {
  assertNoSensitiveExtensionInput,
  currentAgentId,
  actorOf,
  fail,
  isoNow,
  normalizeLimit,
  normalizeName,
  normalizeOffset,
  normalizeRequiredText,
  normalizeVersion,
  parseJsonObject,
  parseStringArray,
  requireActiveAgent,
  requireExtensionManage,
  requireExtensionRead,
  requireOwnerTrust,
  SKILL_SCOPES,
  MAX_DECLARED_TOOLS,
  MAX_PLUGINS_PER_TENANT,
  MAX_SKILL_CONTENT_CHARS,
  MAX_SKILLS_PER_TENANT,
  type ExtensionContext,
  type SqlRow,
} from './common.js';

const PLUGIN_INSTALL_ACTION = 'plugin.install';
const PLUGIN_SOURCE_MARKER = '%"source":"plugin"%';

function db(): ReturnType<typeof getDb>['sqlite'] {
  return getDb().sqlite;
}

function registeredTools(): Set<string> {
  return new Set(toolNames());
}

/* ------------------------------ 声明校验 ------------------------------ */

/**
 * 声明的工具必须全部已注册；禁止通配。接受 `read` 与 `tool:read` 两种写法，
 * 统一返回裸工具名（落库时由 canonicalizePermissions 归一化为 `tool:<name>`）。
 */
export function assertRegisteredTools(
  declared: string[] | undefined,
  label: string,
  required = false,
): string[] {
  const unique = [...new Set((declared ?? []).map((value) => String(value).trim()).filter(Boolean))];
  if (!unique.length) {
    // 纯提示类技能可以不声明工具（也不授予任何工具）；插件必须声明它要授予的工具。
    if (required) fail('E_EXTENSION_UNKNOWN_TOOL', `${label} 必须至少声明一个已注册工具`);
    return [];
  }
  if (unique.length > MAX_DECLARED_TOOLS) {
    fail('E_EXTENSION_PERMISSION_WIDENING', `${label} 最多声明 ${MAX_DECLARED_TOOLS} 个工具`);
  }
  const registered = registeredTools();
  const names = new Set<string>();
  for (const value of unique) {
    if (value.includes('*')) fail('E_EXTENSION_PERMISSION_WIDENING', `${label} 不允许声明通配能力`);
    const toolName = value.startsWith('tool:') ? value.slice(5) : value;
    if (!registered.has(toolName)) fail('E_EXTENSION_UNKNOWN_TOOL', `${label} 声明的工具未注册：${value}`);
    names.add(toolName);
  }
  return [...names].sort();
}

/** 权限必须落在已声明工具范围内，并归一化为 policy 认识的 `tool:<name>` 形式。 */
export function canonicalizePermissions(
  declared: string[] | undefined,
  declaredTools: string[],
  label: string,
): string[] {
  const allowed = new Set(declaredTools);
  const out = new Set<string>();
  for (const raw of declared ?? []) {
    const value = String(raw).trim();
    if (!value) continue;
    if (value.includes('*')) {
      fail('E_EXTENSION_PERMISSION_WIDENING', `${label} 不允许声明通配权限或能力`);
    }
    const toolName = value.startsWith('tool:') ? value.slice(5) : value;
    if (!allowed.has(toolName)) {
      fail('E_EXTENSION_PERMISSION_WIDENING', `${label} 声明的权限 ${value} 超出已声明工具范围`);
    }
    out.add(`tool:${toolName}`);
  }
  return [...out].sort();
}

/* ------------------------------ 技能视图 ------------------------------ */

export interface SkillView {
  id: string;
  skill_id: string;
  name: string;
  version: string;
  scope: string;
  content: string;
  permissions: string[];
  tools: string[];
  source: string | null;
  enabled: boolean;
  approved: boolean;
  created_at: string;
  updated_at: string;
}

function toSkillView(row: SqlRow): SkillView {
  const id = String(row.id);
  const permissions = parseStringArray(row.permissions);
  const scope = String(row.scope);
  return {
    id,
    skill_id: id,
    name: String(row.name),
    version: String(row.version),
    scope: SKILL_SCOPES.includes(scope as typeof SKILL_SCOPES[number]) ? scope : 'tenant',
    content: String(row.content),
    permissions,
    tools: permissions.map((value) => (value.startsWith('tool:') ? value.slice(5) : value)),
    source: row.source === null || row.source === undefined ? null : String(row.source),
    enabled: Number(row.enabled) === 1,
    approved: Number(row.approved) === 1,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function requireSkill(tenantId: string, skillId: string): SqlRow {
  const row = db().prepare(`
    SELECT * FROM skills WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(skillId, tenantId) as SqlRow | undefined;
  if (!row) fail('E_SKILL_NOT_FOUND', '技能不存在、已归档或不属于当前租户');
  return row;
}

function assertSkillToolsStillRegistered(view: SkillView): void {
  const registered = registeredTools();
  for (const tool of view.tools) {
    if (!registered.has(tool)) {
      fail('E_EXTENSION_UNKNOWN_TOOL', `技能声明的工具已不在注册表中：${tool}`);
    }
  }
}

export interface RegisterSkillInput {
  name: string;
  version?: string;
  scope?: string;
  content: string;
  description?: string | null;
  permissions?: string[];
  source?: string | null;
}

export interface SkillMutationResult {
  skill_id: string;
  skill: SkillView;
  enabled: boolean;
  approved: boolean;
  noop: boolean;
  idempotent: boolean;
}

export function registerSkill(ctx: ExtensionContext, input: RegisterSkillInput): SkillMutationResult {
  requireExtensionManage(ctx, '注册技能需要 extensions.manage 或 owner/admin 身份');
  const name = normalizeName(input.name);
  const version = normalizeVersion(input.version ?? '1.0.0');
  const scope = String(input.scope ?? 'tenant');
  if (!SKILL_SCOPES.includes(scope as typeof SKILL_SCOPES[number])) {
    fail('E_INVALID_INPUT', `scope 只能是 ${SKILL_SCOPES.join('/')}`);
  }
  const content = String(input.content ?? '').trim();
  if (!content) fail('E_INVALID_INPUT', 'content 不能为空');
  if (content.length > MAX_SKILL_CONTENT_CHARS) {
    fail('E_INVALID_INPUT', `content 最长 ${MAX_SKILL_CONTENT_CHARS} 字符`);
  }
  // 技能的 permissions 就是它声明的工具范围；只允许已注册工具，且不放大任何已有授权。
  const declaredTools = assertRegisteredTools(input.permissions ?? [], '技能 permissions');
  const permissions = canonicalizePermissions(input.permissions, declaredTools, '技能 permissions');
  assertNoSensitiveExtensionInput({ name, content, description: input.description, permissions });

  const existing = db().prepare(`
    SELECT * FROM skills WHERE tenant_id = ? AND name = ? AND version = ?
  `).get(ctx.tenantId, name, version) as SqlRow | undefined;
  const at = isoNow();
  const actor = actorOf(ctx);

  if (existing) {
    const current = toSkillView(existing);
    const sameContent = current.content === content;
    const samePermissions = JSON.stringify(current.permissions) === JSON.stringify(permissions);
    if (existing.archived_at) {
      // 已归档技能重新注册：恢复而不是新建，避免同名同版本唯一键冲突。
      tx(() => {
        db().prepare(`
          UPDATE skills SET content = ?, permissions = ?, scope = ?, source = ?, enabled = 0,
            approved = 1, archived_at = NULL, updated_at = ?
          WHERE id = ? AND tenant_id = ?
        `).run(content, JSON.stringify(permissions), scope, input.source ?? null, at,
          String(existing.id), ctx.tenantId);
        recordAudit({
          tenantId: ctx.tenantId, actor, action: 'skill.registered', entityType: 'skill',
          entityId: String(existing.id), summary: `恢复技能 ${name}@${version}`,
          detail: { version, tools: declaredTools, restored: true }, risk: 'medium',
        });
        emitPlatformEvent(ctx.tenantId, 'skill.registered', {
          skill_id: String(existing.id), name, version, enabled: false, approved: true, at,
        });
      });
      const restored = toSkillView(requireSkill(ctx.tenantId, String(existing.id)));
      return { skill_id: restored.skill_id, skill: restored, enabled: restored.enabled, approved: restored.approved, noop: false, idempotent: false };
    }
    if (!sameContent || !samePermissions) {
      fail('E_EXTENSION_IDEMPOTENT_CONFLICT', '同名同版本技能已存在，但正文或权限声明不同');
    }
    return {
      skill_id: current.skill_id, skill: current, enabled: current.enabled,
      approved: current.approved, noop: true, idempotent: true,
    };
  }

  const count = Number((db().prepare(`
    SELECT COUNT(*) AS n FROM skills WHERE tenant_id = ? AND archived_at IS NULL
  `).get(ctx.tenantId) as { n: number }).n);
  if (count >= MAX_SKILLS_PER_TENANT) {
    fail('E_SKILL_LIMIT_EXCEEDED', `每租户最多 ${MAX_SKILLS_PER_TENANT} 个未归档技能`);
  }

  const id = newId('skill');
  tx(() => {
    db().prepare(`
      INSERT INTO skills
        (id, tenant_id, name, version, scope, content, permissions, source, enabled, approved,
         created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, NULL)
    `).run(id, ctx.tenantId, name, version, scope, content, JSON.stringify(permissions),
      input.source ?? null, at, at);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'skill.registered', entityType: 'skill', entityId: id,
      summary: `注册技能 ${name}@${version}`,
      detail: { scope, tools: declaredTools, declared_only: true }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'skill.registered', {
      skill_id: id, name, version, scope, enabled: false, approved: true, at,
    });
  });
  const view = toSkillView(requireSkill(ctx.tenantId, id));
  return { skill_id: id, skill: view, enabled: view.enabled, approved: view.approved, noop: false, idempotent: false };
}

export interface ListSkillsInput {
  skill_id?: string;
  name?: string;
  scope?: string;
  enabled?: boolean;
  approved?: boolean;
  include_archived?: boolean;
  limit?: number;
  offset?: number;
}

export function listSkills(
  ctx: ExtensionContext,
  input: ListSkillsInput,
): { skills: SkillView[]; total: number; limit: number; offset: number } {
  requireExtensionRead(ctx);
  const where = ['tenant_id = ?'];
  const params: unknown[] = [ctx.tenantId];
  if (input.skill_id) { where.push('id = ?'); params.push(input.skill_id); }
  if (input.name) { where.push('name = ?'); params.push(normalizeName(input.name)); }
  if (input.scope) {
    if (!SKILL_SCOPES.includes(input.scope as typeof SKILL_SCOPES[number])) {
      fail('E_INVALID_INPUT', `scope 只能是 ${SKILL_SCOPES.join('/')}`);
    }
    where.push('scope = ?'); params.push(input.scope);
  }
  if (input.enabled !== undefined) { where.push('enabled = ?'); params.push(input.enabled ? 1 : 0); }
  if (input.approved !== undefined) { where.push('approved = ?'); params.push(input.approved ? 1 : 0); }
  if (!input.include_archived) where.push('archived_at IS NULL');
  const clause = where.join(' AND ');
  const total = Number((db().prepare(`SELECT COUNT(*) AS n FROM skills WHERE ${clause}`).get(...params) as { n: number }).n);
  const limit = normalizeLimit(input.limit);
  const offset = normalizeOffset(input.offset);
  const rows = db().prepare(`
    SELECT * FROM skills WHERE ${clause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SqlRow[];
  return { skills: rows.map(toSkillView), total, limit, offset };
}

export function setSkillEnabled(
  ctx: ExtensionContext,
  skillId: string,
  enabled: boolean,
): { skill_id: string; skill: SkillView; enabled: boolean; approved: boolean; noop: boolean } {
  requireExtensionManage(ctx, '启停技能需要 extensions.manage 或 owner/admin 身份');
  const row = requireSkill(ctx.tenantId, skillId);
  const current = toSkillView(row);
  if (enabled) {
    if (!current.approved) fail('E_SKILL_NOT_ENABLED', '技能未批准，不能启用');
    assertSkillToolsStillRegistered(current);
  }
  if (current.enabled === enabled) {
    return { skill_id: current.skill_id, skill: current, enabled: current.enabled, approved: current.approved, noop: true };
  }
  const at = isoNow();
  const actor = actorOf(ctx);
  tx(() => {
    db().prepare(`
      UPDATE skills SET enabled = ?, updated_at = ? WHERE id = ? AND tenant_id = ?
    `).run(enabled ? 1 : 0, at, current.skill_id, ctx.tenantId);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: enabled ? 'skill.enabled' : 'skill.disabled',
      entityType: 'skill', entityId: current.skill_id,
      summary: `${enabled ? '启用' : '停用'}技能 ${current.name}@${current.version}`,
      detail: { from: current.enabled, to: enabled, tools: current.tools }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, enabled ? 'skill.enabled' : 'skill.disabled', {
      skill_id: current.skill_id, name: current.name, version: current.version, enabled, at,
    });
  });
  const view = toSkillView(requireSkill(ctx.tenantId, skillId));
  return { skill_id: view.skill_id, skill: view, enabled: view.enabled, approved: view.approved, noop: false };
}

export interface BindSkillResult {
  skill_id: string;
  agent_id: string;
  bound: boolean;
  noop: boolean;
}

export interface UnbindSkillResult {
  skill_id: string;
  agent_id: string;
  revoked: boolean;
  noop: boolean;
}

export function bindSkill(
  ctx: ExtensionContext,
  skillId: string,
  agentId: string,
): BindSkillResult {
  requireExtensionManage(ctx, '绑定技能需要 extensions.manage 或 owner/admin 身份');
  const row = requireSkill(ctx.tenantId, skillId);
  const skill = toSkillView(row);
  if (!skill.enabled || !skill.approved) {
    fail('E_SKILL_NOT_ENABLED', '技能未启用或未批准，不能绑定到 Agent');
  }
  // 绑定只是附加限制来源，不授予任何工具；但仍要确认声明仍落在注册表内。
  assertSkillToolsStillRegistered(skill);
  const agent = normalizeRequiredText(agentId, 'agent_id', 128);
  requireActiveAgent(ctx.tenantId, agent);

  const existing = db().prepare(`
    SELECT * FROM agent_skills WHERE tenant_id = ? AND agent_id = ? AND skill_id = ?
  `).get(ctx.tenantId, agent, skillId) as SqlRow | undefined;
  if (existing && Number(existing.enabled) === 1) {
    return { skill_id: skillId, agent_id: agent, bound: true, noop: true };
  }
  const at = isoNow();
  const actor = actorOf(ctx);
  tx(() => {
    db().prepare(`
      INSERT INTO agent_skills (tenant_id, agent_id, skill_id, enabled, granted_at)
      VALUES (?, ?, ?, 1, ?)
      ON CONFLICT(agent_id, skill_id) DO UPDATE SET enabled = 1, granted_at = excluded.granted_at
    `).run(ctx.tenantId, agent, skillId, at);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'skill.bound', entityType: 'agent', entityId: agent,
      summary: `绑定技能 ${skill.name}@${skill.version} 到 Agent`,
      detail: { skill_id: skillId, tools: skill.tools, grants_tools: false }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'skill.bound', {
      skill_id: skillId, agent_id: agent, name: skill.name, version: skill.version, at,
    });
  });
  return { skill_id: skillId, agent_id: agent, bound: true, noop: false };
}

export function unbindSkill(
  ctx: ExtensionContext,
  skillId: string,
  agentId: string,
): UnbindSkillResult {
  requireExtensionManage(ctx, '解绑技能需要 extensions.manage 或 owner/admin 身份');
  const skill = toSkillView(requireSkill(ctx.tenantId, skillId));
  const agent = normalizeRequiredText(agentId, 'agent_id', 128);
  const target = db().prepare(`
    SELECT 1 AS ok FROM agent_skills WHERE tenant_id = ? AND agent_id = ? AND skill_id = ?
  `).get(ctx.tenantId, agent, skillId) as { ok: number } | undefined;
  if (!target) return { skill_id: skillId, agent_id: agent, revoked: false, noop: true };

  const actor = actorOf(ctx);
  tx(() => {
    db().prepare(`
      DELETE FROM agent_skills WHERE tenant_id = ? AND agent_id = ? AND skill_id = ?
    `).run(ctx.tenantId, agent, skillId);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'skill.unbound', entityType: 'agent', entityId: agent,
      summary: `解绑技能 ${skill.name}@${skill.version}`, detail: { skill_id: skillId }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'skill.unbound', { skill_id: skillId, agent_id: agent, at: isoNow() });
  });
  return { skill_id: skillId, agent_id: agent, revoked: true, noop: false };
}

/* ------------------------------ 插件视图 ------------------------------ */

export interface PluginManifestView {
  description: string | null;
  entry: string | null;
  capabilities: string[];
  tools: string[];
  permissions: string[];
  code_loaded: boolean;
}

export interface PluginView {
  id: string;
  plugin_id: string;
  name: string;
  version: string;
  source: string;
  description: string | null;
  manifest: PluginManifestView;
  permissions: string[];
  tools: string[];
  trusted: boolean;
  approved: boolean;
  enabled: boolean;
  install_status: string;
  approval_id: string | null;
  created_at: string;
  updated_at: string;
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function normalizeManifest(value: unknown): PluginManifestView {
  const raw = parseJsonObject(value);
  return {
    description: nullableText(raw.description),
    entry: nullableText(raw.entry),
    capabilities: parseStringArray(raw.capabilities),
    tools: parseStringArray(raw.tools),
    permissions: parseStringArray(raw.permissions),
    // 本实现不做运行时任意代码热加载，manifest 只是元数据。
    code_loaded: false,
  };
}

function toPluginView(row: SqlRow): PluginView {
  const id = String(row.id);
  const manifest = normalizeManifest(row.manifest);
  const status = String(row.install_status);
  return {
    id,
    plugin_id: id,
    name: String(row.name),
    version: String(row.version),
    source: String(row.source),
    description: manifest.description,
    manifest,
    permissions: parseStringArray(row.permissions),
    tools: manifest.tools,
    trusted: Number(row.trusted) === 1,
    approved: Number(row.approved) === 1,
    enabled: Number(row.enabled) === 1,
    install_status: ['pending_approval', 'installed', 'rejected'].includes(status) ? status : 'pending_approval',
    approval_id: nullableText(row.approval_id),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function requirePlugin(tenantId: string, pluginId: string): SqlRow {
  const row = db().prepare(`
    SELECT * FROM plugins WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(pluginId, tenantId) as SqlRow | undefined;
  if (!row) fail('E_PLUGIN_NOT_FOUND', '插件不存在、已归档或不属于当前租户');
  return row;
}

function approvalOrNull(tenantId: string, approvalId: string | null): {
  status: string; action: string; payload: Record<string, unknown>; action_hash: string;
} | null {
  if (!approvalId) return null;
  try {
    const approval = getApproval(tenantId, approvalId);
    return {
      status: approval.status,
      action: approval.action,
      payload: parseJsonObject(approval.payload),
      action_hash: approval.action_hash,
    };
  } catch {
    // 审批不存在/跨租户一律当作不可用，不区分存在性。
    return null;
  }
}

function mapApprovalFailure(err: unknown): never {
  if (err instanceof ApprovalError) {
    if (err.code === 'E_APPROVAL_EXPIRED') {
      fail('E_PLUGIN_APPROVAL_NOT_APPROVED', '审批已过期，不能落地安装');
    }
    if (err.code === 'E_APPROVAL_NOT_APPROVED') {
      fail('E_PLUGIN_APPROVAL_NOT_APPROVED', '审批未通过，不能落地安装');
    }
    fail('E_PLUGIN_APPROVAL_INVALID', `审批不可认领：${err.code}`);
  }
  fail('E_PLUGIN_APPROVAL_INVALID', '审批不可认领');
}

/** 认领已批准的安装动作；失败统一映射成扩展分片错误码，避免泄漏审批内部细节。 */
function claimInstallApproval(
  ctx: ExtensionContext,
  approvalId: string,
  actionHash: string,
): ClaimApprovalExecutionResult {
  try {
    return claimApprovalExecution(ctx.tenantId, approvalId, actionHash);
  } catch (err) {
    mapApprovalFailure(err);
    throw err;
  }
}

export interface InstallPluginInput {
  name: string;
  version: string;
  source: string;
  tools: string[];
  permissions?: string[];
  manifest?: { description?: string | null; entry?: string | null; capabilities?: string[] };
}

export interface PluginInstallResult {
  plugin_id: string;
  plugin: PluginView;
  install_status: string;
  approval_id: string;
  noop: boolean;
}

function registerInstallApproval(
  ctx: ExtensionContext,
  pluginId: string,
  name: string,
  version: string,
  source: string,
  tools: string[],
  permissions: string[],
): string {
  const registration = requestManualApproval({
    tenantId: ctx.tenantId,
    action: PLUGIN_INSTALL_ACTION,
    summary: `安装插件 ${name}@${version}`,
    payload: { plugin_id: pluginId, name, version, source, tools, permissions },
    risk: 'high',
    agentId: currentAgentId(ctx),
    sessionId: ctx.sessionId ?? null,
    actor: ctx.actor,
    trustedInternal: ctx.trustedInternal,
    shard: 'extensions',
  });
  return registration.approval_id;
}

export function installPlugin(ctx: ExtensionContext, input: InstallPluginInput): PluginInstallResult {
  requireExtensionManage(ctx, '安装插件需要 extensions.manage 或 owner/admin 身份');
  const name = normalizeName(input.name);
  const version = normalizeVersion(input.version);
  const source = normalizeRequiredText(input.source, 'source', 512);
  const declaredTools = assertRegisteredTools(input.tools, '插件 tools', true);
  let permissions = canonicalizePermissions(input.permissions, declaredTools, '插件 permissions');
  // 未显式收紧时，权限就是声明的工具集合（最小必要），不会额外放大。
  if (!permissions.length) permissions = declaredTools.map((tool) => `tool:${tool}`).sort();
  const description = input.manifest?.description ?? null;
  const entry = input.manifest?.entry ?? null;
  const capabilities = [...new Set((input.manifest?.capabilities ?? []).map((value) => String(value).trim()).filter(Boolean))].sort();
  assertNoSensitiveExtensionInput({ name, source, entry, description, capabilities, permissions });

  const manifest: PluginManifestView = {
    description, entry, capabilities, tools: declaredTools, permissions, code_loaded: false,
  };
  const at = isoNow();
  const actor = actorOf(ctx);

  const existing = db().prepare(`
    SELECT * FROM plugins WHERE tenant_id = ? AND name = ? AND version = ?
  `).get(ctx.tenantId, name, version) as SqlRow | undefined;
  if (existing) {
    const current = toPluginView(existing);
    if (current.install_status === 'installed' && current.approved && current.approval_id) {
      return { plugin_id: current.plugin_id, plugin: current, install_status: current.install_status, approval_id: current.approval_id, noop: true };
    }
    const pending = approvalOrNull(ctx.tenantId, current.approval_id);
    if (pending && pending.status === 'pending' && pending.action === PLUGIN_INSTALL_ACTION) {
      return {
        plugin_id: current.plugin_id, plugin: current, install_status: current.install_status,
        approval_id: String(current.approval_id), noop: true,
      };
    }
    // 上一次审批被拒绝/过期：重新登记一次审批，但仍然是 pending，不会直接安装。
    let approvalId = '';
    tx(() => {
      approvalId = registerInstallApproval(ctx, current.plugin_id, current.name, current.version, current.source, current.tools, current.permissions);
      db().prepare(`
        UPDATE plugins SET install_status = 'pending_approval', approved = 0, trusted = 0, enabled = 0,
          approval_id = ?, manifest = ?, permissions = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?
      `).run(approvalId, JSON.stringify(manifest), JSON.stringify(permissions), at, current.plugin_id, ctx.tenantId);
      recordAudit({
        tenantId: ctx.tenantId, actor, action: 'plugin.install_requested', entityType: 'plugin',
        entityId: current.plugin_id, summary: `重新登记插件安装审批 ${name}@${version}`,
        detail: { approval_id: approvalId, tools: declaredTools, code_loaded: false }, risk: 'high',
      });
      emitPlatformEvent(ctx.tenantId, 'plugin.install_requested', {
        plugin_id: current.plugin_id, name, version, approval_id: approvalId, status: 'pending_approval', at,
      });
    });
    const view = toPluginView(requirePlugin(ctx.tenantId, current.plugin_id));
    return { plugin_id: view.plugin_id, plugin: view, install_status: view.install_status, approval_id: approvalId, noop: false };
  }

  const count = Number((db().prepare(`
    SELECT COUNT(*) AS n FROM plugins WHERE tenant_id = ? AND archived_at IS NULL
  `).get(ctx.tenantId) as { n: number }).n);
  if (count >= MAX_PLUGINS_PER_TENANT) {
    fail('E_PLUGIN_LIMIT_EXCEEDED', `每租户最多 ${MAX_PLUGINS_PER_TENANT} 个未归档插件`);
  }

  const id = newId('plugin');
  let approvalId = '';
  tx(() => {
    db().prepare(`
      INSERT INTO plugins
        (id, tenant_id, name, version, source, manifest, permissions, trusted, approved, enabled,
         install_status, approval_id, created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'pending_approval', NULL, ?, ?, NULL)
    `).run(id, ctx.tenantId, name, version, source, JSON.stringify(manifest), JSON.stringify(permissions), at, at);
    approvalId = registerInstallApproval(ctx, id, name, version, source, declaredTools, permissions);
    db().prepare('UPDATE plugins SET approval_id = ? WHERE id = ? AND tenant_id = ?')
      .run(approvalId, id, ctx.tenantId);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'plugin.install_requested', entityType: 'plugin', entityId: id,
      summary: `登记插件安装审批 ${name}@${version}`,
      detail: { approval_id: approvalId, tools: declaredTools, permissions, code_loaded: false }, risk: 'high',
    });
    emitPlatformEvent(ctx.tenantId, 'plugin.install_requested', {
      plugin_id: id, name, version, source, approval_id: approvalId, status: 'pending_approval', at,
    });
  });
  const view = toPluginView(requirePlugin(ctx.tenantId, id));
  return { plugin_id: id, plugin: view, install_status: view.install_status, approval_id: approvalId, noop: false };
}

export interface ApplyInstallResult {
  plugin_id: string;
  plugin: PluginView;
  install_status: string;
  approval_id: string;
  noop: boolean;
  idempotent: boolean;
}

function markInstalled(ctx: ExtensionContext, pluginId: string, at: string): void {
  db().prepare(`
    UPDATE plugins SET approved = 1, install_status = 'installed', updated_at = ?
    WHERE id = ? AND tenant_id = ?
  `).run(at, pluginId, ctx.tenantId);
}

export function applyPluginInstall(
  ctx: ExtensionContext,
  pluginId: string,
  approvalId: string,
): ApplyInstallResult {
  requireExtensionManage(ctx, '落地插件安装需要 extensions.manage 或 owner/admin 身份');
  const row = requirePlugin(ctx.tenantId, pluginId);
  const current = toPluginView(row);
  const approval = approvalOrNull(ctx.tenantId, approvalId);
  if (!approval) fail('E_PLUGIN_APPROVAL_INVALID', '审批不存在、跨租户或不可读');
  if (approval.action !== PLUGIN_INSTALL_ACTION) {
    fail('E_PLUGIN_APPROVAL_INVALID', `审批动作不是 ${PLUGIN_INSTALL_ACTION}`);
  }
  if (String(approval.payload.plugin_id ?? '') !== pluginId) {
    fail('E_PLUGIN_APPROVAL_INVALID', '审批绑定的插件与本次安装不一致');
  }
  // 权限不放大：落地前再次确认声明的工具仍在注册表中。
  assertRegisteredTools(current.tools, '插件 tools');

  if (current.install_status === 'installed' && current.approved) {
    return {
      plugin_id: current.plugin_id, plugin: current, install_status: current.install_status,
      approval_id: approvalId, noop: true, idempotent: true,
    };
  }
  if (approval.status === 'pending') fail('E_PLUGIN_APPROVAL_PENDING', '安装审批尚未决定');
  if (approval.status !== 'approved') {
    fail('E_PLUGIN_APPROVAL_NOT_APPROVED', `安装审批状态为 ${approval.status}`);
  }

  const claim = claimInstallApproval(ctx, approvalId, approval.action_hash);
  const at = isoNow();
  const actor = actorOf(ctx);
  if (claim.duplicate) {
    // 审批动作已经执行过：只补齐可能被中断的插件行，不再产生第二次副作用。
    tx(() => { markInstalled(ctx, pluginId, at); });
    const view = toPluginView(requirePlugin(ctx.tenantId, pluginId));
    return { plugin_id: pluginId, plugin: view, install_status: view.install_status, approval_id: approvalId, noop: true, idempotent: true };
  }

  tx(() => {
    markInstalled(ctx, pluginId, at);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'plugin.installed', entityType: 'plugin', entityId: pluginId,
      summary: `插件安装审批通过并落地 ${current.name}@${current.version}`,
      detail: { approval_id: approvalId, tools: current.tools, code_loaded: false, trusted: false }, risk: 'high',
    });
    emitPlatformEvent(ctx.tenantId, 'plugin.installed', {
      plugin_id: pluginId, name: current.name, version: current.version,
      approval_id: approvalId, install_status: 'installed', trusted: false, enabled: false, at,
    });
    completeApprovalExecution(ctx.tenantId, approvalId, approval.action_hash, {
      plugin_id: pluginId, install_status: 'installed',
    });
  });
  const view = toPluginView(requirePlugin(ctx.tenantId, pluginId));
  return { plugin_id: pluginId, plugin: view, install_status: view.install_status, approval_id: approvalId, noop: false, idempotent: false };
}

/* ------------------------------ 插件授权联动 ------------------------------ */

interface MarkedGrant {
  agent_id: string;
  tool_name: string;
}

function pluginMarkedGrants(tenantId: string, pluginId: string, agentId: string | null): MarkedGrant[] {
  const where = ['tenant_id = ?', `conditions LIKE '${PLUGIN_SOURCE_MARKER}'`, 'conditions LIKE ?', 'allowed = 1'];
  const params: unknown[] = [tenantId, `%"plugin_id":"${pluginId}"%`];
  if (agentId) { where.push('agent_id = ?'); params.push(agentId); }
  return db().prepare(`
    SELECT agent_id, tool_name FROM tool_grants WHERE ${where.join(' AND ')}
    ORDER BY agent_id ASC, tool_name ASC
  `).all(...params) as MarkedGrant[];
}

function revokePluginGrants(tenantId: string, pluginId: string, agentId: string | null): MarkedGrant[] {
  const revoked = pluginMarkedGrants(tenantId, pluginId, agentId);
  if (!revoked.length) return revoked;
  const at = isoNow();
  const where = ['tenant_id = ?', `conditions LIKE '${PLUGIN_SOURCE_MARKER}'`, 'conditions LIKE ?', 'allowed = 1'];
  const params: unknown[] = [tenantId, `%"plugin_id":"${pluginId}"%`];
  if (agentId) { where.push('agent_id = ?'); params.push(agentId); }
  db().prepare(`UPDATE tool_grants SET allowed = 0, updated_at = ? WHERE ${where.join(' AND ')}`)
    .run(at, ...params);
  return revoked;
}

function isOwnGrant(conditions: string, pluginId: string): boolean {
  const parsed = parseJsonObject(conditions);
  return parsed.source === 'plugin' && String(parsed.plugin_id ?? '') === pluginId;
}

export interface PluginStateResult {
  plugin_id: string;
  plugin: PluginView;
  install_status: string;
  approved: boolean;
  trusted: boolean;
  enabled: boolean;
  revoked_agents: number;
  noop: boolean;
}

export function setPluginTrust(
  ctx: ExtensionContext,
  pluginId: string,
  trusted: boolean,
): PluginStateResult {
  requireOwnerTrust(ctx);
  const row = requirePlugin(ctx.tenantId, pluginId);
  const current = toPluginView(row);
  if (current.install_status !== 'installed' || !current.approved) {
    fail('E_PLUGIN_NOT_INSTALLED', '插件尚未完成安装审批落地，不能设置信任');
  }
  if (current.trusted === trusted) {
    return {
      plugin_id: current.plugin_id, plugin: current, install_status: current.install_status,
      approved: current.approved, trusted: current.trusted, enabled: current.enabled,
      revoked_agents: 0, noop: true,
    };
  }
  const at = isoNow();
  const actor = actorOf(ctx);
  let revokedAgents = 0;
  tx(() => {
    if (!trusted) {
      // 取消信任必须同时停用并撤销该插件授予的工具，避免“已启用但不可信”。
      const revoked = revokePluginGrants(ctx.tenantId, pluginId, null);
      revokedAgents = new Set(revoked.map((grant) => grant.agent_id)).size;
      db().prepare('UPDATE plugins SET trusted = 0, enabled = 0, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(at, pluginId, ctx.tenantId);
    } else {
      db().prepare('UPDATE plugins SET trusted = 1, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(at, pluginId, ctx.tenantId);
    }
    recordAudit({
      tenantId: ctx.tenantId, actor, action: trusted ? 'plugin.trusted' : 'plugin.untrusted',
      entityType: 'plugin', entityId: pluginId,
      summary: `${trusted ? '信任' : '取消信任'}插件 ${current.name}@${current.version}`,
      detail: { trusted, revoked_agents: revokedAgents }, risk: 'high',
    });
    emitPlatformEvent(ctx.tenantId, trusted ? 'plugin.trusted' : 'plugin.untrusted', {
      plugin_id: pluginId, name: current.name, version: current.version, trusted, at,
    });
  });
  const view = toPluginView(requirePlugin(ctx.tenantId, pluginId));
  return {
    plugin_id: pluginId, plugin: view, install_status: view.install_status,
    approved: view.approved, trusted: view.trusted, enabled: view.enabled,
    revoked_agents: revokedAgents, noop: false,
  };
}

export function setPluginEnabled(
  ctx: ExtensionContext,
  pluginId: string,
  enabled: boolean,
): PluginStateResult {
  requireExtensionManage(ctx, '启停插件需要 extensions.manage 或 owner/admin 身份');
  const row = requirePlugin(ctx.tenantId, pluginId);
  const current = toPluginView(row);

  if (enabled) {
    if (current.install_status !== 'installed' || !current.approved) {
      fail('E_PLUGIN_NOT_APPROVED', `插件安装状态为 ${current.install_status}，未获批准不能启用`);
    }
    if (!current.trusted) fail('E_PLUGIN_NOT_TRUSTED', '插件未被 owner 显式信任，不能启用');
    assertRegisteredTools(current.tools, '插件 tools');
    if (current.enabled) {
      return {
        plugin_id: pluginId, plugin: current, install_status: current.install_status,
        approved: current.approved, trusted: current.trusted, enabled: true, revoked_agents: 0, noop: true,
      };
    }
    const at = isoNow();
    const actor = actorOf(ctx);
    tx(() => {
      db().prepare('UPDATE plugins SET enabled = 1, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(at, pluginId, ctx.tenantId);
      recordAudit({
        tenantId: ctx.tenantId, actor, action: 'plugin.enabled', entityType: 'plugin', entityId: pluginId,
        summary: `启用插件 ${current.name}@${current.version}`,
        detail: { tools: current.tools, code_loaded: false }, risk: 'high',
      });
      emitPlatformEvent(ctx.tenantId, 'plugin.enabled', {
        plugin_id: pluginId, name: current.name, version: current.version, enabled: true, at,
      });
    });
    const view = toPluginView(requirePlugin(ctx.tenantId, pluginId));
    return {
      plugin_id: pluginId, plugin: view, install_status: view.install_status,
      approved: view.approved, trusted: view.trusted, enabled: view.enabled, revoked_agents: 0, noop: false,
    };
  }

  const pendingRevoke = pluginMarkedGrants(ctx.tenantId, pluginId, null);
  if (!current.enabled && !pendingRevoke.length) {
    return {
      plugin_id: pluginId, plugin: current, install_status: current.install_status,
      approved: current.approved, trusted: current.trusted, enabled: false, revoked_agents: 0, noop: true,
    };
  }
  const at = isoNow();
  const actor = actorOf(ctx);
  let revokedAgents = 0;
  tx(() => {
    const revoked = revokePluginGrants(ctx.tenantId, pluginId, null);
    revokedAgents = new Set(revoked.map((grant) => grant.agent_id)).size;
    db().prepare('UPDATE plugins SET enabled = 0, updated_at = ? WHERE id = ? AND tenant_id = ?')
      .run(at, pluginId, ctx.tenantId);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'plugin.disabled', entityType: 'plugin', entityId: pluginId,
      summary: `停用插件 ${current.name}@${current.version} 并撤销其授予`,
      detail: { revoked_tools: revoked.map((grant) => grant.tool_name), revoked_agents: revokedAgents }, risk: 'high',
    });
    emitPlatformEvent(ctx.tenantId, 'plugin.disabled', {
      plugin_id: pluginId, name: current.name, version: current.version, enabled: false,
      revoked_tools: revoked.length, revoked_agents: revokedAgents, at,
    });
  });
  const view = toPluginView(requirePlugin(ctx.tenantId, pluginId));
  return {
    plugin_id: pluginId, plugin: view, install_status: view.install_status,
    approved: view.approved, trusted: view.trusted, enabled: view.enabled,
    revoked_agents: revokedAgents, noop: false,
  };
}

export interface BindPluginResult {
  plugin_id: string;
  agent_id: string;
  granted: string[];
  already: string[];
  preexisting: string[];
  noop: boolean;
}

export interface UnbindPluginResult {
  plugin_id: string;
  agent_id: string;
  revoked: string[];
  noop: boolean;
}

export function bindPlugin(
  ctx: ExtensionContext,
  pluginId: string,
  agentId: string,
): BindPluginResult {
  requireExtensionManage(ctx, '绑定插件需要 extensions.manage 或 owner/admin 身份');
  const row = requirePlugin(ctx.tenantId, pluginId);
  const plugin = toPluginView(row);
  if (plugin.install_status !== 'installed' || !plugin.approved) {
    fail('E_PLUGIN_NOT_APPROVED', `插件安装状态为 ${plugin.install_status}，未获批准不能绑定`);
  }
  if (!plugin.trusted) fail('E_PLUGIN_NOT_TRUSTED', '插件未被 owner 显式信任，不能绑定');
  if (!plugin.enabled) fail('E_PLUGIN_NOT_ENABLED', '插件未启用，不能绑定到 Agent');
  const tools = assertRegisteredTools(plugin.tools, '插件 tools');
  const agent = normalizeRequiredText(agentId, 'agent_id', 128);
  requireActiveAgent(ctx.tenantId, agent);

  const at = isoNow();
  const actor = actorOf(ctx);
  const granted: string[] = [];
  const already: string[] = [];
  const preexisting: string[] = [];

  tx(() => {
    const select = db().prepare(`
      SELECT tool_name, allowed, conditions FROM tool_grants
      WHERE tenant_id = ? AND agent_id = ? AND tool_name = ?
    `);
    const insert = db().prepare(`
      INSERT INTO tool_grants
        (tenant_id, agent_id, tool_name, allowed, approval_required, rate_limit_per_minute,
         conditions, granted_by, created_at, updated_at)
      VALUES (?, ?, ?, 1, NULL, NULL, ?, ?, ?, ?)
    `);
    const enable = db().prepare(`
      UPDATE tool_grants SET allowed = 1, updated_at = ?
      WHERE tenant_id = ? AND agent_id = ? AND tool_name = ?
    `);
    for (const tool of tools) {
      const existing = select.get(ctx.tenantId, agent, tool) as
        { tool_name: string; allowed: number; conditions: string } | undefined;
      if (!existing) {
        insert.run(
          ctx.tenantId, agent, tool,
          JSON.stringify({
            source: 'plugin', plugin_id: pluginId, plugin_name: plugin.name,
            plugin_version: plugin.version, bound_at: at,
          }),
          actor.id, at, at,
        );
        granted.push(tool);
        continue;
      }
      if (isOwnGrant(existing.conditions, pluginId)) {
        if (Number(existing.allowed) === 1) already.push(tool);
        else { enable.run(at, ctx.tenantId, agent, tool); granted.push(tool); }
        continue;
      }
      // 其他来源（owner 直接授权或别的插件）：不改动，也不在解绑时撤销。
      preexisting.push(tool);
    }
    if (!granted.length) return;
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'plugin.bound', entityType: 'agent', entityId: agent,
      summary: `绑定插件 ${plugin.name}@${plugin.version} 并授予其声明工具`,
      detail: { plugin_id: pluginId, granted, already, preexisting }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'plugin.bound', {
      plugin_id: pluginId, agent_id: agent, granted, preexisting, at,
    });
  });

  return {
    plugin_id: pluginId, agent_id: agent, granted, already, preexisting, noop: granted.length === 0,
  };
}

export function unbindPlugin(
  ctx: ExtensionContext,
  pluginId: string,
  agentId: string,
): UnbindPluginResult {
  requireExtensionManage(ctx, '解绑插件需要 extensions.manage 或 owner/admin 身份');
  const plugin = toPluginView(requirePlugin(ctx.tenantId, pluginId));
  const agent = normalizeRequiredText(agentId, 'agent_id', 128);
  const actor = actorOf(ctx);
  let revoked: string[] = [];
  tx(() => {
    revoked = revokePluginGrants(ctx.tenantId, pluginId, agent).map((grant) => grant.tool_name);
    if (!revoked.length) return;
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'plugin.unbound', entityType: 'agent', entityId: agent,
      summary: `解绑插件 ${plugin.name}@${plugin.version} 并撤销其授予`,
      detail: { plugin_id: pluginId, revoked }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'plugin.unbound', {
      plugin_id: pluginId, agent_id: agent, revoked, at: isoNow(),
    });
  });
  return { plugin_id: pluginId, agent_id: agent, revoked, noop: revoked.length === 0 };
}

export interface ListPluginsInput {
  plugin_id?: string;
  name?: string;
  install_status?: string;
  enabled?: boolean;
  trusted?: boolean;
  approved?: boolean;
  include_archived?: boolean;
  limit?: number;
  offset?: number;
}

export function listPlugins(
  ctx: ExtensionContext,
  input: ListPluginsInput,
): { plugins: PluginView[]; total: number; limit: number; offset: number } {
  requireExtensionRead(ctx);
  const where = ['tenant_id = ?'];
  const params: unknown[] = [ctx.tenantId];
  if (input.plugin_id) { where.push('id = ?'); params.push(input.plugin_id); }
  if (input.name) { where.push('name = ?'); params.push(normalizeName(input.name)); }
  if (input.install_status) {
    if (!['pending_approval', 'installed', 'rejected'].includes(input.install_status)) {
      fail('E_INVALID_INPUT', 'install_status 只能是 pending_approval/installed/rejected');
    }
    where.push('install_status = ?'); params.push(input.install_status);
  }
  if (input.enabled !== undefined) { where.push('enabled = ?'); params.push(input.enabled ? 1 : 0); }
  if (input.trusted !== undefined) { where.push('trusted = ?'); params.push(input.trusted ? 1 : 0); }
  if (input.approved !== undefined) { where.push('approved = ?'); params.push(input.approved ? 1 : 0); }
  if (!input.include_archived) where.push('archived_at IS NULL');
  const clause = where.join(' AND ');
  const total = Number((db().prepare(`SELECT COUNT(*) AS n FROM plugins WHERE ${clause}`).get(...params) as { n: number }).n);
  const limit = normalizeLimit(input.limit);
  const offset = normalizeOffset(input.offset);
  const rows = db().prepare(`
    SELECT * FROM plugins WHERE ${clause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SqlRow[];
  return { plugins: rows.map(toPluginView), total, limit, offset };
}

/** 供 API/前端接线复用的只读视图；不改变任何授权。 */
export function getPlugin(tenantId: string, pluginId: string): PluginView {
  return toPluginView(requirePlugin(tenantId, pluginId));
}

/** 当前租户已安装、已信任且已启用的插件；供 Agent 工具清单与 API 展示复用。 */
export function enabledPlugins(tenantId: string): PluginView[] {
  const rows = db().prepare(`
    SELECT * FROM plugins WHERE tenant_id = ? AND install_status = 'installed'
      AND approved = 1 AND trusted = 1 AND enabled = 1 AND archived_at IS NULL
    ORDER BY name ASC
  `).all(tenantId) as SqlRow[];
  return rows.map(toPluginView);
}

