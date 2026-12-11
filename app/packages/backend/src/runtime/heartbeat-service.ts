/**
 * P2 持久化心跳调度（AC-9）。
 *
 * 调度语义：
 * - next_run_at <= now 才到期；条件 UPDATE + claim token 防止并发 tick 重入。
 * - trigger 只通过注册回调启动 Agent 运行，本文件不直接执行工具、不静态依赖 agent-loop。
 * - 成功后才 runs+1；失败/no_trigger 不增加 runs，但把 next_run_at 推到下一周期，
 *   避免调度线程紧密重试，last_error 保留真实原因。
 * - 单次崩溃漏跑在恢复后只补一次：成功后从实际触发时刻计算 next，不逐周期追账。
 * - active_hours/quiet_hours 使用**本地时区**（进程所在机器的本地时间，getHours/getMinutes）的
 *   HH:MM-HH:MM，支持跨午夜；quiet 优先于 active。时间判定抽成可注入 utcOffsetMinutes 的纯函数，
 *   使任意机器时区下都能做确定性边界测试。
 * - budget 只统计“该心跳自身触发的运行”用量：budget_usage.run_id → agent_runs.input.heartbeat_id，
 *   且不早于该心跳 created_at。不使用 Agent 历史总用量，避免历史账单让心跳永久停用。
 */
import type { ToolActor } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import { getDb, tx } from '../data/db.js';
import {
  emitPlatformEvent, newId, recordAudit,
} from '../data/platform-repository.js';
import { redactSensitiveText, redactSensitiveValue } from '../agents/audit/sensitive.js';

export type HeartbeatActor = Pick<ToolActor, 'type' | 'id'> & { agent_id?: string; session_id?: string };
export type HeartbeatTrigger = (context: {
  heartbeat: HeartbeatRecord;
  agent: Record<string, unknown>;
  now: string;
}) => Promise<unknown> | unknown;

export interface RegisterHeartbeatInput {
  tenantId: string;
  agentId: string;
  intervalMin: number;
  action: string;
  activeHours?: string[];
  quietHours?: string[];
  maxRuns?: number | null;
  budget?: number | null;
  enabled?: boolean;
  actor?: HeartbeatActor | null;
  now?: string | number | Date;
  /** 内部恢复/测试可指定首次 next；普通工具不开放。 */
  nextRunAt?: string | number | Date;
}

export interface HeartbeatRecord {
  id: string;
  heartbeat_id: string;
  tenant_id: string;
  agent_id: string;
  interval_min: number;
  active_hours: string[];
  quiet_hours: string[];
  /** active_hours/quiet_hours 的时间语义：始终是本地时区 */
  time_zone: 'local';
  action: string;
  max_runs: number | null;
  runs: number;
  next_run_at: string;
  enabled: boolean;
  budget: number | null;
  last_run_at: string | null;
  last_error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  running?: boolean;
  disabled_reason?: string | null;
}

export interface HeartbeatMutationResult extends HeartbeatRecord {
  heartbeat: HeartbeatRecord;
  changed: boolean;
}

export interface TickResult {
  heartbeat_id: string;
  id: string;
  agent_id: string;
  outcome: 'triggered' | 'failed' | 'no_trigger' | 'skipped' | 'disabled' | 'busy';
  status: string;
  changed: boolean;
  runs: number;
  next_run_at: string;
  error?: string;
  reason?: string;
  result?: unknown;
}

export interface TickSummary {
  now: string;
  due: number;
  triggered: number;
  failed: number;
  no_trigger: number;
  skipped: number;
  disabled: number;
  busy: number;
  results: TickResult[];
}

interface HeartbeatRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  agent_id: string;
  interval_min: number;
  active_hours: string;
  quiet_hours: string;
  action: string;
  max_runs: number | null;
  runs: number;
  next_run_at: string;
  enabled: number;
  budget: number | null;
  last_run_at: string | null;
  last_error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface MinuteWindow { start: number; end: number; raw: string }

const CLAIM_PREFIX = 'E_HEARTBEAT_RUNNING:';
const CLAIM_TTL_MS = HARD_LIMITS.maxRunDurationMs;
const MAX_ACTION = 4000;
const MAX_WINDOWS = 24;
let trigger: HeartbeatTrigger | null = null;
let scheduler: NodeJS.Timeout | null = null;
let schedulerTick: Promise<TickSummary> | null = null;

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

function db() {
  return getDb().sqlite;
}

function asTime(value: string | number | Date | undefined | null, fallback = Date.now()): number {
  if (value === undefined || value === null) return fallback;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(time)) fail('E_HEARTBEAT_TIME_INVALID', '时间必须是合法 ISO8601、时间戳或 Date');
  return time;
}

