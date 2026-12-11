/**
 * Swarm 小队数据服务（AC-10 / FR-9 / TR-8.1 / TR-8.2）。
 *
 * 不变量：
 * - `swarms` / `swarm_members` 是唯一状态源；成员运行的真实状态始终以 `agent_runs` 为准，
 *   `reconcileSwarm()` 把运行终态回写到成员与 swarm，并且只在状态真正变化时写入（幂等）。
 * - 每个 swarm 有一个协调 Session（kind=agent, agent='swarm:<id>'），其 id 记录在
 *   `swarms.parent_session_id` 上；该协调 Session 的 parent_session_id 指向请求方 Session
 *   （根 Swarm）或父 Swarm 的协调 Session（嵌套 Swarm）。因此深度既显式存于
 *   `swarms.depth`/`swarm_members.depth`，也能沿 `sessions.parent_session_id` 链反查父子关系。
 *   子 Swarm 的 depth 恒为父 depth+1。
 * - 硬上限取 `HARD_LIMITS`（成员 8 / 深度 3 / 预算 1e6）；入参只能收紧，不能放大。
 * - 成员 Agent 走最小工具授权：只写 `tool_grants` 里的只读子集（read/glob/grep/tool_search，
 *   见 member-grants.ts），实际调用仍由 invoke → policy 统一判定；终态归档时撤销本 Swarm 授予的行。
 * - 所有 SQL 都带 tenant_id；跨租户与跨 Agent 一律按“不存在”处理（E_SWARM_NOT_FOUND）。
 * - 取消的全部副作用都用条件 UPDATE 守卫；重复取消不重复写审计/事件/状态。
 * - 本文件只做数据与编排，不导出 `tool`，注册表不会把它当工具扫描。
 */
import { randomUUID } from 'node:crypto';
import type { ToolActor, ToolContext } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import { getDb, tx } from '../data/db.js';
import { emitPlatformEvent, newId, nowIso, recordAudit } from '../data/platform-repository.js';
import { getSession } from '../session/session.js';
import { cancelWait, listWaits } from '../runtime/wait-service.js';
import { requestRunCancel, startAgentRun } from '../runtime/agent-loop.js';
import {
  grantSwarmMemberTools, resolveSwarmMemberTools, revokeSwarmMemberGrants,
} from './member-grants.js';

export type SqlRow = Record<string, unknown>;

export const SWARM_STATUSES = ['creating', 'running', 'completed', 'failed', 'canceled'] as const;
export type SwarmState = (typeof SWARM_STATUSES)[number];
export const TERMINAL_SWARM_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'canceled']);

export const MEMBER_STATUSES = ['pending', 'running', 'completed', 'failed', 'canceled'] as const;
export type MemberState = (typeof MEMBER_STATUSES)[number];

/** 成员 Agent 的角色标记：带此角色的 Agent 不能再创建 Swarm（禁止递归生成）。 */
export const SWARM_MEMBER_ROLE = 'swarm_member';

/** 单个父 Agent 同时存活的 Swarm 数量上限（比 HARD_LIMITS 更紧的本地护栏）。 */
const MAX_ACTIVE_SWARMS_PER_AGENT = 20;

/** 未显式给预算时，每个成员的默认单次预算（token/credit 单位，与 agent-loop 一致）。 */
const DEFAULT_MEMBER_BUDGET = 50_000;

export function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

function db(): ReturnType<typeof getDb>['sqlite'] {
  return getDb().sqlite;
}

/* ------------------------------ 身份与授权 ------------------------------ */

export interface SwarmContext {
  tenantId: string;
  sessionId: string;
  actor?: ToolActor;
  agentId?: string | null;
  runId?: string | null;
  trustedInternal?: boolean;
}

export function contextFromTool(ctx: ToolContext): SwarmContext {
  return {
    tenantId: ctx.tenantId,
    sessionId: ctx.sessionId,
    actor: ctx.actor,
    agentId: ctx.agentId ?? null,
    runId: ctx.runId ?? null,
    trustedInternal: ctx.trustedInternal,
  };
}

export interface CallerIdentity {
  /** 已认证 Agent id；文件/owner 身份的调用者为 null。 */
  agentId: string | null;
  /** owner/admin/system/trustedInternal 视为管理身份。 */
  manager: boolean;
}

export function callerIdentity(ctx: SwarmContext): CallerIdentity {
  if (ctx.actor?.type === 'agent') {
    const id = ctx.actor.agent_id ?? ctx.actor.id;
    if (ctx.actor.id !== id) fail('E_AGENT_IDENTITY_MISMATCH', 'actor.id 与 actor.agent_id 不一致');
    if (ctx.agentId && ctx.agentId !== id) fail('E_AGENT_IDENTITY_MISMATCH', 'agentId 与已认证 Agent 不一致');
    return { agentId: id, manager: false };
  }
  if (ctx.actor && (ctx.actor.type === 'owner' || ctx.actor.type === 'admin')) {
    return { agentId: null, manager: true };
  }
  if (ctx.actor?.type === 'system' || ctx.trustedInternal) return { agentId: null, manager: true };
  if (!ctx.actor && ctx.agentId) return { agentId: ctx.agentId, manager: false };
  return fail('E_AGENT_IDENTITY_REQUIRED', 'Swarm 操作必须绑定已认证 Agent 或可信管理身份');
}

export function actorOf(ctx: SwarmContext): Pick<ToolActor, 'type' | 'id'> {
  if (ctx.actor) return { type: ctx.actor.type, id: ctx.actor.id };
  if (ctx.agentId) return { type: 'agent', id: ctx.agentId };
  return { type: 'system', id: 'swarm-service' };
}

/** 成员 Agent（role=swarm_member）不能再派生 Swarm；深度限制之外的第二道递归护栏。 */
function assertNotSwarmMember(ctx: SwarmContext, agentId: string | null): void {
  if (!agentId) return;
  const row = db().prepare('SELECT role FROM agents WHERE id = ? AND tenant_id = ?')
    .get(agentId, ctx.tenantId) as { role: string } | undefined;
  if (row && String(row.role) === SWARM_MEMBER_ROLE) {
    fail('E_SWARM_RECURSION_DENIED', 'Swarm 成员 Agent 不能再创建 Swarm（禁止递归生成），请由父 Agent 汇总后决策');
  }
}

