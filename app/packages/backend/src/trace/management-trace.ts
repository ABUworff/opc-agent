/**
 * 管理动作 trace（轻量封装）。
 *
 * 适用：必须走 service、但不是工具调用的管理动作（起一次 Agent 运行、改 CU 会话权限、
 * CU 全局急停/恢复……）。这些动作此前只有审计/事件，没有 trace，出问题无法按会话回看时序。
 *
 * 字段与工具 trace 对齐（同一张 traces 表，不新增表/不改 schema）：
 * - session_id / tenant_id / shard：定位三件套；
 * - tool 列即「动作名」（例如 platform.cu.estop），tier 固定 system；
 * - input：**只能是摘要**（谁、对什么、什么操作），不得放密钥、令牌、完整命令或正文；
 *   调用方自己构造摘要，本模块再用 describeValue 把不认识的入参压成 {kind, chars}；
 * - ok / latency_ms / error：结果与耗时，error 保留归类错误码前缀。
 *
 * 与 invoke 的关系：管理动作不是工具，因此不经过 policy/审批；trace 只做观测，
 * 失败必须原样抛出，不能因为写 trace 失败而改变响应语义（writeTrace 自身已降级处理）。
 */
import type { Shard } from '@opc-agent/shared';
import { writeTrace } from './tracer.js';

/** 管理动作没有绑定会话时（例如全局急停）落这个 session，与 session_create 的既有约定一致。 */
export const MANAGEMENT_TRACE_FALLBACK_SESSION = 'bootstrap';

export interface ManagementActionActor {
  type: string;
  id: string;
}

export interface ManagementActionMeta {
  tenantId: string;
  /** 动作名，写成 trace.tool；用 `<面>.<资源>.<动作>` 形式，例如 platform.agent_run.start。 */
  action: string;
  /** 分片归属，默认 system（管理动作不属于任何工具分片）。 */
  shard?: Shard;
  /**
   * 归属会话。可给字符串，也可从返回值解析（例如 startAgentRun 返回的 run.session_id）；
   * 解析不到时落 bootstrap，保证 trace 一定可查。
   */
  sessionId: string | ((result: unknown) => string) | null;
  actor?: ManagementActionActor | null;
  agentId?: string | null;
  runId?: string | null;
}

/** 把任意入参压成不上原文的摘要：只保留类型与规模，避免把正文/命令写进 trace。 */
export function describeValue(value: unknown): { kind: string; size: number } {
  if (value === null || value === undefined) return { kind: 'none', size: 0 };
  if (typeof value === 'string') return { kind: 'string', size: value.length };
  if (Array.isArray(value)) return { kind: 'array', size: value.length };
  if (typeof value === 'object') return { kind: 'object', size: Object.keys(value as Record<string, unknown>).length };
  return { kind: typeof value, size: 0 };
}

function resolveSession(meta: ManagementActionMeta, result?: unknown, hasResult = false): string {
  const raw = typeof meta.sessionId === 'function'
    ? (hasResult ? meta.sessionId(result) : '')
    : meta.sessionId;
  const sessionId = String(raw ?? '').trim();
  return sessionId || MANAGEMENT_TRACE_FALLBACK_SESSION;
}

function actorSummary(actor: ManagementActionActor | null | undefined): Record<string, unknown> {
  return actor ? { actor_type: actor.type, actor_id: actor.id } : {};
}

/**
 * 执行并记录一条管理动作 trace：成功/失败都写一条，latency 覆盖真实 service 调用。
 * 失败不改写错误（原样抛出），只额外落 trace。
 */
export async function traceManagementAction<T>(
  meta: ManagementActionMeta,
  input: Record<string, unknown>,
  run: () => Promise<T> | T,
): Promise<T> {
  const started = performance.now();
  const base = {
    tenant_id: meta.tenantId,
    shard: meta.shard ?? ('system' as Shard),
    tool: meta.action,
    tier: 'system' as const,
    agent_id: meta.agentId ?? null,
    run_id: meta.runId ?? null,
  };
  try {
    const result = await run();
    writeTrace({
      ...base,
      session_id: resolveSession(meta, result, true),
      input,
      output: { action: meta.action, ok: true, ...actorSummary(meta.actor) },
      error: null,
      latency_ms: Math.round(performance.now() - started),
      ok: true,
    });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeTrace({
      ...base,
      session_id: resolveSession(meta),
      input,
      output: { action: meta.action, ok: false, ...actorSummary(meta.actor) },
      error: message.slice(0, 1000),
      latency_ms: Math.round(performance.now() - started),
      ok: false,
    });
    throw err;
  }
}
