/**
 * P2 持久化等待与事件恢复（AC-8）。
 *
 * 不变量：
 * - waits 行是唯一状态源；所有读写都带 tenant_id，工具轮询还绑定 session/agent。
 * - 首次 resolve 使用条件 UPDATE 认领，只有 changed:true 的调用可以发事件/触发恢复。
 * - resolved 与“恢复回调已成功”分开：attempts=0 表示仍需恢复，1 表示已成功投递。
 *   回调失败不会回滚终态，recoverWaits() 可在重启后继续重试。
 * - 本文件不静态依赖 agent-loop；主 Agent 通过 onWaitResolved 注册续跑回调。
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ToolActor } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import { getDb, tx } from '../data/db.js';
import {
  emitPlatformEvent, newId, recordAudit,
} from '../data/platform-repository.js';
import { redactSensitiveValue } from '../agents/audit/sensitive.js';
import { getSession } from '../session/session.js';

export type WaitKind = 'event' | 'task' | 'agent' | 'sleep' | 'owner';
export type WaitTerminalStatus = 'event' | 'completed' | 'timeout' | 'canceled';
export type WaitStatus = 'waiting' | WaitTerminalStatus;
export type WaitActor = Pick<ToolActor, 'type' | 'id'> & { agent_id?: string; session_id?: string };

export interface CreateWaitInput {
  tenantId: string;
  agentId?: string | null;
  sessionId: string;
  runId?: string | null;
  kind: WaitKind;
  condition: Record<string, unknown>;
  timeoutMs: number;
  idempotencyKey?: string | null;
  resumeState?: unknown;
  /** 仅供确定性测试/内部补算使用；HTTP 工具不接受该字段。 */
  now?: string | number | Date;
  actor?: WaitActor | null;
}

export interface CreateWaitResult {
  id: string;
  wait_id: string;
  status: WaitStatus;
  resume_token: string;
  timeout_at: string;
}

export interface WaitRecord {
  id: string;
  wait_id: string;
  tenant_id: string;
  agent_id: string | null;
  session_id: string;
  run_id: string | null;
  kind: WaitKind;
  condition: Record<string, unknown>;
  status: WaitStatus;
  timeout_at: string;
  resume_token: string;
  resume_state: unknown;
  result: unknown;
  idempotency_key: string | null;
  created_at: string;
  resolved_at: string | null;
  attempts: number;
  /** 仅当前进程最近一次回调失败原因；重启后不冒充持久化字段。 */
  last_resume_error?: string | null;
}

export interface WaitOutcome {
  wait_id: string;
  status: WaitTerminalStatus;
  result: unknown;
  resume_token: string;
}

export type WaitResolvedListener = (
  waitId: string,
  outcome: WaitOutcome,
  wait: WaitRecord,
) => Promise<void> | void;

export interface ResolveWaitResult {
  changed: boolean;
  wait: WaitRecord;
  delivery?: 'delivered' | 'pending' | 'failed';
  resume_error?: string;
}

export interface ListWaitsOptions {
  status?: WaitStatus | string | null;
  kind?: WaitKind | string | null;
  agentId?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  limit?: number;
  offset?: number;
}

export interface ResolveMatchingResult {
  matched: number;
  resolved: number;
  count: number;
  wait_ids: string[];
  results: ResolveWaitResult[];
}

interface WaitRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  agent_id: string | null;
  session_id: string;
  run_id: string | null;
  kind: string;
  condition_json: string;
  status: string;
  timeout_at: string;
  resume_token: string;
  resume_state: string | null;
  result: string | null;
  idempotency_key: string | null;
  created_at: string;
  resolved_at: string | null;
  attempts: number;
}

const listeners = new Set<WaitResolvedListener>();
const inFlight = new Set<string>();
const recentResumeErrors = new Map<string, string>();
let expiryTimer: NodeJS.Timeout | null = null;
let expiryTick: Promise<unknown> | null = null;

