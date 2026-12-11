/**
 * 真实模型配置解析（OpenAI 兼容）。
 * 原则：
 * - 密钥只经 KeyStore 读取（环境变量或进程内存），绝不写盘、绝不进日志/trace/审核结论。
 * - 配置不完整或被安全策略拒绝时，不静默伪装成可用：返回明确的降级原因。
 * - 远程审核涉及内容外发，必须显式确认（OPC_MODEL_CONTENT_EGRESS_ACK=1 或设置页显式确认）。
 * - 取值优先级：环境变量 > dataRoot/model-config.json（设置页保存的非密钥配置）。
 *   环境变量优先，运维侧的启动配置不会被设置页悄悄覆盖。
 */
import net from 'node:net';
import { getKeyStore, readModelConfig } from './config-store.js';

export interface RemoteModelConfig {
  /** 已规范化为 .../chat/completions 的完整端点 */
  endpoint: string;
  /** 仅用于请求头，禁止写入任何记录 */
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens: number;
  temperature: number;
  jsonMode: boolean;
  maxRetries: number;
  /** 端点主机名（不含用户信息/查询串），用于结论与排障 */
  endpointHost: string;
}

export interface ModelSelection {
  kind: 'fake' | 'openai-compatible';
  config: RemoteModelConfig | null;
  /** 选中 fake 时也必须说明原因（未配置 / 配置不完整 / 策略拒绝） */
  degradations: string[];
}

const ENV = {
  baseUrl: 'OPC_MODEL_BASE_URL',
  apiKey: 'OPC_MODEL_API_KEY',
  model: 'OPC_MODEL_NAME',
  timeout: 'OPC_MODEL_TIMEOUT_MS',
  maxTokens: 'OPC_MODEL_MAX_OUTPUT_TOKENS',
  temperature: 'OPC_MODEL_TEMPERATURE',
  jsonMode: 'OPC_MODEL_JSON_MODE',
  retries: 'OPC_MODEL_MAX_RETRIES',
  egressAck: 'OPC_MODEL_CONTENT_EGRESS_ACK',
  allowInsecure: 'OPC_MODEL_ALLOW_INSECURE_HTTP',
  allowPrivate: 'OPC_MODEL_ALLOW_PRIVATE_NETWORK',
} as const;

