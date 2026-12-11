import { Type } from '@sinclair/typebox';
import type { ToolDefinition } from '@opc-agent/shared';
import { MEMORY_CATEGORIES } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';
import { recordAudit, emitPlatformEvent } from '../../data/platform-repository.js';

export const tools: ToolDefinition[] = [];
const meta = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' as const, additionalProperties: false };
const category = Type.Optional(Type.Union(MEMORY_CATEGORIES.map((c) => Type.Literal(c))));

function search(tenantId: string, q: string | undefined, categoryFilter: string | undefined, limit: number) {
  const where = ['tenant_id=?', 'deleted_at IS NULL'];
  const args: unknown[] = [tenantId];
  if (categoryFilter) { where.push('category=?'); args.push(categoryFilter); }
  if (q) { where.push('(key LIKE ? OR value LIKE ?)'); args.push(`%${q.slice(0, 200)}%`, `%${q.slice(0, 200)}%`); }
  args.push(Math.min(Math.max(limit, 1), 100));
  return (getDb().sqlite.prepare(`
    SELECT tenant_id,category,key,value,version,source_session_id,created_at,updated_at
    FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC,id DESC LIMIT ?
  `).all(...args) as Array<Record<string, unknown>>);
}

export const memorySearch: ToolDefinition = {
  name: 'memory_search', shard: 'memory', tier: 'specific', family: 'memory',
  description: '搜索当前租户未失效的经验与记忆；默认最多20条',
  inputSchema: Type.Object({ query: Type.Optional(Type.String({ maxLength: 200 })), category, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }, meta),
  outputSchema: Type.Object({ memories: Type.Array(Type.Object({}, { additionalProperties: true })), count: Type.Integer() }, meta),
  errors: [], retryable: true, risk: 'low', sideEffects: 'read', idempotent: true, approval: 'none',
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    const i = input as { query?: string; category?: string; limit?: number };
    const memories = search(ctx.tenantId, i.query, i.category, i.limit ?? 20);
    return { memories, count: memories.length };
  },
};

export const memoryList: ToolDefinition = {
  name: 'memory_list', shard: 'memory', tier: 'specific', family: 'memory',
  description: '列出当前租户未失效记忆，可按类别过滤',
  inputSchema: Type.Object({ category, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }, meta),
  outputSchema: Type.Object({ memories: Type.Array(Type.Object({}, { additionalProperties: true })), count: Type.Integer() }, meta),
  errors: [], retryable: true, risk: 'low', sideEffects: 'read', idempotent: true, approval: 'none',
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    const i = input as { category?: string; limit?: number };
    const memories = search(ctx.tenantId, undefined, i.category, i.limit ?? 50);
    return { memories, count: memories.length };
  },
};

export const memoryForget: ToolDefinition = {
  name: 'memory_forget', shard: 'memory', tier: 'specific', family: 'memory',
  description: '按类别和 key 失效一条记忆；保留审计痕迹，不物理删除历史版本文件',
  inputSchema: Type.Object({
    category: Type.Union(MEMORY_CATEGORIES.map((c) => Type.Literal(c))),
    key: Type.String({ minLength: 1, maxLength: 200 }),
    reason: Type.String({ minLength: 1, maxLength: 1000 }),
  }, meta),
  outputSchema: Type.Object({ forgotten: Type.Boolean(), key: Type.String(), category: Type.String(), already_forgotten: Type.Boolean() }, meta),
  errors: [
    { code: 'E_MEMORY_NOT_FOUND', meaning: '记忆不存在或跨租户' },
    { code: 'E_FORBIDDEN', meaning: 'Agent 只能失效自己权限范围内的记忆' },
  ],
  retryable: false, risk: 'medium', sideEffects: 'write', idempotent: true, approval: 'policy',
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    const i = input as { category: string; key: string; reason: string };
    const row = getDb().sqlite.prepare('SELECT deleted_at FROM memories WHERE tenant_id=? AND category=? AND key=?')
      .get(ctx.tenantId, i.category, i.key) as { deleted_at: string | null } | undefined;
    if (!row) throw new Error('E_MEMORY_NOT_FOUND');
    if (row.deleted_at) return { forgotten: true, key: i.key, category: i.category, already_forgotten: true };
    const at = new Date().toISOString();
    getDb().sqlite.prepare('UPDATE memories SET deleted_at=?, updated_at=? WHERE tenant_id=? AND category=? AND key=?')
      .run(at, at, ctx.tenantId, i.category, i.key);
    recordAudit({ tenantId: ctx.tenantId, actor: ctx.actor ?? { type: 'system', id: 'system' }, action: 'memory.forget', entityType: 'memory', entityId: `${i.category}:${i.key}`, summary: i.reason, risk: 'medium' });
    emitPlatformEvent(ctx.tenantId, 'memory.forgotten', { category: i.category, key: i.key, agent_id: ctx.agentId });
    return { forgotten: true, key: i.key, category: i.category, already_forgotten: false };
  },
};

tools.push(memorySearch, memoryList, memoryForget);
