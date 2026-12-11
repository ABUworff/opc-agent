/**
 * 通用审批中心：请求 → 决定 → 执行认领 → 完成/失败。
 *
 * 安全边界：
 * - 所有读写强制 tenant_id；跨租户与不存在统一为 E_APPROVAL_NOT_FOUND。
 * - 只有 owner/admin 能决定；Agent 不能批准任何审批（包括自己发起的）。
 * - action_hash 绑定工具名与规范化输入；执行恢复必须再次校验。
 * - payload/摘要/失败原因在落库前脱敏；审计与事件不复制动作输入。
 * - 决定、过期与执行认领均使用 SQLite 事务和条件 UPDATE，重复请求/决定不会产生新副作用。
 */
import { createHash } from 'node:crypto';
import {
  HARD_LIMITS,
  type ToolActor,
  type ToolDefinition,
} from '@opc-agent/shared';
import { getDb, tx } from '../data/db.js';
import {
  emitPlatformEvent,
  newId,
  recordAudit,
} from '../data/platform-repository.js';
import { redactSensitiveValue } from '../agents/audit/sensitive.js';
import type { InvokeOptions } from '../tools/invoke.js';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';
export type ApprovalDecision = 'approved' | 'rejected';
export type ApprovalRisk = 'low' | 'medium' | 'high';
export type ApprovalExecutionStatus = 'not_started' | 'running' | 'completed' | 'failed';
export type ApprovalActor = { type: 'owner' | 'admin' | 'agent'; id: string };
export type ApprovalListStatus = ApprovalStatus;

export interface ApprovalRecord {
  approval_id: string;
  id: string;
  tenant_id: string;
  agent_id: string | null;
  session_id: string | null;
  run_id: string | null;
  wait_id: string | null;
  action: string;
  action_key: string;
  action_hash: string;
  summary: string;
  payload: unknown;
  risk: ApprovalRisk;
  status: ApprovalStatus;
  requested_at: string;
  expires_at: string | null;
  decided_at: string | null;
  decided_by: string | null;
  decision_reason: string | null;
  resume_state: string | null;
  execution_status: ApprovalExecutionStatus;
  execution_result: unknown;
  executed_at: string | null;
  noop?: boolean;
}

export interface RequestToolApprovalResult {
  approval_id: string;
  status: 'pending';
  summary: string;
  action_key: string;
}

export interface ListApprovalsOptions {
  status?: ApprovalListStatus | null;
  agentId?: string | null;
  /** HTTP/API 常见 snake_case 别名；与 agentId 等价。 */
  agent_id?: string | null;
  action?: string | null;
  limit?: number;
  offset?: number;
}

export interface ListApprovalsResult {
  approvals: ApprovalRecord[];
  /** approvals 的别名，便于 API/调用方按 items 读取。 */
  items: ApprovalRecord[];
  total: number;
  limit: number;
  offset: number;
}

export interface ClaimApprovalExecutionResult extends ApprovalRecord {
  approval: ApprovalRecord;
  duplicate: boolean;
  result?: unknown;
}

export class ApprovalError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message.startsWith(code) ? message : `${code}: ${message}`);
    this.name = 'ApprovalError';
    this.code = code;
    this.details = details;
  }
}

interface ApprovalRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  agent_id: string | null;
  session_id: string | null;
  run_id: string | null;
  wait_id: string | null;
  action: string;
  action_key: string;
  action_hash: string;
  summary: string;
  payload: string;
  risk: string;
  status: string;
  requested_at: string;
  expires_at: string | null;
  decided_at: string | null;
  decided_by: string | null;
  decision_reason: string | null;
  resume_state: string | null;
  execution_status: string;
  execution_result: string | null;
  executed_at: string | null;
}

interface ManualApprovalRequest {
  tenantId: string;
  agentId?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  waitId?: string | null;
  actor?: ToolActor;
  trustedInternal?: boolean;
  shard?: string;
  action: string;
  summary: string;
  payload: unknown;
  risk?: ApprovalRisk;
  expiresInMs?: number;
  policy?: unknown;
  resumeExtra?: Record<string, unknown>;
}

const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_RESULT_CHARS = 200_000;

