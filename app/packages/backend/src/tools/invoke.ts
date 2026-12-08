/**
 * 统一工具执行器（T4 · 工具规范 §3/§4/§5）
 * 唯一工具调用出口：Ajv draft-07 校验 → 执行 → 输出校验 → retryable 分类失败恢复 → 归类错误码。
 * 禁止绕过本文件直接调 tool.run（RULES.md §4）。
 *
 * trace 语义（工具规范 §4.1：一次调用一条记录）：
 *   - 工具缺失 / 输入契约 / 身份不一致 / 敏感输出 / 输出契约 / 执行失败 → 唯一一条 ok:false；
 *   - 只有输出同时通过敏感扫描与输出契约校验后才写 ok:true；
 *   - trace 只写归类错误码与规则编号，不写敏感原文（写库时再做一次脱敏）。
 *
 * 失败恢复策略（工具规范 §5）：
 *   - retryable=true（只读/系统）：重试 2 次（指数退避）→ 仍失败则归类错误（只记最终结论一条 trace）
 *   - retryable=false（写类/副作用）：不重试，直接归类错误 → 人工介入
 * 幂等写类由工具自身在 run 内保证（session_id + 路径判重），本层不重复实现。
 */
import AjvModule from 'ajv';
import type { ErrorObject } from 'ajv';
import type { ToolDefinition, ToolContext, Shard } from '@opc-agent/shared';
import { getTool } from './registry.js';
import { writeTrace } from '../trace/tracer.js';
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

/** trace 定位三件套 + tier（工具规范 §4.1） */
interface TraceMeta {
  session_id: string;
  tenant_id: string;
  shard: Shard;
  tool: string;
  tier: 'specific' | 'general' | 'system';
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 10;

/** 调用方可直接使用返回正文的只读工具：敏感扫描不阻断结果，trace 层负责脱敏 */
const CONTENT_RETURNING_TOOLS = new Set(['read', 'grep', 'glob', 'pwsh', 'audit_check']);

/** 按名字取工具并执行（HTTP/agent 统一走这里） */
export async function invokeByName<T = unknown>(
  name: string,
  input: unknown,
  opts: InvokeOptions
): Promise<InvokeResult<T>> {
  const started = performance.now();
  const tool = getTool(name);
  if (!tool) {
    // 未注册工具没有分片信息：按调用方给的分片定位，tier 记为 general（通用兜底入口）。
    return reject(
      {
        session_id: opts.sessionId,
        tenant_id: opts.tenantId,
        shard: opts.shard ?? 'tools',
        tool: name,
        tier: 'general',
      },
      input,
      'E_TOOL_MISSING',
      `工具 ${name} 未注册`,
      0,
      started
    );
  }
  return invokeTool(tool as ToolDefinition<unknown, T>, input, opts);
}

/** 执行工具：校验 → 分类重试 → 输出校验 → 唯一 trace */
export async function invokeTool<I, O>(
  tool: ToolDefinition<I, O>,
  input: unknown,
  opts: InvokeOptions
): Promise<InvokeResult<O>> {
  const started = performance.now();
  const meta: TraceMeta = {
    session_id: opts.sessionId,
    tenant_id: opts.tenantId,
    shard: opts.shard ?? tool.shard,
    tool: tool.name,
    tier: tool.tier,
  };

  // 1. 输入契约校验（失败不重试：入参错误重试无意义）
  const validateInput = ajv.compile(tool.inputSchema);
  if (!validateInput(input)) {
    return reject(
      meta, input, 'E_SCHEMA_INVALID',
      `输入不符合契约: ${formatErrors(validateInput.errors)}`, 0, started
    );
  }

  // 敏感入参在任何工具副作用之前拦截；错误只给规则编号/字段，不回显原值。
  // 读取类工具的路径参数不含正文，write/事件/记忆/建会话等正文入口由此统一覆盖。
  // session_create 也在内：tenant_id 若本身就是手机号，必须在建租户前拒绝。
  const shouldBlockSensitiveInput = ['write', 'send_message', 'memory_write', 'session_create'].includes(tool.name);
  const sensitiveInput = shouldBlockSensitiveInput ? scanSensitiveValue(input) : [];
  if (sensitiveInput.length) {
    const codes = [...new Set(sensitiveInput.map((f) => f.rule_id))].join(',');
    const fields = [...new Set(sensitiveInput.map((f) => f.field).filter(Boolean))].slice(0, 20).join(',');
    const message = `入参命中敏感信息规则：${codes}${fields ? `；字段：${fields}` : ''}。原值未写入 trace`;
    // 命中值若就是租户标识（session_create 的 tenant_id 本身是手机号时，opts.tenantId 与它相同），
    // 只脱敏正文不够：trace 的 session_id/tenant_id 也必须落 bootstrap，避免原文进 SQLite/JSONL。
    const tenantSensitive = sensitiveInput.some((f) => f.field === 'tenant_id');
    const blockedMeta: TraceMeta = tenantSensitive
      ? { ...meta, session_id: 'bootstrap', tenant_id: 'bootstrap' }
      : meta;
    recordTrace(
      blockedMeta,
      { blocked: true, rule_ids: codes.split(','), fields },
      null,
      errorText('E_SENSITIVE_INPUT_BLOCKED', message),
      false,
      started
    );
    return fail({
      code: 'E_SENSITIVE_INPUT_BLOCKED',
      message,
      retryable: false,
      attempts: 0,
      retried: false,
    });
  }

  const ctx: ToolContext & { internalAgent?: string; managedByInvoke?: boolean } = {
    sessionId: opts.sessionId,
    tenantId: opts.tenantId,
    tenantDir: opts.tenantDir,
    internalAgent: opts.internalAgent,
    emit: opts.emit ?? (() => {}),
    // 内部标记：由统一执行器发起的调用。工具据此避免自写 trace（trace 全部由本层写），
    // 仅当外部仍直接 tool.run（legacy 兼容路径）时才由工具自写一条。
    managedByInvoke: true,
  };

  // 系统工具的输入里也带 session/tenant：必须与已鉴权调用上下文一致，
  // 防止通过 trace_write/checkpoint_write/send_message 伪造其他会话。
  const identityInput = input as Record<string, unknown> | null;
  if (identityInput && typeof identityInput === 'object'
    && 'session_id' in identityInput && typeof identityInput.session_id === 'string'
    && identityInput.session_id !== opts.sessionId) {
    return reject(meta, input, 'E_SESSION_MISMATCH', '工具入参 session_id 与已鉴权上下文不一致', 0, started);
  }
  if (identityInput && typeof identityInput === 'object'
    && 'tenant_id' in identityInput && typeof identityInput.tenant_id === 'string'
    && identityInput.tenant_id !== opts.tenantId) {
    return reject(meta, input, 'E_TENANT_MISMATCH', '工具入参 tenant_id 与已鉴权上下文不一致', 0, started);
  }

  const maxRetries = opts.maxRetries ?? (tool.retryable ? DEFAULT_MAX_RETRIES : 0);
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  let lastError: ToolError | null = null;
  let attempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts = attempt + 1;
    try {
      const output = await tool.run(input as I, ctx);

      // 工具输出可能包含读到的正文/命令结果：只读工具放行（调用方需要它），
      // 但写类工具若试图回显敏感原文，则按实现缺陷失败关闭——且 trace 不能是 ok:true。
      if (!CONTENT_RETURNING_TOOLS.has(tool.name)) {
        const sensitiveOutput = scanSensitiveValue(output);
        if (sensitiveOutput.length) {
          const codes = [...new Set(sensitiveOutput.map((f) => f.rule_id))].join(',');
          return reject(
            metaOfOutput(meta, output), input, 'E_SENSITIVE_OUTPUT_BLOCKED',
            `工具输出包含敏感信息，已阻止返回：${codes}`, attempts, started
          );
        }
      }

      // 2. 输出契约校验（失败不重试：工具实现 bug，重试无意义）；通过后才允许写 ok:true。
      const validateOutput = ajv.compile(tool.outputSchema);
      if (!validateOutput(output)) {
        return reject(
          metaOfOutput(meta, output), input, 'E_OUTPUT_SCHEMA_INVALID',
          `输出不符合契约: ${formatErrors(validateOutput.errors)}`, attempts, started
        );
      }
      recordTrace(metaOfOutput(meta, output), input, output, null, true, started);
      return { ok: true, output, attempts };
    } catch (err) {
      lastError = categorize(err, tool, attempts);
      if (!tool.retryable || attempt === maxRetries) break;
      await sleep(backoffMs * 2 ** attempt);
    }
  }

