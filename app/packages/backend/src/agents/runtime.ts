/**
 * §10-2 独立 agent 运行时。
 * 事件编排不再直接调用部门函数：每次派发都走
 *   业务事件 → 持久化入站消息 → 独立 agent session 执行 → 持久化出站消息
 * agent 之间不共享进程内可变状态；崩溃只标记本 agent 消息失败，不影响其他 agent。
 */
import type { DomainEvent, EventKind } from '@opc-agent/shared';
import { getDb } from '../data/db.js';
import { getSession } from '../session/session.js';
import { writeTrace } from '../trace/tracer.js';
import {
  postInboundMessage, postOutboundMessage, markInboundStatus, findMessage,
  type AgentMessage,
} from '../session/agent-bus.js';
import { ensureAgentSession, type AgentName } from './agent-session.js';

export type AgentHandler = (event: DomainEvent) => Promise<Record<string, unknown>>;

export interface AgentRuntimeContext {
  agent: AgentName;
  agentSessionId: string;
  businessSessionId: string;
  tenantId: string;
}

export interface AgentSessionRunOptions<T> {
  /**
   * 已存在出站结果时的复用钩子：返回非 null 表示直接复用（不重复执行副作用），
   * 返回 null 表示结果不可复用（如被截断/结构不符），由调用方重跑。
   */
  reuse?: (payload: Record<string, unknown>) => T | null;
  /** 保存完整结果而不是摘要（供下次复用）；超限仍会退化为摘要并标记 __truncated。 */
  storeFullResult?: boolean;
}

/**
 * dev/audit 与 review 唯一的 item_key 来源。
 * 以派活事件 seq（secretary.dispatched）+ task_index 为准，复核事件 seq 不能自造 key。
 */
export function taskItemKey(dispatchSeq: number, taskIndex: number): string {
  return `seq${dispatchSeq}-task${taskIndex}-v1`;
}

/** 用动态导入拿 handler，避免 workflow/runtime/dev 之间的静态循环依赖。 */
const HANDLER_LOADERS: Record<Exclude<AgentName, 'audit'>, () => Promise<AgentHandler>> = {
  marketing: async () => (await import('./marketing.js')).handleMarketing,
  secretary: async () => (await import('./secretary.js')).handleSecretary,
  dev: async () => (await import('./dev.js')).handleDev,
};

/** 业务事件 → 负责 agent（纯路由，不含业务逻辑）。 */
export const AGENT_BY_KIND: Partial<Record<EventKind, AgentName>> = {
  'lead.inbound': 'marketing',
  'lead.outreach': 'marketing',
  'marketing.plan_ready': 'secretary',
  'secretary.dispatched': 'dev',
};

/**
 * 把业务事件派发给独立 agent session：
 * 入站消息与出站结果都持久化；已处理事件重放时直接复用出站结果，不重复执行。
 */