function ensureExpiryScheduler(): void {
  if (expiryTimer) return;
  expiryTimer = setInterval(() => {
    if (expiryTick) return;
    expiryTick = expireWaits()
      .catch((err) => {
        console.error('[wait-expiry]', err instanceof Error ? err.message : String(err));
      })
      .finally(() => { expiryTick = null; });
  }, 30_000);
  expiryTimer.unref?.();
}

export function stopWaitExpiryScheduler(): void {
  if (expiryTimer) clearInterval(expiryTimer);
  expiryTimer = null;
}

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

function db() {
  return getDb().sqlite;
}

function asTime(value: string | number | Date | undefined | null, fallback = Date.now()): number {
  if (value === undefined || value === null) return fallback;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(time)) fail('E_WAIT_TIME_INVALID', '时间必须是合法 ISO8601、时间戳或 Date');
  return time;
}

function iso(time: number): string {
  return new Date(time).toISOString();
}

function parseJson(value: string | null | undefined, fallback: unknown): unknown {
  if (value === null || value === undefined || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function serializeJson(value: unknown, fallback: string, label: string): string {
  try {
    const safe = redactSensitiveValue(value);
    const json = JSON.stringify(safe);
    if (json === undefined) return fallback;
    if (json.length > 200_000) fail('E_WAIT_PAYLOAD_TOO_LARGE', `${label} 序列化后不能超过 200000 字符`);
    return json;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('E_WAIT_')) throw err;
    return fail('E_WAIT_PAYLOAD_INVALID', `${label} 必须是可 JSON 序列化的值`);
  }
}

function mapRow(row: WaitRow): WaitRecord {
  const lastError = recentResumeErrors.get(row.id) ?? null;
  return {
    id: row.id,
    wait_id: row.id,
    tenant_id: row.tenant_id,
    agent_id: row.agent_id ?? null,
    session_id: row.session_id,
    run_id: row.run_id ?? null,
    kind: row.kind as WaitKind,
    condition: parseJson(row.condition_json, {}) as Record<string, unknown>,
    status: row.status as WaitStatus,
    timeout_at: row.timeout_at,
    resume_token: row.resume_token,
    resume_state: parseJson(row.resume_state, null),
    result: parseJson(row.result, null),
    idempotency_key: row.idempotency_key ?? null,
    created_at: row.created_at,
    resolved_at: row.resolved_at ?? null,
    attempts: Number(row.attempts ?? 0),
    ...(lastError ? { last_resume_error: lastError } : {}),
  };
}

function findRow(tenantId: string, waitId: string): WaitRow | undefined {
  if (!tenantId || !waitId) return undefined;
  return db().prepare('SELECT * FROM waits WHERE id = ? AND tenant_id = ?')
    .get(waitId, tenantId) as WaitRow | undefined;
}

function requireRow(tenantId: string, waitId: string): WaitRow {
  const row = findRow(tenantId, waitId);
  if (!row) fail('E_WAIT_NOT_FOUND', '等待不存在或不属于当前租户');
  return row;
}

function createResult(row: WaitRow): CreateWaitResult {
  return {
    id: row.id,
    wait_id: row.id,
    status: row.status as WaitStatus,
    resume_token: row.resume_token,
    timeout_at: row.timeout_at,
  };
}

function validateBinding(input: CreateWaitInput, now: number): void {
  if (!input.tenantId) fail('E_TENANT_REQUIRED', 'tenantId 必填');
  if (!input.sessionId) fail('E_SESSION_REQUIRED', '等待必须绑定已鉴权 session');
  const session = getSession(input.sessionId, input.tenantId);
  if (!session) fail('E_SESSION_NOT_FOUND', '等待绑定的 session 不存在或不属于当前租户');

  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
    fail('E_WAIT_TIMEOUT_INVALID', 'timeoutMs 必须是正数');
  }
  if (input.timeoutMs > HARD_LIMITS.maxWaitMs) {
    fail('E_LIMIT', `等待超时不能超过 ${HARD_LIMITS.maxWaitMs}ms`);
  }
  if (!input.condition || typeof input.condition !== 'object' || Array.isArray(input.condition)) {
    fail('E_WAIT_CONDITION_INVALID', 'condition 必须是 JSON 对象');
  }
  if (input.idempotencyKey !== undefined && input.idempotencyKey !== null
    && String(input.idempotencyKey).length > 160) {
    fail('E_WAIT_CONFLICT', 'idempotencyKey 最长 160 字');
  }

  if (input.agentId) {
    const agent = db().prepare(`
      SELECT id, session_id FROM agents
      WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
    `).get(input.agentId, input.tenantId) as { id: string; session_id: string | null } | undefined;
    if (!agent) fail('E_AGENT_NOT_FOUND', 'Agent 不存在、已归档或不属于当前租户');
    if (agent.session_id && agent.session_id !== input.sessionId) {
      fail('E_SESSION_MISMATCH', 'Agent 与等待 session 不匹配');
    }
  }

  if (input.runId) {
    const run = db().prepare(`
      SELECT id, agent_id, session_id FROM agent_runs WHERE id = ? AND tenant_id = ?
    `).get(input.runId, input.tenantId) as { agent_id: string; session_id: string } | undefined;
    if (!run) fail('E_WAIT_CONFLICT', 'runId 不存在或不属于当前租户');
    if (run.session_id !== input.sessionId || (input.agentId && run.agent_id !== input.agentId)) {
      fail('E_WAIT_CONFLICT', 'runId、session 与 Agent 绑定不一致');
    }
  }

  // 防止把非法日期带到 timeout_at；now 本身由 asTime 校验。
  if (!Number.isFinite(now)) fail('E_WAIT_TIME_INVALID', '创建时间无效');
}

