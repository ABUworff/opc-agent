/**
 * P0 组织与身份服务（工具补全需求 v1.0 §5.1 / AC-4）。
 *
 * 边界：
 * - 所有 SQL 都带 tenant_id；跨租户目标统一按“不存在”处理。
 * - 创建者/操作者只来自已认证 ctx，不接受 input.created_by 等字段。
 * - 归档与删除只写 archived_at，保留消息和任务引用。
 * - 审计与平台事件和实体变更处于同一 SQLite 事务。
 */
import type { ToolActor, ToolContext } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import { getDb } from '../data/db.js';
import { emitPlatformEvent, newId, nowIso, recordAudit } from '../data/platform-repository.js';
import { scanSensitiveValue } from '../agents/audit/sensitive.js';

export type OrgActor = Pick<ToolActor, 'type' | 'id'> & { agentId?: string };

export interface OrgContext {
  tenantId: string;
  actor?: OrgActor | ToolContext['actor'];
  agentId?: string | null;
  trustedInternal?: boolean;
}

export type SqlRow = Record<string, unknown>;

export interface CreateAgentInput {
  name: string;
  role: string;
  department_id?: string;
  manager_id?: string;
  model?: { provider_id?: string; model?: string };
  tool_grants?: string[];
  skill_ids?: string[];
  memory_scope?: 'global' | 'tenant' | 'agent';
  autonomy?: 'low' | 'normal' | 'high';
  budget?: { daily?: number; per_run?: number };
  heartbeat?: { enabled?: boolean; interval_min?: number };
  prompt?: string;
}

export interface CreateGroupInput {
  name: string;
  kind?: 'department' | 'custom';
  rules?: Record<string, unknown>;
  join_policy?: 'manager' | 'all' | 'members' | 'member';
  department_id?: string;
}

export interface GroupMemberOutput {
  group_id: string;
  agent_id: string;
  role: string;
  joined_at: string;
  removed_at: string | null;
}

const MAX_NAME = 80;
const MAX_RULES_BYTES = 32_000;

export function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

export function contextFromTool(ctx: ToolContext): OrgContext {
  return {
    tenantId: ctx.tenantId,
    actor: ctx.actor,
    agentId: ctx.agentId,
    trustedInternal: ctx.trustedInternal,
  };
}

export function actorOf(ctx: OrgContext): Pick<ToolActor, 'type' | 'id'> {
  if (ctx.actor) return { type: ctx.actor.type, id: ctx.actor.id };
  if (ctx.agentId) return { type: 'agent', id: ctx.agentId };
  return { type: 'system', id: 'internal' };
}

export function currentAgentId(ctx: OrgContext): string | null {
  if (ctx.actor?.type === 'agent') return ctx.actor.id;
  if (ctx.actor) return null;
  return ctx.agentId ?? null;
}

export function isPlatformManager(ctx: OrgContext): boolean {
  return ctx.trustedInternal === true
    || ctx.actor?.type === 'system'
    || ctx.actor?.type === 'owner'
    || ctx.actor?.type === 'admin';
}

/** org.manage 可通过独立授权行、* 或 conditions.permissions 显式声明。 */
export function hasOrgManage(ctx: OrgContext): boolean {
  if (isPlatformManager(ctx)) return true;
  const agentId = currentAgentId(ctx);
  if (!agentId) return false;
  const rows = getDb().sqlite.prepare(`
    SELECT tool_name, conditions FROM tool_grants
    WHERE tenant_id = ? AND agent_id = ? AND allowed = 1
  `).all(ctx.tenantId, agentId) as Array<{ tool_name: string; conditions: string }>;
  for (const row of rows) {
    if (row.tool_name === 'org.manage' || row.tool_name === '*') return true;
    let conditions: Record<string, unknown> = {};
    try { conditions = JSON.parse(row.conditions || '{}') as Record<string, unknown>; } catch { /* 保守拒绝 */ }
    for (const value of [conditions.permissions, conditions.scopes, conditions.required_permissions]) {
      if (Array.isArray(value) && value.some((item) => item === 'org.manage' || item === '*')) return true;
    }
    const orgConditions = conditions.org && typeof conditions.org === 'object' && !Array.isArray(conditions.org)
      ? conditions.org as Record<string, unknown>
      : {};
    if (conditions.org_manage === true || orgConditions.manage === true) return true;
  }
  return false;
}

export function assertCanManageOrg(ctx: OrgContext, message = '需要 owner/admin、可信内部身份或 org.manage 权限'): void {
  if (!hasOrgManage(ctx)) fail('E_FORBIDDEN', message);
}

export function assertCanCreateAgent(ctx: OrgContext): void {
  assertCanManageOrg(ctx, '只有 owner/admin、可信内部身份或有 org.manage 权限的 Agent 可以创建 Agent');
}

/** 密钥、令牌和密码不得进入组织档案、聊天正文、审计或事件；错误不回显命中值。 */
export function assertNoSensitiveOrgInput(value: unknown): void {
  // 聊天/组织档案允许正常联系方式与客户信息；这里只拦截密钥、令牌和密码字段，
  // 避免把普通业务对话误判为敏感数据。trace 仍由统一脱敏器处理。
  const findings = scanSensitiveValue(value)
    .filter((finding) => finding.category === 'credential' || finding.rule_id === 'SECRET_FIELD');
  if (!findings.length) return;
  const codes = [...new Set(findings.map((finding) => finding.rule_id))].join(',');
  fail('E_SENSITIVE_INPUT_BLOCKED', `输入命中敏感信息规则：${codes}；原值未入库`);
}

export function requireActiveAgent(tenantId: string, agentId: string): SqlRow {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM agents
    WHERE id = ? AND tenant_id = ? AND archived_at IS NULL AND status = 'active'
  `).get(agentId, tenantId) as SqlRow | undefined;
  if (!row) fail('E_AGENT_NOT_FOUND', 'Agent 不存在、未激活、已归档或不属于当前租户');
  return row;
}

export function getAgent(tenantId: string, agentId: string, includeArchived = false): SqlRow | null {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM agents WHERE id = ? AND tenant_id = ?
  `).get(agentId, tenantId) as SqlRow | undefined;
  if (!row || (!includeArchived && row.archived_at)) return null;
  return row;
}