export async function dispatchToAgent(
  agent: AgentName,
  event: DomainEvent,
): Promise<Record<string, unknown>> {
  if (agent === 'audit') throw new Error('E_AGENT_NOT_DISPATCHABLE: audit 只能通过 runInAgentSession 执行');
  if (!getSession(event.session_id, event.tenant_id)) {
    throw new Error('E_SESSION_NOT_FOUND: 业务 session 不属于该租户或不存在');
  }
  const agentSession = ensureAgentSession(event.session_id, event.tenant_id, agent);
  const inbound = postInboundMessage({
    tenantId: event.tenant_id,
    businessSessionId: event.session_id,
    agentSessionId: agentSession.session_id,
    agent,
    direction: 'in',
    eventSeq: event.seq,
    kind: event.kind,
    payload: event.payload,
    status: 'pending',
  });

  // 崩溃/续跑重放：出站结果已持久化就复用（出站只在 handler 成功后写入），
  // 不重复执行副作用；入站状态若因崩溃仍为 pending/failed，这里补记为 processed。
  const replay = findMessage(event.tenant_id, event.session_id, agent, event.seq, 'out');
  if (replay) {
    if (inbound.status !== 'processed') {
      markInboundStatus(event.tenant_id, event.session_id, agent, event.seq, 'processed', null);
    }
    writeTrace({
      session_id: agentSession.session_id,
      tenant_id: event.tenant_id,
      shard: agent,
      tool: 'agent_message_replay',
      tier: 'system',
      input: { business_session_id: event.session_id, event_seq: event.seq, kind: event.kind },
      output: { message_id: replay.id, reused_outbound: true },
      latency_ms: 0,
      ok: true,
    });
    return replay.payload;
  }

  writeTrace({
    session_id: agentSession.session_id,
    tenant_id: event.tenant_id,
    shard: agent,
    tool: 'agent_message_in',
    tier: 'system',
    input: {
      business_session_id: event.session_id,
      event_seq: event.seq,
      kind: event.kind,
      message_id: inbound.id,
    },
    output: { agent_session_id: agentSession.session_id },
    latency_ms: 0,
    ok: true,
  });

  const loader = HANDLER_LOADERS[agent];
  const handler = await loader();
  // 输入取自持久化消息，而不是直接把调用栈上的对象交给 handler；
  // 每次派发使用新的本地上下文，agent 之间没有共享可变状态。
  const isolatedEvent: DomainEvent = {
    session_id: event.session_id,
    tenant_id: event.tenant_id,
    seq: event.seq,
    kind: event.kind,
    actor: event.actor,
    payload: inbound.payload,
    at: event.at,
  };

  const started = performance.now();
  try {
    const result = await handler(isolatedEvent);
    const outbound = postOutboundMessage({
      tenantId: event.tenant_id,
      businessSessionId: event.session_id,
      agentSessionId: agentSession.session_id,
      agent,
      direction: 'out',
      eventSeq: event.seq,
      kind: event.kind,
      payload: result,
      status: 'processed',
    });
    markInboundStatus(event.tenant_id, event.session_id, agent, event.seq, 'processed', null);
    writeTrace({
      session_id: agentSession.session_id,
      tenant_id: event.tenant_id,
      shard: agent,
      tool: 'agent_message_out',
      tier: 'system',
      input: { business_session_id: event.session_id, event_seq: event.seq, kind: event.kind },
      output: { message_id: outbound.id, reuse_of_inbound: inbound.id },
      latency_ms: Math.round(performance.now() - started),
      ok: true,
    });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    markInboundStatus(event.tenant_id, event.session_id, agent, event.seq, 'failed', message);
    writeTrace({
      session_id: agentSession.session_id,
      tenant_id: event.tenant_id,
      shard: agent,
      tool: 'agent_message_failed',
      tier: 'system',
      input: { business_session_id: event.session_id, event_seq: event.seq, kind: event.kind },
      output: null,
      error: message,
      latency_ms: Math.round(performance.now() - started),
      ok: false,
    });
    throw err;
  }
}

/**
 * 在独立 agent session 内执行非事件式工作（如 dev 调用 audit_check）。
 * 输入摘要与输出结果同样走持久化消息总线，便于重启后核查。
 */
