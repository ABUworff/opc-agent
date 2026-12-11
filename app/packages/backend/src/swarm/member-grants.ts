/**
 * Swarm 成员的最小工具授权（只读模板）。
 *
 * 不变量：
 * - 默认只授予只读类工具（read/glob/grep/tool_search）；写类（write/edit/pwsh/cu）默认不授予，
 *   成员要产生副作用必须由父 Agent 自己做，或由父 Agent 在汇报里请老板决策。
 * - 授权只写现有 `tool_grants` 表（不新建授权通道），实际调用仍走 invoke → policy 的统一判断，
 *   因此成员既不能绕过授权，也不能靠 Swarm 代码直接执行工具（RULES.md §4）。
 * - spawn 可以显式收紧（声明只读子集），但声明超集必须显式失败（E_SWARM_TOOL_NOT_ALLOWED），
 *   不静默截断、不凭空提升。
 * - 行上带 `conditions.source='swarm'` + `swarm_id` 标记，终态归档时只撤销本 Swarm 自己授予的行，
 *   其它来源（owner 手工授权、插件绑定）的 grant 一行都不动。
 */
import { getDb } from '../data/db.js';

/** 成员 Agent 的最小授权模板：只读、无副作用。顺序即默认授予顺序。 */
export const SWARM_MEMBER_READONLY_TOOLS = ['read', 'glob', 'grep', 'tool_search'] as const;

export type SwarmMemberReadonlyTool = (typeof SWARM_MEMBER_READONLY_TOOLS)[number];

/** 默认不授予的写类工具：只用于错误说明，判定依据始终是「只读模板的子集」。 */
export const SWARM_MEMBER_WRITE_TOOLS = ['write', 'edit', 'pwsh', 'cu'] as const;

const READONLY_SET: ReadonlySet<string> = new Set<string>(SWARM_MEMBER_READONLY_TOOLS);

/** conditions 里的来源标记（与 plugin 的 `"source":"plugin"` 同构，撤销时不误伤其它来源）。 */
const SWARM_SOURCE_MARKER = '%"source":"swarm"%';

function swarmIdMarker(swarmId: string): string {
  return `%"swarm_id":"${swarmId}"%`;
}

export function isSwarmMemberReadonlyTool(name: string): boolean {
  return READONLY_SET.has(name);
}

/**
 * 解析本次 spawn 要授予成员的工具集合。
 * 未声明 → 整份只读模板；声明了 → 必须是只读模板的子集，逐项校验并保序去重。
 * 任何超集/未知名字都以 E_SWARM_TOOL_NOT_ALLOWED 显式失败（不截断成合法子集）。
 */
export function resolveSwarmMemberTools(requested?: readonly string[] | null): string[] {
  if (requested === undefined || requested === null) return [...SWARM_MEMBER_READONLY_TOOLS];
  if (!Array.isArray(requested)) {
    throw new Error('E_SWARM_TOOL_NOT_ALLOWED: member_tools 必须是工具名数组');
  }
  const resolved: string[] = [];
  for (const raw of requested) {
    const name = String(raw ?? '').trim();
    if (!name) throw new Error('E_SWARM_TOOL_NOT_ALLOWED: member_tools 不能包含空工具名');
    if (!isSwarmMemberReadonlyTool(name)) {
      const writeClass = (SWARM_MEMBER_WRITE_TOOLS as readonly string[]).includes(name)
        ? `${name} 属于写类工具，成员默认不授予`
        : `${name} 不在只读模板内`;
      throw new Error(
        `E_SWARM_TOOL_NOT_ALLOWED: ${writeClass}；成员只能声明只读子集 `
        + `(${SWARM_MEMBER_READONLY_TOOLS.join('/')})，不能提升权限`,
      );
    }
    if (!resolved.includes(name)) resolved.push(name);
  }
  return resolved;
}

export interface GrantMemberToolsInput {
  tenantId: string;
  agentId: string;
  swarmId: string;
  tools: readonly string[];
  /** 授予来源（父 Agent 或 system），与 org 服务的 granted_by 语义一致。 */
  grantedBy: string;
  at: string;
}

/** 把最小授权真实写进 `tool_grants`；调用方负责事务（spawn 的 tx 内）。 */
export function grantSwarmMemberTools(input: GrantMemberToolsInput): number {
  if (!input.tools.length) return 0;
  const db = getDb().sqlite;
  const insert = db.prepare(`
    INSERT INTO tool_grants
      (tenant_id, agent_id, tool_name, allowed, approval_required, rate_limit_per_minute,
       conditions, granted_by, created_at, updated_at)
    VALUES (?, ?, ?, 1, NULL, NULL, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, agent_id, tool_name) DO UPDATE SET
      allowed = 1, conditions = excluded.conditions, updated_at = excluded.updated_at
  `);
  const conditions = JSON.stringify({ source: 'swarm', swarm_id: input.swarmId });
  let written = 0;
  for (const tool of input.tools) {
    written += insert.run(input.tenantId, input.agentId, tool, conditions, input.grantedBy, input.at, input.at).changes;
  }
  return written;
}

/** agent_runs 里代表「工作尚未结束」的状态；与 service.ts 的归档判据保持同一张表。 */
const UNFINISHED_RUN_STATUSES = ['queued', 'running', 'waiting', 'waiting_approval', 'canceling'] as const;

/**
 * 终态撤销：只把本 Swarm 授予的行置为 allowed=0（行保留，保留授权证据与审计链）。
 * - 只认 conditions 里 source=swarm + swarm_id 匹配的行，owner 手工授权与插件来源不受影响；
 * - 与归档同一道门槛：该成员还有未终态运行时不撤销，否则在场运行会突然失去工具授权；
 *   未满足条件的成员由后续 reconcile 补齐（恢复路径同样幂等）；
 * - 条件 UPDATE `allowed = 1` 因此反复调用不产生重复变化。
 */
export function revokeSwarmMemberGrants(tenantId: string, swarmId: string, at: string): number {
  const placeholders = UNFINISHED_RUN_STATUSES.map(() => '?').join(',');
  const update = getDb().sqlite.prepare(`
    UPDATE tool_grants SET allowed = 0, updated_at = ?
    WHERE tenant_id = ? AND allowed = 1
      AND conditions LIKE '${SWARM_SOURCE_MARKER}'
      AND conditions LIKE ?
      AND agent_id IN (
        SELECT agent_id FROM swarm_members
        WHERE tenant_id = ? AND swarm_id = ? AND agent_id IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM agent_runs r
        WHERE r.tenant_id = tool_grants.tenant_id AND r.agent_id = tool_grants.agent_id
          AND r.status IN (${placeholders})
      )
  `).run(at, tenantId, swarmIdMarker(swarmId), tenantId, swarmId, ...UNFINISHED_RUN_STATUSES);
  return update.changes;
}

/** 观测/断言用：某成员当前仍然生效的授权（allowed=1）。 */
export function listSwarmMemberGrants(tenantId: string, agentId: string): string[] {
  const rows = getDb().sqlite.prepare(`
    SELECT tool_name FROM tool_grants WHERE tenant_id = ? AND agent_id = ? AND allowed = 1 ORDER BY tool_name
  `).all(tenantId, agentId) as Array<{ tool_name: string }>;
  return rows.map((row) => row.tool_name);
}