const BLOCKED_HOSTS = new Set([
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

/**
 * 对外唯一入口：解析配置后，把密钥存储自身的降级原因（如 dpapi_unavailable / 解密失败）
 * 追加到 fake 的降级原因里，保证“为什么用不了真模型”在状态与审核结论里都看得见。
 */
export function loadModelSelection(env: NodeJS.ProcessEnv = process.env): ModelSelection {
  const selection = resolveModelSelection(env);
  if (selection.kind !== 'fake') return selection;
  const keyStoreNote = getKeyStore(env).degradeReason;
  if (!keyStoreNote) return selection;
  return { ...selection, degradations: [...selection.degradations, keyStoreNote] };
}

function resolveModelSelection(env: NodeJS.ProcessEnv = process.env): ModelSelection {
  // 持久化配置是全局单例（一台机器一份模型配置）；损坏时 fail-closed，只用环境变量。
  const stored = readModelConfig();
  const persisted = stored.config;
  const keyStore = getKeyStore(env);
  const apiKey = keyStore.get() ?? undefined;
  const baseUrl = env[ENV.baseUrl]?.trim() || persisted?.baseUrl;
  const modelName = env[ENV.model]?.trim() || persisted?.model;
  const anyConfigured = Boolean(baseUrl || apiKey || modelName);
  const corruptNote = stored.error ? `；模型配置文件不可用已忽略：${stored.error}` : '';

  if (!anyConfigured) {
    return {
      kind: 'fake',
      config: null,
      degradations: [`fake-model：未配置真实模型（OPC_MODEL_BASE_URL / OPC_MODEL_API_KEY / OPC_MODEL_NAME），语义与风格判断未执行${corruptNote}`],
    };
  }

  const missing = [
    !baseUrl && ENV.baseUrl,
    !apiKey && (keyStore.kind === 'memory' ? '设置页保存的密钥（OPC_MODEL_KEYSTORE=memory）' : ENV.apiKey),
    !modelName && ENV.model,
  ].filter(Boolean) as string[];
  if (missing.length) {
    return {
      kind: 'fake',
      config: null,
      // 关键：部分配置不能当成“已接真模型”，也不能悄悄用 fake 冒充语义通过。
      degradations: [`真实模型配置不完整，缺 ${missing.join(', ')}；已回退 fake-model，语义/风格判断未执行${corruptNote}`],
    };
  }

  const egressAck = env[ENV.egressAck] === '1' || persisted?.egressAck === true;
  if (!egressAck) {
    return {
      kind: 'fake',
      config: null,
      degradations: [`真实模型已配置但未确认内容外发：设置 ${ENV.egressAck}=1 后才允许把方案/产物/规则/样例发送到远程端点；当前回退 fake-model`],
    };
  }

  let url: URL;
  try {
    url = new URL(baseUrl!);
  } catch {
    return { kind: 'fake', config: null, degradations: ['真实模型端点不是合法 URL；已回退 fake-model'] };
  }
  if (url.username || url.password) {
    return { kind: 'fake', config: null, degradations: ['真实模型端点包含用户名/密码，禁止使用；请改用 OPC_MODEL_API_KEY'] };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { kind: 'fake', config: null, degradations: [`真实模型端点协议不支持：${url.protocol}；仅允许 http/https`] };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTS.has(host)) {
    return { kind: 'fake', config: null, degradations: ['真实模型端点命中云元数据主机黑名单，已拒绝'] };
  }
  const loopback = isLoopback(host);
  if (isLinkLocal(host)) {
    return { kind: 'fake', config: null, degradations: ['真实模型端点指向链路本地地址（169.254.0.0/16、fe80::/10），已拒绝'] };
  }
  if (!loopback && isPrivate(host) && env[ENV.allowPrivate] !== '1') {
    return {
      kind: 'fake', config: null,
      degradations: [`真实模型端点位于私有网段；确需使用时设置 ${ENV.allowPrivate}=1`],
    };
  }
  if (url.protocol === 'http:' && !loopback && env[ENV.allowInsecure] !== '1') {
    return {
      kind: 'fake', config: null,
      degradations: [`真实模型端点使用明文 HTTP 且非回环地址；确需使用时设置 ${ENV.allowInsecure}=1`],
    };
  }

  // 非密钥数值参数同样遵循“环境变量 > 设置页持久化配置 > 默认值”。
  const timeoutMs = clampInt(env[ENV.timeout], persisted?.timeoutMs ?? 60_000, 1_000, 300_000);
  const maxOutputTokens = clampInt(env[ENV.maxTokens], persisted?.maxOutputTokens ?? 1_500, 128, 16_000);
  const temperatureRaw = Number(env[ENV.temperature] ?? persisted?.temperature ?? '0');
  const temperature = Number.isFinite(temperatureRaw) ? Math.min(Math.max(temperatureRaw, 0), 2) : 0;

  return {
    kind: 'openai-compatible',
    config: {
      endpoint: chatCompletionsUrl(url),
      apiKey: apiKey!,
      model: modelName!,
      timeoutMs,
      maxOutputTokens,
      temperature,
      jsonMode: env[ENV.jsonMode] !== '0',
      maxRetries: clampInt(env[ENV.retries], 2, 0, 3),
      endpointHost: url.host,
    },
    degradations: [],
  };
}

function chatCompletionsUrl(url: URL): string {
  const clean = new URL(url.toString());
  clean.search = '';
  clean.hash = '';
  const path = clean.pathname.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(path)) return clean.toString();
  clean.pathname = `${path}/chat/completions`;
  return clean.toString();
}

function clampInt(raw: string | number | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

export function isLoopback(host: string): boolean {
  if (host === 'localhost' || host === '::1') return true;
  if (!net.isIP(host)) return false;
  return host.startsWith('127.');
}

export function isLinkLocal(host: string): boolean {
  if (!net.isIP(host)) return false;
  return host.startsWith('169.254.') || host.toLowerCase().startsWith('fe80:');
}

export function isPrivate(host: string): boolean {
  if (!net.isIP(host)) return false;
  if (host.startsWith('10.')) return true;
  if (host.startsWith('192.168.')) return true;
  if (host.startsWith('172.')) {
    const second = Number(host.split('.')[1]);
    return second >= 16 && second <= 31;
  }
  const lower = host.toLowerCase();
  return lower.startsWith('fc') || lower.startsWith('fd');
}