export async function runInAgentSession<T>(
  agent: AgentName,
  params: {
    tenantId: string;
    businessSessionId: string;
    eventSeq: number;
    kind: string;
    input: Record<string, unknown>;
  },
  run: (ctx: AgentRuntimeContext) => Promise<T>,
  options: AgentSessionRunOptions<T> = {},
): Promise<T> {
  const agentSession = ensureAgentSession(params.businessSessionId, params.tenantId, agent);
  const inbound = postInboundMessage({
    tenantId: params.tenantId,
    businessSessionId: params.businessSessionId,
    agentSessionId: agentSession.session_id,
    agent,
    direction: 'in',
    eventSeq: params.eventSeq,
    kind: params.kind,
    payload: params.input,
    status: 'pending',
  });

  // 崩溃窗口：出站已落但入站未标 processed 时同样复用，避免重复审核。
  const replay = findMessage(params.tenantId, params.businessSessionId, agent, params.eventSeq, 'out');
  if (replay && options.reuse) {
    const reused = options.reuse(replay.payload);
    if (reused !== null) {
      if (inbound.status !== 'processed') {
        markInboundStatus(params.tenantId, params.businessSessionId, agent, params.eventSeq, 'processed', null);
      }
      writeTrace({
        session_id: agentSession.session_id,
        tenant_id: params.tenantId,
        shard: agent,
        tool: 'agent_message_replay',
        tier: 'system',
        input: { business_session_id: params.businessSessionId, event_seq: params.eventSeq, kind: params.kind },
        output: { message_id: replay.id, reused_outbound: true },
        latency_ms: 0,
        ok: true,
      });
      return reused;
    }
  }

  writeTrace({
    session_id: agentSession.session_id,
    tenant_id: params.tenantId,
    shard: agent,
    tool: 'agent_message_in',
    tier: 'system',
    input: {
      business_session_id: params.businessSessionId,
      event_seq: params.eventSeq,
      kind: params.kind,
      message_id: inbound.id,
    },
    output: { agent_session_id: agentSession.session_id },
    latency_ms: 0,
    ok: true,
  });

  const started = performance.now();
  try {
    const result = await run({
      agent,
      agentSessionId: agentSession.session_id,
      businessSessionId: params.businessSessionId,
      tenantId: params.tenantId,
    });
    const outbound = postOutboundMessage({
      tenantId: params.tenantId,
      businessSessionId: params.businessSessionId,
      agentSessionId: agentSession.session_id,
      agent,
      direction: 'out',
      eventSeq: params.eventSeq,
      kind: params.kind,
      payload: options.storeFullResult ? fullResultPayload(result) : summarizeResult(result),
      status: 'processed',
    });
    markInboundStatus(params.tenantId, params.businessSessionId, agent, params.eventSeq, 'processed', null);
    writeTrace({
      session_id: agentSession.session_id,
      tenant_id: params.tenantId,
      shard: agent,
      tool: 'agent_message_out',
      tier: 'system',
      input: { business_session_id: params.businessSessionId, event_seq: params.eventSeq, kind: params.kind },
      output: { message_id: outbound.id },
      latency_ms: Math.round(performance.now() - started),
      ok: true,
    });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    markInboundStatus(params.tenantId, params.businessSessionId, agent, params.eventSeq, 'failed', message);
    writeTrace({
      session_id: agentSession.session_id,
      tenant_id: params.tenantId,
      shard: agent,
      tool: 'agent_message_failed',
      tier: 'system',
      input: { business_session_id: params.businessSessionId, event_seq: params.eventSeq, kind: params.kind },
      output: null,
      error: message,
      latency_ms: Math.round(performance.now() - started),
      ok: false,
    });
    throw err;
  }
}

/** 终态产物改为从持久化出站消息读取，不再依赖进程内 Map（重启也可查）。 */
export function getLastArtifacts(
  sessionId: string,
  tenantId?: string,
): Record<string, unknown> | undefined {
  const row = tenantId
    ? getDb().sqlite.prepare(`
        SELECT payload FROM agent_messages
        WHERE business_session_id = ? AND tenant_id = ? AND agent = 'dev' AND direction = 'out'
        ORDER BY id DESC LIMIT 1
      `).get(sessionId, tenantId) as { payload: string } | undefined
    : getDb().sqlite.prepare(`
        SELECT payload FROM agent_messages
        WHERE business_session_id = ? AND agent = 'dev' AND direction = 'out'
        ORDER BY id DESC LIMIT 1
      `).get(sessionId) as { payload: string } | undefined;
  if (!row) return undefined;
  try { return JSON.parse(row.payload) as Record<string, unknown>; } catch { return undefined; }
}

/** 出站消息只保存结果摘要，避免把大段产物正文复制进消息表。 */
function summarizeResult(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== 'object') return { value: result ?? null };
  const r = result as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(r)) {
    if (typeof value === 'string') out[key] = value.length > 512 ? `${value.slice(0, 512)}…` : value;
    else out[key] = value;
  }
  return out;
}

/**
 * 需要跨重放复用的结果（如 audit_check）保存完整 JSON，但设上限；
 * 超限退化为摘要并标记 __truncated，复用方必须拒绝截断结果。
 */
function fullResultPayload(result: unknown): Record<string, unknown> {
  if (result && typeof result === 'object') {
    try {
      const serialized = JSON.stringify(result);
      if (serialized.length <= 512 * 1024) return JSON.parse(serialized) as Record<string, unknown>;
    } catch { /* 落到摘要 */ }
  }
  return { ...summarizeResult(result), __truncated: true };
}

export type { AgentMessage };