/** 稳定 JSON：对象键排序、数组保序；undefined/函数/Symbol 与 JSON.stringify 一样忽略。 */
export function canonicalizeApprovalInput(value: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (err) {
    throw new ApprovalError('E_APPROVAL_INPUT_INVALID', '审批输入无法序列化', {
      reason: err instanceof Error ? err.name : 'unknown',
    });
  }
  if (json === undefined) {
    throw new ApprovalError('E_APPROVAL_INPUT_INVALID', '审批输入必须是可序列化的 JSON 值');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(json); }
  catch { throw new ApprovalError('E_APPROVAL_INPUT_INVALID', '审批输入不是合法 JSON'); }
  return stableStringify(parsed);
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined && typeof child !== 'function' && typeof child !== 'symbol')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableStringify(child)}`).join(',')}}`;
  }
  return 'null';
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** action_hash 只绑定动作名和规范化输入，不随审批 id/时间变化。 */
export function approvalActionHash(action: string, input: unknown): string {
  return sha256(`${action}\n${canonicalizeApprovalInput(input)}`);
}

function approvalActionKey(action: string, input: unknown, context: {
  tenantId: string;
  agentId: string | null;
  sessionId?: string | null;
  runId?: string | null;
}): string {
  // 基础部分是 tool.name + 规范化 input 的哈希；session/run 非空时再限定运行作用域，
  // 使同一次运行的重复请求合并，不同运行的同一动作互不串审批。
  const inputHash = sha256(canonicalizeApprovalInput(input));
  const scope = {
    tenant_id: context.tenantId,
    agent_id: context.agentId,
    session_id: context.sessionId ?? null,
    run_id: context.runId ?? null,
  };
  const hasRunScope = Boolean(context.sessionId || context.runId);
  const inputKey = `${action}:${inputHash}`;
  return hasRunScope
    ? `${inputKey}:${sha256(canonicalizeApprovalInput(scope))}`
    : inputKey;
}

function normalizeAgentId(opts: InvokeOptions): string | null {
  return opts.agentId
    ?? opts.actor?.agent_id
    ?? (opts.actor?.type === 'agent' ? opts.actor.id : null);
}

function actorForRequest(opts: InvokeOptions, agentId: string | null): ToolActor {
  if (opts.actor) return opts.actor;
  if (agentId) return { type: 'agent', id: agentId, agent_id: agentId };
  return { type: 'system', id: 'invoke' };
}