function requireSwarmRow(tenantId: string, swarmId: string): SqlRow {
  const row = db().prepare('SELECT * FROM swarms WHERE id = ? AND tenant_id = ?')
    .get(swarmId, tenantId) as SqlRow | undefined;
  if (!row) fail('E_SWARM_NOT_FOUND', 'Swarm 不存在或不属于当前租户');
  return row;
}

/** 管理身份可操作租户内任意 swarm；普通 Agent 只能操作自己创建的 swarm。 */
function assertSwarmAccess(identity: CallerIdentity, row: SqlRow): void {
  if (identity.manager) return;
  if (!identity.agentId || String(row.parent_agent_id ?? '') !== identity.agentId) {
    fail('E_SWARM_NOT_FOUND', 'Swarm 不存在或不属于当前 Agent');
  }
}

function requireAccessibleSwarm(ctx: SwarmContext, swarmId: string, identity: CallerIdentity): SqlRow {
  const row = requireSwarmRow(ctx.tenantId, swarmId);
  assertSwarmAccess(identity, row);
  return row;
}

/* ------------------------------ 视图 ------------------------------ */

export interface SwarmView {
  swarm_id: string;
  goal: string;
  status: string;
  depth: number;
  max_agents: number;
  max_depth: number;
  budget: number | null;
  used_budget: number;
  parent_agent_id: string | null;
  parent_swarm_id: string | null;
  session_id: string;
  cancel_requested: boolean;
  result: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface MemberView {
  member_id: string;
  swarm_id: string;
  name: string;
  role: string;
  task: string;
  status: string;
  depth: number;
  agent_id: string | null;
  task_id: string | null;
  session_id: string | null;
  run_id: string | null;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface SwarmCounts {
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  canceled: number;
}

function parseJson(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(value)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** 父 swarm 通过会话链反查：本 swarm 的协调 Session 的父 Session 属于哪个 swarm。 */
function parentSwarmIdOf(tenantId: string, coordinatorSessionId: string): string | null {
  const session = db().prepare('SELECT parent_session_id FROM sessions WHERE session_id = ? AND tenant_id = ?')
    .get(coordinatorSessionId, tenantId) as { parent_session_id: string | null } | undefined;
  if (!session?.parent_session_id) return null;
  const parent = db().prepare('SELECT id FROM swarms WHERE tenant_id = ? AND parent_session_id = ? LIMIT 1')
    .get(tenantId, session.parent_session_id) as { id: string } | undefined;
  return parent?.id ?? null;
}

export function toSwarmView(row: SqlRow, tenantId: string): SwarmView {
  const id = String(row.id);
  const coordinatorSessionId = String(row.parent_session_id ?? '');
  return {
    swarm_id: id,
    goal: String(row.goal),
    status: String(row.status),
    depth: Number(row.depth ?? 0),
    max_agents: Number(row.max_agents ?? 0),
    max_depth: Number(row.max_depth ?? 0),
    budget: row.budget === null || row.budget === undefined ? null : Number(row.budget),
    used_budget: Number(row.used_budget ?? 0),
    parent_agent_id: row.parent_agent_id ? String(row.parent_agent_id) : null,
    parent_swarm_id: coordinatorSessionId ? parentSwarmIdOf(tenantId, coordinatorSessionId) : null,
    session_id: coordinatorSessionId,
    cancel_requested: Number(row.cancel_requested ?? 0) === 1,
    result: parseJson(row.result),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    completed_at: row.completed_at ? String(row.completed_at) : null,
  };
}

function memberRun(tenantId: string, swarmId: string, member: SqlRow): SqlRow | null {
  const key = `swarm:${swarmId}:${String(member.id)}`;
  const byKey = db().prepare(`
    SELECT * FROM agent_runs WHERE tenant_id = ? AND idempotency_key = ? ORDER BY created_at DESC LIMIT 1
  `).get(tenantId, key) as SqlRow | undefined;
  if (byKey) return byKey;
  const sessionId = member.session_id ? String(member.session_id) : '';
  if (!sessionId) return null;
  return (db().prepare(`
    SELECT * FROM agent_runs WHERE tenant_id = ? AND session_id = ? ORDER BY created_at DESC LIMIT 1
  `).get(tenantId, sessionId) as SqlRow | undefined) ?? null;
}

function toMemberView(tenantId: string, swarmId: string, row: SqlRow): MemberView {
  const run = memberRun(tenantId, swarmId, row);
  const memberId = String(row.id);
  return {
    member_id: memberId,
    swarm_id: swarmId,
    name: String(row.name),
    role: String(row.role),
    task: String(row.task),
    status: String(row.status),
    depth: Number(row.depth ?? 1),
    agent_id: row.agent_id ? String(row.agent_id) : null,
    task_id: row.task_id ? String(row.task_id) : null,
    session_id: row.session_id ? String(row.session_id) : null,
    run_id: run ? String(run.id) : null,
    result: row.result === null || row.result === undefined ? null : String(row.result),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    completed_at: row.completed_at ? String(row.completed_at) : null,
  };
}

export function countMembers(members: MemberView[]): SwarmCounts {
  const counts: SwarmCounts = { total: members.length, pending: 0, running: 0, completed: 0, failed: 0, canceled: 0 };
  for (const member of members) {
    if (member.status in counts) (counts as unknown as Record<string, number>)[member.status] += 1;
  }
  return counts;
}

/* ------------------------------ 状态回写（幂等） ------------------------------ */

function mapRunStatus(memberStatus: string, run: SqlRow | null): string {
  // 已取消的成员保持取消：级联取消的语义优先于运行进度。
  if (memberStatus === 'canceled') return 'canceled';
  if (!run) return memberStatus === 'running' ? 'running' : 'pending';
  const status = String(run.status);
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'canceled' || status === 'canceling') return 'canceled';
  if (status === 'queued') return 'pending';
  return 'running';
}

function deriveSwarmStatus(row: SqlRow, memberStatuses: string[]): SwarmState {
  if (Number(row.cancel_requested ?? 0) === 1 || String(row.status) === 'canceled') return 'canceled';
  const unfinished = memberStatuses.some((s) => s === 'pending' || s === 'running');
  if (unfinished) return memberStatuses.every((s) => s === 'pending') && String(row.status) === 'creating'
    ? 'creating' : 'running';
  if (memberStatuses.some((s) => s === 'failed')) return 'failed';
  if (memberStatuses.some((s) => s === 'canceled')) return 'canceled';
  return 'completed';
}

export function summarizeCounts(counts: SwarmCounts, status: string): string {
  const parts = [`${counts.completed}/${counts.total} 成员完成`];
  if (counts.failed) parts.push(`${counts.failed} 失败`);
  if (counts.canceled) parts.push(`${counts.canceled} 已取消`);
  if (counts.pending || counts.running) parts.push(`${counts.pending + counts.running} 未结束`);
  parts.push(`swarm=${status}`);
  return parts.join('；');
}

export function buildResultPayload(
  view: SwarmView,
  members: MemberView[],
  counts: SwarmCounts,
  status: string,
  aggregatedAt: string,
): Record<string, unknown> {
  return {
    swarm_id: view.swarm_id,
    goal: view.goal,
    status,
    depth: view.depth,
    aggregated_at: aggregatedAt,
    counts: { ...counts },
    members: members.map((member) => ({
      member_id: member.member_id,
      name: member.name,
      role: member.role,
      status: member.status,
      depth: member.depth,
      agent_id: member.agent_id,
      task_id: member.task_id,
      session_id: member.session_id,
      run_id: member.run_id,
      result: member.result,
      error: member.error,
    })),
    summary_text: summarizeCounts(counts, status),
  };
}

export interface SwarmDetail {
  swarm: SwarmView;
  members: MemberView[];
  counts: SwarmCounts;
}

function memberRows(tenantId: string, swarmId: string): SqlRow[] {
  return db().prepare(`
    SELECT * FROM swarm_members WHERE tenant_id = ? AND swarm_id = ?
    ORDER BY created_at ASC, rowid ASC
  `).all(tenantId, swarmId) as SqlRow[];
}

function reload(tenantId: string, swarmId: string): SwarmDetail {
  const row = requireSwarmRow(tenantId, swarmId);
  const members = memberRows(tenantId, swarmId).map((member) => toMemberView(tenantId, swarmId, member));
  return { swarm: toSwarmView(row, tenantId), members, counts: countMembers(members) };
}

/** agent_runs 里代表「工作尚未结束」的状态；与 agent-loop 的 RECOVERABLE_RUN_STATUSES 一致。 */
const UNFINISHED_RUN_STATUSES = ['queued', 'running', 'waiting', 'waiting_approval', 'canceling'] as const;

/**
 * 成员 Agent 归档（配额卫生）：swarm 到达终态或取消后，其成员 Agent 行写入 archived_at。
 * - 保留行、任务、运行与审计（不删除任何证据），只是不再占用每租户「未归档 Agent」配额；
 * - 归档判据是「该成员没有未终态运行」，不是「所属 swarm 已终态」：swarm 状态只是聚合代理，
 *   用它代理个体状态会在任何 run 未及时终态的时序上把 Agent 提前回收，之后恢复只能得到
 *   E_AGENT_NOT_FOUND。未满足条件时本次跳过，由后续 reconcile 补齐（见 recoverSwarms）；
 * - 同时把 status 置为 archived：否则会出现 `status='active'` + `archived_at` 有值的误导组合
 *   （列表里像还活着，实际任何 run/wait 都报不存在），与 org 服务的 archiveAgent 语义保持一致；
 * - 条件 UPDATE `archived_at IS NULL`，因此 reconcile/cancel 反复调用都幂等；
 * - 不写审计/事件（终态与取消本身已有聚合审计），避免重复调用产生可观测差异。
 */
function archiveMemberAgents(tenantId: string, swarmId: string, at: string): number {
  const placeholders = UNFINISHED_RUN_STATUSES.map(() => '?').join(',');
  const update = db().prepare(`
    UPDATE agents SET archived_at = COALESCE(archived_at, ?), status = 'archived', updated_at = ?
    WHERE tenant_id = ? AND archived_at IS NULL
      AND id IN (
        SELECT agent_id FROM swarm_members
        WHERE tenant_id = ? AND swarm_id = ? AND agent_id IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM agent_runs r
        WHERE r.tenant_id = agents.tenant_id AND r.agent_id = agents.id
          AND r.status IN (${placeholders})
      )
  `).run(at, at, tenantId, tenantId, swarmId, ...UNFINISHED_RUN_STATUSES);
  return update.changes;
}

/**
 * 把成员运行终态回写为成员/swarm 状态，并在终态首次出现时写 `swarms.result`。
 * 只有状态真正变化才写库、审计与事件，因此可以随时重复调用（status/wait/aggregate/启动恢复）。
 */
export function reconcileSwarm(tenantId: string, swarmId: string): SwarmDetail {
  const row = requireSwarmRow(tenantId, swarmId);
  const rows = memberRows(tenantId, swarmId);
  const transitions: Array<{ row: SqlRow; next: string; run: SqlRow | null }> = [];
  const nextStatuses: string[] = [];
  for (const member of rows) {
    const run = memberRun(tenantId, swarmId, member);
    const current = String(member.status);
    const next = mapRunStatus(current, run);
    nextStatuses.push(next);
    if (next !== current) transitions.push({ row: member, next, run });
  }
  const nextSwarmStatus = deriveSwarmStatus(row, nextStatuses);
  // 运行预算按成员运行的真实用量重算，避免重启或重复续算造成重复累加。
  const usedBudget = Number((db().prepare(`
    SELECT COALESCE(SUM(used_budget), 0) AS used FROM agent_runs
    WHERE tenant_id = ? AND idempotency_key LIKE ?
  `).get(tenantId, `swarm:${swarmId}:%`) as { used: number }).used);
  const currentStatus = String(row.status);
  const currentUsed = Number(row.used_budget ?? 0);
  const needsResult = TERMINAL_SWARM_STATUSES.has(nextSwarmStatus) && (row.result === null || row.result === undefined);
  const swarmChanged = nextSwarmStatus !== currentStatus || usedBudget !== currentUsed || needsResult;
  if (!transitions.length && !swarmChanged) {
    // 已经终态（或刚被取消）却还有成员 Agent 未归档时，这里补齐；重复调用不产生任何变化。
    if (TERMINAL_SWARM_STATUSES.has(nextSwarmStatus)) {
      const retiredAt = nowIso();
      archiveMemberAgents(tenantId, swarmId, retiredAt);
      revokeSwarmMemberGrants(tenantId, swarmId, retiredAt);
    }
    return reload(tenantId, swarmId);
  }

  const at = nowIso();
  const actor = { type: 'system' as const, id: 'swarm-reconciler' };
  tx(() => {
    for (const transition of transitions) {
      const memberId = String(transition.row.id);
      const run = transition.run;
      const result = transition.next === 'completed' && run?.result ? String(run.result).slice(0, 20_000) : null;
      const error = transition.next === 'failed'
        ? String(run?.error ?? 'E_MEMBER_FAILED: 成员运行失败').slice(0, 2000)
        : transition.next === 'canceled' && run?.error ? String(run.error).slice(0, 2000) : null;
      const terminal = TERMINAL_SWARM_STATUSES.has(transition.next);
      db().prepare(`
        UPDATE swarm_members SET status = ?, result = ?, error = ?, updated_at = ?, completed_at = ?
        WHERE id = ? AND tenant_id = ? AND status = ?
      `).run(transition.next, result, error, at, terminal ? at : null, memberId, tenantId, String(transition.row.status));
      // 成员任务跟随成员终态；只在允许的状态里改，避免覆盖人工完成/取消。
      if (terminal && transition.row.task_id) {
        const taskStatus = transition.next === 'completed' ? 'done' : transition.next === 'canceled' ? 'canceled' : 'blocked';
        db().prepare(`
          UPDATE tasks SET status = ?, result = COALESCE(?, result), updated_at = ?,
            completed_at = CASE WHEN ? = 'done' THEN ? ELSE completed_at END,
            canceled_at = CASE WHEN ? = 'canceled' THEN ? ELSE canceled_at END
          WHERE id = ? AND tenant_id = ? AND status NOT IN ('done', 'canceled')
        `).run(taskStatus, result, at, taskStatus, at, taskStatus, at, String(transition.row.task_id), tenantId);
      }
      recordAudit({
        tenantId, actor, action: `swarm.member_${transition.next}`,
        entityType: 'swarm_member', entityId: memberId,
        summary: `成员 ${String(transition.row.name)} 状态 ${String(transition.row.status)} -> ${transition.next}`,
        detail: { swarm_id: swarmId, run_id: run ? String(run.id) : null },
        risk: transition.next === 'failed' ? 'medium' : 'low',
      });
      emitPlatformEvent(tenantId, 'swarm.member_updated', {
        swarm_id: swarmId, member_id: memberId, status: transition.next, at,
      });
    }
    db().prepare(`
      UPDATE swarms SET status = ?, used_budget = ?, updated_at = ?,
        completed_at = CASE WHEN ? IN ('completed','failed','canceled') THEN COALESCE(completed_at, ?) ELSE completed_at END
      WHERE id = ? AND tenant_id = ?
    `).run(nextSwarmStatus, usedBudget, at, nextSwarmStatus, at, swarmId, tenantId);
    if (needsResult) {
      const detail = reload(tenantId, swarmId);
      const payload = buildResultPayload(detail.swarm, detail.members, detail.counts, nextSwarmStatus, at);
      db().prepare(`
        UPDATE swarms SET result = ? WHERE id = ? AND tenant_id = ? AND result IS NULL
      `).run(JSON.stringify(payload), swarmId, tenantId);
    }
    if (nextSwarmStatus !== currentStatus) {
      recordAudit({
        tenantId, actor, action: `swarm.${nextSwarmStatus}`, entityType: 'swarm', entityId: swarmId,
        summary: `Swarm 状态 ${currentStatus} -> ${nextSwarmStatus}`,
        detail: { used_budget: usedBudget, members: rows.length },
        risk: nextSwarmStatus === 'failed' ? 'medium' : 'low',
      });
      emitPlatformEvent(tenantId, 'swarm.updated', {
        swarm_id: swarmId, status: nextSwarmStatus, depth: Number(row.depth ?? 0), at,
      });
    }
    // 终态后归档成员 Agent：释放租户 Agent 配额（行保留，审计不丢）。
    // 归档要求成员运行已终态；条件不满足时推迟，等下一次 reconcile 补齐。
    // 同一门槛下撤销本 Swarm 自己授予的成员工具授权（只认 source=swarm + swarm_id 标记）。
    if (TERMINAL_SWARM_STATUSES.has(nextSwarmStatus)) {
      archiveMemberAgents(tenantId, swarmId, at);
      revokeSwarmMemberGrants(tenantId, swarmId, at);
    }
  });
  return reload(tenantId, swarmId);
}

/* ------------------------------ 创建 ------------------------------ */

export interface SpawnMemberSpec {
  name: string;
  role?: string;
  task: string;
  budget?: number;
}

export interface SpawnSwarmInput {
  goal: string;
  members: SpawnMemberSpec[];
  max_agents?: number;
  max_depth?: number;
  budget?: number;
  parent_swarm_id?: string | null;
  /** 成员工具子集；必须是只读模板的子集，未给则整份只读模板。超集显式失败。 */
  member_tools?: string[];
}

export interface SpawnSwarmResult extends SwarmDetail {
  /** 本次真实授予每个成员的只读工具集合（落库在 tool_grants，终态归档时撤销）。 */
  member_tools: string[];
}

interface PreparedMember {
  memberId: string;
  agentId: string;
  sessionId: string;
  taskId: string;
  name: string;
  role: string;
  task: string;
  budget: number;
}

function insertAgentSession(
  sessionId: string,
  tenantId: string,
  agentKey: string,
  parentSessionId: string | null,
  at: string,
): void {
  db().prepare(`
    INSERT INTO sessions (session_id, tenant_id, status, created_at, updated_at, checkpoint, kind, agent, parent_session_id)
    VALUES (?, ?, 'created', ?, ?, NULL, 'agent', ?, ?)
  `).run(sessionId, tenantId, at, at, agentKey.slice(0, 120), parentSessionId);
}

export async function spawnSwarm(ctx: SwarmContext, input: SpawnSwarmInput): Promise<SpawnSwarmResult> {
  const identity = callerIdentity(ctx);
  assertNotSwarmMember(ctx, identity.agentId);

  const goal = String(input.goal ?? '').trim();
  if (!goal || goal.length > 2000) fail('E_SWARM_INVALID', 'goal 长度必须为 1..2000');
  const specs = Array.isArray(input.members) ? input.members : [];
  if (!specs.length) fail('E_SWARM_INVALID', 'members 不能为空');
  if (specs.length > HARD_LIMITS.maxSwarmAgents) {
    fail('E_SWARM_LIMIT_EXCEEDED', `成员数 ${specs.length} 超过硬上限 ${HARD_LIMITS.maxSwarmAgents}；入参不能覆盖硬限制`);
  }
  const maxAgents = input.max_agents ?? specs.length;
  if (!Number.isInteger(maxAgents) || maxAgents < 1) fail('E_SWARM_INVALID', 'max_agents 必须是正整数');
  if (maxAgents > HARD_LIMITS.maxSwarmAgents) {
    fail('E_SWARM_LIMIT_EXCEEDED', `max_agents ${maxAgents} 超过硬上限 ${HARD_LIMITS.maxSwarmAgents}`);
  }
  if (specs.length > maxAgents) {
    fail('E_SWARM_CAPACITY_EXCEEDED', `成员数 ${specs.length} 超过本次允许的 max_agents=${maxAgents}`);
  }
  const maxDepth = input.max_depth ?? HARD_LIMITS.maxSwarmDepth;
  if (!Number.isInteger(maxDepth) || maxDepth < 0) fail('E_SWARM_INVALID', 'max_depth 必须是非负整数');
  if (maxDepth > HARD_LIMITS.maxSwarmDepth) {
    fail('E_SWARM_LIMIT_EXCEEDED', `max_depth ${maxDepth} 超过硬上限 ${HARD_LIMITS.maxSwarmDepth}`);
  }
  // 成员工具：默认整份只读模板；显式声明只允许在这个子集内收紧，超集显式失败（不截断、不提升）。
  const memberTools = resolveSwarmMemberTools(input.member_tools);

  // 深度与父子 Session 绑定：子 Swarm 的协调 Session 挂在父 Swarm 的协调 Session 下。
  let depth = 0;
  let coordinatorParent: string | null;
  if (input.parent_swarm_id) {
    const parent = requireAccessibleSwarm(ctx, String(input.parent_swarm_id), identity);
    if (TERMINAL_SWARM_STATUSES.has(String(parent.status))) {
      fail('E_SWARM_TERMINAL', '父 Swarm 已结束（完成/失败/取消），不能继续派生');
    }
    depth = Number(parent.depth ?? 0) + 1;
    if (depth > HARD_LIMITS.maxSwarmDepth) {
      fail('E_SWARM_DEPTH_EXCEEDED', `嵌套深度 ${depth} 超过硬上限 ${HARD_LIMITS.maxSwarmDepth}`);
    }
    if (depth > Number(parent.max_depth ?? HARD_LIMITS.maxSwarmDepth)) {
      fail('E_SWARM_DEPTH_EXCEEDED', `父 Swarm 限定 max_depth=${String(parent.max_depth)}`);
    }
    if (depth > maxDepth) fail('E_SWARM_DEPTH_EXCEEDED', `子 Swarm 深度 ${depth} 超过本次 max_depth=${maxDepth}`);
    coordinatorParent = parent.parent_session_id ? String(parent.parent_session_id) : null;
  } else {
    coordinatorParent = ctx.sessionId;
    if (identity.agentId) {
      // 真实 Agent 上下文必须绑定已存在的 session（沿用 wait-service 的绑定语义）。
      if (!getSession(ctx.sessionId, ctx.tenantId)) {
        fail('E_SESSION_NOT_FOUND', '当前 session 不存在或不属于当前租户');
      }
    }
  }

  const memberBudgets: number[] = [];
  for (const spec of specs) {
    if (spec.budget === undefined || spec.budget === null) { memberBudgets.push(0); continue; }
    const value = Number(spec.budget);
    if (!Number.isFinite(value) || value <= 0) fail('E_SWARM_INVALID', '成员 budget 必须是正数');
    memberBudgets.push(value);
  }
  const requestedBudget = memberBudgets.reduce((sum, value) => sum + value, 0);
  const defaultBudget = Math.min(specs.length * DEFAULT_MEMBER_BUDGET, HARD_LIMITS.maxSwarmBudget);
  const budget = input.budget === undefined || input.budget === null
    ? Math.max(defaultBudget, requestedBudget) : Number(input.budget);
  if (!Number.isFinite(budget) || budget <= 0) fail('E_SWARM_INVALID', 'budget 必须是正数');
  if (budget > HARD_LIMITS.maxSwarmBudget) {
    fail('E_SWARM_LIMIT_EXCEEDED', `budget ${budget} 超过硬上限 ${HARD_LIMITS.maxSwarmBudget}`);
  }
  if (requestedBudget > budget) {
    fail('E_SWARM_BUDGET_EXCEEDED', `成员预算合计 ${requestedBudget} 超过 swarm 预算 ${budget}`);
  }

  const seenNames = new Set<string>();
  specs.forEach((spec, index) => {
    const name = String(spec.name ?? '').trim();
    if (!name || name.length > 60) fail('E_SWARM_INVALID', `members[${index}].name 长度必须为 1..60`);
    const key = name.toLocaleLowerCase();
    if (seenNames.has(key)) fail('E_SWARM_INVALID', `成员名称重复：${name}`);
    seenNames.add(key);
    if (!String(spec.task ?? '').trim()) fail('E_SWARM_INVALID', `members[${index}].task 不能为空`);
    if (String(spec.task).length > 20_000) fail('E_SWARM_INVALID', `members[${index}].task 最长 20000 字`);
  });

  const activeSwarms = Number((db().prepare(`
    SELECT COUNT(*) AS n FROM swarms WHERE tenant_id = ? AND status IN ('creating','running')
  `).get(ctx.tenantId) as { n: number }).n);
  if (activeSwarms >= MAX_ACTIVE_SWARMS_PER_AGENT) {
    fail('E_SWARM_LIMIT_EXCEEDED', `租户内同时存活的 Swarm 已达 ${MAX_ACTIVE_SWARMS_PER_AGENT} 个上限`);
  }
  // 成员是真实 Agent：与 org 服务共用同一个每租户 Agent 上限，spawn 不能越过它。
  const agentCount = Number((db().prepare(`
    SELECT COUNT(*) AS n FROM agents WHERE tenant_id = ? AND archived_at IS NULL
  `).get(ctx.tenantId) as { n: number }).n);
  if (agentCount + specs.length > HARD_LIMITS.maxAgentsPerTenant) {
    fail('E_AGENT_LIMIT_EXCEEDED',
      `新增 ${specs.length} 个成员 Agent 会超过每租户上限 ${HARD_LIMITS.maxAgentsPerTenant}（当前 ${agentCount}）`);
  }

  const swarmId = newId('swarm');
  const coordinatorSessionId = randomUUID();
  const at = nowIso();
  const actor = actorOf(ctx);
  const shortId = swarmId.replace(/^swarm[_-]/, '').slice(0, 8);
  const prepared: PreparedMember[] = [];
  const perMemberBudget = budget / specs.length;

  tx(() => {
    insertAgentSession(coordinatorSessionId, ctx.tenantId, `swarm:${swarmId}`, coordinatorParent, at);
    db().prepare(`
      INSERT INTO swarms
        (id, tenant_id, parent_agent_id, parent_session_id, goal, status, max_agents, max_depth,
         depth, budget, used_budget, result, cancel_requested, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, 'creating', ?, ?, ?, ?, 0, NULL, 0, ?, ?, NULL)
    `).run(
      swarmId, ctx.tenantId, identity.agentId, coordinatorSessionId, goal,
      maxAgents, maxDepth, depth, budget, at, at,
    );
    specs.forEach((spec, index) => {
      const memberId = newId('member');
      const agentId = newId('agent');
      const sessionId = randomUUID();
      const taskId = newId('task');
      const name = String(spec.name).trim();
      const role = String(spec.role ?? 'worker').trim().slice(0, 40) || 'worker';
      const task = String(spec.task).trim();
      const memberBudget = memberBudgets[index] || perMemberBudget;
      // 成员 Agent 名带 swarm 短 id，避免同租户 name_key 冲突，也便于审计识别来源。
      const agentName = `swarm-${shortId}-${name}`.slice(0, 80);
      insertAgentSession(sessionId, ctx.tenantId, `${shortId}:${name}`, coordinatorSessionId, at);
      db().prepare(`
        INSERT INTO agents
          (id, tenant_id, name, name_key, role, department_id, manager_id, prompt, autonomy, status,
           model_provider_id, model_name, memory_scope, budget_daily, budget_per_run, session_id,
           created_by, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'low', 'active', NULL, NULL, 'agent', NULL, ?, NULL, ?, ?, ?, NULL)
      `).run(
        agentId, ctx.tenantId, agentName, agentName.toLocaleLowerCase(), SWARM_MEMBER_ROLE,
        identity.agentId, task.slice(0, 20_000), memberBudget, actor.id, at, at,
      );
      db().prepare(`
        INSERT INTO tasks
          (id, tenant_id, title, description, status, priority, creator_agent_id, assignee_agent_id,
           goal_id, parent_task_id, due_at, acceptance, result, idempotency_key, version,
           created_at, updated_at, completed_at, canceled_at, archived_at)
        VALUES (?, ?, ?, ?, 'todo', 'normal', ?, ?, NULL, NULL, NULL, NULL, NULL, ?, 1, ?, ?, NULL, NULL, NULL)
      `).run(
        taskId, ctx.tenantId, task.slice(0, 120), task, identity.agentId, agentId,
        `swarm:${swarmId}:${memberId}`, at, at,
      );
      db().prepare(`
        INSERT INTO swarm_members
          (id, tenant_id, swarm_id, agent_id, task_id, session_id, name, role, task, depth,
           status, result, error, created_at, updated_at, completed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, NULL)
      `).run(
        memberId, ctx.tenantId, swarmId, agentId, taskId, sessionId, name, role, task, depth + 1, at, at,
      );
      // 最小授权真实落库：成员只能调只读模板内的工具，且仍由 invoke → policy 统一判定。
      grantSwarmMemberTools({
        tenantId: ctx.tenantId, agentId, swarmId, tools: memberTools, grantedBy: actor.id, at,
      });
      prepared.push({ memberId, agentId, sessionId, taskId, name, role, task, budget: memberBudget });
    });
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'swarm.created', entityType: 'swarm', entityId: swarmId,
      summary: `创建 Swarm（${prepared.length} 名成员，depth=${depth}）`,
      detail: {
        goal: goal.slice(0, 200), depth, max_agents: maxAgents, max_depth: maxDepth,
        budget, parent_swarm_id: input.parent_swarm_id ?? null, member_tools: memberTools,
        members: prepared.map((member) => ({ member_id: member.memberId, name: member.name, role: member.role })),
      },
      risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'swarm.created', {
      swarm_id: swarmId, goal: goal.slice(0, 200), status: 'creating', depth,
      parent_agent_id: identity.agentId, member_count: prepared.length, at,
    });
  });

  // 真实运行：每个成员一个子 Session + 一个 agent_runs；模型不可用时运行显式失败，不伪造结果。
  const startFailures: string[] = [];
  for (const member of prepared) {
    try {
      await startAgentRun({
        tenantId: ctx.tenantId,
        agentId: member.agentId,
        input: { kind: 'swarm_member', swarm_id: swarmId, member_id: member.memberId, task: member.task },
        sessionId: member.sessionId,
        idempotencyKey: `swarm:${swarmId}:${member.memberId}`,
        budget: member.budget,
        maxTurns: 4,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      startFailures.push(`${member.name}: ${message.split(':')[0]}`);
      db().prepare(`
        UPDATE swarm_members SET status = 'failed', error = ?, updated_at = ?, completed_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'pending'
      `).run(message.slice(0, 2000), nowIso(), nowIso(), member.memberId, ctx.tenantId);
    }
  }
  db().prepare("UPDATE swarms SET status = 'running', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'creating'")
    .run(nowIso(), swarmId, ctx.tenantId);
  emitPlatformEvent(ctx.tenantId, 'swarm.started', {
    swarm_id: swarmId, status: 'running', started: prepared.length - startFailures.length,
    failed_to_start: startFailures.length, at: nowIso(),
  });

  return { ...reconcileSwarm(ctx.tenantId, swarmId), member_tools: memberTools };
}

/* ------------------------------ 查询 / 等待 / 汇总 ------------------------------ */

export function swarmStatus(ctx: SwarmContext, swarmId: string): SwarmDetail {
  const identity = callerIdentity(ctx);
  requireAccessibleSwarm(ctx, swarmId, identity);
  return reconcileSwarm(ctx.tenantId, swarmId);
}

export function swarmAggregate(ctx: SwarmContext, swarmId: string): SwarmDetail {
  const identity = callerIdentity(ctx);
  requireAccessibleSwarm(ctx, swarmId, identity);
  return reconcileSwarm(ctx.tenantId, swarmId);
}

export interface WaitSwarmResult {
  detail: SwarmDetail;
  timed_out: boolean;
  waited_ms: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, Math.max(1, ms)); });
}

