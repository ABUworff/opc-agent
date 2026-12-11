/**
 * 设置页模型配置接口（由 routes.ts 唯一入口委托，风格同 platform-routes.ts）。
 *
 * - GET    /api/model/config  只读状态（真实可用性 + 降级原因 + 预算/最近调用）
 * - PUT    /api/model/config  保存非密钥配置 + 可选密钥（需一次性 token）
 * - POST   /api/model/test    测试连接，只发固定短文本 ping（需一次性 token）
 * - DELETE /api/model/key     清密钥回 fake（需一次性令牌）
 *
 * 这里只做参数校验、令牌校验与编排；模型可用性判断全部交给 agents/model 分片。
 */
import AjvModule from 'ajv';

const Ajv = AjvModule as unknown as new (opts?: object) => import('ajv').default;
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Static } from '@sinclair/typebox';
import { ModelConfigInput, ModelTestInput, type ModelConfigSaveOutput, type ModelKeyClearOutput } from '@opc-agent/shared';
import { loadModelSelection } from '../agents/model/config.js';
import { getKeyStore, modelKeyPath, writeModelConfig } from '../agents/model/config-store.js';
import { resetActiveModelCache } from '../agents/model/index.js';
import { readModelConfigStatus } from '../agents/model/status.js';
import { testModelConnection } from '../agents/model/connection-test.js';
import { verifyLocalToken } from './local-token.js';

const ajv = new Ajv({ allErrors: true, strict: false });
const validateConfigInput = ajv.compile(ModelConfigInput);
const validateTestInput = ajv.compile(ModelTestInput);

export interface ModelRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  body: unknown;
}

export async function handleModelRoute(ctx: ModelRouteContext): Promise<boolean> {
  const { req, res, url } = ctx;
  const method = req.method ?? 'GET';
  const pathname = url.pathname.replace(/\/+$/, '');

  if (pathname === '/api/model/config' && method === 'GET') {
    send(res, 200, readModelConfigStatus());
    return true;
  }
  if (pathname === '/api/model/config' && method === 'PUT') {
    const denied = requireToken(req, res);
    if (denied) return true;
    saveConfig(ctx);
    return true;
  }
  if (pathname === '/api/model/test' && method === 'POST') {
    const denied = requireToken(req, res);
    if (denied) return true;
    if (!validateTestInput(ctx.body ?? {})) {
      send(res, 400, { error: { code: 'E_MODEL_CONFIG_INVALID', message: ajv.errorsText(validateTestInput.errors) } });
      return true;
    }
    const input = (ctx.body ?? {}) as Static<typeof ModelTestInput>;
    const result = await testModelConnection({
      baseUrl: input.baseUrl,
      model: input.model,
      timeoutMs: input.timeoutMs,
      egressAck: input.egressAck,
    });
    // 探测本身完成就返回 200：ok=false 由 body 表达，前端按 errorCode 出文案。
    send(res, 200, result);
    return true;
  }
  if (pathname === '/api/model/key' && method === 'DELETE') {
    const denied = requireToken(req, res);
    if (denied) return true;
    clearKey(res);
    return true;
  }
  return false;
}

/** 写接口统一要求本机一次性令牌；缺失 401、不匹配 403。 */
function requireToken(req: IncomingMessage, res: ServerResponse): boolean {
  const check = verifyLocalToken(req);
  if (check.ok) return false;
  send(res, check.status, { error: { code: check.code, message: check.message } });
  return true;
}