function ttlFrom(policy: unknown, opts?: InvokeOptions): number | undefined {
  const candidates: unknown[] = [];
  if (policy && typeof policy === 'object') {
    const p = policy as Record<string, unknown>;
    candidates.push(p.approvalTtlMs, p.ttlMs, p.expiresInMs);
  }
  if (opts && typeof opts === 'object') {
    const o = opts as InvokeOptions & { approvalTtlMs?: unknown; expiresInMs?: unknown };
    candidates.push(o.approvalTtlMs, o.expiresInMs);
  }
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

function waitIdFromPolicy(policy: unknown): string | null {
  if (!policy || typeof policy !== 'object') return null;
  const p = policy as Record<string, unknown>;
  const value = p.waitId ?? p.wait_id;
  return typeof value === 'string' && value ? value : null;
}

/** invoke 高风险分支入口：只登记动作，绝不执行 tool.run。 */
export async function requestToolApproval<I, O>(
  tool: ToolDefinition<I, O>,
  input: unknown,
  opts: InvokeOptions,
  policy?: unknown,
): Promise<RequestToolApprovalResult> {
  const agentId = normalizeAgentId(opts);
  const risk = tool.risk ?? 'medium';
  const summary = `请求批准执行 ${tool.name}`;
  const record = createOrReuseApproval({
    tenantId: opts.tenantId,
    agentId,
    sessionId: opts.sessionId,
    runId: opts.runId ?? null,
    waitId: waitIdFromPolicy(policy),
    actor: actorForRequest(opts, agentId),
    trustedInternal: opts.trustedInternal ?? !opts.actor,
    shard: opts.shard ?? tool.shard,
    action: tool.name,
    summary,
    payload: input,
    risk,
    policy,
    expiresInMs: ttlFrom(policy, opts),
    resumeExtra: {
      kind: 'tool',
      tool: tool.name,
    },
  });
  return {
    approval_id: record.id,
    status: 'pending',
    summary: record.summary,
    action_key: record.action_key,
  };
}

/** request_approval 工具使用的通用人工动作登记入口。 */
export function requestManualApproval(input: {
  tenantId: string;
  action: string;
  summary: string;
  payload: unknown;
  risk?: ApprovalRisk;
  expiresInMs?: number;
  agentId?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  waitId?: string | null;
  actor?: ToolActor;
  trustedInternal?: boolean;
  shard?: string;
}): RequestToolApprovalResult {
  const record = createOrReuseApproval({
    ...input,
    resumeExtra: { kind: 'manual', requested_action: input.action },
  });
  return {
    approval_id: record.id,
    status: 'pending',
    summary: record.summary,
    action_key: record.action_key,
  };
}

function createOrReuseApproval(req: ManualApprovalRequest): ApprovalRecord {
  if (!req.tenantId) throw new ApprovalError('E_TENANT_REQUIRED', 'tenantId 必填');
  if (!req.action || !req.summary) {
    throw new ApprovalError('E_APPROVAL_REQUEST_INVALID', 'action 与 summary 必填');
  }
  if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(req.action)) {
    throw new ApprovalError('E_APPROVAL_REQUEST_INVALID', 'action 只能包含字母、数字、点、下划线、冒号和连字符');
  }
  if (req.risk && !['low', 'medium', 'high'].includes(req.risk)) {
    throw new ApprovalError('E_APPROVAL_REQUEST_INVALID', 'risk 只能是 low/medium/high');
  }
  const agentId = req.agentId ?? null;
  const action = req.action.slice(0, 160);
  const safePayload = redactSensitiveValue(req.payload ?? {});
  let payloadJson: string;
  try { payloadJson = JSON.stringify(safePayload); }
  catch { throw new ApprovalError('E_APPROVAL_INPUT_INVALID', '脱敏后的审批输入无法序列化'); }
  if (Buffer.byteLength(payloadJson, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new ApprovalError('E_APPROVAL_PAYLOAD_TOO_LARGE', '审批 payload 超过 1 MiB 上限');
  }

  const rawInput = req.payload ?? {};
  const actionHash = approvalActionHash(action, rawInput);
  const baseActionKey = approvalActionKey(action, rawInput, {
    tenantId: req.tenantId,
    agentId,
    sessionId: req.sessionId,
    runId: req.runId,
  });
  const ttl = req.expiresInMs ?? ttlFrom(req.policy) ?? HARD_LIMITS.defaultApprovalTtlMs;
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new ApprovalError('E_APPROVAL_REQUEST_INVALID', 'expiresInMs 必须是正数');
  }
  const requestedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttl).toISOString();
  const actor = req.actor ?? (agentId
    ? { type: 'agent' as const, id: agentId, agent_id: agentId }
    : { type: 'system' as const, id: 'approval-service' });
  const risk = req.risk ?? 'medium';
  const summary = String(redactSensitiveValue(req.summary)).slice(0, 1000);

  return tx(() => {
    const existingPending = findPendingByKeyFamily(req.tenantId, agentId, baseActionKey);
    if (existingPending) {
      if (existingPending.action_hash !== actionHash) {
        throw new ApprovalError('E_APPROVAL_HASH_MISMATCH', '同 action_key 的待审批动作哈希不一致');
      }
      if (!isExpired(existingPending, Date.now())) return existingPending;
      markExpired(existingPending, requestedAt);
    }

    const actionKey = nextActionKey(req.tenantId, agentId, baseActionKey);
    const id = newId('approval');
    const resumeState = JSON.stringify({
      schema_version: 1,
      kind: req.resumeExtra?.kind ?? 'tool',
      tool: action,
      session_id: req.sessionId ?? null,
      run_id: req.runId ?? null,
      agent_id: agentId,
      actor: req.actor ?? null,
      trusted_internal: req.trustedInternal ?? !req.actor,
      shard: req.shard ?? 'platform',
      ...req.resumeExtra,
    });

    getDb().sqlite.prepare(`
      INSERT INTO approvals
        (id, tenant_id, agent_id, session_id, run_id, wait_id, action, action_key,
         action_hash, summary, payload, risk, status, requested_at, expires_at,
         execution_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 'not_started')
    `).run(
      id, req.tenantId, agentId, req.sessionId ?? null, req.runId ?? null,
      req.waitId ?? null, action, actionKey, actionHash, summary, payloadJson,
      risk, requestedAt, expiresAt,
    );
    // resume_state 与主记录同时写入；不复制原始输入，避免绕开 payload 脱敏。
    getDb().sqlite.prepare('UPDATE approvals SET resume_state = ? WHERE id = ? AND tenant_id = ?')
      .run(resumeState, id, req.tenantId);

    const created = getApprovalRow(req.tenantId, id);
    writeAuditAndEvent({
      tenantId: req.tenantId,
      actor,
      auditAction: 'approval.requested',
      eventKind: 'approval.requested',
      record: created,
      summary,
      detail: {
        action_key: actionKey,
        action_hash: actionHash,
        expires_at: expiresAt,
        session_id: req.sessionId ?? null,
        run_id: req.runId ?? null,
      },
      eventPayload: {
        approval_id: id,
        action,
        risk,
        status: 'pending',
        summary,
        agent_id: agentId,
        expires_at: expiresAt,
      },
    });
    return created;
  });
}

