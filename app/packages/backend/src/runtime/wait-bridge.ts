/**
 * 平台事件 → 持久化等待桥接（AC-8 / TR-7.1）。
 *
 * 背景：`wait-service` 只提供 `resolveMatchingEvent`，全仓此前只有 owner 答复路径调用一次，
 * 没有任何订阅者把 `task.completed` / `agent.run.completed` / 普通平台事件投递给它，
 * 于是 `wait_for_task` / `wait_for_agent` / `wait_for_event` 在真实运行里只能等超时。
 * 本文件把事件总线接到持久化等待上。
 *
 * 不变量：
 * - 只调用 `wait-service` 的公开语义（`resolveMatchingEvent`），不复制也不改写匹配规则；
 *   `conditionMatches` / `resolutionStatus` / “只终结一次”全部由 wait-service 保证。
 * - 匹配不到、取不到业务主键或解析失败的事件保持 waiting；不做任何“看起来成功”的假唤醒。
 * - 同一进程内用 Promise 链串行处理，事件按到达顺序（先 live 后 replay 追加）resolve，
 *   避免并发 resolve 同一条等待产生竞态。
 * - 事件总线回调里绝不抛异常：处理失败只经 `onError` 记录，不影响 `emitPlatformEvent` 的调用方。
 * - 不静态依赖 agent-loop / registry：启动接线由 index.ts 负责。
 */
import { getDb } from '../data/db.js';
import {
  listPlatformEvents, subscribeAllPlatformEvents, type PlatformEvent,
} from '../data/platform-repository.js';
import { resolveMatchingEvent } from './wait-service.js';

/** 单条平台事件可能同时命中多个等待类别，按此结构派发。 */
export interface WaitResolutionDispatch {
  /** 目标等待 kind；与 `wait_tools` 创建的 kind 一一对应。 */
  kind: 'task' | 'agent' | 'event';
  /** 匹配维度（交给 wait-service 的 conditionMatches）。 */
  filter: Record<string, unknown>;
  /** 恢复结果（写入 wait.result）。 */
  payload: Record<string, unknown>;
}

export type WaitBridgePhase = 'map' | 'resolve' | 'replay';

export interface WaitBridgeErrorInfo {
  phase: WaitBridgePhase;
  event?: PlatformEvent;
  dispatch?: WaitResolutionDispatch;
}

export interface WaitEventBridgeOptions {
  /**
   * 启动时回放错过的终态事件：对当前存在 waiting 等待的租户，取该租户“最早的 waiting 等待
   * created_at”之后的事件重新走一遍桥接。已终结等待不会被重复唤醒（wait-service 的
   * `changed` + `attempts` 语义保证），因此重复启动是安全的。
   */
  replay?: boolean;
  /** 每租户回放上限，默认 500；listPlatformEvents 硬上限也为 500。 */
  replayLimitPerTenant?: number;
  /** 错误出口，默认 console.error；桥接器内部失败不会冒泡到事件生产者。 */
  onError?: (error: unknown, info: WaitBridgeErrorInfo) => void;
}

/** task.* 事件中只有终态才唤醒等待。 */
const TASK_EVENT_KINDS = new Set(['task.completed', 'task.canceled', 'task.updated']);
const TASK_TERMINAL_STATUSES = new Set([
  'done', 'completed', 'complete', 'succeeded', 'canceled', 'cancelled', 'failed',
]);

/**
 * agent.run.* 事件 → 派生状态。
 * `agent.run.completed` / `agent.run.failed` 的真实 emit payload 只有 run_id（failed 连
 * agent_id 都没有）且没有 status，因此这里补出 status，交给 wait-service 的
 * resolutionStatus 归一：completed→completed、failed→canceled（与既有语义一致）。
 */
const AGENT_RUN_STATUS: Record<string, string> = {
  'agent.run.completed': 'completed',
  'agent.run.failed': 'failed',
  'agent.run.canceled': 'canceled',
};

const MAX_REPLAY_PER_TENANT = 500;

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function asPlainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function db() {
  return getDb().sqlite;
}

/**
 * agent.run.failed 的 payload 不含 agent_id，用 run 反查；
 * 查不到就放弃（保持 waiting），不猜 agent。
 */
function agentIdForRun(tenantId: string, runId: string | null): string | null {
  if (!runId) return null;
  const row = db().prepare('SELECT agent_id FROM agent_runs WHERE id = ? AND tenant_id = ?')
    .get(runId, tenantId) as { agent_id: string | null } | undefined;
  return asNonEmptyString(row?.agent_id ?? null);
}

function mapTaskEvent(
  eventKind: string,
  payload: Record<string, unknown>,
): WaitResolutionDispatch | null {
  // 真实 emit（tasks/service.ts taskEventPayload）同时带 task_id 与 id。
  const taskId = asNonEmptyString(payload.task_id) ?? asNonEmptyString(payload.id);
  if (!taskId) return null;
  const status = asNonEmptyString(payload.status);
  if (eventKind === 'task.updated' && !(status && TASK_TERMINAL_STATUSES.has(status))) {
    // 非终态的 task.updated 不应把等待提前叫醒。
    return null;
  }
  const enriched: Record<string, unknown> = { ...payload, task_id: taskId };
  if (!status) {
    enriched.status = eventKind === 'task.canceled' ? 'canceled' : 'completed';
  }
  // wait_for_task 的 condition 形状是 { task_id }，其余字段只用于匹配维度/结果。
  return { kind: 'task', filter: { task_id: taskId }, payload: enriched };
}