/** 创建等待；同 tenant+session+idempotencyKey 的相同请求返回原记录。 */
export function createWait(input: CreateWaitInput): CreateWaitResult {
  const now = asTime(input.now);
  validateBinding(input, now);
  const conditionJson = serializeJson(input.condition, '{}', 'condition');
  const resumeStateJson = input.resumeState === undefined || input.resumeState === null
    ? null
    : serializeJson(input.resumeState, 'null', 'resumeState');
  const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey) : null;
  const timeoutAt = iso(now + input.timeoutMs);
  ensureExpiryScheduler();

  return tx(() => {
    if (idempotencyKey) {
      const existing = db().prepare(`
        SELECT * FROM waits
        WHERE tenant_id = ? AND session_id = ? AND idempotency_key = ?
      `).get(input.tenantId, input.sessionId, idempotencyKey) as WaitRow | undefined;
      if (existing) {
        const same = existing.kind === input.kind
          && existing.agent_id === (input.agentId ?? null)
          && existing.run_id === (input.runId ?? null)
          && existing.condition_json === conditionJson
          && existing.timeout_at === timeoutAt;
        // 相同幂等键的重试通常发生在同一毫秒；超时时间因重试时刻变化时，
        // 以原始记录为准，只比较业务条件，避免网络重试被误判冲突。
        const sameBusiness = existing.kind === input.kind
          && existing.agent_id === (input.agentId ?? null)
          && existing.run_id === (input.runId ?? null)
          && existing.condition_json === conditionJson;
        if (!same && !sameBusiness) {
          fail('E_WAIT_CONFLICT', '相同 idempotencyKey 已绑定不同的等待条件');
        }
        return createResult(existing);
      }
    }

    const id = newId('wait');
    const resumeToken = `wrt_${randomUUID()}`;
    const createdAt = iso(now);
    db().prepare(`
      INSERT INTO waits
        (id, tenant_id, agent_id, session_id, run_id, kind, condition_json, status,
         timeout_at, resume_token, resume_state, idempotency_key, created_at, attempts)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?, 0)
    `).run(
      id, input.tenantId, input.agentId ?? null, input.sessionId, input.runId ?? null,
      input.kind, conditionJson, timeoutAt, resumeToken, resumeStateJson,
      idempotencyKey, createdAt,
    );
    const row = requireRow(input.tenantId, id);
    const actor = input.actor ?? (input.agentId
      ? { type: 'agent' as const, id: input.agentId, agent_id: input.agentId }
      : { type: 'system' as const, id: 'wait-service' });
    recordAudit({
      tenantId: input.tenantId,
      actor,
      action: 'wait.created',
      entityType: 'wait',
      entityId: id,
      summary: `创建 ${input.kind} 等待`,
      detail: { session_id: input.sessionId, run_id: input.runId ?? null, timeout_at: timeoutAt },
    });
    emitPlatformEvent(input.tenantId, 'wait.created', {
      wait_id: id,
      kind: input.kind,
      status: 'waiting',
      agent_id: input.agentId ?? null,
      session_id: input.sessionId,
      run_id: input.runId ?? null,
      timeout_at: timeoutAt,
    });
    return createResult(row);
  });
}