function findPendingByKeyFamily(
  tenantId: string,
  agentId: string | null,
  baseActionKey: string,
): ApprovalRecord | null {
  const agentPredicate = agentId === null ? 'agent_id IS NULL' : 'agent_id = ?';
  const params: unknown[] = [tenantId];
  if (agentId !== null) params.push(agentId);
  const prefix = `${baseActionKey}#`;
  params.push(baseActionKey, prefix.length, prefix);
  const row = getDb().sqlite.prepare(`
    SELECT * FROM approvals
    WHERE tenant_id = ? AND ${agentPredicate}
      AND (action_key = ? OR substr(action_key, 1, ?) = ?)
      AND status = 'pending'
    ORDER BY requested_at DESC, rowid DESC LIMIT 1
  `).get(...params) as ApprovalRow | undefined;
  return row ? mapRow(row) : null;
}

function nextActionKey(tenantId: string, agentId: string | null, base: string): string {
  const agentPredicate = agentId === null ? 'agent_id IS NULL' : 'agent_id = ?';
  const params: unknown[] = [tenantId];
  if (agentId !== null) params.push(agentId);
  const prefix = `${base}#`;
  params.push(base, prefix.length, prefix);
  const rows = getDb().sqlite.prepare(`
    SELECT action_key FROM approvals
    WHERE tenant_id = ? AND ${agentPredicate}
      AND (action_key = ? OR substr(action_key, 1, ?) = ?)
  `).all(...params) as Array<{ action_key: string }>;
  let maxGeneration = 1;
  for (const row of rows) {
    const match = new RegExp(`^${escapeRegExp(base)}#(\\d+)$`).exec(row.action_key);
    if (match) maxGeneration = Math.max(maxGeneration, Number(match[1]));
  }
  return rows.length === 0 ? base : `${base}#${maxGeneration + 1}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getApproval(tenantId: string, approvalId: string): ApprovalRecord {
  const row = findRow(tenantId, approvalId);
  const now = Date.now();
  if (row.status === 'pending' && row.expires_at && Date.parse(row.expires_at) <= now) {
    tx(() => {
      const current = findRow(tenantId, approvalId);
      if (current.status === 'pending' && isExpired(current, now)) {
        markExpired(current, new Date(now).toISOString());
      }
    });
    return getApprovalRow(tenantId, approvalId);
  }
  return mapRow(row);
}

export function listApprovals(
  tenantId: string,
  options: ListApprovalsOptions | ApprovalStatus | null = {},
  maybeLimit?: number,
): ListApprovalsResult {
  const opts: ListApprovalsOptions = typeof options === 'string'
    ? { status: options, limit: maybeLimit }
    : (options ?? {});
  // 列表读取时同步到期，避免 UI/API 仍展示“pending”。
  expireApprovals(tenantId);
  const limit = Math.min(500, Math.max(1, Math.trunc(opts.limit ?? 100)));
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  const clauses = ['tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (opts.status) { clauses.push('status = ?'); params.push(opts.status); }
  const agentId = opts.agentId ?? opts.agent_id;
  if (agentId) { clauses.push('agent_id = ?'); params.push(agentId); }
  if (opts.action) { clauses.push('action = ?'); params.push(opts.action); }
  const where = clauses.join(' AND ');
  const total = Number((getDb().sqlite.prepare(
    `SELECT COUNT(*) AS n FROM approvals WHERE ${where}`,
  ).get(...params) as { n: number }).n);
  const rows = getDb().sqlite.prepare(`
    SELECT * FROM approvals WHERE ${where}
    ORDER BY requested_at DESC, rowid DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as ApprovalRow[];
  const approvals = rows.map(mapRow);
  return { approvals, items: approvals, total, limit, offset };
}