function mapAgentRunEvent(
  event: PlatformEvent,
  payload: Record<string, unknown>,
  status: string,
): WaitResolutionDispatch | null {
  const runId = asNonEmptyString(payload.run_id);
  const agentId = asNonEmptyString(payload.agent_id) ?? agentIdForRun(event.tenant_id, runId);
  if (!agentId) return null;
  const enriched: Record<string, unknown> = { ...payload, agent_id: agentId, status };
  // wait_for_agent 的 condition 形状是 { agent_id } 或 { agent_id, run_id }。
  return {
    kind: 'agent',
    filter: { agent_id: agentId, ...(runId ? { run_id: runId } : {}) },
    payload: enriched,
  };
}

/**
 * 把一条平台事件映射为若干等待派发。
 * - task.* → `kind:'task'`（终态才派发），filter 只带 task_id。
 * - agent.run.* → `kind:'agent'`，filter 带 agent_id（run_id 存在时才带）。
 * - 所有事件（含上面两类）→ `kind:'event'`：`wait_for_event` 允许直接等待任意
 *   `event_kind`，因此 task/agent 事件也要能唤醒 `event` 等待。两类等待的 kind 不同，
 *   不会重复终结同一条等待记录。
 */
export function mapPlatformEventToWaitDispatches(event: PlatformEvent): WaitResolutionDispatch[] {
  if (!event || typeof event.kind !== 'string' || !event.tenant_id) return [];
  const payload = asPlainObject(event.payload);
  const dispatches: WaitResolutionDispatch[] = [];

  if (TASK_EVENT_KINDS.has(event.kind)) {
    const taskDispatch = mapTaskEvent(event.kind, payload);
    if (taskDispatch) dispatches.push(taskDispatch);
  }

  const agentStatus = AGENT_RUN_STATUS[event.kind];
  if (agentStatus) {
    const agentDispatch = mapAgentRunEvent(event, payload, agentStatus);
    if (agentDispatch) dispatches.push(agentDispatch);
  }

  // 通用事件通道：condition.event_kind 与 condition.filter 由 wait-service 的
  // conditionMatches 按精确相等语义匹配（filter 里同时带上 payload 字段）。
  dispatches.push({
    kind: 'event',
    filter: { event_kind: event.kind, ...payload },
    payload,
  });
  return dispatches;
}

interface WaitingTenantAnchor {
  tenant_id: string;
  earliest: string;
}

/** 仍存在 waiting 等待的租户，以及各自最早的 waiting 等待创建时间。 */
function waitingTenantAnchors(): WaitingTenantAnchor[] {
  return db().prepare(`
    SELECT tenant_id, MIN(created_at) AS earliest FROM waits
    WHERE status = 'waiting' GROUP BY tenant_id
  `).all() as WaitingTenantAnchor[];
}

/** 该租户在 anchor 之前（严格小于）的最大事件 id；回放从它之后开始。 */
function eventIdBefore(tenantId: string, at: string): number {
  const row = db().prepare(`
    SELECT COALESCE(MAX(id), 0) AS id FROM platform_events
    WHERE tenant_id = ? AND created_at < ?
  `).get(tenantId, at) as { id: number | null } | undefined;
  return Number(row?.id ?? 0);
}

function defaultOnError(error: unknown, info: WaitBridgeErrorInfo): void {
  const message = error instanceof Error ? error.message : String(error);
  const event = info.event;
  console.error(
    `[wait-bridge] ${info.phase} failed${event ? ` kind=${event.kind} event_id=${event.id} tenant=${event.tenant_id}` : ''}: ${message}`,
  );
}

/**
 * 启动事件桥接；返回 stop 函数（取消订阅并停止后续处理）。
 * 可在同一进程多次启动（例如测试或重启恢复）；重复启动只会重复“查不到 waiting 行”的空匹配，
 * 不会重复终结等待，也不会重复投递恢复回调。
 */
export function startWaitEventBridge(options: WaitEventBridgeOptions = {}): () => void {
  const report = options.onError ?? defaultOnError;
  const replayLimit = Math.min(
    MAX_REPLAY_PER_TENANT,
    Math.max(1, Math.trunc(options.replayLimitPerTenant ?? MAX_REPLAY_PER_TENANT) || MAX_REPLAY_PER_TENANT),
  );
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();

  const processEvent = async (event: PlatformEvent): Promise<void> => {
    if (stopped) return;
    let dispatches: WaitResolutionDispatch[];
    try {
      dispatches = mapPlatformEventToWaitDispatches(event);
    } catch (err) {
      report(err, { phase: 'map', event });
      return;
    }
    for (const dispatch of dispatches) {
      if (stopped) return;
      try {
        // 串行 await：同一事件的多个类别也按顺序结束，避免同进程内并发认领。
        await resolveMatchingEvent(event.tenant_id, dispatch.kind, dispatch.filter, dispatch.payload);
      } catch (err) {
        report(err, { phase: 'resolve', event, dispatch });
      }
    }
  };

  const replayMissedEvents = async (): Promise<void> => {
    for (const anchor of waitingTenantAnchors()) {
      if (stopped) return;
      try {
        const events = listPlatformEvents(
          anchor.tenant_id,
          eventIdBefore(anchor.tenant_id, anchor.earliest),
          replayLimit,
        );
        for (const event of events) {
          if (stopped) return;
          await processEvent(event);
        }
      } catch (err) {
        report(err, { phase: 'replay' });
      }
    }
  };

  // Promise 链既保证顺序，也保证一次失败不会中断后续事件。
  const enqueue = (work: () => Promise<void>): void => {
    queue = queue.then(work).catch((err) => { report(err, { phase: 'resolve' }); });
  };

  const unsubscribe = subscribeAllPlatformEvents((event) => {
    if (stopped) return;
    enqueue(() => processEvent(event));
  });

  if (options.replay) enqueue(replayMissedEvents);

  return () => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
  };
}