export function listAgents(
  tenantId: string,
  options: { limit?: number; offset?: number; includeArchived?: boolean; departmentId?: string } = {},
): { agents: SqlRow[]; total: number; limit: number; offset: number } {
  const limit = normalizeLimit(options.limit, 50);
  const offset = normalizeOffset(options.offset);
  const where = ['tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (!options.includeArchived) where.push('archived_at IS NULL');
  if (options.departmentId) { where.push('department_id = ?'); params.push(options.departmentId); }
  const db = getDb().sqlite;
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM agents WHERE ${where.join(' AND ')}`).get(...params) as { n: number }).n);
  const agents = db.prepare(`
    SELECT * FROM agents WHERE ${where.join(' AND ')}
    ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SqlRow[];
  return { agents, total, limit, offset };
}

export function createAgent(ctx: OrgContext, input: CreateAgentInput): { agent_id: string; name: string; status: string } {
  assertCanCreateAgent(ctx);
  const name = normalizeName(input.name);
  const role = normalizeRequiredText(input.role, 'role', 80);
  const departmentId = optionalId(input.department_id);
  const managerId = optionalId(input.manager_id);
  const memoryScope = input.memory_scope ?? 'agent';
  const autonomy = input.autonomy ?? 'low';
  if (!['global', 'tenant', 'agent'].includes(memoryScope)) fail('E_INVALID_INPUT', 'memory_scope 非法');
  if (!['low', 'normal', 'high'].includes(autonomy)) fail('E_INVALID_INPUT', 'autonomy 非法');
  if (input.prompt !== undefined && input.prompt.length > 20_000) fail('E_INVALID_INPUT', 'prompt 最长 20000 字');
  assertNoSensitiveOrgInput({ name: input.name, role: input.role, prompt: input.prompt });
  if (input.budget?.daily !== undefined && (!Number.isFinite(input.budget.daily) || input.budget.daily < 0)) {
    fail('E_INVALID_INPUT', 'budget.daily 必须是非负数字');
  }
  if (input.budget?.per_run !== undefined && (!Number.isFinite(input.budget.per_run) || input.budget.per_run < 0)) {
    fail('E_INVALID_INPUT', 'budget.per_run 必须是非负数字');
  }

  const db = getDb().sqlite;
  const count = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM agents WHERE tenant_id = ? AND archived_at IS NULL
  `).get(ctx.tenantId) as { n: number }).n);
  if (count >= HARD_LIMITS.maxAgentsPerTenant) {
    fail('E_AGENT_LIMIT_EXCEEDED', `每租户最多 ${HARD_LIMITS.maxAgentsPerTenant} 个未归档 Agent`);
  }
  if (departmentId) requireDepartment(ctx.tenantId, departmentId);
  if (managerId) requireActiveAgent(ctx.tenantId, managerId);

  const requestedGrants = [...new Set(input.tool_grants ?? [])];
  if (requestedGrants.length && !isPlatformManager(ctx)) {
    fail('E_FORBIDDEN', '普通 Agent 不能在创建 Agent 时授予工具；请由 owner/admin 后续授权');
  }
  for (const toolName of requestedGrants) validateGrantName(toolName);
  const skillIds = [...new Set(input.skill_ids ?? [])];
  for (const skillId of skillIds) {
    const skill = db.prepare(`
      SELECT id FROM skills WHERE id = ? AND tenant_id = ? AND enabled = 1 AND approved = 1 AND archived_at IS NULL
    `).get(skillId, ctx.tenantId);
    if (!skill) fail('E_SKILL_NOT_FOUND', '技能不存在、未批准/启用或不属于当前租户');
  }

  const existing = db.prepare(`
    SELECT id FROM agents WHERE tenant_id = ? AND name_key = ?
  `).get(ctx.tenantId, name.key);
  if (existing) fail('E_AGENT_NAME_CONFLICT', '同租户内 Agent 名称已存在（包括已归档名称）');

  const id = newId('agent');
  const at = nowIso();
  const actor = actorOf(ctx);
  db.transaction(() => {
    db.prepare(`
      INSERT INTO agents
        (id, tenant_id, name, name_key, role, department_id, manager_id, prompt, autonomy,
         status, model_provider_id, model_name, memory_scope, budget_daily, budget_per_run,
         session_id, created_by, created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)
    `).run(
      id, ctx.tenantId, name.value, name.key, role, departmentId, managerId,
      input.prompt ?? null, autonomy, input.model?.provider_id ?? null, input.model?.model ?? null,
      memoryScope, input.budget?.daily ?? null, input.budget?.per_run ?? null,
      actor.id, at, at,
    );
    // 最小授权：未显式给出的工具一行也不插入；显式 grants 仅 owner/admin/system 可设置。
    const insertGrant = db.prepare(`
      INSERT INTO tool_grants
        (tenant_id, agent_id, tool_name, allowed, approval_required, rate_limit_per_minute,
         conditions, granted_by, created_at, updated_at)
      VALUES (?, ?, ?, 1, NULL, NULL, '{}', ?, ?, ?)
    `);
    for (const toolName of requestedGrants) insertGrant.run(ctx.tenantId, id, toolName, actor.id, at, at);
    const insertSkill = db.prepare(`
      INSERT INTO agent_skills (tenant_id, agent_id, skill_id, enabled, granted_at)
      VALUES (?, ?, ?, 1, ?)
    `);
    for (const skillId of skillIds) insertSkill.run(ctx.tenantId, id, skillId, at);

    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'agent.created', entityType: 'agent', entityId: id,
      summary: `创建 Agent ${name.value}`, detail: { role, department_id: departmentId, manager_id: managerId }, risk: 'high',
    });
    emitPlatformEvent(ctx.tenantId, 'agent.created', {
      agent_id: id, name: name.value, role, status: 'active',
      department_id: departmentId, manager_id: managerId, at,
    });
  })();
  return { agent_id: id, name: name.value, status: 'active' };
}

/** 平台 PATCH /api/platform/agents/:id 使用；只允许管理身份修改组织档案。 */
export function updateAgent(
  tenantId: string,
  agentId: string,
  actor: OrgActor,
  patch: Record<string, unknown>,
): SqlRow {
  const ctx: OrgContext = {
    tenantId,
    actor,
    agentId: actor.type === 'agent' ? actor.agentId ?? actor.id : null,
    trustedInternal: actor.type === 'system',
  };
  return updateAgentWithContext(ctx, agentId, patch);
}

export function updateAgentWithContext(ctx: OrgContext, agentId: string, patch: Record<string, unknown>): SqlRow {
  assertCanManageOrg(ctx);
  const current = requireAgentIncludingArchived(ctx.tenantId, agentId);
  const db = getDb().sqlite;
  const at = nowIso();
  const next: SqlRow = { ...current };

  if (patch.name !== undefined) {
    const renamed = normalizeName(String(patch.name));
    next.name = renamed.value;
    next.name_key = renamed.key;
  }
  if (patch.role !== undefined) next.role = normalizeRequiredText(String(patch.role), 'role', 80);
  if (patch.department_id !== undefined) next.department_id = optionalId(patch.department_id as string | null);
  if (patch.manager_id !== undefined) next.manager_id = optionalId(patch.manager_id as string | null);
  if (patch.prompt !== undefined) next.prompt = patch.prompt === null ? null : String(patch.prompt);
  assertNoSensitiveOrgInput({ name: patch.name, role: patch.role, prompt: patch.prompt });
  if (patch.autonomy !== undefined) {
    if (!['low', 'normal', 'high'].includes(String(patch.autonomy))) fail('E_INVALID_INPUT', 'autonomy 非法');
    next.autonomy = String(patch.autonomy);
  }
  if (patch.memory_scope !== undefined) {
    if (!['global', 'tenant', 'agent'].includes(String(patch.memory_scope))) fail('E_INVALID_INPUT', 'memory_scope 非法');
    next.memory_scope = String(patch.memory_scope);
  }
  if (patch.status !== undefined) next.status = String(patch.status);
  if (patch.model_provider_id !== undefined) next.model_provider_id = patch.model_provider_id;
  if (patch.model_name !== undefined) next.model_name = patch.model_name;
  if (patch.budget_daily !== undefined) next.budget_daily = patch.budget_daily;
  if (patch.budget_per_run !== undefined) next.budget_per_run = patch.budget_per_run;

  let archiveChanged = false;
  if (patch.archived !== undefined) {
    const archive = patch.archived === true || patch.archived === 1 || patch.archived === '1';
    next.archived_at = archive ? (current.archived_at ?? at) : null;
    archiveChanged = Boolean(archive) !== Boolean(current.archived_at);
  } else if (patch.archived_at !== undefined) {
    next.archived_at = patch.archived_at === null ? null : String(patch.archived_at);
    archiveChanged = Boolean(next.archived_at) !== Boolean(current.archived_at);
  } else if (patch.status === 'archived' && !current.archived_at) {
    next.archived_at = at;
    archiveChanged = true;
  }

  if (next.department_id) requireDepartment(ctx.tenantId, String(next.department_id));
  if (next.manager_id) {
    if (String(next.manager_id) === agentId) fail('E_INVALID_INPUT', 'Agent 不能成为自己的 manager');
    requireActiveAgent(ctx.tenantId, String(next.manager_id));
  }
  if (next.name_key !== current.name_key) {
    const duplicate = db.prepare(`SELECT id FROM agents WHERE tenant_id = ? AND name_key = ? AND id != ?`)
      .get(ctx.tenantId, next.name_key, agentId);
    if (duplicate) fail('E_AGENT_NAME_CONFLICT', '同租户内 Agent 名称已存在');
  }

  const actorInfo = actorOf(ctx);
  db.transaction(() => {
    db.prepare(`
      UPDATE agents SET name=?, name_key=?, role=?, department_id=?, manager_id=?, prompt=?,
        autonomy=?, status=?, model_provider_id=?, model_name=?, memory_scope=?,
        budget_daily=?, budget_per_run=?, updated_at=?, archived_at=?
      WHERE id=? AND tenant_id=?
    `).run(
      next.name, next.name_key, next.role, next.department_id ?? null, next.manager_id ?? null,
      next.prompt ?? null, next.autonomy, next.status, next.model_provider_id ?? null,
      next.model_name ?? null, next.memory_scope, next.budget_daily ?? null,
      next.budget_per_run ?? null, at, next.archived_at ?? null, agentId, ctx.tenantId,
    );
    recordAudit({
      tenantId: ctx.tenantId, actor: actorInfo, action: archiveChanged ? 'agent.archive' : 'agent.updated',
      entityType: 'agent', entityId: agentId, summary: archiveChanged ? '归档/恢复 Agent' : '更新 Agent 档案',
      detail: { fields: Object.keys(patch).slice(0, 50) }, risk: archiveChanged ? 'high' : 'medium',
    });
    emitPlatformEvent(ctx.tenantId, archiveChanged ? 'agent.archived' : 'agent.updated', {
      agent_id: agentId, status: next.status, archived_at: next.archived_at ?? null, at,
    });
  })();
  return getAgent(ctx.tenantId, agentId, true)!;
}

export function archiveAgent(ctx: OrgContext, agentId: string): SqlRow {
  return updateAgentWithContext(ctx, agentId, { archived: true, status: 'archived' });
}

export function deleteAgent(ctx: OrgContext, agentId: string): SqlRow {
  return archiveAgent(ctx, agentId);
}

function requireAgentIncludingArchived(tenantId: string, agentId: string): SqlRow {
  const row = getAgent(tenantId, agentId, true);
  if (!row) fail('E_AGENT_NOT_FOUND', 'Agent 不存在或不属于当前租户');
  return row;
}

/** PUT /api/platform/agents/grants：整组替换目标 Agent 的工具授权；不允许 org.manage 自我提权。 */
export function setToolGrants(
  tenantId: string,
  agentId: string,
  actor: OrgActor,
  grants: unknown[],
): Array<Record<string, unknown>> {
  const ctx: OrgContext = {
    tenantId, actor, agentId: actor.type === 'agent' ? actor.agentId ?? actor.id : null,
    trustedInternal: actor.type === 'system',
  };
  if (!isPlatformManager(ctx)) fail('E_FORBIDDEN', '只有 owner/admin 或可信内部身份可以修改工具授权');
  requireActiveAgent(tenantId, agentId);
  if (!Array.isArray(grants)) fail('E_INVALID_INPUT', 'grants 必须是数组');
  const at = nowIso();
  const normalized = grants.map(normalizeGrant);
  const names = new Set<string>();
  for (const grant of normalized) {
    if (names.has(grant.tool_name)) fail('E_DUPLICATE_GRANT', `工具授权重复：${grant.tool_name}`);
    names.add(grant.tool_name);
  }
  const db = getDb().sqlite;
  const actorInfo = actorOf(ctx);
  db.transaction(() => {
    db.prepare('DELETE FROM tool_grants WHERE tenant_id = ? AND agent_id = ?').run(tenantId, agentId);
    const insert = db.prepare(`
      INSERT INTO tool_grants
        (tenant_id, agent_id, tool_name, allowed, approval_required, rate_limit_per_minute,
         conditions, granted_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const grant of normalized) {
      insert.run(
        tenantId, agentId, grant.tool_name, grant.allowed ? 1 : 0,
        grant.approval_required, grant.rate_limit_per_minute,
        JSON.stringify(grant.conditions), actorInfo.id, at, at,
      );
    }
    recordAudit({
      tenantId, actor: actorInfo, action: 'agent.grants_updated', entityType: 'agent', entityId: agentId,
      summary: `更新 ${normalized.length} 项工具授权`, detail: { count: normalized.length }, risk: 'high',
    });
    emitPlatformEvent(tenantId, 'agent.grants_updated', { agent_id: agentId, count: normalized.length, at });
  })();
  return listToolGrants(tenantId, agentId);
}