  const error = lastError ?? {
    code: 'E_UNKNOWN', message: '工具失败但未捕获错误', retryable: false, attempts, retried: attempts > 1,
  };
  recordTrace(meta, input, null, errorText(error.code, error.message), false, started);
  return fail(error);
}

/** 拒绝：先写唯一一条 ok:false trace，再返回归类错误（不抛原生异常） */
function reject(
  meta: TraceMeta,
  input: unknown,
  code: string,
  message: string,
  attempts: number,
  startedAt: number
): InvokeFail {
  recordTrace(meta, input, null, errorText(code, message), false, startedAt);
  return fail({ code, message, retryable: false, attempts, retried: attempts > 1 });
}

/** trace 写库失败只降级观测，不能把结构化拒绝变成原生异常 */
function recordTrace(
  meta: TraceMeta,
  input: unknown,
  output: unknown,
  error: string | null,
  ok: boolean,
  startedAt: number
): void {
  try {
    writeTrace({
      ...meta,
      input,
      output,
      error,
      latency_ms: Math.round(performance.now() - startedAt),
      ok,
    });
  } catch {
    // 观测降级：工具结果已经确定，trace 落库失败不改变返回语义
  }
}

/** trace.error 统一以归类错误码开头，便于按码检索 */
function errorText(code: string, message: string): string {
  return message.startsWith(code) ? message : `${code}: ${message}`;
}

/**
 * 输出里带 session_id 的工具（session_create）把 trace 挂到该 session 上（工具规范 §4：
 * session 一条线；T1 契约要求新 session 自带 trace）。执行前失败没有输出，仍记在调用上下文。
 */
function metaOfOutput(meta: TraceMeta, output: unknown): TraceMeta {
  const created = (output as { session_id?: unknown } | null)?.session_id;
  return typeof created === 'string' && created ? { ...meta, session_id: created } : meta;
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