function iso(time: number): string {
  return new Date(time).toISOString();
}

export type HeartbeatWindowField = 'active_hours' | 'quiet_hours';

/** 解析 HH:MM-HH:MM 窗口；跨午夜（start > end）保留原样，由 windowContains 处理。 */
export function parseWindows(value: unknown, field: HeartbeatWindowField = 'active_hours'): MinuteWindow[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_WINDOWS) {
    fail('E_HEARTBEAT_HOURS_INVALID', `${field} 必须是最多 ${MAX_WINDOWS} 个 HH:MM-HH:MM 字符串`);
  }
  return value.map((raw) => {
    if (typeof raw !== 'string') fail('E_HEARTBEAT_HOURS_INVALID', `${field} 的每一项必须是字符串`);
    const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(raw.trim());
    if (!match) fail('E_HEARTBEAT_HOURS_INVALID', `${field} 必须使用 HH:MM-HH:MM：${raw.slice(0, 40)}`);
    const start = Number(match[1]) * 60 + Number(match[2]);
    const end = Number(match[3]) * 60 + Number(match[4]);
    if (start < 0 || start >= 1440 || end < 0 || end > 1440
      || Number(match[2]) > 59 || Number(match[4]) > 59 || start === end) {
      fail('E_HEARTBEAT_HOURS_INVALID', `${field} 时间或起止边界非法（start/end 不能相同）`);
    }
    return { start, end, raw: raw.trim() };
  });
}

/**
 * 当前运行环境的本地时区偏移（分钟，东八区 = +480）。
 * 与 Date#getTimezoneOffset 相反符号，便于喂给本模块的纯函数。
 */
export function localUtcOffsetMinutes(at: Date | number = Date.now()): number {
  return -new Date(asTime(at)).getTimezoneOffset();
}

/**
 * 一日中的分钟数（0..1439）。
 * - 默认语义 = **本地时间**：直接取 getHours/getMinutes（自动包含本机时区与夏令时）。
 * - 注入 utcOffsetMinutes 时按该偏移换算，用于固定时区/跨机器确定性测试。
 */
export function minuteOfDay(date: Date, utcOffsetMinutes?: number): number {
  if (utcOffsetMinutes === undefined || !Number.isFinite(utcOffsetMinutes)) {
    return date.getHours() * 60 + date.getMinutes();
  }
  const shifted = new Date(date.getTime() + Math.trunc(utcOffsetMinutes) * 60_000);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/** 分钟是否落在窗口内；窗口支持 [start,end) 与跨午夜 [start,24:00) ∪ [00:00,end)。 */
export function windowContains(window: MinuteWindow, minute: number): boolean {
  if (window.start < window.end) return minute >= window.start && minute < window.end;
  // 跨午夜：例如 22:00-08:00，[22:00,24:00) 或 [00:00,08:00)。
  return minute >= window.start || minute < window.end;
}

function windowsOf(
  value: string[] | MinuteWindow[],
  field: HeartbeatWindowField,
): MinuteWindow[] {
  if (value.length && typeof value[0] === 'object') return value as MinuteWindow[];
  return parseWindows(value as string[], field);
}

export interface HeartbeatWindowState {
  allowed: boolean;
  reason: 'quiet_hours' | 'inactive_hours' | null;
  /** 本地时区（或注入偏移）下的一日分钟数，0..1439 */
  minute: number;
}

/**
 * 判定某一时刻是否允许触发（纯函数）。minute 为本地时区分钟数；
 * 传入 utcOffsetMinutes 可固定时区（测试用），默认取进程本地时区。
 */
export function isHeartbeatAllowedAt(
  activeHours: string[] | MinuteWindow[],
  quietHours: string[] | MinuteWindow[],
  at: Date | string | number,
  utcOffsetMinutes?: number,
): HeartbeatWindowState {
  const date = new Date(asTime(at));
  const minute = minuteOfDay(date, utcOffsetMinutes);
  const quiet = windowsOf(quietHours, 'quiet_hours');
  const active = windowsOf(activeHours, 'active_hours');
  // quiet 优先于 active：即使两个集合重叠，也保持免打扰。
  if (quiet.some((w) => windowContains(w, minute))) {
    return { allowed: false, reason: 'quiet_hours', minute };
  }
  if (active.length && !active.some((w) => windowContains(w, minute))) {
    return { allowed: false, reason: 'inactive_hours', minute };
  }
  return { allowed: true, reason: null, minute };
}

/** 找到下一个允许分钟的起点（纯函数）；最多扫描 8 天，覆盖所有每日跨午夜组合。 */
export function nextAllowedTime(
  now: number,
  active: MinuteWindow[],
  quiet: MinuteWindow[],
  utcOffsetMinutes?: number,
): number | null {
  // 时区偏移都是整分钟，因此对齐 UTC 分钟边界等价于对齐本地分钟边界。
  const start = new Date(now);
  start.setUTCSeconds(0, 0);
  let candidate = start.getTime() + 60_000;
  for (let i = 0; i < 8 * 1440; i += 1) {
    const date = new Date(candidate);
    const minute = minuteOfDay(date, utcOffsetMinutes);
    const quietHit = quiet.some((w) => windowContains(w, minute));
    const activeHit = !active.length || active.some((w) => windowContains(w, minute));
    if (!quietHit && activeHit) return candidate;
    candidate += 60_000;
  }
  return null;
}

function parseClaim(lastError: string | null): { expiresAt: number; token: string } | null {
  if (!lastError?.startsWith(CLAIM_PREFIX)) return null;
  const rest = lastError.slice(CLAIM_PREFIX.length);
  const separator = rest.indexOf(':');
  const expiresAt = Date.parse(rest.slice(0, separator));
  if (!Number.isFinite(expiresAt)) return null;
  return { expiresAt, token: rest.slice(separator + 1) };
}

function mapRow(row: HeartbeatRow): HeartbeatRecord {
  const claim = parseClaim(row.last_error);
  const running = Boolean(claim && claim.expiresAt > Date.now());
  return {
    id: row.id,
    heartbeat_id: row.id,
    tenant_id: row.tenant_id,
    agent_id: row.agent_id,
    interval_min: Number(row.interval_min),
    active_hours: parseJsonArray(row.active_hours),
    quiet_hours: parseJsonArray(row.quiet_hours),
    // active_hours / quiet_hours 一律按进程本地时区解释，输出显式标注避免误解为 UTC。
    time_zone: 'local',
    action: row.action,
    max_runs: row.max_runs ?? null,
    runs: Number(row.runs ?? 0),
    next_run_at: row.next_run_at,
    enabled: Boolean(row.enabled),
    budget: row.budget ?? null,
    last_run_at: row.last_run_at ?? null,
    last_error: claim ? null : (row.last_error ?? null),
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(running ? { running: true } : {}),
    ...(row.enabled === 0 && row.last_error?.startsWith('E_HEARTBEAT_') && !claim
      ? { disabled_reason: row.last_error.split(':')[0] } : {}),
  };
}

function parseJsonArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch { return []; }
}