export function listToolGrants(tenantId: string, agentId: string): Array<Record<string, unknown>> {
  const rows = getDb().sqlite.prepare(`
    SELECT tool_name, allowed, approval_required, rate_limit_per_minute, conditions, updated_at
    FROM tool_grants WHERE tenant_id = ? AND agent_id = ? ORDER BY tool_name ASC
  `).all(tenantId, agentId) as SqlRow[];
  return rows.map((row) => ({
    ...row,
    allowed: Boolean(row.allowed),
    approval_required: row.approval_required === null ? null : Boolean(row.approval_required),
    conditions: parseJsonObject(row.conditions),
  }));
}

interface NormalizedGrant {
  tool_name: string;
  allowed: boolean;
  approval_required: boolean | null;
  rate_limit_per_minute: number | null;
  conditions: Record<string, unknown>;
}

function normalizeGrant(value: unknown): NormalizedGrant {
  if (typeof value === 'string') {
    validateGrantName(value);
    return { tool_name: value, allowed: true, approval_required: null, rate_limit_per_minute: null, conditions: {} };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('E_INVALID_INPUT', '授权项必须是工具名字符串或对象');
  const row = value as Record<string, unknown>;
  const toolName = String(row.tool_name ?? row.name ?? '');
  validateGrantName(toolName);
  let approvalRequired: boolean | null = null;
  if (row.approval_required !== undefined && row.approval_required !== null) approvalRequired = Boolean(row.approval_required);
  let rate: number | null = null;
  if (row.rate_limit_per_minute !== undefined && row.rate_limit_per_minute !== null) {
    rate = Number(row.rate_limit_per_minute);
    if (!Number.isInteger(rate) || rate < 1 || rate > 3000) fail('E_INVALID_INPUT', 'rate_limit_per_minute 必须是 1..3000 的整数');
  }
  return {
    tool_name: toolName,
    allowed: row.allowed === undefined ? true : Boolean(row.allowed),
    approval_required: approvalRequired,
    rate_limit_per_minute: rate,
    conditions: row.conditions === undefined ? {} : asJsonObject(row.conditions, 'conditions'),
  };
}

function validateGrantName(name: string): void {
  if (name !== '*' && !/^[a-z][a-z0-9_.]{1,80}$/.test(name)) fail('E_INVALID_INPUT', '非法工具/权限名称');
  if (name !== '*' && !name.includes('.')) {
    // 延迟导入会破坏同步事务；注册表由调用方在启动时完成加载，直接查缓存。
    const registered = toolNameSet();
    if (registered && !registered.has(name)) fail('E_TOOL_MISSING', `工具未注册，不能授权：${name}`);
  }
}

let knownToolNames: Set<string> | null = null;
/** 启动加载完成后由 registry 注入；未注入时服务层不阻碍独立单元测试。 */
export function setKnownToolNames(names: string[]): void {
  knownToolNames = new Set(names);
}
function toolNameSet(): Set<string> | null { return knownToolNames; }

/* ------------------------------ 部门 ------------------------------ */

export function createDepartment(
  ctx: OrgContext,
  input: { name: string; parent_id?: string; manager_agent_id?: string },
): SqlRow {
  assertCanManageOrg(ctx);
  const name = normalizeName(input.name);
  assertNoSensitiveOrgInput({ name: input.name });
  const parentId = optionalId(input.parent_id);
  const managerId = optionalId(input.manager_agent_id);
  const db = getDb().sqlite;
  const count = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM departments WHERE tenant_id = ? AND archived_at IS NULL
  `).get(ctx.tenantId) as { n: number }).n);
  if (count >= 100) fail('E_DEPARTMENT_LIMIT_EXCEEDED', '每租户最多 100 个未归档部门');
  if (findDepartmentByName(ctx.tenantId, name.value)) {
    fail('E_DEPARTMENT_NAME_CONFLICT', '同租户内未归档部门名称已存在');
  }
  if (parentId) requireDepartment(ctx.tenantId, parentId);
  if (managerId) requireActiveAgent(ctx.tenantId, managerId);
  const id = newId('dept');
  const at = nowIso();
  const actor = actorOf(ctx);
  db.transaction(() => {
    db.prepare(`
      INSERT INTO departments (id, tenant_id, name, parent_id, manager_agent_id, created_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL)
    `).run(id, ctx.tenantId, name.value, parentId, managerId, at);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'department.created', entityType: 'department', entityId: id,
      summary: `创建部门 ${name.value}`, detail: { parent_id: parentId, manager_agent_id: managerId },
    });
    emitPlatformEvent(ctx.tenantId, 'department.created', {
      department_id: id, name: name.value, parent_id: parentId, manager_agent_id: managerId, at,
    });
  })();
  return getDepartment(ctx.tenantId, id)!;
}

export function listDepartments(tenantId: string, includeArchived = false): SqlRow[] {
  return getDb().sqlite.prepare(`
    SELECT * FROM departments WHERE tenant_id = ? ${includeArchived ? '' : 'AND archived_at IS NULL'}
    ORDER BY created_at ASC, id ASC
  `).all(tenantId) as SqlRow[];
}

/** 部门列表（分页版）；includeArchived/limit/offset 均按调用方传入，租户隔离恒定。 */
export function listDepartmentsPaged(
  tenantId: string,
  options: { includeArchived?: boolean; limit?: number; offset?: number } = {},
): { departments: SqlRow[]; total: number; limit: number; offset: number } {
  const limit = normalizeLimit(options.limit, 50);
  const offset = normalizeOffset(options.offset);
  const where = ['tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (!options.includeArchived) where.push('archived_at IS NULL');
  const db = getDb().sqlite;
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM departments WHERE ${where.join(' AND ')}`)
    .get(...params) as { n: number }).n);
  const departments = db.prepare(`
    SELECT * FROM departments WHERE ${where.join(' AND ')}
    ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SqlRow[];
  return { departments, total, limit, offset };
}

/** 部门对外视图：不暴露 tenant_id，只给调用方自己的部门档案。 */
export interface DepartmentView {
  department_id: string;
  name: string;
  parent_id: string | null;
  manager_agent_id: string | null;
  created_at: string;
  archived_at: string | null;
}

export function departmentView(row: SqlRow): DepartmentView {
  return {
    department_id: String(row.id),
    name: String(row.name),
    parent_id: row.parent_id ? String(row.parent_id) : null,
    manager_agent_id: row.manager_agent_id ? String(row.manager_agent_id) : null,
    created_at: String(row.created_at),
    archived_at: row.archived_at ? String(row.archived_at) : null,
  };
}

/** 同租户未归档部门按名称（忽略 ASCII 大小写）查找；用于重名拒绝。 */
export function findDepartmentByName(tenantId: string, name: string, excludeId?: string): SqlRow | null {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM departments
    WHERE tenant_id = ? AND archived_at IS NULL AND name = ? COLLATE NOCASE
      ${excludeId ? 'AND id != ?' : ''}
    LIMIT 1
  `).get(...(excludeId ? [tenantId, name, excludeId] : [tenantId, name])) as SqlRow | undefined;
  return row ?? null;
}