function assertExpectedToken(row: WaitRow, expectedToken?: string | null): void {
  if (expectedToken !== undefined && expectedToken !== null && expectedToken !== row.resume_token) {
    fail('E_WAIT_CONFLICT', 'resume_token 与等待记录不匹配');
  }
}

function resolveAt(
  tenantId: string,
  waitId: string,
  status: WaitTerminalStatus,
  result: unknown,
  expectedToken: string | null | undefined,
  now: number,
): { changed: boolean; row: WaitRow } {
  if (!['event', 'completed', 'timeout', 'canceled'].includes(status)) {
    fail('E_WAIT_CONFLICT', `非法等待终态 ${String(status)}`);
  }
  const outcomeJson = serializeJson(result ?? null, 'null', 'result');
  return tx(() => {
    const row = requireRow(tenantId, waitId);
    assertExpectedToken(row, expectedToken);
    if (row.status !== 'waiting') return { changed: false, row };

    // 已到截止时间的事件/完成不能把等待改成 event/completed；超时优先。
    let finalStatus = status;
    let finalResult = result ?? null;
    if (status !== 'canceled' && status !== 'timeout' && Date.parse(row.timeout_at) <= now) {
      finalStatus = 'timeout';
      finalResult = { reason: 'timeout', timeout_at: row.timeout_at };
    }
    if (finalStatus === 'timeout' && (result === undefined || result === null)) {
      finalResult = { reason: 'timeout', timeout_at: row.timeout_at };
    }

    const resolvedAt = iso(now);
    const update = db().prepare(`
      UPDATE waits SET status = ?, result = ?, resolved_at = ?
      WHERE id = ? AND tenant_id = ? AND status = 'waiting'
    `).run(finalStatus, serializeJson(finalResult, 'null', 'result'), resolvedAt, waitId, tenantId);
    if (update.changes !== 1) {
      const current = requireRow(tenantId, waitId);
      return { changed: false, row: current };
    }
    const updated = requireRow(tenantId, waitId);
    recordAudit({
      tenantId,
      actor: { type: 'system', id: 'wait-resolver' },
      action: `wait.${finalStatus}`,
      entityType: 'wait',
      entityId: waitId,
      summary: `等待结束为 ${finalStatus}`,
      detail: {
        kind: row.kind,
        session_id: row.session_id,
        run_id: row.run_id,
        resolved_at: resolvedAt,
      },
    });
    emitPlatformEvent(tenantId, 'wait.resolved', {
      wait_id: waitId,
      kind: row.kind,
      status: finalStatus,
      agent_id: row.agent_id,
      session_id: row.session_id,
      run_id: row.run_id,
      resolved_at: resolvedAt,
    });
    return { changed: true, row: updated };
  });
}

