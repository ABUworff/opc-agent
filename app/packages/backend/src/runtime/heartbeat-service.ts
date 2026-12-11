/**
 * P2 持久化心跳调度（AC-9）。
 *
 * 调度语义：
 * - next_run_at <= now 才到期；条件 UPDATE + claim token 防止并发 tick 重入。
 * - trigger 只通过注册回调启动 Agent 运行，本文件不直接执行工具、不静态依赖 agent-loop。
 * - 成功后才 runs+1；失败/no_trigger 不增加 runs，但把 next_run_at 推到下一周期，
 *   避免调度线程紧密重试，last_error 保留真实原因。
 * - 单次崩溃漏跑在恢复后只补一次：成功后从实际触发时刻计算 next，不逐周期追账。
 * - claim（认领）持久化在 heartbeats 的 claim_* 列上：持有者 holder、令牌 token、过期时间
 *   expires_at、周期标识 cycle_at（认领时的 next_run_at）与阶段 phase。
 *   phase='started' 表示已认领但尚未触发，phase='triggered' 表示触发已开始。
 *   进程崩溃后 claim 留在库里（重启仍在），到期由下一个 tick 回收并写审计
 *   `heartbeat.claim_recovered`（含回收者、原持有者、超时时长）。
 *   回收是幂等的：phase='triggered' 的周期已经触发过，回收只结算该周期（runs+1、
 *   next_run_at 前进），**绝不再触发一次**；只有 phase='started'（崩溃发生在触发前）
 *   才允许本周期重新触发一次。
 * - active_hours/quiet_hours 使用**本地时区**（进程所在机器的本地时间，getHours/getMinutes）的
 *   HH:MM-HH:MM，支持跨午夜；quiet 优先于 active。时间判定抽成可注入 utcOffsetMinutes 的纯函数，
 *   使任意机器时区下都能做确定性边界测试。
 * - budget 只统计“该心跳自身触发的运行”用量：budget_usage.run_id → agent_runs.input.heartbeat_id，
 *   且不早于该心跳 created_at。不使用 Agent 历史总用量，避免历史账单让心跳永久停用。
 */
import os from 'node:os';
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
  /** 当前持久化 claim（存在时才出现）：崩溃后仍可从库/接口观测持有者与过期时间。 */
  claim?: PublicHeartbeatClaim | null;
  disabled_reason?: string | null;
}

/**
 * 对外可见的 claim 视图：**不含令牌**。
 * 令牌是执行期凭据，字段名带 token 会被输出敏感扫描判成 SECRET_FIELD 而阻断整条工具输出，
 * 观测只需要“谁持有 + 何时过期 + 哪个周期 + 什么阶段”。
 */
export interface PublicHeartbeatClaim {
  holder: string;
  expires_at: string;
  cycle_at: string;
  phase: 'started' | 'triggered';
  legacy?: boolean;
}

export interface HeartbeatClaim extends PublicHeartbeatClaim {
  token: string;
}

export interface HeartbeatMutationResult extends HeartbeatRecord {
  heartbeat: HeartbeatRecord;
  changed: boolean;
}

export interface TickResult {
  heartbeat_id: string;
  id: string;
  agent_id: string;
  outcome: 'triggered' | 'failed' | 'no_trigger' | 'skipped' | 'disabled' | 'busy' | 'recovered';
  status: string;
  changed: boolean;
  runs: number;
  next_run_at: string;
  error?: string;
  reason?: string;
  claim?: PublicHeartbeatClaim | null;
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
  recovered: number;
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
  claim_holder: string | null;
  claim_token: string | null;
  claim_expires_at: string | null;
  claim_cycle_at: string | null;
  claim_phase: string | null;
}

export interface MinuteWindow { start: number; end: number; raw: string }