export function getDepartment(tenantId: string, departmentId: string, includeArchived = false): SqlRow | null {
  const row = getDb().sqlite.prepare(`SELECT * FROM departments WHERE id = ? AND tenant_id = ?`)
    .get(departmentId, tenantId) as SqlRow | undefined;
  if (!row || (!includeArchived && row.archived_at)) return null;
  return row;
}

export function requireDepartment(tenantId: string, departmentId: string): SqlRow {
  const row = getDepartment(tenantId, departmentId);
  if (!row) fail('E_DEPARTMENT_NOT_FOUND', '部门不存在、已归档或不属于当前租户');
  return row;
}

export function updateDepartment(
  ctx: OrgContext,
  departmentId: string,
  patch: { name?: string; parent_id?: string | null; manager_agent_id?: string | null; archived?: boolean },
): SqlRow {
  assertCanManageOrg(ctx);
  const current = getDepartment(ctx.tenantId, departmentId, true);
  // 已归档部门默认按“不存在”处理，只有显式 archived:false 的恢复动作可以命中它。
  if (!current || (current.archived_at && patch.archived !== false)) {
    fail('E_DEPARTMENT_NOT_FOUND', '部门不存在、已归档或不属于当前租户');
  }
  const name = patch.name === undefined ? String(current.name) : normalizeName(patch.name).value;
  const restoring = Boolean(current.archived_at) && patch.archived === false;
  if (patch.name !== undefined || restoring) {
    if (findDepartmentByName(ctx.tenantId, name, departmentId)) {
      fail('E_DEPARTMENT_NAME_CONFLICT', '同租户内未归档部门名称已存在');
    }
  }
  if (restoring) {
    // 归档期间同名部门/上限可能已被占用；恢复必须重新检查，否则会凭空多出重名或超过 100。
    const active = Number((getDb().sqlite.prepare(
      'SELECT COUNT(*) AS n FROM departments WHERE tenant_id=? AND archived_at IS NULL',
    ).get(ctx.tenantId) as { n: number }).n);
    if (active >= 100) fail('E_DEPARTMENT_LIMIT_EXCEEDED', '未归档部门已达到每租户 100 个上限');
  }
  assertNoSensitiveOrgInput({ name: patch.name });
  const parentId = patch.parent_id === undefined ? current.parent_id as string | null : optionalId(patch.parent_id);
  const managerId = patch.manager_agent_id === undefined
    ? current.manager_agent_id as string | null
    : optionalId(patch.manager_agent_id);
  if (parentId) {
    if (parentId === departmentId) fail('E_INVALID_INPUT', '部门不能以自身为父部门');
    requireDepartment(ctx.tenantId, parentId);
    assertNoDepartmentCycle(ctx.tenantId, departmentId, parentId);
  }
  if (managerId) requireActiveAgent(ctx.tenantId, managerId);
  const at = nowIso();
  const archivedAt = patch.archived === undefined
    ? current.archived_at as string | null
    : patch.archived ? (current.archived_at ?? at) : null;
  const actor = actorOf(ctx);
  getDb().sqlite.transaction(() => {
    getDb().sqlite.prepare(`
      UPDATE departments SET name=?, parent_id=?, manager_agent_id=?, archived_at=?
      WHERE id=? AND tenant_id=?
    `).run(name, parentId, managerId, archivedAt, departmentId, ctx.tenantId);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'department.updated', entityType: 'department', entityId: departmentId,
      summary: '更新部门', detail: { archived: Boolean(archivedAt) }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'department.updated', {
      department_id: departmentId, name, parent_id: parentId, manager_agent_id: managerId, archived_at: archivedAt, at,
    });
  })();
  return getDepartment(ctx.tenantId, departmentId, true)!;
}