async function dispatch(row: WaitRow): Promise<ResolveWaitResult['delivery']> {
  const record = mapRow(row);
  if (row.status === 'waiting') return 'pending';
  if (Number(row.attempts) > 0) return 'delivered';
  if (listeners.size === 0) return 'pending';
  if (inFlight.has(row.id)) return 'pending';

  inFlight.add(row.id);
  recentResumeErrors.delete(row.id);
  try {
    const outcome: WaitOutcome = {
      wait_id: row.id,
      status: row.status as WaitTerminalStatus,
      result: record.result,
      resume_token: row.resume_token,
    };
    const settled = await Promise.allSettled([...listeners].map((listener) => listener(row.id, outcome, record)));
    const rejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (rejected) {
      const message = rejected.reason instanceof Error ? rejected.reason.message : String(rejected.reason);
      recentResumeErrors.set(row.id, message.slice(0, 2000));
      return 'failed';
    }
    db().prepare(`
      UPDATE waits SET attempts = 1
      WHERE id = ? AND tenant_id = ? AND status != 'waiting' AND attempts = 0
    `).run(row.id, row.tenant_id);
    return 'delivered';
  } finally {
    inFlight.delete(row.id);
  }
}

function resultWithDelivery(
  changed: boolean,
  row: WaitRow,
  delivery?: ResolveWaitResult['delivery'],
): ResolveWaitResult {
  const record = mapRow(row);
  return {
    changed,
    wait: record,
    ...(delivery ? { delivery } : {}),
    ...(record.last_resume_error ? { resume_error: record.last_resume_error } : {}),
  };
}

/** 原子结束等待；重复/竞争结束返回 changed:false，不覆盖首个终态。 */
export async function resolveWait(
  tenantId: string,
  waitId: string,
  status: WaitTerminalStatus,
  result?: unknown,
  expectedToken?: string,
  nowInput?: string | number | Date,
): Promise<ResolveWaitResult> {
  const now = asTime(nowInput);
  const resolved = resolveAt(tenantId, waitId, status, result, expectedToken, now);
  if (!resolved.changed) {
    return resultWithDelivery(false, resolved.row, Number(resolved.row.attempts) > 0 ? 'delivered' : 'pending');
  }
  const delivery = await dispatch(resolved.row);
  const fresh = requireRow(tenantId, waitId);
  return resultWithDelivery(true, fresh, delivery);
}

/** owner/admin/system 可取消任意等待；Agent 只能取消自己的。 */
export async function cancelWait(
  tenantId: string,
  waitId: string,
  actor?: WaitActor | null,
): Promise<ResolveWaitResult> {
  const row = requireRow(tenantId, waitId);
  if (actor && actor.type === 'agent') {
    const actorId = actor.agent_id ?? actor.id;
    if (!row.agent_id || row.agent_id !== actorId
      || (actor.session_id && actor.session_id !== row.session_id)) {
      fail('E_WAIT_NOT_FOUND', '等待不存在、不属于当前 Agent 或 session');
    }
  }
  if (row.status !== 'waiting') {
    return resultWithDelivery(false, row, Number(row.attempts) > 0 ? 'delivered' : 'pending');
  }

  const now = Date.now();
  const changed = tx(() => {
    const update = db().prepare(`
      UPDATE waits SET status = 'canceled', resolved_at = ?
      WHERE id = ? AND tenant_id = ? AND status = 'waiting'
    `).run(iso(now), waitId, tenantId);
    if (update.changes !== 1) return false;
    const updated = requireRow(tenantId, waitId);
    const auditActor = actor ?? { type: 'system' as const, id: 'wait-service' };
    recordAudit({
      tenantId,
      actor: auditActor,
      action: 'wait.canceled',
      entityType: 'wait',
      entityId: waitId,
      summary: '取消等待',
      detail: { kind: row.kind, session_id: row.session_id, run_id: row.run_id },
    });
    emitPlatformEvent(tenantId, 'wait.resolved', {
      wait_id: waitId,
      kind: row.kind,
      status: 'canceled',
      agent_id: row.agent_id,
      session_id: row.session_id,
      run_id: row.run_id,
      canceled_by: auditActor.id,
      resolved_at: iso(now),
    });
    return true;
  });
  const current = requireRow(tenantId, waitId);
  if (!changed) return resultWithDelivery(false, current);
  const delivery = await dispatch(current);
  return resultWithDelivery(true, requireRow(tenantId, waitId), delivery);
}