export function decideApproval(
  tenantId: string,
  approvalId: string,
  actor: ApprovalActor,
  decision: ApprovalDecision,
  reason?: string | null,
  expectedHash?: string | null,
): ApprovalRecord {
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new ApprovalError('E_APPROVAL_DECISION_INVALID', 'decision 只能是 approved/rejected');
  }
  if (!actor || (actor.type !== 'owner' && actor.type !== 'admin' && actor.type !== 'agent')) {
    throw new ApprovalError('E_APPROVAL_ACTOR_INVALID', '缺少有效审批决定者');
  }
  // 一期人工闸门只允许 owner/admin；在查询审批前拒绝 Agent，避免形成存在性探测。
  if (actor.type === 'agent') {
    throw new ApprovalError('E_APPROVAL_FORBIDDEN', 'Agent 无权批准或拒绝审批，必须由 owner/admin 决定');
  }

  const outcome = tx(() => {
    const row = findRow(tenantId, approvalId);
    if (expectedHash && row.action_hash !== expectedHash) {
      throw new ApprovalError('E_APPROVAL_HASH_MISMATCH', '审批动作哈希不匹配，拒绝决定');
    }
    const now = Date.now();
    if (row.status === 'pending' && isExpired(row, now)) {
      markExpired(row, new Date(now).toISOString());
      return { expired: true as const, row: getApprovalRow(tenantId, approvalId) };
    }
    if (row.status !== 'pending') {
      if (row.status === decision) {
        return { noop: true as const, row: { ...mapRow(row), noop: true } };
      }
      if (row.status === 'expired') {
        return { expired: true as const, row: mapRow(row) };
      }
      throw new ApprovalError('E_APPROVAL_DECIDED', `审批已决定为 ${row.status}，不能改为 ${decision}`);
    }

    const decidedAt = new Date(now).toISOString();
    const safeReason = reason === undefined || reason === null
      ? null
      : String(redactSensitiveValue(String(reason))).slice(0, 2000);
    const result = getDb().sqlite.prepare(`
      UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?, decision_reason = ?
      WHERE id = ? AND tenant_id = ? AND status = 'pending'
    `).run(decision, decidedAt, actor.id, safeReason, approvalId, tenantId);
    if (result.changes !== 1) {
      throw new ApprovalError('E_APPROVAL_DECIDED', '审批状态已被其他决定改变');
    }
    const updated = getApprovalRow(tenantId, approvalId);
    writeAuditAndEvent({
      tenantId,
      actor,
      auditAction: `approval.${decision}`,
      eventKind: 'approval.decided',
      record: updated,
      summary: `${decision === 'approved' ? '已批准' : '已拒绝'}：${updated.summary}`,
      detail: {
        reason: safeReason,
        action_hash: updated.action_hash,
        decided_at: decidedAt,
      },
      eventPayload: {
        approval_id: approvalId,
        action: updated.action,
        status: decision,
        agent_id: updated.agent_id,
        decided_by: actor.id,
        decided_at: decidedAt,
        reason: safeReason,
      },
    });
    return { noop: false as const, row: updated };
  });

  if ('expired' in outcome && outcome.expired) {
    throw new ApprovalError('E_APPROVAL_EXPIRED', '审批已过期，不能决定', {
      approval_id: approvalId,
      status: 'expired',
    });
  }
  return outcome.row;
}

/**
 * 原子认领批准动作。
 * - not_started → running：返回 approval 与 duplicate:false。
 * - completed：返回 duplicate:true 和已保存 result，不再执行副作用。
 * - running：E_APPROVAL_EXECUTION_BUSY。
 */