export function archiveDepartment(ctx: OrgContext, departmentId: string): SqlRow {
  return updateDepartment(ctx, departmentId, { archived: true });
}

/** 部门层级不能成环：沿 parent 链上溯，命中自身即拒绝。 */
function assertNoDepartmentCycle(tenantId: string, departmentId: string, parentId: string): void {
  let cursor: string | null = parentId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === departmentId) fail('E_INVALID_INPUT', '部门层级不能成环（父部门是自身或其后代）');
    if (seen.has(cursor)) return;
    seen.add(cursor);
    const row = getDepartment(tenantId, cursor, true);
    cursor = row?.parent_id ? String(row.parent_id) : null;
  }
}

export const deleteDepartment = archiveDepartment;

/* ------------------------------ 群组 ------------------------------ */

export function createGroup(ctx: OrgContext, input: CreateGroupInput): {
  group_id: string; name: string; kind: string; role: string; created_at: string;
} {
  const actor = actorOf(ctx);
  const agentId = currentAgentId(ctx);
  if (agentId) requireActiveAgent(ctx.tenantId, agentId);
  else if (!isPlatformManager(ctx)) fail('E_AGENT_IDENTITY_REQUIRED', '创建群需要已认证 Agent 或 owner/admin 身份');

  const name = normalizeName(input.name);
  const kind = input.kind ?? 'custom';
  if (!['department', 'custom'].includes(kind)) fail('E_INVALID_INPUT', 'kind 只能是 department/custom');
  if (input.department_id) requireDepartment(ctx.tenantId, input.department_id);
  const requestedRules = asJsonObject(input.rules ?? {}, 'rules');
  // groups 表没有独立 department_id 列：部门关联保留在 rules.department_id，避免静默丢弃入参。
  const rules = input.department_id ? { ...requestedRules, department_id: input.department_id } : requestedRules;
  assertNoSensitiveOrgInput({ name: input.name, rules });
  const joinPolicy = normalizeJoinPolicy(input.join_policy);
  const db = getDb().sqlite;
  const count = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM groups WHERE tenant_id = ? AND archived_at IS NULL
  `).get(ctx.tenantId) as { n: number }).n);
  if (count >= HARD_LIMITS.maxGroupsPerTenant) {
    fail('E_GROUP_LIMIT_EXCEEDED', `每租户最多 ${HARD_LIMITS.maxGroupsPerTenant} 个未归档群组`);
  }
  const id = newId('group');
  const at = nowIso();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO groups
        (id, tenant_id, name, kind, created_by, rules, join_policy, created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(id, ctx.tenantId, name.value, kind, actor.id, JSON.stringify(rules), joinPolicy, at, at);
    if (agentId) upsertMember(ctx.tenantId, id, agentId, 'manager', at);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'group.created', entityType: 'group', entityId: id,
      summary: `创建群组 ${name.value}`, detail: { kind, join_policy: joinPolicy }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'group.created', {
      group_id: id, name: name.value, kind, created_by: actor.id, join_policy: joinPolicy, at,
    });
  })();
  return { group_id: id, name: name.value, kind, role: agentId ? 'manager' : 'owner', created_at: at };
}

export function getGroup(tenantId: string, groupId: string, includeArchived = false): SqlRow | null {
  const row = getDb().sqlite.prepare(`SELECT * FROM groups WHERE id = ? AND tenant_id = ?`)
    .get(groupId, tenantId) as SqlRow | undefined;
  if (!row || (!includeArchived && row.archived_at)) return null;
  return row;
}

export function requireGroup(tenantId: string, groupId: string): SqlRow {
  const row = getGroup(tenantId, groupId);
  if (!row) fail('E_GROUP_NOT_FOUND', '群组不存在、已归档或不属于当前租户');
  return row;
}

export function listGroups(
  tenantId: string,
  options: { limit?: number; offset?: number; includeArchived?: boolean } = {},
): { groups: SqlRow[]; total: number; limit: number; offset: number } {
  const limit = normalizeLimit(options.limit, 50);
  const offset = normalizeOffset(options.offset);
  const where = ['tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (!options.includeArchived) where.push('archived_at IS NULL');
  const db = getDb().sqlite;
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM groups WHERE ${where.join(' AND ')}`).get(...params) as { n: number }).n);
  const groups = db.prepare(`
    SELECT * FROM groups WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SqlRow[];
  return { groups: groups.map(parseGroupRow), total, limit, offset };
}

export function updateGroup(
  ctx: OrgContext,
  groupId: string,
  patch: { name?: string; rules?: Record<string, unknown>; join_policy?: string; archived?: boolean },
): {
  group_id: string; name: string; rules: Record<string, unknown>; join_policy: string;
  updated_at: string; archived_at: string | null;
} {
  const group = requireGroup(ctx.tenantId, groupId);
  assertCanManageGroup(ctx, groupId, true);
  const name = patch.name === undefined ? String(group.name) : normalizeName(patch.name).value;
  const rules = patch.rules === undefined ? parseJsonObject(group.rules) : asJsonObject(patch.rules, 'rules');
  if (JSON.stringify(rules).length > MAX_RULES_BYTES) fail('E_INVALID_INPUT', 'rules 序列化后最长 32000 字符');
  assertNoSensitiveOrgInput({ name: patch.name, rules: patch.rules });
  const joinPolicy = patch.join_policy === undefined ? String(group.join_policy) : normalizeJoinPolicy(patch.join_policy);
  const at = nowIso();
  const archivedAt: string | null = patch.archived === undefined
    ? (group.archived_at ? String(group.archived_at) : null)
    : patch.archived ? String(group.archived_at ?? at) : null;
  const actor = actorOf(ctx);
  getDb().sqlite.transaction(() => {
    getDb().sqlite.prepare(`
      UPDATE groups SET name=?, rules=?, join_policy=?, updated_at=?, archived_at=?
      WHERE id=? AND tenant_id=?
    `).run(name, JSON.stringify(rules), joinPolicy, at, archivedAt, groupId, ctx.tenantId);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'group.updated', entityType: 'group', entityId: groupId,
      summary: '更新群组设置', detail: { fields: Object.keys(patch), archived: Boolean(archivedAt) }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'group.updated', {
      group_id: groupId, name, join_policy: joinPolicy, archived_at: archivedAt, at,
    });
  })();
  return { group_id: groupId, name, rules, join_policy: joinPolicy, updated_at: at, archived_at: archivedAt };
}

export function archiveGroup(ctx: OrgContext, groupId: string): ReturnType<typeof updateGroup> {
  return updateGroup(ctx, groupId, { archived: true });
}

export const deleteGroup = archiveGroup;

export function addGroupMember(
  ctx: OrgContext,
  groupId: string,
  targetAgentId: string,
  role: 'member' | 'manager' = 'member',
): GroupMemberOutput {
  const group = requireGroup(ctx.tenantId, groupId);
  requireActiveAgent(ctx.tenantId, targetAgentId);
  if (!['member', 'manager'].includes(role)) fail('E_INVALID_INPUT', 'role 只能是 member/manager');
  const access = groupMemberAccess(ctx, group);
  // 需求 §4.3：拉人始终仅限群管理者或 org.manage；join_policy 不放大该权限。
  if (!access.canManage) fail('E_FORBIDDEN', '只有群管理者或 org.manage 可以添加成员');
  if (role === 'manager' && !access.canManage) fail('E_FORBIDDEN', '只有群管理者或 org.manage 可以设置管理员');

  const existing = getMemberRow(ctx.tenantId, groupId, targetAgentId);
  const at = nowIso();
  const wasActive = Boolean(existing && !existing.removed_at);
  if (existing && !existing.removed_at && existing.role === role) {
    return memberOutput(groupId, existing);
  }
  let output: GroupMemberOutput;
  const actor = actorOf(ctx);
  getDb().sqlite.transaction(() => {
    output = upsertMember(ctx.tenantId, groupId, targetAgentId, role, at);
    if (!wasActive || existing?.role !== role) {
      recordAudit({
        tenantId: ctx.tenantId, actor, action: 'group.member_added', entityType: 'group', entityId: groupId,
        summary: '添加/恢复群成员', detail: { agent_id: targetAgentId, role }, risk: 'medium',
      });
      emitPlatformEvent(ctx.tenantId, 'group.member_added', {
        group_id: groupId, agent_id: targetAgentId, role, at,
      });
    }
  })();
  return output!;
}

export function removeGroupMember(ctx: OrgContext, groupId: string, targetAgentId: string): GroupMemberOutput {
  const group = requireGroup(ctx.tenantId, groupId);
  const access = groupMemberAccess(ctx, group);
  if (!access.canManage) fail('E_FORBIDDEN', '只有群管理者或 org.manage 可以移除成员');
  const target = getMemberRow(ctx.tenantId, groupId, targetAgentId);
  if (!target) fail('E_GROUP_MEMBER_NOT_FOUND', '目标 Agent 不在群中');
  if (!target.removed_at && String(group.created_by) === targetAgentId && !hasOrgManage(ctx)) {
    fail('E_FORBIDDEN', '不能移除群创建者；可由 org.manage/owner 处理');
  }
  const at = nowIso();
  if (target.removed_at) return memberOutput(groupId, { ...target, removed_at: target.removed_at });

  const actor = actorOf(ctx);
  getDb().sqlite.transaction(() => {
    getDb().sqlite.prepare(`
      UPDATE group_members SET removed_at = ?
      WHERE tenant_id = ? AND group_id = ? AND agent_id = ? AND removed_at IS NULL
    `).run(at, ctx.tenantId, groupId, targetAgentId);
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'group.member_removed', entityType: 'group', entityId: groupId,
      summary: '移除群成员', detail: { agent_id: targetAgentId }, risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'group.member_removed', {
      group_id: groupId, agent_id: targetAgentId, at,
    });
  })();
  return memberOutput(groupId, { ...target, removed_at: at });
}

export function listGroupMembers(
  ctx: OrgContext,
  groupId: string,
  options: { limit?: number; offset?: number; includeRemoved?: boolean } = {},
): { group_id: string; members: GroupMemberOutput[]; total: number; limit: number; offset: number } {
  const group = requireGroup(ctx.tenantId, groupId);
  const agentId = currentAgentId(ctx);
  const access = groupMemberAccess(ctx, group);
  const includeRemoved = options.includeRemoved === true;
  if (!isPlatformManager(ctx) && !hasOrgManage(ctx)) {
    if (!agentId || !access.isMember) fail('E_FORBIDDEN', '只有群成员、群管理者或 org.manage 可以查看成员');
  }
  if (includeRemoved && !access.canManage) fail('E_FORBIDDEN', '只有管理者可以查看已移除成员');
  const limit = normalizeLimit(options.limit, 50);
  const offset = normalizeOffset(options.offset);
  const where = ['tenant_id = ?', 'group_id = ?'];
  const params: unknown[] = [ctx.tenantId, groupId];
  if (!includeRemoved) where.push('removed_at IS NULL');
  const db = getDb().sqlite;
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM group_members WHERE ${where.join(' AND ')}`).get(...params) as { n: number }).n);
  const rows = db.prepare(`
    SELECT * FROM group_members WHERE ${where.join(' AND ')}
    ORDER BY joined_at ASC, agent_id ASC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SqlRow[];
  return {
    group_id: groupId,
    members: rows.map((row) => memberOutput(groupId, row)),
    total, limit, offset,
  };
}

export function getActiveMembership(tenantId: string, groupId: string, agentId: string): SqlRow | null {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM group_members
    WHERE tenant_id = ? AND group_id = ? AND agent_id = ? AND removed_at IS NULL
  `).get(tenantId, groupId, agentId) as SqlRow | undefined;
  return row ?? null;
}