/** 等待到全部成员终态或超时；用 setTimeout 轮询，不阻塞事件循环。已完成时立即返回。 */
export async function waitForSwarm(ctx: SwarmContext, swarmId: string, waitMs: number): Promise<WaitSwarmResult> {
  const identity = callerIdentity(ctx);
  requireAccessibleSwarm(ctx, swarmId, identity);
  const startedAt = Date.now();
  const deadline = startedAt + waitMs;
  let detail = reconcileSwarm(ctx.tenantId, swarmId);
  let interval = 20;
  while (!TERMINAL_SWARM_STATUSES.has(detail.swarm.status)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(interval, remaining));
    interval = Math.min(interval * 2, 200);
    detail = reconcileSwarm(ctx.tenantId, swarmId);
  }
  const waited = Date.now() - startedAt;
  return { detail, timed_out: !TERMINAL_SWARM_STATUSES.has(detail.swarm.status), waited_ms: waited };
}

export interface SwarmListResult {
  swarms: SwarmView[];
  total: number;
  limit: number;
  offset: number;
}

export function listSwarms(
  ctx: SwarmContext,
  options: { status?: string | null; limit?: number; offset?: number } = {},
): SwarmListResult {
  const identity = callerIdentity(ctx);
  const where = ['tenant_id = ?'];
  const params: unknown[] = [ctx.tenantId];
  if (!identity.manager) {
    where.push('parent_agent_id = ?');
    params.push(identity.agentId);
  }
  if (options.status) { where.push('status = ?'); params.push(options.status); }
  const clause = where.join(' AND ');
  const limit = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 20)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const total = Number((db().prepare(`SELECT COUNT(*) AS n FROM swarms WHERE ${clause}`)
    .get(...params) as { n: number }).n);
  const rows = db().prepare(`
    SELECT * FROM swarms WHERE ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SqlRow[];
  return { swarms: rows.map((row) => toSwarmView(row, ctx.tenantId)), total, limit, offset };
}

/* ------------------------------ 级联取消 ------------------------------ */

export interface CancelSwarmResult {
  changed: boolean;
  noop: boolean;
  detail: SwarmDetail;
  canceled_members: number;
  canceled_runs: number;
  canceled_waits: number;
  canceled_tasks: number;
  canceled_child_swarms: number;
}

/**
 * 收集本 swarm 的全部后代 swarm：子 swarm 的协调 Session 的 parent_session_id 指向父 swarm 的
 * 协调 Session，因此按 sessions 链逐层下钻即可（不依赖额外列）。
 */
function descendantSwarms(tenantId: string, coordinatorSessionId: string): SqlRow[] {
  const result: SqlRow[] = [];
  const seen = new Set<string>();
  let frontier = [coordinatorSessionId];
  while (frontier.length) {
    const placeholders = frontier.map(() => '?').join(',');
    const rows = db().prepare(`
      SELECT s.* FROM swarms s
      JOIN sessions p ON p.session_id = s.parent_session_id AND p.tenant_id = s.tenant_id
      WHERE s.tenant_id = ? AND p.parent_session_id IN (${placeholders})
      ORDER BY s.depth DESC, s.created_at ASC
    `).all(tenantId, ...frontier) as SqlRow[];
    const next: string[] = [];
    for (const row of rows) {
      const sessionId = String(row.parent_session_id);
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      result.push(row);
      next.push(sessionId);
    }
    frontier = next;
  }
  return result;
}

/**
 * 级联取消：父/子 Swarm、成员、运行、等待、成员任务。
 * 每个副作用都是条件 UPDATE + 计数，因此重复调用只会得到 changed=false / noop=true。
 */
export async function cancelSwarm(
  ctx: SwarmContext,
  swarmId: string,
  reason: string,
  cascade: boolean,
): Promise<CancelSwarmResult> {
  const identity = callerIdentity(ctx);
  const root = requireAccessibleSwarm(ctx, swarmId, identity);
  const targets: SqlRow[] = [...(cascade ? descendantSwarms(ctx.tenantId, String(root.parent_session_id)) : []), root];
  const actor = actorOf(ctx);
  const at = nowIso();
  const counts = { members: 0, runs: 0, waits: 0, tasks: 0, children: 0 };

  for (const target of targets) {
    const targetId = String(target.id);
    const isRoot = targetId === swarmId;
    if (!isRoot && Number(target.cancel_requested ?? 0) === 0 && String(target.status) !== 'canceled') {
      counts.children += 1;
    }
    for (const member of memberRows(ctx.tenantId, targetId)) {
      const memberId = String(member.id);
      const run = memberRun(ctx.tenantId, targetId, member);
      const runId = run ? String(run.id) : null;
      if (run && runId && !['completed', 'failed', 'canceled'].includes(String(run.status))) {
        // 先立内存标记（可中断模型回合），再落库取消状态（重启/恢复也认）。
        requestRunCancel(runId);
        const runUpdate = db().prepare(`
          UPDATE agent_runs SET status = 'canceled', updated_at = ?, finished_at = COALESCE(finished_at, ?)
          WHERE id = ? AND tenant_id = ? AND status NOT IN ('completed','failed','canceled')
        `).run(at, at, runId, ctx.tenantId);
        counts.runs += runUpdate.changes;
      }
      const memberUpdate = db().prepare(`
        UPDATE swarm_members SET status = 'canceled', error = ?, updated_at = ?, completed_at = COALESCE(completed_at, ?)
        WHERE id = ? AND tenant_id = ? AND status IN ('pending','running')
      `).run(`canceled: ${reason}`.slice(0, 2000), at, at, memberId, ctx.tenantId);
      counts.members += memberUpdate.changes;
      if (memberUpdate.changes === 1) {
        // 成员级状态变化留可观测记录；审计仍按一次取消聚合，避免刷屏。
        emitPlatformEvent(ctx.tenantId, 'swarm.member_updated', {
          swarm_id: targetId, member_id: memberId, status: 'canceled', at,
        });
      }
      if (member.task_id) {
        const taskUpdate = db().prepare(`
          UPDATE tasks SET status = 'canceled', canceled_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status NOT IN ('done','canceled')
        `).run(at, at, String(member.task_id), ctx.tenantId);
        counts.tasks += taskUpdate.changes;
      }
      const sessionId = member.session_id ? String(member.session_id) : '';
      if (sessionId) {
        const waiting = listWaits(ctx.tenantId, { status: 'waiting', sessionId, limit: 100 });
        for (const wait of waiting.waits) {
          // 等待属于成员 Agent，取消由 swarm 服务以系统身份执行（授权已在 swarm 层完成）。
          const resolved = await cancelWait(ctx.tenantId, wait.id, { type: 'system', id: 'swarm-cancel' });
          if (resolved.changed) counts.waits += 1;
        }
      }
    }
    db().prepare(`
      UPDATE swarms SET status = 'canceled', cancel_requested = 1, updated_at = ?,
        completed_at = COALESCE(completed_at, ?)
      WHERE id = ? AND tenant_id = ? AND (status != 'canceled' OR cancel_requested = 0)
    `).run(at, at, targetId, ctx.tenantId);
    // 取消即终态：成员 Agent 立刻归档，不再占用租户 Agent 配额（重复取消幂等）；
    // 同一步撤销本 Swarm 授予的工具授权（别人的 grant 不动）。
    archiveMemberAgents(ctx.tenantId, targetId, at);
    revokeSwarmMemberGrants(ctx.tenantId, targetId, at);
  }

  const changed = counts.members + counts.runs + counts.waits + counts.tasks + counts.children > 0;
  if (changed) {
    recordAudit({
      tenantId: ctx.tenantId, actor, action: 'swarm.canceled', entityType: 'swarm', entityId: swarmId,
      summary: `级联取消 Swarm（成员 ${counts.members}、运行 ${counts.runs}、等待 ${counts.waits}、任务 ${counts.tasks}、子 Swarm ${counts.children}）`,
      detail: { reason: reason.slice(0, 500), cascade, targets: targets.length },
      risk: 'medium',
    });
    emitPlatformEvent(ctx.tenantId, 'swarm.canceled', {
      swarm_id: swarmId, status: 'canceled', reason: reason.slice(0, 500), cascade,
      canceled_members: counts.members, canceled_runs: counts.runs, canceled_waits: counts.waits,
      canceled_tasks: counts.tasks, canceled_child_swarms: counts.children, at,
    });
  }
  const detail = reconcileSwarm(ctx.tenantId, swarmId);
  return {
    changed,
    noop: !changed,
    detail,
    canceled_members: counts.members,
    canceled_runs: counts.runs,
    canceled_waits: counts.waits,
    canceled_tasks: counts.tasks,
    canceled_child_swarms: counts.children,
  };
}

/**
 * 启动恢复：把所有未终态的 swarm 与真实运行状态对齐并写终态汇总。
 *
 * 归档是「等成员运行终态」才做的，因此终态 swarm 可能留下未归档成员（归档被推迟）。
 * 这里把这类 swarm 也纳入扫描：否则进程重启后只有等到有人再次 status/wait/aggregate
 * 才会补归档，配额会一直悬着。
 */
export function recoverSwarms(): { scanned: number; changed: number; details: Array<{ swarm_id: string; status: string }> } {
  const rows = db().prepare(`
    SELECT s.id, s.tenant_id, s.status FROM swarms s
    WHERE s.status IN ('creating','running')
       OR (s.status IN ('completed','failed','canceled') AND EXISTS (
         SELECT 1 FROM swarm_members m
         JOIN agents a ON a.id = m.agent_id AND a.tenant_id = m.tenant_id
         WHERE m.tenant_id = s.tenant_id AND m.swarm_id = s.id AND a.archived_at IS NULL
       ))
    ORDER BY s.created_at ASC LIMIT 500
  `).all() as Array<{ id: string; tenant_id: string; status: string }>;
  const details: Array<{ swarm_id: string; status: string }> = [];
  let changed = 0;
  for (const row of rows) {
    const before = row.status;
    const detail = reconcileSwarm(row.tenant_id, row.id);
    if (detail.swarm.status !== before) changed += 1;
    details.push({ swarm_id: row.id, status: detail.swarm.status });
  }
  return { scanned: rows.length, changed, details };
}