function requireRow(tenantId: string, heartbeatId: string): HeartbeatRow {
  if (!tenantId || !heartbeatId) fail('E_HEARTBEAT_NOT_FOUND', '心跳不存在或不属于当前租户');
  const row = db().prepare('SELECT * FROM heartbeats WHERE id = ? AND tenant_id = ?')
    .get(heartbeatId, tenantId) as HeartbeatRow | undefined;
  if (!row) fail('E_HEARTBEAT_NOT_FOUND', '心跳不存在或不属于当前租户');
  return row;
}

function requireAgent(tenantId: string, agentId: string): Record<string, unknown> {
  const agent = db().prepare(`
    SELECT * FROM agents WHERE id = ? AND tenant_id = ? AND archived_at IS NULL
  `).get(agentId, tenantId) as Record<string, unknown> | undefined;
  if (!agent) fail('E_AGENT_NOT_FOUND', 'Agent 不存在、已归档或不属于当前租户');
  if (agent.status !== 'active') fail('E_AGENT_DISABLED', 'Agent 已停用，不能注册/触发心跳');
  return agent;
}

function actorFor(input: { actor?: HeartbeatActor | null; agentId?: string | null }): HeartbeatActor {
  if (input.actor) return input.actor;
  if (input.agentId) return { type: 'agent', id: input.agentId, agent_id: input.agentId };
  return { type: 'system', id: 'heartbeat-service' };
}

function audit(
  row: HeartbeatRow,
  action: string,
  summary: string,
  detail: Record<string, unknown>,
  actor?: HeartbeatActor | null,
): void {
  recordAudit({
    tenantId: row.tenant_id,
    actor: actor ?? { type: 'system', id: 'heartbeat-scheduler' },
    action,
    entityType: 'heartbeat',
    entityId: row.id,
    summary,
    detail,
  });
}

function event(row: HeartbeatRow, kind: string, payload: Record<string, unknown>): void {
  emitPlatformEvent(row.tenant_id, kind, {
    heartbeat_id: row.id,
    agent_id: row.agent_id,
    ...payload,
  });
}