export function requireActiveMembership(tenantId: string, groupId: string, agentId: string): SqlRow {
  const row = getActiveMembership(tenantId, groupId, agentId);
  if (!row) fail('E_GROUP_MEMBER_REQUIRED', 'Agent 不是群成员或已被移出群');
  return row;
}

interface GroupAccess {
  allowed: boolean;
  canManage: boolean;
  isMember: boolean;
  message?: string;
}

function groupMemberAccess(ctx: OrgContext, group: SqlRow): GroupAccess {
  if (isPlatformManager(ctx)) return { allowed: true, canManage: true, isMember: false };
  const agentId = currentAgentId(ctx);
  if (!agentId) return { allowed: false, canManage: false, isMember: false, message: '缺少已认证 Agent 身份' };
  const member = getActiveMembership(ctx.tenantId, String(group.id), agentId);
  const orgManage = hasOrgManage(ctx);
  const isManager = member?.role === 'manager';
  const policyAllowsMembers = group.join_policy === 'all' || group.join_policy === 'members' || group.join_policy === 'member';
  return {
    allowed: Boolean(member) && (isManager || orgManage || policyAllowsMembers),
    canManage: isManager || orgManage,
    isMember: Boolean(member),
    message: isManager || orgManage
      ? '无权操作群成员'
      : '只有群管理者或 org.manage 可以拉人；若群开放成员拉人，普通成员也只能添加 member',
  };
}