export function claimApprovalExecution(
  tenantId: string,
  approvalId: string,
  actionHash: string,
): ClaimApprovalExecutionResult {
  const outcome = tx(() => {
    const row = findRow(tenantId, approvalId);
    if (row.action_hash !== actionHash) {
      throw new ApprovalError('E_APPROVAL_HASH_MISMATCH', '执行动作哈希与审批绑定不一致');
    }
    const now = Date.now();
    if (row.status === 'pending' && isExpired(row, now)) {
      markExpired(row, new Date(now).toISOString());
      return { expired: true as const, row: getApprovalRow(tenantId, approvalId) };
    }
    if (row.status !== 'approved') {
      if (row.status === 'expired') {
        return { expired: true as const, row: mapRow(row) };
      }
      throw new ApprovalError('E_APPROVAL_NOT_APPROVED', `审批状态为 ${row.status}，不能执行`);
    }
    if (row.execution_status === 'completed') {
      const approval = mapRow(row);
      return {
        duplicate: true as const,
        row: approval,
        result: approval.execution_result,
      };
    }
    if (row.execution_status === 'running') {
      throw new ApprovalError('E_APPROVAL_EXECUTION_BUSY', '审批动作已被另一执行者认领');
    }
    if (row.execution_status === 'failed') {
      throw new ApprovalError('E_APPROVAL_EXECUTION_FAILED', '审批动作已失败，不能重复执行');
    }
    if (row.execution_status !== 'not_started') {
      throw new ApprovalError('E_APPROVAL_EXECUTION_BUSY', `未知执行状态 ${row.execution_status}`);
    }

    const claimedAt = new Date(now).toISOString();
    const update = getDb().sqlite.prepare(`
      UPDATE approvals SET execution_status = 'running'
      WHERE id = ? AND tenant_id = ? AND status = 'approved'
        AND action_hash = ? AND execution_status = 'not_started'
    `).run(approvalId, tenantId, actionHash);
    if (update.changes !== 1) {
      throw new ApprovalError('E_APPROVAL_EXECUTION_BUSY', '审批执行权已被其他执行者抢占');
    }
    const updated = getApprovalRow(tenantId, approvalId);
    writeAuditAndEvent({
      tenantId,
      actor: { type: 'system', id: 'approval-executor' },
      auditAction: 'approval.execution_claimed',
      eventKind: 'approval.execution_started',
      record: updated,
      summary: `开始执行已批准动作：${updated.action}`,
      detail: { action_hash: actionHash, claimed_at: claimedAt },
      eventPayload: {
        approval_id: approvalId,
        action: updated.action,
        status: updated.status,
        execution_status: 'running',
        agent_id: updated.agent_id,
        run_id: updated.run_id,
      },
    });
    return { duplicate: false as const, row: updated };
  });

  if ('expired' in outcome && outcome.expired) {
    throw new ApprovalError('E_APPROVAL_EXPIRED', '审批已过期，不能执行');
  }
  const approval = outcome.row;
  return {
    ...approval,
    approval,
    duplicate: outcome.duplicate,
    ...(outcome.duplicate ? { result: outcome.result } : {}),
  };
}

/**
 * 释放尚未产生副作用的认领（例如前置权限/身份校验失败）。
 * 只有仍为 running 且哈希匹配时才能回退，避免与真正执行中的动作串扰。
 */
export function releaseApprovalExecutionClaim(
  tenantId: string,
  approvalId: string,
  actionHash: string,
): boolean {
  const update = getDb().sqlite.prepare(`
    UPDATE approvals SET execution_status = 'not_started'
    WHERE id = ? AND tenant_id = ? AND status = 'approved'
      AND execution_status = 'running' AND action_hash = ?
  `).run(approvalId, tenantId, actionHash);
  return update.changes === 1;
}

/** complete(tenant,id,hash,result) 或 complete(tenant,id,result)。 */
export function completeApprovalExecution(
  tenantId: string,
  approvalId: string,
  actionHashOrResult: string | unknown,
  maybeResult?: unknown,
): ApprovalRecord {
  const hashProvided = arguments.length >= 4
    && (typeof actionHashOrResult === 'string' || actionHashOrResult === null);
  const actionHash = hashProvided ? actionHashOrResult as string | null : null;
  const result = hashProvided ? maybeResult : actionHashOrResult;
  return finishExecution(tenantId, approvalId, actionHash, 'completed', result);
}