/** 旧实现把 claim 塞在 last_error 里（`E_HEARTBEAT_RUNNING:<expires>:<token>`），仅为读旧库保留。 */
const LEGACY_CLAIM_PREFIX = 'E_HEARTBEAT_RUNNING:';
/** claim 有效期；超过它未释放即视为崩溃遗留，由下一个 tick 回收。 */
export const HEARTBEAT_CLAIM_TTL_MS = HARD_LIMITS.maxRunDurationMs;
/**
 * 单个心跳 trigger 的执行上限，必须小于 claim 有效期：
 * 一个永不 resolve 的 trigger 会让 tick 永不结束（旧实现里 `if (schedulerTick) return;`
 * 于是永久卡住，其它心跳零日志、零审计），所以必须在 claim 被回收之前就判超时并释放。
 */
export const HEARTBEAT_TRIGGER_TIMEOUT_MS = 5 * 60_000;
const MAX_ACTION = 4000;
const MAX_WINDOWS = 24;
let trigger: HeartbeatTrigger | null = null;
let scheduler: NodeJS.Timeout | null = null;
let schedulerTick: Promise<TickSummary> | null = null;
let schedulerTickStartedAt = 0;
let schedulerSkips = 0;
let schedulerLastError: string | null = null;
let holderId: string | null = null;
/** busy 分支已告警过的 claim 令牌（同一令牌只写一次审计/事件）。 */
const busyNotified = new Set<string>();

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

/**
 * 本进程的认领持有者标识。同一进程内稳定；进程重启后必然不同（pid + 启动时刻），
 * 因此“重启后仍在的 claim”能被识别成别人的、并进入回收流程。
 */
export function heartbeatHolderId(): string {
  if (!holderId) holderId = `${process.pid}@${os.hostname()}#${new Date().toISOString()}`;
  return holderId;
}

/**
 * 读取持久化 claim：优先 claim_* 列；旧库仍可能把 claim 编码在 last_error 里，
 * 这种情况按 phase='triggered' 处理（没有阶段信息时宁可只结算、不再触发一次）。
 */
function readClaim(row: HeartbeatRow): HeartbeatClaim | null {
  if (row.claim_token && row.claim_expires_at) {
    const expiresAt = Date.parse(row.claim_expires_at);
    if (!Number.isFinite(expiresAt)) return null;
    return {
      holder: row.claim_holder ?? 'unknown',
      token: row.claim_token,
      expires_at: row.claim_expires_at,
      cycle_at: row.claim_cycle_at ?? row.next_run_at,
      phase: row.claim_phase === 'triggered' ? 'triggered' : 'started',
    };
  }
  const lastError = row.last_error;
  if (!lastError?.startsWith(LEGACY_CLAIM_PREFIX)) return null;
  const rest = lastError.slice(LEGACY_CLAIM_PREFIX.length);
  // 旧格式是 `<ISO8601>:<token>`，ISO 里本身带冒号，必须从最后一个冒号切分。
  const separator = rest.lastIndexOf(':');
  const expiresAt = Date.parse(rest.slice(0, separator));
  if (!Number.isFinite(expiresAt)) return null;
  return {
    holder: 'legacy:last_error',
    // token 保留整段原文（含过期时间），回收时用它精确匹配 last_error。
    token: rest,
    expires_at: new Date(expiresAt).toISOString(),
    cycle_at: row.next_run_at,
    phase: 'triggered',
    legacy: true,
  };
}

/**
 * claim 过期判定的时钟语义（重要，别当 bug 看）：
 *
 * - 调度判定（tick / 启动恢复）一律比较**调用方传入的 tick 时间 now**（可注入），
 *   不是独立墙钟。所以这里的“过期”是「**tick 视角的过期**」：
 *   只有某次 tick/恢复以 now >= claim_expires_at 运行时，claim 才算过期可回收。
 *   这样做是为了确定性——注入固定 now 就能复现过期/未过期边界，不依赖真实等待 10 分钟。
 * - 例外：下面 mapRow 的 `running` 展示位用真实 `Date.now()`，
 *   只用于“界面/接口上该心跳此刻是否在跑”的观感，不参与任何调度决策。
 * - 因此“claim 已过期但还没被回收”是正常中间态：下一次 tick 视角越界才会清理。
 */
