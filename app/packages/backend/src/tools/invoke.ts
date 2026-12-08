/**
 * 统一工具执行器（T4 · 工具规范 §3/§4/§5）
 * 唯一工具调用出口：Ajv draft-07 校验 → traced 包装 → retryable 分类失败恢复 → 归类错误码。
 * 禁止绕过本文件直接调 tool.run（RULES.md §4）。
 *
 * 失败恢复策略（工具规范 §5）：
 *   - retryable=true（只读/系统）：重试 2 次（指数退避）→ 仍失败则归类错误
 *   - retryable=false（写类/副作用）：不重试，直接归类错误 → 人工介入
 * 幂等写类由工具自身在 run 内保证（session_id + 路径判重），本层不重复实现。
 */
import AjvModule from 'ajv';
import type { ErrorObject } from 'ajv';
import type { ToolDefinition, ToolContext, Shard } from '@opc-agent/shared';
import { getTool } from './registry.js';
import { traced, writeTrace } from '../trace/tracer.js';
import { scanSensitiveValue } from '../agents/audit/sensitive.js';

const Ajv = AjvModule as unknown as new (opts?: object) => import('ajv').default;
const ajv = new Ajv({ allErrors: true, strict: false });

/** 归类后的工具错误（不抛原生异常给调用方） */
export interface ToolError {
  code: string;
  message: string;
  retryable: boolean;
  attempts: number;
  retried: boolean;
}

export interface InvokeOk<T> {
  ok: true;
  output: T;
  attempts: number;
}
export interface InvokeFail {
  ok: false;
  error: ToolError;
  output: null;
  attempts: number;
}
export type InvokeResult<T> = InvokeOk<T> | InvokeFail;