function assertCanManageGroup(ctx: OrgContext, groupId: string, requireMembershipForManager = false): void {
  if (isPlatformManager(ctx) || hasOrgManage(ctx)) return;
  const agentId = currentAgentId(ctx);
  if (!agentId) fail('E_FORBIDDEN', '缺少管理者身份');
  const member = getActiveMembership(ctx.tenantId, groupId, agentId);
  if (!member || member.role !== 'manager' || (requireMembershipForManager && member.removed_at)) {
    fail('E_FORBIDDEN', '只有群管理者或 org.manage 可以修改群设置');
  }
}

function upsertMember(
  tenantId: string,
  groupId: string,
  agentId: string,
  role: string,
  at: string,
): GroupMemberOutput {
  const db = getDb().sqlite;
  const existing = getMemberRow(tenantId, groupId, agentId);
  if (existing) {
    db.prepare(`
      UPDATE group_members SET role = ?, joined_at = ?, removed_at = NULL
      WHERE tenant_id = ? AND group_id = ? AND agent_id = ?
    `).run(role, at, tenantId, groupId, agentId);
  } else {
    db.prepare(`
      INSERT INTO group_members (tenant_id, group_id, agent_id, role, joined_at, removed_at)
      VALUES (?, ?, ?, ?, ?, NULL)
    `).run(tenantId, groupId, agentId, role, at);
  }
  return { group_id: groupId, agent_id: agentId, role, joined_at: at, removed_at: null };
}

