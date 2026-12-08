import { SessionCreateToolInput } from '@opc-agent/shared';
import type { ToolDefinition } from '@opc-agent/shared';
import { createSession } from '../../session/session.js';
import { ensureTenant } from '../../data/tenant.js';
import { getDb } from '../../data/db.js';
import { writeTrace } from '../../trace/tracer.js';

export const tool: ToolDefinition = {
  name: 'session_create',
  shard: 'system',
  tier: 'system',
  description: '创建租户（如不存在）并新建一个 session，返回 session 对象',
  inputSchema: SessionCreateToolInput,
  outputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['session_id', 'tenant_id', 'status', 'created_at', 'updated_at', 'checkpoint'],
    properties: {
      session_id: { type: 'string' },
      tenant_id: { type: 'string' },
      status: {
        type: 'string',
        enum: ['created', 'running', 'awaiting_review', 'delivered', 'failed'],
      },
      created_at: { type: 'string' },
      updated_at: { type: 'string' },
      checkpoint: { type: ['string', 'null'] },
    },
    additionalProperties: false,
  },
  errors: [
    { code: 'E_TENANT_ID_INVALID', meaning: '租户 id 非法' },
    { code: 'E_DB_NOT_INITIALIZED', meaning: '数据库未初始化' },
  ],
  // 写类工具：建 session 有副作用，重试可能产生重复会话，必须由调用方决定是否重放。
  retryable: false,
  run: async (input) => {
    const { tenant_id } = input as { tenant_id: string };
    const { dataRoot } = getDb();
    const start = performance.now();
    try {
      ensureTenant(dataRoot, tenant_id);
      const session = createSession(tenant_id);
      writeTrace({
        session_id: session.session_id,
        tenant_id,
        shard: 'system',
        tool: 'session_create',
        tier: 'system',
        input,
        output: { session_id: session.session_id },
        latency_ms: Math.round(performance.now() - start),
        ok: true,
      });
      return session;
    } catch (err) {
      writeTrace({
        session_id: 'bootstrap',
        tenant_id,
        shard: 'system',
        tool: 'session_create',
        tier: 'system',
        input,
        output: null,
        error: err instanceof Error ? err.message : String(err),
        latency_ms: Math.round(performance.now() - start),
        ok: false,
      });
      throw err;
    }
  },
};
