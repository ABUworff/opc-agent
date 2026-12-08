/** memory_write：仅内部 memory agent 调度身份可用；HTTP 业务会话不能直接写。 */
import type { MemoryWriteInput, MemoryWriteOutput, ToolDefinition } from '@opc-agent/shared';
import { MemoryWriteInputSchema, MemoryWriteOutputSchema } from '@opc-agent/shared';
import { writeMemory } from '../../agents/memory/store.js';

export const tool: ToolDefinition<MemoryWriteInput, MemoryWriteOutput> = {
  name: 'memory_write', shard: 'memory', tier: 'specific',
  description: 'memory agent 独占写入：类别白名单、敏感信息拒绝、版本控制与 JSONL 留痕',
  inputSchema: MemoryWriteInputSchema, outputSchema: MemoryWriteOutputSchema,
  errors: [
    { code: 'E_MEMORY_WRITE_FORBIDDEN', meaning: '非 memory agent 内部身份' },
    { code: 'E_MEMORY_SENSITIVE_BLOCKED', meaning: '命中敏感信息，禁止入库' },
    { code: 'E_MEMORY_IDENTITY_BLOCKED', meaning: '尝试保存可识别自然人的身份/联系信息' },
    { code: 'E_MEMORY_VALUE_INVALID', meaning: 'published_artifact 元数据格式非法' },
    { code: 'E_MEMORY_CATEGORY_INVALID', meaning: '记忆类别不在白名单' },
    { code: 'E_MEMORY_VERSION_CONFLICT', meaning: '乐观锁版本冲突' },
  ],
  retryable: false,
  run: async (input, ctx) => {
    if ((ctx as { internalAgent?: string }).internalAgent !== 'memory') {
      throw new Error('E_MEMORY_WRITE_FORBIDDEN: 请通过 memory_message 由独立 memory agent 写入');
    }
    return writeMemory(ctx.tenantId, input, ctx.sessionId);
  },
};