function mapRow(row: HeartbeatRow): HeartbeatRecord {
  const claim = readClaim(row);
  // 展示用：真实墙钟，不参与调度（调度判定见 tickHeartbeats/recoverHeartbeats 的 tick 视角 now）。
  const running = Boolean(claim && Date.parse(claim.expires_at) > Date.now());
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
    last_error: row.last_error ?? null,
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(running ? { running: true } : {}),
    ...(claim ? { claim: publicClaim(claim) } : {}),
    ...(row.enabled === 0 && row.last_error?.startsWith('E_HEARTBEAT_')
      && !row.last_error.startsWith(LEGACY_CLAIM_PREFIX)
      ? { disabled_reason: row.last_error.split(':')[0] } : {}),
  };
}

function publicClaim(claim: HeartbeatClaim): PublicHeartbeatClaim {
  const { token, ...rest } = claim;
  void token;
  return rest;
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
  /** 认领持有者标识；默认本进程标识。仅供确定性测试/多进程部署显式区分使用。 */
  holder?: string;
  /**
   * 单个心跳 trigger 的超时（ms）；默认 HEARTBEAT_TRIGGER_TIMEOUT_MS。
   * 传 0 表示不设超时——只给「模拟进程崩溃」的测试用（挂住的 trigger 不留任何定时器，
   * 进程照常能退出），生产路径永远带超时。
   */
  triggerTimeoutMs?: number;
}

function nextCycle(row: HeartbeatRow, now: number): string {
  // 从本次 tick 的实际时间起算，积压周期不会在一次 tick 后连续补跑。
  return iso(now + Math.max(1, Number(row.interval_min)) * 60_000);
}

/**
 * 清空 claim 列（带 token 守卫：只清自己那一份，不会误删别人刚抢到的认领）。
 * 旧库把 claim 编码在 last_error 里，这里一并清掉那行标记，避免它被当成真实错误。
 */
function clearClaim(tenantId: string, heartbeatId: string, token: string): boolean {
  const update = db().prepare(`
    UPDATE heartbeats
       SET claim_holder = NULL, claim_token = NULL, claim_expires_at = NULL,
           claim_cycle_at = NULL, claim_phase = NULL,
           last_error = CASE WHEN last_error LIKE '${LEGACY_CLAIM_PREFIX}%' THEN NULL ELSE last_error END
     WHERE id = ? AND tenant_id = ? AND claim_token = ?
  `).run(heartbeatId, tenantId, token);
  return update.changes === 1;
}

/** 阶段推进到 triggered：崩溃后回收方据此判断“该周期已经触发过”，不再重跑。 */
function markClaimTriggered(row: HeartbeatRow, token: string, at: string): void {
  db().prepare(`
    UPDATE heartbeats SET claim_phase = 'triggered', updated_at = ?
    WHERE id = ? AND tenant_id = ? AND claim_token = ?
  `).run(at, row.id, row.tenant_id, token);
}

/** 失败分支：写入真实错误、把 next 推到下一周期，并释放本次 claim（同一个 UPDATE 完成）。 */
function releaseClaimWithError(
  row: HeartbeatRow,
  token: string,
  message: string,
  next: string,
  at: string,
): void {
  db().prepare(`
    UPDATE heartbeats
       SET last_error = ?, next_run_at = ?, updated_at = ?,
           claim_holder = NULL, claim_token = NULL, claim_expires_at = NULL,
           claim_cycle_at = NULL, claim_phase = NULL
     WHERE id = ? AND tenant_id = ? AND claim_token = ?
  `).run(message, next, at, row.id, row.tenant_id, token);
}

