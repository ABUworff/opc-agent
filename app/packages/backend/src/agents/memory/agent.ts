/**
 * 独立记忆 agent（T6）。
 * 每个租户一个稳定 memory session，独占 memory_write；其他业务 session 只能发请求/读取。
 * 消息走 memory_messages（独立于业务事件 seq），不直接修改其他 agent 内部状态。
 */
import type { MemoryMessageInput, MemoryMessageOutput } from '@opc-agent/shared';
import { getDb, tx } from '../../data/db.js';
import { getSession } from '../../session/session.js';
import { readMemory, memorySessionId } from './store.js';
import { writeTrace } from '../../trace/tracer.js';
import { invokeByName } from '../../tools/invoke.js';
import { tenantMemoryDir } from '@opc-agent/shared';

export function ensureMemorySession(tenantId: string): string {
  const sid = memorySessionId(tenantId);
  // 内部稳定 id 不符合 UUID，因此不能走 createSession 的随机 id；仅首次登记占位。
  if (!getSession(sid, tenantId)) {
    const now = new Date().toISOString();
    tx(() => {
      getDb().sqlite.prepare(`
        INSERT INTO sessions (session_id, tenant_id, status, created_at, updated_at, checkpoint)
        VALUES (?, ?, 'running', ?, ?, NULL)
      `).run(sid, tenantId, now, now);
    });
  }
  return sid;
}

export async function handleMemoryMessage(
  tenantId: string,
  callerSessionId: string,
  input: MemoryMessageInput,
): Promise<MemoryMessageOutput> {
  const memorySid = ensureMemorySession(tenantId);
  // 消息总线收到业务 agent 的写请求后，由独立 memory agent 身份执行；
  // callerSessionId 只作为来源记录，不授予直接写库能力。
  const isMemory = input.type === 'memory.write.request';
  const started = performance.now();
  let result: unknown;
  let ok = true;
  let error: string | null = null;

  try {
    if (input.type === 'memory.write.request') {
      const invoked = await invokeByName('memory_write', {
        ...input.payload,
        source_session_id: input.source_session_id ?? callerSessionId,
      }, {
        sessionId: memorySid,
        tenantId,
        tenantDir: tenantMemoryDir(getDb().dataRoot, tenantId),
        internalAgent: 'memory',
        shard: 'memory',
        trustedInternal: true,
        maxRetries: 0,
      });
      if (!invoked.ok) throw new Error(`${invoked.error.code}: ${invoked.error.message}`);
      result = invoked.output;
    } else if (input.type === 'memory.read.request') {
      result = { memories: readMemory(tenantId, input.payload as never), memory_session_id: memorySid };
    } else {
      throw new Error('E_MEMORY_MESSAGE_UNKNOWN');
    }
  } catch (err) {
    ok = false;
    error = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    tx(() => {
      getDb().sqlite.prepare(`
        INSERT INTO memory_messages
          (tenant_id, memory_session_id, source_session_id, type, payload, result, ok, error, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tenantId, memorySid, callerSessionId, input.type,
        // 消息不保存原始敏感值：写入失败时 payload 可能含秘密，统一只记录键名/长度。
        safeMetadata(input.payload),
        ok ? safeMetadata(result) : null,
        ok ? 1 : 0, error, new Date().toISOString(),
      );
    });
    writeTrace({
      session_id: callerSessionId,
      tenant_id: tenantId,
      shard: 'memory',
      tool: input.type,
      tier: 'system',
      input: { source_session_id: callerSessionId, payload: safeMetadata(input.payload) },
      output: ok ? safeMetadata(result) : null,
      error,
      latency_ms: Math.round(performance.now() - started),
      ok,
    });
  }

  return { accepted: true, memory_session_id: memorySid, result };
}

/** 只保留结构和长度，不把记忆正文/敏感值复制到消息表或 trace。 */
function safeMetadata(value: unknown): string {
  if (!value || typeof value !== 'object') return JSON.stringify({ type: typeof value });
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = { type: 'string', length: v.length };
    else out[k] = v;
  }
  return JSON.stringify(out);
}

/** 仅供启动自检/测试确认 createSession 不会重复创建内部会话。 */
export function memorySessionExists(tenantId: string): boolean {
  return Boolean(getSession(memorySessionId(tenantId), tenantId));
}
