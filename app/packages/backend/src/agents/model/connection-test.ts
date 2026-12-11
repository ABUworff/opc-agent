/**
 * 模型连接测试：只发固定短文本，绝不发送用户方案/样例/记忆。
 *
 * 规则：
 * - 端点安全校验不另写一套：临时环境交给 `loadModelSelection` 复用它已有的主机/协议/私网判断。
 * - 未确认内容外发 → 零远程请求，返回 E_MODEL_EGRESS_NOT_ACKED。
 * - 密钥只进 Authorization 头；错误信息统一脱敏（出现密钥就替换为 [redacted]）。
 * - trace 只记元数据：端点主机、模型名、HTTP 状态、耗时、错误码；不记请求正文与响应正文。
 */
import type { ModelTestResult } from '@opc-agent/shared';
import { loadModelSelection } from './config.js';
import { getKeyStore, readModelConfig } from './config-store.js';
import { createUndiciTransport, type HttpTransport } from './openai-compatible.js';
import { writeTrace } from '../../trace/tracer.js';

/** 唯一允许发出的探测文本；改这里必须同时更新 smoke 的“无业务内容外发”断言。 */
export const PROBE_TEXT = 'ping';
/** 探测硬上限：输出 8 tokens（契约要求 <=16）、超时 15s（契约要求 <=15s）。 */
const PROBE_MAX_TOKENS = 8;
const PROBE_MAX_TIMEOUT_MS = 15_000;

export interface ConnectionTestOptions {
  /** 测试前的临时覆盖：不落盘 */
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  egressAck?: boolean;
  env?: NodeJS.ProcessEnv;
  /** 测试注入用；生产走真实 undici */
  transport?: HttpTransport;
  /** 是否写 model_test trace（默认写） */
  trace?: boolean;
}

export async function testModelConnection(options: ConnectionTestOptions = {}): Promise<ModelTestResult> {
  const env = options.env ?? process.env;
  const stored = readModelConfig();
  const persisted = stored.config;
  const keyStore = getKeyStore(env);
  const apiKey = keyStore.get();

  const baseUrl = options.baseUrl?.trim() || env.OPC_MODEL_BASE_URL?.trim() || persisted?.baseUrl || '';
  const modelName = options.model?.trim() || env.OPC_MODEL_NAME?.trim() || persisted?.model || '';
  if (!baseUrl || !modelName) {
    return finish({
      ok: false, latencyMs: 0, httpStatus: null,
      errorCode: 'E_MODEL_CONFIG_INCOMPLETE',
      errorMessage: '配置不完整：需要 baseUrl 与 model 才能测试连接',
    }, null, options);
  }
  if (!apiKey) {
    return finish({
      ok: false, latencyMs: 0, httpStatus: null,
      errorCode: 'E_MODEL_TEST_KEY_MISSING',
      errorMessage: `尚未保存 API Key（当前密钥存储：${keyStore.kind}），先保存密钥再测试`,
    }, null, options);
  }
  const egressAck = options.egressAck === true
    || env.OPC_MODEL_CONTENT_EGRESS_ACK === '1'
    || persisted?.egressAck === true;
  if (!egressAck) {
    // 明确拒绝：未确认外发时连“测试”也不发请求。
    return finish({
      ok: false, latencyMs: 0, httpStatus: null,
      errorCode: 'E_MODEL_EGRESS_NOT_ACKED',
      errorMessage: '未确认内容外发：勾选并保存“允许内容外发”后才允许向远程端点发送测试请求；本次零远程请求',
    }, null, options);
  }

  // 复用既有选择器做端点安全判断（临时把外发确认置为已确认，只取端点校验结果）。
  const probeEnv: NodeJS.ProcessEnv = {
    ...env,
    OPC_MODEL_BASE_URL: baseUrl,
    OPC_MODEL_NAME: modelName,
    OPC_MODEL_CONTENT_EGRESS_ACK: '1',
    OPC_MODEL_MAX_RETRIES: '0',
    ...(options.timeoutMs ? { OPC_MODEL_TIMEOUT_MS: String(options.timeoutMs) } : {}),
  };
  const selection = loadModelSelection(probeEnv);
  if (selection.kind !== 'openai-compatible' || !selection.config) {
    return finish({
      ok: false, latencyMs: 0, httpStatus: null,
      errorCode: 'E_MODEL_ENDPOINT_UNSAFE',
      errorMessage: selection.degradations.join(' | ') || '端点未通过安全校验',
    }, null, options);
  }
  const config = selection.config;
  // 探测超时既受调用方给的值约束，也硬性不超过 15s（预算阻断期的排障口子必须窄）。
  const timeoutMs = Math.min(
    Math.max(Math.trunc(options.timeoutMs ?? config.timeoutMs), 1_000),
    PROBE_MAX_TIMEOUT_MS,
  );

  const body = JSON.stringify({
    model: config.model,
    messages: [{ role: 'user', content: PROBE_TEXT }],
    max_tokens: PROBE_MAX_TOKENS,
    temperature: 0,
  });

  const started = performance.now();
  const transport = options.transport ?? createUndiciTransport();
  let httpStatus: number | null = null;
  let errorCode: ModelTestResult['errorCode'] = null;
  let errorMessage: string | null = null;
  try {
    const res = await transport({
      url: config.endpoint,
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body,
      timeoutMs,
      // 唯一允许绕过预算阻断的入口：purpose 也必须同时是 connection_test，
      // 其它路径既不传这两个字段，也无法从请求体注入。
      skipBudgetGuard: true,
      guardPurpose: 'connection_test',
    });
    httpStatus = res.status;
    if (res.status === 401 || res.status === 403) {
      errorCode = 'E_MODEL_TEST_UNAUTHORIZED';
      errorMessage = `端点拒绝鉴权（HTTP ${res.status}）；密钥未写入任何记录`;
    } else if (res.status === 429) {
      errorCode = 'E_MODEL_TEST_RATE_LIMITED';
      errorMessage = '端点限流（HTTP 429）；稍后重试';
    } else if (res.status < 200 || res.status >= 300) {
      errorCode = 'E_MODEL_TEST_HTTP_ERROR';
      errorMessage = `端点返回 HTTP ${res.status}`;
    }
  } catch (err) {
    errorCode = classifyTransportError(err);
    if (errorCode === 'E_MODEL_TEST_TIMEOUT') {
      errorMessage = `端点 ${timeoutMs}ms 内未回包，已按超时终止`;
    } else if (errorCode === 'E_BUDGET_EXHAUSTED') {
      // 预算硬阻断：连探测都不发（transport 在发请求前就拒绝），原因原样带出。
      errorMessage = errorText(err).replace(/^E_BUDGET_EXHAUSTED:\s*/, '');
    } else {
      errorMessage = `无法连通端点：${errorText(err)}`;
    }
  } finally {
    // 一次探测不能留下常驻连接池；close 失败不影响结论。
    const closable = transport as HttpTransport & { close?: () => Promise<void> };
    if (typeof closable.close === 'function') {
      try { await closable.close(); } catch { /* ignore */ }
    }
  }

  const latencyMs = Math.max(0, Math.round(performance.now() - started));
  const result: ModelTestResult = {
    ok: errorCode === null,
    latencyMs,
    errorCode,
    errorMessage: errorMessage ? redact(errorMessage, config.apiKey) : null,
    httpStatus,
  };
  return finish(result, { endpoint_host: config.endpointHost, model: config.model }, options);
}