export interface ClaimRecovery {
  /** claim 仍是同一份并被本次调用回收；false 表示已被别的 tick 先回收。 */
  reclaimed: boolean;
  /** 该周期是否还能再触发一次（仅 phase='started' 允许）。 */
  retrigger: boolean;
  runs: number;
  next_run_at: string;
  enabled: boolean;
  claim: HeartbeatClaim;
  expired_for_ms: number;
}

export interface ReclaimOptions {
  /**
   * 启动恢复用：即使 phase='started'（崩溃发生在触发前）也直接丢弃该周期、把 next 推到下一周期。
   * 目的只有一个——**重启不能进入崩溃循环**：否则「claim 不识别 + next_run_at 仍在过去」
   * 会让后端每次启动都立刻重跑同一个周期、再崩、再重启。
   */
  dropCycle?: boolean;
}

/**
 * 回收已过期的 claim 并写一条审计事件（谁回收的、原持有者、超时时长、周期、阶段）。
 *
 * 幂等约定：phase='triggered' 说明该周期已经触发过（崩溃发生在触发之后），
 * 回收只结算该周期——runs+1、next_run_at 前进一个周期——**绝不再次触发**。
 * phase='started'（崩溃发生在触发之前）才允许本周期重新触发一次；
 * 但启动恢复（dropCycle）一律丢弃该周期，避免崩溃循环。
 * 条件 UPDATE 用 token+expires_at+phase 做 CAS，并发 tick 只有一个能真正回收。
 */
function reclaimExpiredClaim(
  row: HeartbeatRow,
  claim: HeartbeatClaim,
  now: number,
  holder: string,
  options: ReclaimOptions = {},
): ClaimRecovery {
  const at = iso(now);
  // 该周期是否真的触发过：只有 phase='triggered' 才算已消费（runs 记一次）。
  const triggered = claim.phase === 'triggered';
  const retrigger = !options.dropCycle && !triggered;
  const cycleDropped = Boolean(options.dropCycle) && !triggered;
  const expiredFor = Math.max(0, now - Date.parse(claim.expires_at));
  // 回收后 next 必须落在未来（retrigger=false）——这是「重启不进崩溃循环」的关键一步。
  const next = retrigger ? row.next_run_at : nextCycle(row, now);
  const newRuns = triggered ? Number(row.runs) + 1 : Number(row.runs);
  const reachedMax = triggered && row.max_runs !== null && newRuns >= Number(row.max_runs);
  const nextEnabled = retrigger ? Number(row.enabled) : (reachedMax ? 0 : Number(row.enabled));

  const reclaimed = tx(() => {
    // CAS：新库按 token+expires_at+phase 认自己那一份 claim；旧库把 claim 编码在 last_error 里，按该行匹配。
    const guard = claim.legacy
      ? 'claim_token IS NULL AND last_error = ?'
      : 'claim_token = ? AND claim_expires_at = ? AND claim_phase IS ?';
    const guardParams: unknown[] = claim.legacy
      ? [`${LEGACY_CLAIM_PREFIX}${claim.token}`]
      : [claim.token, claim.expires_at, row.claim_phase ?? null];
    const update = db().prepare(`
      UPDATE heartbeats
         SET claim_holder = NULL, claim_token = NULL, claim_expires_at = NULL,
             claim_cycle_at = NULL, claim_phase = NULL,
             runs = ?, next_run_at = ?, enabled = ?,
             last_run_at = ?, updated_at = ?,
             last_error = CASE WHEN last_error LIKE '${LEGACY_CLAIM_PREFIX}%' THEN NULL ELSE last_error END
       WHERE id = ? AND tenant_id = ? AND ${guard}
    `).run(
      newRuns, next, nextEnabled,
      retrigger ? row.last_run_at : at, at,
      row.id, row.tenant_id, ...guardParams,
    );
    if (update.changes !== 1) return false;
    const updated = requireRow(row.tenant_id, row.id);
    const detail = {
      reclaimed_by: holder,
      previous_holder: claim.holder,
      previous_token: claim.token,
      previous_phase: claim.phase,
      claim_expires_at: claim.expires_at,
      claim_ttl_ms: HEARTBEAT_CLAIM_TTL_MS,
      expired_for_ms: expiredFor,
      cycle_at: claim.cycle_at,
      retriggered: retrigger,
      cycle_dropped: cycleDropped,
      startup_recovery: Boolean(options.dropCycle),
      runs: newRuns,
      next_run_at: next,
      ...(claim.legacy ? { legacy_claim: true } : {}),
    };
    audit(
      updated,
      'heartbeat.claim_recovered',
      retrigger
        ? `回收过期 claim（超时 ${Math.round(expiredFor / 1000)}s），该周期未触发过，允许补跑一次`
        : `回收过期 claim（超时 ${Math.round(expiredFor / 1000)}s），跳过该周期以免重复触发或崩溃循环`,
      detail,
      { type: 'system', id: `heartbeat-recovery:${holder}` },
    );
    event(updated, 'heartbeat.claim_recovered', {
      status: retrigger ? 'recovered' : 'recovered_no_retrigger',
      ...detail,
      ...(reachedMax ? { reason: 'E_HEARTBEAT_MAX_RUNS' } : {}),
    });
    return true;
  });

  return {
    reclaimed,
    retrigger,
    runs: newRuns,
    next_run_at: next,
    enabled: Boolean(nextEnabled),
    claim,
    expired_for_ms: expiredFor,
  };
}