function getMemberRow(tenantId: string, groupId: string, agentId: string): SqlRow | null {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM group_members WHERE tenant_id = ? AND group_id = ? AND agent_id = ?
  `).get(tenantId, groupId, agentId) as SqlRow | undefined;
  return row ?? null;
}

function memberOutput(groupId: string, row: SqlRow): GroupMemberOutput {
  return {
    group_id: groupId,
    agent_id: String(row.agent_id),
    role: String(row.role),
    joined_at: String(row.joined_at),
    removed_at: row.removed_at ? String(row.removed_at) : null,
  };
}

function parseGroupRow(row: SqlRow): SqlRow {
  return { ...row, rules: parseJsonObject(row.rules) };
}

/* ------------------------------ 通用校验 ------------------------------ */

function normalizeName(value: unknown): { value: string; key: string } {
  const name = String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!name || name.length > MAX_NAME) fail('E_INVALID_INPUT', `名称长度必须为 1..${MAX_NAME}`);
  return { value: name, key: name.toLocaleLowerCase() };
}

function normalizeRequiredText(value: unknown, field: string, max: number): string {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) fail('E_INVALID_INPUT', `${field} 长度必须为 1..${max}`);
  return text;
}

function optionalId(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const id = String(value);
  if (!/^[A-Za-z0-9_:-]{1,128}$/.test(id)) fail('E_INVALID_INPUT', '实体 id 非法');
  return id;
}

function normalizeJoinPolicy(value: unknown): 'manager' | 'all' {
  const policy = String(value ?? 'manager');
  if (policy === 'manager') return 'manager';
  if (['all', 'member', 'members'].includes(policy)) return 'all';
  fail('E_INVALID_INPUT', 'join_policy 只能是 manager/all（members/member 是 all 的别名）');
}

function asJsonObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('E_INVALID_INPUT', `${field} 必须是对象`);
  const json = JSON.stringify(value);
  if (json.length > MAX_RULES_BYTES) fail('E_INVALID_INPUT', `${field} 序列化后过长`);
  return value as Record<string, unknown>;
}

export function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(value ?? '{}')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function normalizeLimit(value: number | undefined, fallback = 50): number {
  return Math.min(100, Math.max(1, Math.trunc(value ?? fallback)));
}

export function normalizeOffset(value: number | undefined): number {
  return Math.max(0, Math.trunc(value ?? 0));
}