function saveConfig(ctx: ModelRouteContext): void {
  const { res, body } = ctx;
  if (!validateConfigInput(body)) {
    send(res, 400, { error: { code: 'E_MODEL_CONFIG_INVALID', message: ajv.errorsText(validateConfigInput.errors) } });
    return;
  }
  const input = body as Static<typeof ModelConfigInput>;
  const keyStore = getKeyStore();
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';

  // 环境变量密钥存储只读：显式拒绝，不假装保存成功（否则界面会谎报“已配置”）。
  if (apiKey && keyStore.kind === 'env') {
    send(res, 400, {
      error: {
        code: 'E_MODEL_KEYSTORE_READONLY',
        message: '当前密钥存储为环境变量（env，只读），设置页不能保存密钥；'
          + '默认的 dpapi（Windows DPAPI 加密持久化）或 memory 才允许写入，也可直接配置环境变量 OPC_MODEL_API_KEY',
      },
    });
    return;
  }

  // 落盘前先过端点安全校验：不安全端点连配置都不留（避免下次启动直接进降级态才发现原因）。
  try {
    assertEndpointSafe(input.baseUrl, input.model);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = /^E_[A-Z0-9_]+/.exec(message)?.[0] ?? 'E_MODEL_ENDPOINT_UNSAFE';
    send(res, 400, { error: { code, message } });
    return;
  }

  writeModelConfig({
    provider: input.provider,
    baseUrl: input.baseUrl,
    model: input.model,
    timeoutMs: input.timeoutMs,
    maxOutputTokens: input.maxOutputTokens,
    temperature: input.temperature,
    egressAck: input.egressAck,
    budgetLimitCny: input.budgetLimitCny,
    // 单价是可选配置：不传（或传 null）= 不折算人民币，不是 0 元。
    pricePer1kTokensCny: input.pricePer1kTokensCny ?? null,
  });
  let keyStored = false;
  if (apiKey) {
    try {
      keyStore.set(apiKey);
      keyStored = true;
    } catch (err) {
      // 密钥写入失败要回滚非密钥配置吗？不回滚：非密钥配置本身有效，且 keyStored=false 已显式告知。
      send(res, 400, {
        error: { code: 'E_MODEL_CONFIG_INVALID', message: err instanceof Error ? err.message : String(err) },
      });
      return;
    }
  }
  resetActiveModelCache();

  const status = readModelConfigStatus();
  const warnings: string[] = [];
  if (keyStore.degradeReason) {
    // 密钥存储自身降级（dpapi 不可用/写盘失败/解密失败）必须显式告知，不能只说“已保存”。
    warnings.push(`密钥存储降级：${keyStore.degradeReason}`);
  }
  if (keyStore.kind === 'memory' && !keyStore.degradeReason) {
    warnings.push('当前密钥存储为进程内存（OPC_MODEL_KEYSTORE=memory）：后端重启后密钥丢失并自动回退 fake，需要重新填写');
  }
  if (keyStore.kind === 'dpapi') {
    warnings.push(`密钥已用 Windows DPAPI 加密持久化（仅同一 Windows 用户在同一台机器可解密），文件：${modelKeyPath()}`);
  }
  if (keyStore.kind === 'env') {
    warnings.push('密钥来自环境变量 OPC_MODEL_API_KEY（只读）：设置页只保存了非密钥配置');
  }
  if (!input.egressAck) {
    warnings.push('未确认内容外发：配置已保存，但当前仍是 fake、零远程请求；勾选确认后才能启用真实模型');
  }
  if (!status.realModel && !warnings.length) {
    warnings.push(`当前仍未启用真实模型：${status.degradeReason ?? '原因见状态'}`);
  }
  if (input.pricePer1kTokensCny === null || input.pricePer1kTokensCny === undefined) {
    warnings.push('未设置单价（pricePer1kTokensCny）：预算只显示 token 用量，不折算人民币');
  }
  const output: ModelConfigSaveOutput = {
    status,
    // 非密钥配置落盘后进程内立即重算选择；内存密钥在重启后失效这是另一件事（已在 warnings 说明）。
    apply: 'immediate',
    keyStored,
    warnings,
  };
  send(res, 200, output);
}

function clearKey(res: ServerResponse): void {
  const keyStore = getKeyStore();
  try {
    keyStore.clear();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = /^E_[A-Z0-9_]+/.exec(message)?.[0] ?? 'E_MODEL_KEYSTORE_READONLY';
    // 删不掉密文是实现侧故障（500），只读存储是调用方用错（400），两者不能混。
    send(res, code === 'E_MODEL_KEYSTORE_CLEAR_FAILED' ? 500 : 400, { error: { code, message } });
    return;
  }
  resetActiveModelCache();
  // 清密钥后配置本身保留（下次填密钥即可用），但状态必须显式回 fake。
  const status = readModelConfigStatus();
  const output: ModelKeyClearOutput = { cleared: true, status };
  send(res, 200, output);
}

/**
 * 复用既有端点安全校验：临时环境里补齐 baseUrl/model/占位密钥与外发确认，
 * 只取 loadModelSelection 的主机/协议/私网判断结果（占位密钥不会用于任何请求）。
 */
function assertEndpointSafe(baseUrl: string, model: string): void {
  const probe = loadModelSelection({
    ...process.env,
    OPC_MODEL_BASE_URL: baseUrl,
    OPC_MODEL_NAME: model,
    OPC_MODEL_API_KEY: 'endpoint-safety-probe-not-a-real-key',
    OPC_MODEL_KEYSTORE: 'env',
    OPC_MODEL_CONTENT_EGRESS_ACK: '1',
  });
  if (probe.kind !== 'openai-compatible' || !probe.config) {
    throw new Error(`E_MODEL_ENDPOINT_UNSAFE: ${probe.degradations.join(' | ') || '端点未通过安全校验'}`);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}