export function registerHeartbeat(input: RegisterHeartbeatInput): HeartbeatMutationResult {
  if (!input.tenantId) fail('E_TENANT_REQUIRED', 'tenantId 必填');
  if (!input.agentId) fail('E_AGENT_IDENTITY_REQUIRED', 'heartbeat 必须绑定 Agent');
  requireAgent(input.tenantId, input.agentId);
  const intervalMin = input.intervalMin;
  if (!Number.isInteger(intervalMin)
    || intervalMin < HARD_LIMITS.minHeartbeatIntervalMin
    || intervalMin > HARD_LIMITS.maxHeartbeatIntervalMin) {
    fail('E_HEARTBEAT_INTERVAL_INVALID', `interval_min 必须是 ${HARD_LIMITS.minHeartbeatIntervalMin}..${HARD_LIMITS.maxHeartbeatIntervalMin} 的整数分钟`);
  }
  const action = typeof input.action === 'string' ? input.action.trim() : '';
  if (!action || action.length > MAX_ACTION) {
    fail('E_HEARTBEAT_ACTION_INVALID', `action 长度必须为 1..${MAX_ACTION} 字`);
  }
  const active = parseWindows(input.activeHours, 'active_hours');
  const quiet = parseWindows(input.quietHours, 'quiet_hours');
  const maxRuns = input.maxRuns ?? null;
  if (maxRuns !== null && (!Number.isInteger(maxRuns) || maxRuns < 1)) {
    fail('E_HEARTBEAT_MAX_RUNS_INVALID', 'max_runs 必须是正整数或 null');
  }
  const budget = input.budget ?? null;
  // 0 会在首次 tick 因 used(0) >= 0 立即停用，语义含糊；要求正数或 null。
  if (budget !== null && (!Number.isFinite(budget) || budget <= 0)) {
    fail('E_HEARTBEAT_BUDGET_INVALID', 'budget 必须是正数或 null');
  }
  const now = asTime(input.now);
  const nextRunAt = input.nextRunAt === undefined
    ? now + intervalMin * 60_000
    : asTime(input.nextRunAt);
  const at = iso(now);
  const id = newId('hb');
  const createdBy = input.actor?.id ?? input.agentId;
  const activeJson = JSON.stringify(input.activeHours ?? []);
  const quietJson = JSON.stringify(input.quietHours ?? []);
  const enabled = input.enabled === false ? 0 : 1;

  return tx(() => {
    const count = Number((db().prepare(`
      SELECT COUNT(*) AS n FROM heartbeats
      WHERE tenant_id = ? AND agent_id = ? AND enabled = 1
    `).get(input.tenantId, input.agentId) as { n: number }).n);
    if (count >= HARD_LIMITS.maxHeartbeatsPerAgent) {
      fail('E_LIMIT', `每个 Agent 最多 ${HARD_LIMITS.maxHeartbeatsPerAgent} 个启用心跳`);
    }
    db().prepare(`
      INSERT INTO heartbeats
        (id, tenant_id, agent_id, interval_min, active_hours, quiet_hours, action,
         max_runs, runs, next_run_at, enabled, budget, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
    `).run(
      id, input.tenantId, input.agentId, intervalMin, activeJson, quietJson,
      redactSensitiveText(action), maxRuns, iso(nextRunAt), enabled, budget,
      createdBy, at, at,
    );
    const row = requireRow(input.tenantId, id);
    audit(row, 'heartbeat.registered', `注册 ${intervalMin} 分钟心跳（时段按本地时区解释）`, {
      interval_min: intervalMin,
      time_zone: 'local',
      active_hours: input.activeHours ?? [],
      quiet_hours: input.quietHours ?? [],
      max_runs: maxRuns,
      budget,
      next_run_at: row.next_run_at,
    }, actorFor(input));
    event(row, 'heartbeat.registered', {
      status: enabled ? 'enabled' : 'disabled',
      interval_min: intervalMin,
      next_run_at: row.next_run_at,
      enabled: Boolean(enabled),
    });
    const heartbeat = mapRow(row);
    return { ...heartbeat, heartbeat, changed: true };
  });
}

export function heartbeatRegister(input: RegisterHeartbeatInput): HeartbeatMutationResult {
  return registerHeartbeat(input);
}