export interface InvokeOptions {
  sessionId: string;
  tenantId: string;
  tenantDir: string;
  /** 内部 agent 身份标记；HTTP 外部调用不得设置 */
  internalAgent?: 'memory' | 'audit' | 'dev';
  shard?: Shard;
  emit?: (type: string, payload: unknown) => void;
  /** 覆盖重试次数（默认 retryable ? 2 : 0）；测试可设 0 加速 */
  maxRetries?: number;
  /** 覆盖退避基数 ms（默认 10）；测试可设 0 */
  backoffMs?: number;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 10;

/** 按名字取工具并执行（HTTP/agent 统一走这里） */
export async function invokeByName<T = unknown>(
  name: string,
  input: unknown,
  opts: InvokeOptions
): Promise<InvokeResult<T>> {
  const tool = getTool(name);
  if (!tool) {
    return fail({
      code: 'E_TOOL_MISSING',
      message: `工具 ${name} 未注册`,
      retryable: false,
      attempts: 0,
      retried: false,
    });
  }
  return invokeTool(tool as ToolDefinition<unknown, T>, input, opts);
}

/** 执行工具：校验 → traced → 分类重试 → 输出校验 */
export async function invokeTool<I, O>(
  tool: ToolDefinition<I, O>,
  input: unknown,
  opts: InvokeOptions
): Promise<InvokeResult<O>> {
  // 1. 输入契约校验（失败不重试：入参错误重试无意义）
  const validateInput = ajv.compile(tool.inputSchema);
  if (!validateInput(input)) {
    return fail({
      code: 'E_SCHEMA_INVALID',
      message: `输入不符合契约: ${formatErrors(validateInput.errors)}`,
      retryable: false,
      attempts: 0,
      retried: false,
    });
  }

  // 敏感入参在任何工具副作用之前拦截；错误只给规则编号/字段，不回显原值。
  // 读取类工具的路径参数不含正文，write/事件/记忆等正文入口由此统一覆盖。
  const shouldBlockSensitiveInput = ['write', 'send_message', 'memory_write'].includes(tool.name);
  const sensitiveInput = shouldBlockSensitiveInput ? scanSensitiveValue(input) : [];
  if (sensitiveInput.length) {
    const codes = [...new Set(sensitiveInput.map((f) => f.rule_id))].join(',');
    const fields = [...new Set(sensitiveInput.map((f) => f.field).filter(Boolean))].slice(0, 20).join(',');
    const message = `入参命中敏感信息规则：${codes}${fields ? `；字段：${fields}` : ''}。原值未写入 trace`;
    writeTrace({
      session_id: opts.sessionId,
      tenant_id: opts.tenantId,
      shard: tool.shard,
      tool: tool.name,
      tier: tool.tier,
      input: { blocked: true, rule_ids: codes.split(','), fields },
      output: null,
      error: message,
      latency_ms: 0,
      ok: false,
    });
    return fail({
      code: 'E_SENSITIVE_INPUT_BLOCKED',
      message,
      retryable: false,
      attempts: 0,
      retried: false,
    });
  }

  const ctx: ToolContext & { internalAgent?: string } = {
    sessionId: opts.sessionId,
    tenantId: opts.tenantId,
    tenantDir: opts.tenantDir,
    internalAgent: opts.internalAgent,
    emit: opts.emit ?? (() => {}),
  };

  // 系统工具的输入里也带 session/tenant：必须与已鉴权调用上下文一致，
  // 防止通过 trace_write/checkpoint_write/send_message 伪造其他会话。
  const identityInput = input as Record<string, unknown> | null;
  if (identityInput && typeof identityInput === 'object'
    && 'session_id' in identityInput && typeof identityInput.session_id === 'string'
    && identityInput.session_id !== opts.sessionId) {
    return fail({
      code: 'E_SESSION_MISMATCH', message: '工具入参 session_id 与已鉴权上下文不一致',
      retryable: false, attempts: 0, retried: false,
    });
  }
  if (identityInput && typeof identityInput === 'object'
    && 'tenant_id' in identityInput && typeof identityInput.tenant_id === 'string'
    && identityInput.tenant_id !== opts.tenantId) {
    return fail({
      code: 'E_TENANT_MISMATCH', message: '工具入参 tenant_id 与已鉴权上下文不一致',
      retryable: false, attempts: 0, retried: false,
    });
  }

  const maxRetries = opts.maxRetries ?? (tool.retryable ? DEFAULT_MAX_RETRIES : 0);
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  let lastError: ToolError | null = null;
  let attempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts = attempt + 1;
    try {
      const output = await traced(
        {
          session_id: opts.sessionId,
          tenant_id: opts.tenantId,
          shard: opts.shard ?? tool.shard,
          tool: tool.name,
          tier: tool.tier,
        },
        input,
        () => tool.run(input as I, ctx)
      );

      // 工具输出可能包含读到的正文/命令结果：不直接阻断只读结果（调用方需要它），
      // 但 trace 层会脱敏；写类工具若试图回显敏感原文，则按实现缺陷失败关闭。
      const contentReturningTools = new Set(['read', 'grep', 'glob', 'pwsh', 'audit_check']);
      if (!contentReturningTools.has(tool.name)) {
        const sensitiveOutput = scanSensitiveValue(output);
        if (sensitiveOutput.length) {
          return fail({
            code: 'E_SENSITIVE_OUTPUT_BLOCKED',
            message: `工具输出包含敏感信息，已阻止返回：${[...new Set(sensitiveOutput.map((f) => f.rule_id))].join(',')}`,
            retryable: false,
            attempts,
            retried: attempts > 1,
          });
        }
      }

      // 2. 输出契约校验（失败不重试：工具实现 bug，重试无意义）
      const validateOutput = ajv.compile(tool.outputSchema);
      if (!validateOutput(output)) {
        return fail({
          code: 'E_OUTPUT_SCHEMA_INVALID',
          message: `输出不符合契约: ${formatErrors(validateOutput.errors)}`,
          retryable: false,
          attempts,
          retried: attempts > 1,
        });
      }
      return { ok: true, output, attempts };
    } catch (err) {
      lastError = categorize(err, tool, attempts);
      if (!tool.retryable || attempt === maxRetries) break;
      await sleep(backoffMs * 2 ** attempt);
    }
  }

  return fail(lastError ?? {
    code: 'E_UNKNOWN', message: '工具失败但未捕获错误', retryable: false, attempts, retried: attempts > 1,
  });
}

/** 把原生异常归类为错误码表里的码；未知异常归 E_TOOL_FAILED */
function categorize(
  err: unknown,
  tool: Pick<ToolDefinition, 'errors' | 'retryable'>,
  attempts: number
): ToolError {
  const raw = err instanceof Error ? err.message : String(err);
  const declared = tool.errors.find((e) => raw.includes(e.code));
  const code = declared?.code ?? 'E_TOOL_FAILED';
  return {
    code,
    message: raw,
    retryable: tool.retryable,
    attempts,
    retried: attempts > 1,
  };
}

function formatErrors(errors: ErrorObject[] | null | undefined): string {
  if (!errors) return '未知校验错误';
  return errors.map((e) => `${e.instancePath || '/'}: ${e.message}`).join('; ');
}

function fail(error: ToolError): InvokeFail {
  return { ok: false, error, output: null, attempts: error.attempts };
}

function sleep(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((r) => setTimeout(r, ms));
}
