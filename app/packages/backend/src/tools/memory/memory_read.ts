/** memory_read：租户内只读；任何已鉴权业务 session 可读，不跨租户。 */
import type { MemoryReadInput, ToolDefinition } from '@opc-agent/shared';
import { MemoryReadInputSchema, MemoryReadOutputSchema } from '@opc-agent/shared';
import { readMemory, memorySessionId } from '../../agents/memory/store.js';

export const tool: ToolDefinition<MemoryReadInput, {
  memories: ReturnType<typeof readMemory>; memory_session_id: string;
}> = {
  name: 'memory_read', shard: 'memory', tier: 'specific',
  description: '按 key/category 读取当前租户记忆；缺 key 返回空列表，不跨租户',
  inputSchema: MemoryReadInputSchema, outputSchema: MemoryReadOutputSchema,
  errors: [{ code: 'E_DB_NOT_INITIALIZED', meaning: '数据库未初始化' }],
  retryable: true,
  run: async (input, ctx) => ({
    memories: readMemory(ctx.tenantId, input),
    memory_session_id: memorySessionId(ctx.tenantId),
  }),
};