/** Agent 只能停用自己的心跳；owner/admin/system 可停用任意心跳。 */
export function cancelHeartbeat(
  tenantId: string,
  heartbeatId: string,
  actor?: HeartbeatActor | null,
): HeartbeatMutationResult {
  const existing = requireRow(tenantId, heartbeatId);
  if (actor && actor.type === 'agent') {
    const actorId = actor.agent_id ?? actor.id;
    if (existing.agent_id !== actorId) {
      fail('E_HEARTBEAT_NOT_FOUND', '心跳不存在或不属于当前 Agent');
    }
    // agents.session_id 目前允许为空；只有显式写入且与 actor 不一致时才拒绝。
    // 旧实现要求非空且相等，导致 Agent 永远无法停用自己的心跳。
    if (actor.session_id) {
      const agent = db().prepare('SELECT session_id FROM agents WHERE id=? AND tenant_id=?')
        .get(actorId, tenantId) as { session_id: string | null } | undefined;
      if (agent?.session_id && agent.session_id !== actor.session_id) {
        fail('E_HEARTBEAT_NOT_FOUND', '心跳不存在或不属于当前 Agent/session');
      }
    }
  }

  const now = iso(Date.now());
  const changed = tx(() => {
    const current = requireRow(tenantId, heartbeatId);
    if (!current.enabled) return false;
    const update = db().prepare(`
      UPDATE heartbeats SET enabled = 0, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND enabled = 1
    `).run(now, heartbeatId, tenantId);
    if (update.changes !== 1) return false;
    const updated = requireRow(tenantId, heartbeatId);
    audit(updated, 'heartbeat.canceled', '停用心跳', {
      agent_id: updated.agent_id,
      previous_next_run_at: current.next_run_at,
    }, actor);
    event(updated, 'heartbeat.canceled', {
      status: 'disabled', enabled: false, canceled_by: actor?.id ?? 'system',
    });
    return true;
  });
  const heartbeat = mapRow(requireRow(tenantId, heartbeatId));
  return { ...heartbeat, heartbeat, changed };
}

export function heartbeatCancel(
  tenantId: string,
  heartbeatId: string,
  actor?: HeartbeatActor | null,
): HeartbeatMutationResult {
  return cancelHeartbeat(tenantId, heartbeatId, actor);
}

export function getHeartbeat(tenantId: string, heartbeatId: string): HeartbeatRecord {
  return mapRow(requireRow(tenantId, heartbeatId));
}