/**
 * busy 分支的可观测性：同一个 claim 令牌只写一次审计与事件（否则每 30s 一条会变噪声）。
 * 修复前 busy 分支没有任何痕迹，心跳被挂起的 tick 卡住时完全查不出来。
 */
function noteBusyClaim(row: HeartbeatRow, claim: HeartbeatClaim, holder: string, now: number): void {
  const key = `${row.tenant_id}:${row.id}:${claim.token}`;
  if (busyNotified.has(key)) return;
  if (busyNotified.size > 500) busyNotified.clear();
  busyNotified.add(key);
  try {
    tx(() => {
      const updated = requireRow(row.tenant_id, row.id);
      const detail = {
        observed_by: holder,
        claim_holder: claim.holder,
        claim_expires_at: claim.expires_at,
        claim_cycle_at: claim.cycle_at,
        claim_phase: claim.phase,
        observed_at: iso(now),
        next_run_at: updated.next_run_at,
      };
      audit(updated, 'heartbeat.claim_busy', '心跳到期但 claim 仍被持有，本 tick 跳过', detail,
        { type: 'system', id: `heartbeat-scheduler:${holder}` });
      event(updated, 'heartbeat.claim_busy', { status: 'busy', ...detail });
    });
  } catch {
    // 观测失败不能反过来影响调度判定：busy 结果照旧返回。
  }
}

/**
 * trigger 超时包装：超时后拒绝并返回归一化错误码，原始 promise 的结果被丢弃（不会再抛未处理拒绝）。
 * 没有它，一个永不 resolve 的 trigger 会让整个 tick 永不结束。
 */
function withTriggerTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  // Infinity = 显式关闭超时（测试模拟崩溃用）：不挂定时器，挂住的 promise 不会拖住进程退出。
  if (!Number.isFinite(timeoutMs)) return promise;
  return new Promise<T>((resolve, reject) => {
    // 定时器**故意不 unref**：它必须真的触发，否则「trigger 挂住 + 进程内没有别的句柄」时
    // 定时器不会 fire（测试里就是这样空转退出）。代价是退出时最多多等 triggerTimeoutMs。
    const timer = setTimeout(() => {
      reject(new Error(`E_HEARTBEAT_TRIGGER_TIMEOUT: 心跳 trigger 超过 ${timeoutMs}ms 未返回，已放弃本次触发`));
    }, timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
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
      UPDATE heartbeats
         SET enabled = 0, last_error = ?, updated_at = ?,
             claim_holder = NULL, claim_token = NULL, claim_expires_at = NULL,
             claim_cycle_at = NULL, claim_phase = NULL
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
    UPDATE heartbeats
       SET next_run_at = ?, last_error = NULL, updated_at = ?,
           claim_holder = NULL, claim_token = NULL, claim_expires_at = NULL,
           claim_cycle_at = NULL, claim_phase = NULL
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
  const holder = options.holder ?? heartbeatHolderId();
  const requestedTimeout = options.triggerTimeoutMs ?? HEARTBEAT_TRIGGER_TIMEOUT_MS;
  // 0 / 负数 = 不设超时（仅测试用）；否则夹在 (0, claim TTL] 之内。
  const triggerTimeoutMs = requestedTimeout <= 0
    ? Number.POSITIVE_INFINITY
    : Math.min(HEARTBEAT_CLAIM_TTL_MS, Math.max(1, Math.trunc(requestedTimeout)));
  const at = iso(now);
  const rows = db().prepare(`
    SELECT * FROM heartbeats WHERE enabled = 1 AND next_run_at <= ?
    ORDER BY next_run_at ASC, rowid ASC LIMIT 500
  `).all(at) as HeartbeatRow[];
  const results: TickResult[] = [];
  const activeTrigger = triggerOverride === undefined ? trigger : triggerOverride;

  for (const candidate of rows) {
    let row = requireRow(candidate.tenant_id, candidate.id);
    if (!row.enabled || Date.parse(row.next_run_at) > now) continue;

    const existingClaim = readClaim(row);
    if (existingClaim) {
      // tick 视角的过期判定：比较的是本次 tick 的 now（可注入），不是独立墙钟。
      // now < expires_at → 仍算持有中（busy）；只有 now 越过 expires_at 才可回收。
      if (Date.parse(existingClaim.expires_at) > now) {
        noteBusyClaim(row, existingClaim, holder, now);
        results.push({
          heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
          outcome: 'busy', status: 'running', changed: false,
          runs: Number(row.runs), next_run_at: row.next_run_at,
          reason: 'claim_active', claim: publicClaim(existingClaim),
        });
        continue;
      }
      // 过期 claim：回收并写审计；该周期是否还能再触发一次由 phase 决定。
      const recovery = reclaimExpiredClaim(row, existingClaim, now, holder);
      if (!recovery.reclaimed) {
        // 同批次/并发 tick 已经回收过：读最新状态，未到期就不再重复触发。
        row = requireRow(candidate.tenant_id, candidate.id);
        if (!row.enabled || Date.parse(row.next_run_at) > now) continue;
      } else if (!recovery.retrigger) {
        results.push({
          heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
          outcome: 'recovered', status: 'recovered', changed: true,
          runs: recovery.runs, next_run_at: recovery.next_run_at,
          reason: 'stale_claim_recovered', claim: publicClaim(existingClaim),
        });
        continue;
      } else {
        row = requireRow(candidate.tenant_id, candidate.id);
        if (!row.enabled || Date.parse(row.next_run_at) > now) continue;
      }
    }

    const claimToken = newId('claim');
    const claimed = db().prepare(`
      UPDATE heartbeats
         SET claim_holder = ?, claim_token = ?, claim_expires_at = ?, claim_cycle_at = ?,
             claim_phase = 'started', updated_at = ?
       WHERE id = ? AND tenant_id = ? AND enabled = 1
         AND next_run_at = ? AND runs = ? AND claim_token IS NULL
    `).run(
      holder, claimToken, iso(now + HEARTBEAT_CLAIM_TTL_MS), row.next_run_at, at,
      row.id, row.tenant_id, row.next_run_at, row.runs,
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
        releaseClaimWithError(row, claimToken, message, next, at);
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
        releaseClaimWithError(row, claimToken, message, next, at);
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

      // 触发前先把阶段推进到 triggered 并落库：此后崩溃的周期视为“已触发”，
      // 回收只会结算它，绝不会再触发一次（幂等）。
      markClaimTriggered(row, claimToken, at);

      let triggerResult: unknown;
      try {
        triggerResult = await withTriggerTimeout(
          Promise.resolve(activeTrigger({ heartbeat: mapRow(row), agent, now: at })),
          triggerTimeoutMs,
        );
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const message = redactSensitiveText(raw).slice(0, 2000);
        const code = /^(E_[A-Z0-9_]+)/.exec(message)?.[1] ?? 'E_HEARTBEAT_TRIGGER_FAILED';
        const timedOut = code === 'E_HEARTBEAT_TRIGGER_TIMEOUT';
        const next = nextCycle(row, now);
        releaseClaimWithError(row, claimToken, message, next, at);
        const updated = requireRow(row.tenant_id, row.id);
        // 超时与普通失败分开记：超时需要能一眼看出「trigger 挂住了」，而不是笼统的失败。
        audit(updated, timedOut ? 'heartbeat.trigger_timeout' : 'heartbeat.failed',
          timedOut
            ? `心跳 trigger 超过 ${triggerTimeoutMs}ms 未返回，已放弃本次触发并释放 claim`
            : '心跳 trigger 失败，未增加 runs',
          { error: code, message: message.split('\n')[0].slice(0, 500), next_run_at: next });
        event(updated, 'heartbeat.failed', {
          status: 'failed', error: code, next_run_at: next,
          ...(timedOut ? { trigger_timeout_ms: triggerTimeoutMs } : {}),
        });
        results.push({
          heartbeat_id: row.id, id: row.id, agent_id: row.agent_id,
          outcome: 'failed', status: 'failed', changed: true,
          runs: Number(row.runs), next_run_at: next, error: message,
          reason: code,
        });
        continue;
      }

      const next = nextCycle(row, now);
      const newRuns = Number(row.runs) + 1;
      const reachedMax = row.max_runs !== null && newRuns >= Number(row.max_runs);
      db().prepare(`
        UPDATE heartbeats SET runs = ?, last_run_at = ?, next_run_at = ?,
          last_error = NULL, enabled = ?, updated_at = ?,
          claim_holder = NULL, claim_token = NULL, claim_expires_at = NULL,
          claim_cycle_at = NULL, claim_phase = NULL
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
      // 所有正常分支都已释放 claim；若出现意外提前退出，按 token 兜底释放，避免永久 busy。
      clearClaim(row.tenant_id, row.id, claimToken);
    }
  }

  const summary: TickSummary = {
    now: at,
    due: rows.length,
    triggered: 0, failed: 0, no_trigger: 0, skipped: 0, disabled: 0, busy: 0, recovered: 0,
    results,
  };
  for (const result of results) summary[result.outcome] += 1;
  return summary;
}

/**
 * 启动恢复：清理已过期的崩溃 claim（写审计），并把被跳过周期的 next 推到未来。
 *
 * 这里的 reclaim 带 dropCycle：**启动一律丢弃被中断的周期**，不在启动瞬间重跑。
 * 否则「claim 已过期 + next_run_at 仍在过去」会让后端每次启动都立刻再触发同一个周期，
 * 触发里再崩 → 再重启 → 崩溃循环，后端永远起不来。
 * 存在 trigger 时，恢复完再补算一次到期心跳（此时 next 已在未来，不会立刻重跑）。
 */
export async function recoverHeartbeats(
  nowInput?: string | number | Date,
  holder?: string,
  options: { triggerTimeoutMs?: number } = {},
) {
  const now = asTime(nowInput);
  const claimant = holder ?? heartbeatHolderId();
  const rows = db().prepare(`
    SELECT * FROM heartbeats WHERE enabled = 1
  `).all() as HeartbeatRow[];
  let staleClaims = 0;
  let droppedCycles = 0;
  let advancedNext = 0;
  for (const row of rows) {
    const claim = readClaim(row);
    // 同样是 tick 视角的过期：用本次恢复传入的 now（可注入），不是独立墙钟。
    // “claim 已过期但还没被回收”属于正常中间态，下一次 tick/恢复视角越界时才清理。
    if (!claim || Date.parse(claim.expires_at) > now) continue;
    const cycleInPast = Date.parse(row.next_run_at) <= now;
    const recovery = reclaimExpiredClaim(row, claim, now, claimant, { dropCycle: true });
    if (!recovery.reclaimed) continue;
    staleClaims += 1;
    if (!recovery.retrigger) droppedCycles += 1;
    if (cycleInPast && Date.parse(recovery.next_run_at) > now) advancedNext += 1;
  }
  // 兜底：无论 claim 是否存在，只要 next_run_at 还在过去就不该在启动瞬间补跑（防崩溃循环）。
  // 这条只在「tick 未注册 trigger」时生效：有 trigger 时由 tick 自己按周期推进。
  const due = Number((db().prepare(`
    SELECT COUNT(*) AS n FROM heartbeats WHERE enabled = 1 AND next_run_at <= ?
  `).get(iso(now)) as { n: number }).n);
  const tick = trigger
    ? await tickHeartbeats(now, undefined, { holder: claimant, triggerTimeoutMs: options.triggerTimeoutMs })
    : null;
  return {
    recovered: staleClaims,
    stale_claims: staleClaims,
    dropped_cycles: droppedCycles,
    advanced_next: advancedNext,
    due,
    ticked: Boolean(tick),
    ...(tick ? { tick } : {}),
    heartbeats: rows.map((row) => mapRow(requireRow(row.tenant_id, row.id))),
  };
}

export interface HeartbeatSchedulerState {
  running: boolean;
  tick_in_flight: boolean;
  in_flight_ms: number;
  /** 因为上一次 tick 还没结束而跳过的次数：>0 就是调度被拖住的直接证据。 */
  skipped_ticks: number;
  last_error: string | null;
}

export function getHeartbeatSchedulerState(): HeartbeatSchedulerState {
  return {
    running: Boolean(scheduler),
    tick_in_flight: Boolean(schedulerTick),
    in_flight_ms: schedulerTick && schedulerTickStartedAt ? Date.now() - schedulerTickStartedAt : 0,
    skipped_ticks: schedulerSkips,
    last_error: schedulerLastError,
  };
}

export function stopHeartbeatScheduler(): void {
  if (scheduler) clearInterval(scheduler);
  scheduler = null;
  schedulerTick = null;
  schedulerTickStartedAt = 0;
}

export function startHeartbeatScheduler(
  options: { intervalMs?: number; trigger?: HeartbeatTrigger | null; triggerTimeoutMs?: number } = {},
): void {
  stopHeartbeatScheduler();
  if (options.trigger !== undefined) setHeartbeatTrigger(options.trigger);
  const intervalMs = Math.max(1000, options.intervalMs ?? 30_000);
  const triggerTimeoutMs = options.triggerTimeoutMs;
  scheduler = setInterval(() => {
    if (schedulerTick) {
      // 上一次 tick 还没结束：跳过但不静默——计数 + 日志，避免「心跳全停但零线索」。
      schedulerSkips += 1;
      const pending = schedulerTickStartedAt ? Date.now() - schedulerTickStartedAt : 0;
      console.warn(`[heartbeat-scheduler] previous tick still running (${pending}ms), skip #${schedulerSkips}`);
      return;
    }
    schedulerTickStartedAt = Date.now();
    schedulerTick = tickHeartbeats(undefined, undefined, { triggerTimeoutMs })
      .catch((err) => {
        schedulerLastError = err instanceof Error ? err.message : String(err);
        console.error('[heartbeat-scheduler]', schedulerLastError);
        return null;
      })
      .finally(() => { schedulerTick = null; schedulerTickStartedAt = 0; }) as Promise<TickSummary>;
  }, intervalMs);
  scheduler.unref?.();
}
