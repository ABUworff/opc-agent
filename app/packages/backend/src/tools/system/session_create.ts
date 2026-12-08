import { SessionCreateToolInput } from '@opc-agent/shared';
import type { ToolContext, ToolDefinition } from '@opc-agent/shared';
import { createSession } from '../../session/session.js';
import { ensureTenant } from '../../data/tenant.js';
import { getDb } from '../../data/db.js';
import { writeTrace } from '../../trace/tracer.js';
import { scanSensitiveValue } from '../../agents/audit/sensitive.js';

const ERRORS = [
  { code: 'E_TENANT_ID_INVALID', meaning: '租户 id 非法' },
  { code: 'E_DB_NOT_INITIALIZED', meaning: '数据库未初始化' },
  { code: 'E_SENSITIVE_INPUT_BLOCKED', meaning: '入参命中敏感信息规则，拒绝执行（原值不回显、不落 trace）' },
];

/** legacy 直调（未经 invoke）时自写失败 trace 也必须带可归类错误码 */
function legacyErrorText(message: string): string {
  const code = ERRORS.find((e) => message.includes(e.code))?.code ?? 'E_TOOL_FAILED';
  return message.startsWith(code) ? message : `${code}: ${message}`;
}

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
  errors: ERRORS,
  // 写类工具：建 session 有副作用，重试可能产生重复会话，必须由调用方决定是否重放。
  retryable: false,
  // trace 归属：经 invoke 调用时由 invoke 写唯一最终 trace（挂到新建 session_id）；
  // 仅 legacy 直接 tool.run（ctx 无 managedByInvoke）时由本工具自写一条，保 T1 旧 API 契约。
  run: async (input, ctx) => {
    const { tenant_id } = input as { tenant_id: string };
    const { dataRoot } = getDb();
    const managed = (ctx as ToolContext & { managedByInvoke?: boolean }).managedByInvoke === true;
    const start = performance.now();

    // managed 路径已由 invoke 在副作用前拦截敏感入参；legacy 直接 tool.run 绕过了执行器，
    // 这里必须用同一套 scanSensitiveValue 前置守卫，否则 phone tenant 会真的建出租户目录/session。
    if (!managed) {
      const findings = scanSensitiveValue(input);
      if (findings.length) {
        const codes = [...new Set(findings.map((f) => f.rule_id))].join(',');
        const fields = [...new Set(findings.map((f) => f.field).filter(Boolean))].slice(0, 20).join(',');
        const message = `入参命中敏感信息规则：${codes}${fields ? `；字段：${fields}` : ''}。原值未写入 trace`;
        writeTrace({
          // 命中值若就是 tenant_id，租户原文同样不得落库：拒绝记录记到 bootstrap。
          session_id: 'bootstrap',
          tenant_id: 'bootstrap',
          shard: 'system',
          tool: 'session_create',
          tier: 'system',
          input: { blocked: true, rule_ids: codes.split(','), fields },
          output: null,
          error: legacyErrorText(`E_SENSITIVE_INPUT_BLOCKED: ${message}`),
          latency_ms: Math.round(performance.now() - start),
          ok: false,
        });
        throw new Error(`E_SENSITIVE_INPUT_BLOCKED: ${message}`);
      }
    }

    try {
      ensureTenant(dataRoot, tenant_id);
      const session = createSession(tenant_id);
      if (!managed) {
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
      }
      return session;
    } catch (err) {
      if (!managed) {
        const message = err instanceof Error ? err.message : String(err);
        writeTrace({
          session_id: 'bootstrap',
          tenant_id,
          shard: 'system',
          tool: 'session_create',
          tier: 'system',
          input,
          output: null,
          error: legacyErrorText(message),
          latency_ms: Math.round(performance.now() - start),
          ok: false,
        });
      }
      throw err;
    }
  },
};
