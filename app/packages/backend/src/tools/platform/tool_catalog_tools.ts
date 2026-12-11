import { Type } from '@sinclair/typebox';
import type { ToolDefinition } from '@opc-agent/shared';
import { getTool, listGrantedTools } from '../registry.js';
import { invokeByName } from '../invoke.js';

export const tools: ToolDefinition[] = [];
const meta = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' as const, additionalProperties: false };

function describe(tool: ToolDefinition, detail: boolean) {
  return {
    name: tool.name, shard: tool.shard, family: tool.family, tier: tool.tier,
    description: tool.description, risk: tool.risk, side_effects: tool.sideEffects,
    idempotent: tool.idempotent, approval: tool.approval, rate_limit: tool.rateLimit,
    timeout_ms: tool.timeoutMs, permissions: tool.permissions, limits: tool.limits,
    ...(detail ? {
      inputSchema: tool.inputSchema, outputSchema: tool.outputSchema,
      errors: tool.errors, examples: tool.examples ?? [], retryable: tool.retryable,
    } : {}),
  };
}

export const toolDescribe: ToolDefinition = {
  name: 'tool_describe', shard: 'system', tier: 'system', family: 'tooling',
  description: '查看一个已授权工具的 draft-07 输入输出 Schema、示例、错误码、风险和限额',
  inputSchema: Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }) }, meta),
  outputSchema: Type.Object({ tool: Type.Object({}, { additionalProperties: true }) }, meta),
  errors: [
    { code: 'E_TOOL_MISSING', meaning: '工具未注册' },
    { code: 'E_TOOL_NOT_GRANTED', meaning: '自主 Agent 未获该工具授权，不能查看其完整 Schema' },
  ],
  retryable: true, risk: 'low', sideEffects: 'read', idempotent: true, approval: 'none',
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    const name = (input as { name: string }).name;
    const tool = getTool(name);
    if (!tool) throw new Error('E_TOOL_MISSING');
    if (ctx.agentId && !ctx.trustedInternal) {
      const granted = listGrantedTools(ctx.tenantId, ctx.agentId).some((t) => t.name === name);
      if (!granted) throw new Error('E_TOOL_NOT_GRANTED');
    }
    return { tool: describe(tool, true) };
  },
};

export const toolInvoke: ToolDefinition = {
  name: 'tool_invoke', shard: 'system', tier: 'system', family: 'tooling',
  description: '不支持原生 tool calling 时的严格 JSON 兜底调用；仍执行同一授权、审批、超时与 trace',
  inputSchema: Type.Object({
    tool: Type.String({ minLength: 1, maxLength: 100 }),
    input: Type.Record(Type.String(), Type.Unknown()),
    reason: Type.Optional(Type.String({ maxLength: 1000 })),
  }, meta),
  outputSchema: Type.Object({
    ok: Type.Boolean(), output: Type.Unknown(), error: Type.Union([Type.Object({}, { additionalProperties: true }), Type.Null()]),
    attempts: Type.Integer(),
  }, meta),
  errors: [
    { code: 'E_TOOL_RECURSION_BLOCKED', meaning: 'tool_invoke 不能调用自身' },
    { code: 'E_TOOL_NOT_GRANTED', meaning: '目标工具未授权' },
  ],
  retryable: false, risk: 'medium', sideEffects: 'execution', idempotent: false, approval: 'policy',
  exposures: ['agent', 'http', 'internal'], timeoutMs: 120_000,
  run: async (input, ctx) => {
    const i = input as { tool: string; input: Record<string, unknown>; reason?: string };
    if (i.tool === 'tool_invoke') throw new Error('E_TOOL_RECURSION_BLOCKED');
    const result = await invokeByName(i.tool, i.input, {
      sessionId: ctx.sessionId, tenantId: ctx.tenantId, tenantDir: ctx.tenantDir,
      actor: ctx.actor, agentId: ctx.agentId, runId: ctx.runId,
      trustedInternal: ctx.trustedInternal, approvalId: ctx.approvalId,
      maxRetries: 0,
    });
    return { ok: result.ok, output: result.ok ? result.output : null, error: result.ok ? null : result.error, attempts: result.attempts };
  },
};

tools.push(toolDescribe, toolInvoke);