/** fail(tenant,id,hash,error) 或 fail(tenant,id,error)。失败为终态，不允许自动重放副作用。 */
export function failApprovalExecution(
  tenantId: string,
  approvalId: string,
  actionHashOrError: string | unknown,
  maybeError?: unknown,
): ApprovalRecord {
  const hashProvided = arguments.length >= 4
    && (typeof actionHashOrError === 'string' || actionHashOrError === null);
  const actionHash = hashProvided ? actionHashOrError as string | null : null;
  const error = hashProvided ? maybeError : actionHashOrError;
  const safeError = error instanceof Error ? error.message : String(error ?? 'E_TOOL_FAILED');
  return finishExecution(tenantId, approvalId, actionHash, 'failed', {
    error: String(redactSensitiveValue(safeError)).slice(0, MAX_RESULT_CHARS),
  });
}

function finishExecution(
  tenantId: string,
  approvalId: string,
  actionHash: string | null,
  finalStatus: 'completed' | 'failed',
  result: unknown,
): ApprovalRecord {
  return tx(() => {
    const row = findRow(tenantId, approvalId);
    if (actionHash && row.action_hash !== actionHash) {
      throw new ApprovalError('E_APPROVAL_HASH_MISMATCH', '执行结果与审批动作哈希不匹配');
    }
    if (row.status !== 'approved') {
      throw new ApprovalError('E_APPROVAL_NOT_APPROVED', `审批状态为 ${row.status}，不能结束执行`);
    }
    if (row.execution_status === finalStatus) {
      return { ...mapRow(row), noop: true };
    }
    if (row.execution_status === 'completed' || row.execution_status === 'failed') {
      throw new ApprovalError('E_APPROVAL_EXECUTION_DECIDED', `执行已经结束为 ${row.execution_status}`);
    }
    const executedAt = new Date().toISOString();
    const safeResult = redactSensitiveValue(result ?? null);
    let resultJson: string;
    try { resultJson = JSON.stringify(safeResult).slice(0, MAX_RESULT_CHARS); }
    catch { resultJson = JSON.stringify({ error: 'E_APPROVAL_RESULT_UNSERIALIZABLE' }); }
    const update = getDb().sqlite.prepare(`
      UPDATE approvals SET execution_status = ?, execution_result = ?, executed_at = ?
      WHERE id = ? AND tenant_id = ? AND status = 'approved' AND execution_status = 'running'
    `).run(finalStatus, resultJson, executedAt, approvalId, tenantId);
    if (update.changes !== 1) {
      throw new ApprovalError('E_APPROVAL_EXECUTION_BUSY', '只有 running 状态的审批动作可以结束执行');
    }
    const updated = getApprovalRow(tenantId, approvalId);
    writeAuditAndEvent({
      tenantId,
      actor: { type: 'system', id: 'approval-executor' },
      auditAction: `approval.execution_${finalStatus}`,
      eventKind: 'approval.execution_finished',
      record: updated,
      summary: `${finalStatus === 'completed' ? '审批动作执行完成' : '审批动作执行失败'}：${updated.action}`,
      detail: { action_hash: updated.action_hash, executed_at: executedAt },
      eventPayload: {
        approval_id: approvalId,
        action: updated.action,
        status: updated.status,
        execution_status: finalStatus,
        agent_id: updated.agent_id,
        run_id: updated.run_id,
        executed_at: executedAt,
      },
    });
    return updated;
  });
}

/** 到期扫描；可传 tenantId 供单租户调用，或省略以覆盖全部租户。 */
export function expireApprovals(
  tenantIdOrNow?: string | number | null,
  nowInput?: string | number,
): { expired: number; approval_ids: string[]; approvals: ApprovalRecord[] } {
  const tenantId = typeof tenantIdOrNow === 'string' ? tenantIdOrNow : null;
  const nowValue = typeof tenantIdOrNow === 'number' ? tenantIdOrNow : nowInput;
  const now = nowValue === undefined ? Date.now() : new Date(nowValue).getTime();
  if (!Number.isFinite(now)) throw new ApprovalError('E_APPROVAL_TIME_INVALID', '过期扫描时间无效');
  const at = new Date(now).toISOString();

  return tx(() => {
    const rows = getDb().sqlite.prepare(`
      SELECT * FROM approvals
      WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?
        ${tenantId ? 'AND tenant_id = ?' : ''}
      ORDER BY expires_at ASC LIMIT 1000
    `).all(...(tenantId ? [at, tenantId] : [at])) as ApprovalRow[];
    const approvals: ApprovalRecord[] = [];
    for (const row of rows) {
      const current = findRow(row.tenant_id, row.id);
      if (current.status === 'pending' && isExpired(current, now)) {
        approvals.push(markExpired(current, at));
      }
    }
    return {
      expired: approvals.length,
      approval_ids: approvals.map((a) => a.id),
      approvals,
    };
  });
}