export function listHeartbeats(
  tenantId: string,
  options: { agentId?: string | null; enabled?: boolean | null; limit?: number; offset?: number } = {},
) {
  const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 100)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const clauses = ['tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (options.agentId) { clauses.push('agent_id = ?'); params.push(options.agentId); }
  if (options.enabled !== undefined && options.enabled !== null) {
    clauses.push('enabled = ?');
    params.push(options.enabled ? 1 : 0);
  }
  const where = clauses.join(' AND ');
  const total = Number((db().prepare(`SELECT COUNT(*) AS n FROM heartbeats WHERE ${where}`)
    .get(...params) as { n: number }).n);
  const rows = db().prepare(`
    SELECT * FROM heartbeats WHERE ${where}
    ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as HeartbeatRow[];
  const heartbeats = rows.map(mapRow);
  return { heartbeats, items: heartbeats, total, count: heartbeats.length, limit, offset };
}

export function heartbeatList(tenantId: string, agentId?: string | null) {
  return listHeartbeats(tenantId, { agentId });
}

export function setHeartbeatTrigger(nextTrigger: HeartbeatTrigger | null): void {
  trigger = nextTrigger;
}

/**
 * 心跳预算口径：只累计“该心跳自身触发的运行”用量。
 *
 * - 主路径：budget_usage.run_id → agent_runs.id，且 agent_runs.input 的 `heartbeat_id` 等于本心跳；
 *   index.ts 的 trigger 以 `{ kind:'heartbeat', heartbeat_id, action }` 作为 run input 入库。
 * - 兜底路径：run_id 缺失时，若 budget_usage.detail 自带 `heartbeat_id` 且归属同一 Agent 也计入。
 * - `since`（= heartbeat.created_at）之前的用量一律忽略：心跳出现前的历史账单不影响本心跳。
 * - 不做 agent 级累计：Agent 的历史/其他任务用量不会停用本心跳。
 */
export function heartbeatBudgetCost(input: {
  tenantId: string;
  heartbeatId: string;
  agentId?: string | null;
  /** 早于该时刻的用量不计入；通常传 heartbeats.created_at。 */
  since?: string | null;
}): number {
  const { tenantId, heartbeatId } = input;
  if (!tenantId || !heartbeatId) return 0;
  const agentId = input.agentId ?? null;
  const since = input.since ?? null;
  const row = db().prepare(`
    SELECT COALESCE(SUM(b.cost), 0) AS cost
    FROM budget_usage b
    WHERE b.tenant_id = ?
      AND (? IS NULL OR b.at >= ?)
      AND (
        (
          b.run_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM agent_runs r
            WHERE r.id = b.run_id AND r.tenant_id = b.tenant_id
              AND (? IS NULL OR r.agent_id = ?)
              AND json_valid(r.input) = 1
              AND json_extract(r.input, '$.heartbeat_id') = ?
          )
        )
        OR (
          (? IS NOT NULL AND b.agent_id = ?)
          AND json_valid(b.detail) = 1
          AND json_extract(b.detail, '$.heartbeat_id') = ?
        )
      )
  `).get(
    tenantId,
    since, since,
    agentId, agentId, heartbeatId,
    agentId, agentId, heartbeatId,
  ) as { cost: number } | undefined;
  return Number(row?.cost ?? 0);
}

export interface HeartbeatTickOptions {
  /** 固定时区偏移（分钟）；默认使用进程本地时区。仅供确定性测试/特殊部署使用。 */
  utcOffsetMinutes?: number;
}

function nextCycle(row: HeartbeatRow, now: number): string {
  // 从本次 tick 的实际时间起算，积压周期不会在一次 tick 后连续补跑。
  return iso(now + Math.max(1, Number(row.interval_min)) * 60_000);
}

/** 停用只写一次：UPDATE 带 enabled = 1 守卫，并发/重复 tick 时不会重复落审计与事件。 */
function disableForLimit(
  row: HeartbeatRow,
  now: number,
  code: 'E_HEARTBEAT_MAX_RUNS' | 'E_BUDGET_EXHAUSTED' | 'E_HEARTBEAT_SCHEDULE_CONFLICT',
  message: string,
): TickResult {
  const at = iso(now);
  const changed = tx(() => {
    const current = requireRow(row.tenant_id, row.id);
    const update = db().prepare(`
      UPDATE heartbeats SET enabled = 0, last_error = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND enabled = 1
    `).run(`${code}: ${message}`.slice(0, 2000), at, row.id, row.tenant_id);
    if (update.changes !== 1) return false;
    const updated = requireRow(row.tenant_id, row.id);
    audit(updated, 'heartbeat.disabled', message, { code, runs: current.runs, budget: current.budget });
    event(updated, 'heartbeat.disabled', {
      status: 'disabled', enabled: false, reason: code, runs: current.runs,
    });
    return true;
  });
  const updated = requireRow(row.tenant_id, row.id);
  return {
    heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
    outcome: 'disabled', status: 'disabled', changed,
    runs: Number(updated.runs), next_run_at: updated.next_run_at,
    reason: code, error: message,
  };
}

function skipUntilAllowed(
  row: HeartbeatRow,
  now: number,
  reason: 'quiet_hours' | 'inactive_hours',
  active: MinuteWindow[],
  quiet: MinuteWindow[],
  utcOffsetMinutes?: number,
): TickResult {
  const nextAllowed = nextAllowedTime(now, active, quiet, utcOffsetMinutes)
    ?? now + Number(row.interval_min) * 60_000;
  const next = iso(nextAllowed);
  const at = iso(now);
  const update = db().prepare(`
    UPDATE heartbeats SET next_run_at = ?, last_error = NULL, updated_at = ?
    WHERE id = ? AND tenant_id = ? AND enabled = 1
  `).run(next, at, row.id, row.tenant_id);
  if (update.changes !== 1) {
    // 同一 tick 期间被 owner 停用：不写假的 skipped 审计/事件。
    return {
      heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
      outcome: 'disabled', status: 'disabled', changed: false,
      runs: Number(row.runs), next_run_at: row.next_run_at, reason: 'disabled',
    };
  }
  const updated = requireRow(row.tenant_id, row.id);
  audit(updated, 'heartbeat.skipped', `心跳在${reason === 'quiet_hours' ? '免打扰' : '非活跃'}时段跳过`, {
    reason, time_zone: 'local', previous_next_run_at: row.next_run_at, next_run_at: next,
  });
  event(updated, 'heartbeat.skipped', { status: 'skipped', reason, next_run_at: next });
  return {
    heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
    outcome: 'skipped', status: 'skipped', changed: true,
    runs: Number(row.runs), next_run_at: next, reason,
  };
}

/**
 * 一次 tick 处理当前所有到期心跳。now 可由测试注入；定时器始终使用真实时间。
 * 活跃/免打扰时段按本地时区判定；options.utcOffsetMinutes 可固定时区（测试用）。
 * 每个心跳独立捕获失败，单条失败不会阻断同批次其他心跳。
 */
export async function tickHeartbeats(
  nowInput?: Date | string | number,
  triggerOverride?: HeartbeatTrigger | null,
  options: HeartbeatTickOptions = {},
): Promise<TickSummary> {
  const now = asTime(nowInput);
  const utcOffsetMinutes = options.utcOffsetMinutes;
  const at = iso(now);
  const rows = db().prepare(`
    SELECT * FROM heartbeats WHERE enabled = 1 AND next_run_at <= ?
    ORDER BY next_run_at ASC, rowid ASC LIMIT 500
  `).all(at) as HeartbeatRow[];
  const results: TickResult[] = [];
  const activeTrigger = triggerOverride === undefined ? trigger : triggerOverride;

  for (const candidate of rows) {
    const row = requireRow(candidate.tenant_id, candidate.id);
    if (!row.enabled || Date.parse(row.next_run_at) > now) continue;
    const existingClaim = parseClaim(row.last_error);
    if (existingClaim && existingClaim.expiresAt > now) {
      results.push({
        heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
        outcome: 'busy', status: 'running', changed: false,
        runs: Number(row.runs), next_run_at: row.next_run_at,
        reason: 'claim_active',
      });
      continue;
    }

    const claim = `${CLAIM_PREFIX}${iso(now + CLAIM_TTL_MS)}:${newId('claim')}`;
    const claimed = db().prepare(`
      UPDATE heartbeats SET last_error = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND enabled = 1 AND next_run_at = ?
        AND runs = ? AND updated_at = ? AND last_error IS ?
    `).run(
      claim, at, row.id, row.tenant_id, row.next_run_at, row.runs,
      row.updated_at, row.last_error,
    );
    if (claimed.changes !== 1) continue;

    try {
      if (row.max_runs !== null && Number(row.runs) >= Number(row.max_runs)) {
        results.push(disableForLimit(row, now, 'E_HEARTBEAT_MAX_RUNS', '已达到 max_runs，心跳停用'));
        continue;
      }
      if (row.budget !== null) {
        // 只累计本心跳自身触发的运行用量；历史/其他任务用量不计入。
        const used = heartbeatBudgetCost({
          tenantId: row.tenant_id,
          heartbeatId: row.id,
          agentId: row.agent_id,
          since: row.created_at,
        });
        if (used >= Number(row.budget)) {
          results.push(disableForLimit(
            row, now, 'E_BUDGET_EXHAUSTED',
            `该心跳自身触发的运行用量 ${used} 已达到心跳预算 ${Number(row.budget)}，心跳停用`,
          ));
          continue;
        }
      }

      const active = parseWindows(parseJsonArray(row.active_hours), 'active_hours');
      const quiet = parseWindows(parseJsonArray(row.quiet_hours), 'quiet_hours');
      const permission = isHeartbeatAllowedAt(active, quiet, now, utcOffsetMinutes);
      if (!permission.allowed && permission.reason) {
        // skipUntilAllowed 会清掉 claim，并把 next 移到下一允许边界。
        results.push(skipUntilAllowed(row, now, permission.reason, active, quiet, utcOffsetMinutes));
        continue;
      }

      const agent = db().prepare('SELECT * FROM agents WHERE id=? AND tenant_id=? AND archived_at IS NULL')
        .get(row.agent_id, row.tenant_id) as Record<string, unknown> | undefined;
      if (!agent || agent.status !== 'active') {
        const message = 'E_AGENT_DISABLED: Agent 不存在、已归档或停用';
        const next = nextCycle(row, now);
        db().prepare(`
          UPDATE heartbeats SET last_error = ?, next_run_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ?
        `).run(message, next, at, row.id, row.tenant_id);
        results.push({
          heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
          outcome: 'failed', status: 'failed', changed: true,
          runs: Number(row.runs), next_run_at: next, error: message,
        });
        continue;
      }

      if (!activeTrigger) {
        const message = 'E_HEARTBEAT_NO_TRIGGER: 尚未注册 Agent 运行触发器';
        const next = nextCycle(row, now);
        db().prepare(`
          UPDATE heartbeats SET last_error = ?, next_run_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ?
        `).run(message, next, at, row.id, row.tenant_id);
        const updated = requireRow(row.tenant_id, row.id);
        audit(updated, 'heartbeat.no_trigger', '心跳到期但没有 trigger，未计为成功', { next_run_at: next });
        event(updated, 'heartbeat.failed', {
          status: 'no_trigger', error: 'E_HEARTBEAT_NO_TRIGGER', next_run_at: next,
        });
        results.push({
          heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
          outcome: 'no_trigger', status: 'no_trigger', changed: true,
          runs: Number(row.runs), next_run_at: next, error: message,
        });
        continue;
      }

      let triggerResult: unknown;
      try {
        triggerResult = await activeTrigger({ heartbeat: mapRow(row), agent, now: at });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const message = redactSensitiveText(raw).slice(0, 2000);
        const next = nextCycle(row, now);
        db().prepare(`
          UPDATE heartbeats SET last_error = ?, next_run_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ?
        `).run(message, next, at, row.id, row.tenant_id);
        const updated = requireRow(row.tenant_id, row.id);
        audit(updated, 'heartbeat.failed', '心跳 trigger 失败，未增加 runs', {
          error: message.split('\n')[0].slice(0, 500), next_run_at: next,
        });
        event(updated, 'heartbeat.failed', {
          status: 'failed', error: message.split(':')[0], next_run_at: next,
        });
        results.push({
          heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
          outcome: 'failed', status: 'failed', changed: true,
          runs: Number(row.runs), next_run_at: next, error: message,
        });
        continue;
      }

      const next = nextCycle(row, now);
      const newRuns = Number(row.runs) + 1;
      const reachedMax = row.max_runs !== null && newRuns >= Number(row.max_runs);
      db().prepare(`
        UPDATE heartbeats SET runs = ?, last_run_at = ?, next_run_at = ?,
          last_error = NULL, enabled = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND enabled = 1 AND runs = ?
      `).run(newRuns, at, next, reachedMax ? 0 : 1, at, row.id, row.tenant_id, row.runs);
      const updated = requireRow(row.tenant_id, row.id);
      audit(updated, 'heartbeat.triggered', `心跳触发 Agent 运行${reachedMax ? '并达到 max_runs' : ''}`, {
        runs: newRuns, next_run_at: next, max_runs: row.max_runs,
      });
      event(updated, 'heartbeat.triggered', {
        status: reachedMax ? 'completed' : 'triggered',
        runs: newRuns, next_run_at: next, last_run_at: at,
        enabled: !reachedMax,
        ...(reachedMax ? { reason: 'E_HEARTBEAT_MAX_RUNS' } : {}),
      });
      results.push({
        heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
        outcome: 'triggered', status: reachedMax ? 'completed' : 'triggered',
        changed: true, runs: newRuns, next_run_at: next,
        result: redactSensitiveValue(triggerResult ?? null),
      });
    } finally {
      // 所有正常分支都已改写 last_error；若出现意外提前退出，释放 claim，避免永久 busy。
      const current = requireRow(row.tenant_id, row.id);
      if (current.last_error === claim) {
        db().prepare('UPDATE heartbeats SET last_error = NULL WHERE id = ? AND tenant_id = ?')
          .run(row.id, row.tenant_id);
      }
    }
  }

  const summary: TickSummary = {
    now: at,
    due: rows.length,
    triggered: 0, failed: 0, no_trigger: 0, skipped: 0, disabled: 0, busy: 0,
    results,
  };
  for (const result of results) summary[result.outcome] += 1;
  return summary;
}

/** 清理已过期的进程内/崩溃 claim；存在 trigger 时立即补算一次到期心跳。 */
export async function recoverHeartbeats(nowInput?: string | number | Date) {
  const now = asTime(nowInput);
  const rows = db().prepare(`
    SELECT * FROM heartbeats WHERE enabled = 1
  `).all() as HeartbeatRow[];
  let staleClaims = 0;
  for (const row of rows) {
    const claim = parseClaim(row.last_error);
    if (claim && claim.expiresAt <= now) {
      db().prepare(`
        UPDATE heartbeats SET last_error = NULL, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND last_error = ?
      `).run(iso(now), row.id, row.tenant_id, row.last_error);
      staleClaims += 1;
    }
  }
  const due = Number((db().prepare(`
    SELECT COUNT(*) AS n FROM heartbeats WHERE enabled = 1 AND next_run_at <= ?
  `).get(iso(now)) as { n: number }).n);
  const tick = trigger ? await tickHeartbeats(now) : null;
  return {
    recovered: staleClaims,
    stale_claims: staleClaims,
    due,
    ticked: Boolean(tick),
    ...(tick ? { tick } : {}),
    heartbeats: rows.map((row) => mapRow(requireRow(row.tenant_id, row.id))),
  };
}

export function stopHeartbeatScheduler(): void {
  if (scheduler) clearInterval(scheduler);
  scheduler = null;
}

export function startHeartbeatScheduler(options: { intervalMs?: number; trigger?: HeartbeatTrigger | null } = {}): void {
  stopHeartbeatScheduler();
  if (options.trigger !== undefined) setHeartbeatTrigger(options.trigger);
  const intervalMs = Math.max(1000, options.intervalMs ?? 30_000);
  scheduler = setInterval(() => {
    if (schedulerTick) return;
    schedulerTick = tickHeartbeats()
      .catch((err) => {
        console.error('[heartbeat-scheduler]', err instanceof Error ? err.message : String(err));
        return null;
      })
      .finally(() => { schedulerTick = null; }) as Promise<TickSummary>;
  }, intervalMs);
  scheduler.unref?.();
}