/** 写元数据 trace 并返回结果；trace 失败不影响接口结论。 */
function finish(
  result: ModelTestResult,
  meta: { endpoint_host: string; model: string } | null,
  options: ConnectionTestOptions,
): ModelTestResult {
  if (options.trace === false) return result;
  try {
    writeTrace({
      session_id: 'bootstrap',
      tenant_id: 'system',
      shard: 'runtime',
      tool: 'model_test',
      tier: 'system',
      // 只有元数据：不含探测文本、不含响应正文、不含密钥。
      input: { purpose: 'connection_test', endpoint_host: meta?.endpoint_host ?? null },
      output: {
        model: meta?.model ?? null,
        endpoint_host: meta?.endpoint_host ?? null,
        http_status: result.httpStatus,
        ok: result.ok,
        error_code: result.errorCode,
      },
      latency_ms: result.latencyMs,
      ok: result.ok,
    });
  } catch {
    // trace 落盘失败（如 DB 未初始化）不应把测试结论改成失败。
  }
  return result;
}

function classifyTransportError(err: unknown): ModelTestResult['errorCode'] {
  const code = String((err as { code?: unknown })?.code ?? '');
  const name = String((err as { name?: unknown })?.name ?? '');
  const message = errorText(err);
  // 预算硬阻断发生在 transport 内、发请求之前：必须与“网络错误”区分开。
  if (message.startsWith('E_BUDGET_EXHAUSTED')) return 'E_BUDGET_EXHAUSTED';
  if (code.startsWith('UND_ERR_HEADERS_TIMEOUT') || code.startsWith('UND_ERR_BODY_TIMEOUT')
    || code.startsWith('UND_ERR_CONNECT_TIMEOUT') || name === 'TimeoutError'
    || /ERR_TIMEOUT|timed out|timeout/i.test(message)) {
    return 'E_MODEL_TEST_TIMEOUT';
  }
  return 'E_MODEL_TEST_NETWORK';
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? '未知错误');
}

/** 错误信息脱敏：密钥永远不出现在响应体、日志与 trace 的可能性都归零。 */
function redact(text: string, apiKey: string): string {
  let out = text;
  if (apiKey) out = out.split(apiKey).join('[redacted]');
  out = out.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  return out.slice(0, 1000);
}