function markExpired(row: ApprovalRow | ApprovalRecord, at: string): ApprovalRecord {
  const update = getDb().sqlite.prepare(`
    UPDATE approvals SET status = 'expired', decided_at = ?, decided_by = 'system:expiry',
      decision_reason = COALESCE(decision_reason, '审批超时自动过期')
    WHERE id = ? AND tenant_id = ? AND status = 'pending'
  `).run(at, row.id, row.tenant_id);
  if (update.changes !== 1) return getApprovalRow(row.tenant_id, row.id);
  const updated = getApprovalRow(row.tenant_id, row.id);
  writeAuditAndEvent({
    tenantId: row.tenant_id,
    actor: { type: 'system', id: 'approval-expiry' },
    auditAction: 'approval.expired',
    eventKind: 'approval.expired',
    record: updated,
    summary: `审批已过期：${updated.summary}`,
    detail: { expires_at: updated.expires_at, action_hash: updated.action_hash },
    eventPayload: {
      approval_id: updated.id,
      action: updated.action,
      status: 'expired',
      agent_id: updated.agent_id,
      expires_at: updated.expires_at,
    },
  });
  return updated;
}

function isExpired(row: ApprovalRecord | ApprovalRow, now: number): boolean {
  return Boolean(row.expires_at) && Date.parse(String(row.expires_at)) <= now;
}

function findRow(tenantId: string, approvalId: string): ApprovalRow {
  if (!tenantId || !approvalId) {
    throw new ApprovalError('E_APPROVAL_NOT_FOUND', '审批不存在或不属于当前租户');
  }
  const row = getDb().sqlite.prepare(`
    SELECT * FROM approvals WHERE id = ? AND tenant_id = ?
  `).get(approvalId, tenantId) as ApprovalRow | undefined;
  if (!row) throw new ApprovalError('E_APPROVAL_NOT_FOUND', '审批不存在或不属于当前租户');
  return row;
}

function getApprovalRow(tenantId: string, approvalId: string): ApprovalRecord {
  return mapRow(findRow(tenantId, approvalId));
}

function mapRow(row: ApprovalRow): ApprovalRecord {
  return {
    approval_id: row.id,
    id: row.id,
    tenant_id: row.tenant_id,
    agent_id: row.agent_id ?? null,
    session_id: row.session_id ?? null,
    run_id: row.run_id ?? null,
    wait_id: row.wait_id ?? null,
    action: row.action,
    action_key: row.action_key,
    action_hash: row.action_hash,
    summary: row.summary,
    payload: parseJson(row.payload, {}),
    risk: (['low', 'medium', 'high'].includes(row.risk) ? row.risk : 'medium') as ApprovalRisk,
    status: row.status as ApprovalStatus,
    requested_at: row.requested_at,
    expires_at: row.expires_at ?? null,
    decided_at: row.decided_at ?? null,
    decided_by: row.decided_by ?? null,
    decision_reason: row.decision_reason ?? null,
    resume_state: row.resume_state ?? null,
    execution_status: row.execution_status as ApprovalExecutionStatus,
    execution_result: row.execution_result === null || row.execution_result === undefined
      ? null
      : parseJson(row.execution_result, row.execution_result),
    executed_at: row.executed_at ?? null,
  };
}

function parseJson(value: string, fallback: unknown): unknown {
  try { return JSON.parse(value); }
  catch { return fallback; }
}

function writeAuditAndEvent(input: {
  tenantId: string;
  actor: ToolActor;
  auditAction: string;
  eventKind: string;
  record: ApprovalRecord;
  summary: string;
  detail: Record<string, unknown>;
  eventPayload: Record<string, unknown>;
}): void {
  recordAudit({
    tenantId: input.tenantId,
    actor: input.actor,
    action: input.auditAction,
    entityType: 'approval',
    entityId: input.record.id,
    summary: input.summary,
    detail: input.detail,
    risk: input.record.risk,
  });
  emitPlatformEvent(input.tenantId, input.eventKind, input.eventPayload);
}