export function getWait(tenantId: string, waitId: string): WaitRecord {
  return mapRow(requireRow(tenantId, waitId));
}

/** 工具轮询：token 必须同时匹配租户、session 与 Agent（如有）。 */
export function getWaitByResumeToken(
  tenantId: string,
  resumeToken: string,
  sessionId: string,
  agentId?: string | null,
): WaitRecord {
  if (!resumeToken) fail('E_WAIT_NOT_FOUND', 'resume_token 必填');
  const row = db().prepare(`
    SELECT * FROM waits WHERE tenant_id = ? AND resume_token = ? AND session_id = ?
  `).get(tenantId, resumeToken, sessionId) as WaitRow | undefined;
  if (!row) fail('E_WAIT_NOT_FOUND', '等待不存在、session 不匹配或不属于当前租户');
  if (agentId && row.agent_id && row.agent_id !== agentId) {
    fail('E_WAIT_NOT_FOUND', '等待不属于当前 Agent');
  }
  if (agentId && !row.agent_id) {
    // owner/内部创建的无 Agent 等待不能被普通 Agent 读取。
    fail('E_WAIT_NOT_FOUND', '等待不属于当前 Agent');
  }
  return mapRow(row);
}

export function listWaits(tenantId: string, options: ListWaitsOptions = {}) {
  const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 100)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const clauses = ['tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (options.status) { clauses.push('status = ?'); params.push(options.status); }
  if (options.kind) { clauses.push('kind = ?'); params.push(options.kind); }
  if (options.agentId) { clauses.push('agent_id = ?'); params.push(options.agentId); }
  if (options.sessionId) { clauses.push('session_id = ?'); params.push(options.sessionId); }
  if (options.runId) { clauses.push('run_id = ?'); params.push(options.runId); }
  const where = clauses.join(' AND ');
  const total = Number((db().prepare(`SELECT COUNT(*) AS n FROM waits WHERE ${where}`)
    .get(...params) as { n: number }).n);
  const rows = db().prepare(`
    SELECT * FROM waits WHERE ${where}
    ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as WaitRow[];
  const waits = rows.map(mapRow);
  return { waits, items: waits, total, count: waits.length, limit, offset };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** condition 顶层与 condition.filter 中的每个期望字段都必须精确相等。 */
function conditionMatches(condition: Record<string, unknown>, candidate: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(condition)) {
    if (key === 'filter') continue;
    if (!Object.prototype.hasOwnProperty.call(candidate, key)
      || !isDeepStrictEqual(candidate[key], expected)) return false;
  }
  const filters = condition.filter;
  if (filters !== undefined) {
    if (!isPlainObject(filters)) return false;
    for (const [key, expected] of Object.entries(filters)) {
      if (!Object.prototype.hasOwnProperty.call(candidate, key)
        || !isDeepStrictEqual(candidate[key], expected)) return false;
    }
  }
  return true;
}

function resolutionStatus(
  kind: string,
  filter: Record<string, unknown>,
  payload: unknown,
): WaitTerminalStatus {
  const payloadObject = isPlainObject(payload) ? payload : {};
  const status = String(payloadObject.status ?? filter.status ?? '');
  if (['canceled', 'cancelled', 'failed'].includes(status)) return 'canceled';
  if ((kind === 'task' || kind === 'agent') && ['done', 'completed', 'complete', 'succeeded'].includes(status)) {
    return 'completed';
  }
  return 'event';
}

/**
 * 批量匹配事件。filter 是匹配维度，payload 是恢复结果；为兼容事件总线的
 * “filter 中携带业务主键、payload 中携带完整对象”，匹配字段也允许从 payload 取。
 */
export async function resolveMatchingEvent(
  tenantId: string,
  kind: WaitKind | string,
  filter: Record<string, unknown> = {},
  payload: unknown = null,
): Promise<ResolveMatchingResult> {
  if (!isPlainObject(filter)) fail('E_WAIT_CONDITION_INVALID', 'filter 必须是 JSON 对象');
  const candidate: Record<string, unknown> = {
    ...(isPlainObject(payload) ? payload : {}),
    ...filter,
  };
  const rows = db().prepare(`
    SELECT * FROM waits WHERE tenant_id = ? AND kind = ? AND status = 'waiting'
    ORDER BY created_at ASC, rowid ASC LIMIT 1000
  `).all(tenantId, kind) as WaitRow[];

  const matches = rows.filter((row) => conditionMatches(
    parseJson(row.condition_json, {}) as Record<string, unknown>, candidate,
  ));
  const results: ResolveWaitResult[] = [];
  const waitIds: string[] = [];
  for (const row of matches) {
    const status = resolutionStatus(row.kind, filter, payload);
    const result = await resolveWait(row.tenant_id, row.id, status, payload);
    results.push(result);
    if (result.changed) waitIds.push(row.id);
  }
  return {
    matched: matches.length,
    resolved: waitIds.length,
    count: waitIds.length,
    wait_ids: waitIds,
    results,
  };
}

/** 将所有到期 waiting 改为 timeout；now 可传 ISO 字符串、时间戳或 Date。 */
export async function expireWaits(nowInput?: string | number | Date) {
  const now = asTime(nowInput);
  const at = iso(now);
  const rows = db().prepare(`
    SELECT * FROM waits
    WHERE status = 'waiting' AND timeout_at IS NOT NULL AND timeout_at <= ?
    ORDER BY timeout_at ASC, rowid ASC LIMIT 1000
  `).all(at) as WaitRow[];
  const results: ResolveWaitResult[] = [];
  const waitIds: string[] = [];
  for (const row of rows) {
    const result = await resolveWait(row.tenant_id, row.id, 'timeout', {
      reason: 'timeout', timeout_at: row.timeout_at,
    }, undefined, now);
    if (result.changed) waitIds.push(row.id);
    results.push(result);
  }
  return {
    expired: waitIds.length,
    count: waitIds.length,
    wait_ids: waitIds,
    results,
  };
}

export function onWaitResolved(listener: WaitResolvedListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * 重启/显式恢复：先超时到期记录，再重试所有已终结但未成功投递的等待。
 * 已成功 attempts=1 的记录不会再次调用监听器。
 */
export async function recoverWaits(nowInput?: string | number | Date) {
  const expired = await expireWaits(nowInput);
  const rows = db().prepare(`
    SELECT * FROM waits WHERE status != 'waiting' AND attempts = 0
    ORDER BY resolved_at ASC, rowid ASC LIMIT 1000
  `).all() as WaitRow[];
  const waitIds: string[] = [];
  const failedIds: string[] = [];
  let delivered = 0;
  for (const row of rows) {
    if (inFlight.has(row.id)) continue;
    const delivery = await dispatch(row);
    if (delivery === 'delivered') {
      delivered += 1;
      waitIds.push(row.id);
    } else if (delivery === 'failed') {
      failedIds.push(row.id);
    }
  }
  return {
    expired: expired.expired,
    resumed: delivered,
    recovered: delivered,
    failed: failedIds.length,
    pending: rows.length - delivered - failedIds.length,
    wait_ids: waitIds,
    failed_ids: failedIds,
  };
}
