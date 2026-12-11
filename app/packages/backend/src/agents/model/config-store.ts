/**
 * 模型配置存储层：密钥与非密钥配置分开，各自只有一条读写通道。
 *
 * 密钥（KeyStore）：
 * - `env`    ：只读，读 `OPC_MODEL_API_KEY`。设置页不能写/清；写入会显式报错，不假装成功。
 * - `memory` ：进程内内存，进程重启即丢失（重启后回退 fake，不静默续用）。
 * - 通过 `OPC_MODEL_KEYSTORE=env|memory` 选择，默认 `env`。
 * - DPAPI / Windows 凭据管理器持久化（HANDOFF §2.2 方案 C）等 owner 拍板后再加：
 *   TODO(keystore-dpapi)：新增 DpapiKeyStore 实现同一个 KeyStore 接口即可，
 *   不得在此先写“半成品加密”（自造加密比明文更危险，会让用户误以为已受保护）。
 *
 * 非密钥配置：`<dataRoot>/model-config.json`，白名单字段，绝不含 apiKey。
 * 读损坏时 fail-closed：返回 config=null + 明确原因，绝不拿半截数据当有效配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../../data/db.js';

export type KeyStoreKind = 'env' | 'memory';

export const KEYSTORE_ENV = 'OPC_MODEL_KEYSTORE';
export const API_KEY_ENV = 'OPC_MODEL_API_KEY';
export const MODEL_CONFIG_FILE = 'model-config.json';

export interface KeyStore {
  readonly kind: KeyStoreKind;
  /** 当前密钥；未配置为 null。实现不得写盘、不得写日志。 */
  get(): string | null;
  /** 保存密钥；只读实现必须抛错，不能静默丢弃。 */
  set(key: string): void;
  /** 清除密钥；只读实现必须抛错。 */
  clear(): void;
}

/** 环境变量密钥存储：只读，进程外配置由运维/启动脚本决定。 */
export class EnvKeyStore implements KeyStore {
  readonly kind = 'env' as const;
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  get(): string | null {
    const value = this.env[API_KEY_ENV]?.trim();
    return value ? value : null;
  }

  set(): void {
    throw new Error(
      `E_MODEL_KEYSTORE_READONLY: 当前密钥存储为环境变量（只读），设置页不能保存密钥；`
      + `请设置 ${KEYSTORE_ENV}=memory 后重试，或直接配置 ${API_KEY_ENV}`,
    );
  }

  clear(): void {
    throw new Error(
      `E_MODEL_KEYSTORE_READONLY: 当前密钥存储为环境变量（只读），无法在此清除；`
      + `请删除环境变量 ${API_KEY_ENV} 并重启后端`,
    );
  }
}

/** 进程内存密钥存储：不落盘，重启丢失；写入接口必须配合本机一次性 token。 */
export class MemoryKeyStore implements KeyStore {
  readonly kind = 'memory' as const;
  private key: string | null = null;

  get(): string | null {
    return this.key;
  }

  set(key: string): void {
    const value = String(key ?? '').trim();
    // 空密钥不能当成“已保存”：否则界面会显示已配置但实际不可用。
    if (!value) throw new Error('E_MODEL_CONFIG_INVALID: 密钥不能为空字符串；清除密钥请调用 DELETE /api/model/key');
    this.key = value;
  }

  clear(): void {
    this.key = null;
  }
}

let memoryStore: MemoryKeyStore | null = null;

export function keyStoreKindOf(env: NodeJS.ProcessEnv = process.env): KeyStoreKind {
  const raw = (env[KEYSTORE_ENV] ?? '').trim().toLowerCase();
  return raw === 'memory' ? 'memory' : 'env';
}

/** 按环境变量返回密钥存储；memory 为进程单例（模拟“只有一个进程内存”）。 */
export function getKeyStore(env: NodeJS.ProcessEnv = process.env): KeyStore {
  if (keyStoreKindOf(env) === 'memory') {
    memoryStore ??= new MemoryKeyStore();
    return memoryStore;
  }
  return new EnvKeyStore(env);
}

/** 进程重启语义：内存密钥随进程消失，服务端据此回到 fake。 */
export function resetKeyStoreState(): void {
  memoryStore = null;
}

/* ---------- 非密钥配置（dataRoot/model-config.json） ---------- */

export interface StoredModelConfig {
  provider: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens: number;
  temperature: number;
  egressAck: boolean;
  budgetLimitCny: number | null;
  updatedAt: string;
}

export interface ModelConfigSnapshot {
  file: string;
  /** 文件不存在或内容不可信时为 null */
  config: StoredModelConfig | null;
  exists: boolean;
  /** 损坏/不可读原因（fail-closed 的依据），正常为 null */
  error: string | null;
}

/** 白名单：只有这些字段会落盘，apiKey 永远不在此列。 */
const CONFIG_FIELDS = [
  'provider', 'baseUrl', 'model', 'timeoutMs', 'maxOutputTokens',
  'temperature', 'egressAck', 'budgetLimitCny', 'updatedAt',
] as const;
const MAX_FILE_BYTES = 64 * 1024;

export function modelConfigPath(dataRoot?: string): string {
  return path.join(dataRoot ?? getDb().dataRoot, MODEL_CONFIG_FILE);
}

let cache: { file: string; size: number; mtimeMs: number; snapshot: ModelConfigSnapshot } | null = null;

export function readModelConfig(dataRoot?: string): ModelConfigSnapshot {
  const file = modelConfigPath(dataRoot);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { file, config: null, exists: false, error: null };
  }
  if (cache && cache.file === file && cache.size === stat.size && cache.mtimeMs === stat.mtimeMs) {
    return cache.snapshot;
  }
  const snapshot = parseConfigFile(file, stat.size);
  cache = { file, size: stat.size, mtimeMs: stat.mtimeMs, snapshot };
  return snapshot;
}

function parseConfigFile(file: string, size: number): ModelConfigSnapshot {
  const corrupt = (reason: string): ModelConfigSnapshot => ({
    file, config: null, exists: true, error: `E_MODEL_CONFIG_CORRUPT: ${file} ${reason}`,
  });
  if (size > MAX_FILE_BYTES) return corrupt(`超过 ${MAX_FILE_BYTES} 字节，已拒绝读取`);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return corrupt(`不是合法 JSON（${err instanceof Error ? err.message : String(err)}）`);
  }
  const parsed = normalizeStoredConfig(raw);
  if ('error' in parsed) return corrupt(parsed.error);
  return { file, config: parsed.config, exists: true, error: null };
}

function normalizeStoredConfig(raw: unknown): { config: StoredModelConfig } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '顶层不是对象' };
  const obj = raw as Record<string, unknown>;
  // 密钥永不落盘：文件里出现 apiKey 一律视为被污染，按损坏处理并提示（不回显内容）。
  if ('apiKey' in obj || 'api_key' in obj) {
    return { error: '文件含密钥字段（apiKey），已拒绝读取；密钥不得落盘' };
  }
  const provider = asText(obj.provider);
  const baseUrl = asText(obj.baseUrl);
  const model = asText(obj.model);
  if (!provider || !baseUrl || !model) return { error: '缺 provider/baseUrl/model' };
  const timeoutMs = asInt(obj.timeoutMs, 1000, 300000);
  const maxOutputTokens = asInt(obj.maxOutputTokens, 128, 16000);
  const temperature = asNum(obj.temperature, 0, 2);
  if (timeoutMs === null || maxOutputTokens === null || temperature === null) {
    return { error: 'timeoutMs/maxOutputTokens/temperature 取值非法' };
  }
  if (typeof obj.egressAck !== 'boolean') return { error: 'egressAck 必须是布尔值' };
  const budgetLimitCny = obj.budgetLimitCny === null || obj.budgetLimitCny === undefined
    ? null
    : asNum(obj.budgetLimitCny, 0, 100_000_000);
  if (obj.budgetLimitCny !== null && obj.budgetLimitCny !== undefined && budgetLimitCny === null) {
    return { error: 'budgetLimitCny 取值非法' };
  }
  return {
    config: {
      provider, baseUrl, model, timeoutMs, maxOutputTokens, temperature,
      egressAck: obj.egressAck,
      budgetLimitCny,
      updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : new Date(0).toISOString(),
    },
  };
}

export interface ModelConfigWrite {
  provider: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens: number;
  temperature: number;
  egressAck: boolean;
  budgetLimitCny: number | null;
}

/** 写非密钥配置：原子替换（先写临时文件再 rename），文件权限收到当前用户。 */
export function writeModelConfig(input: ModelConfigWrite, dataRoot?: string): StoredModelConfig {
  const file = modelConfigPath(dataRoot);
  const record: StoredModelConfig = {
    provider: input.provider.trim(),
    baseUrl: input.baseUrl.trim(),
    model: input.model.trim(),
    timeoutMs: Math.trunc(input.timeoutMs),
    maxOutputTokens: Math.trunc(input.maxOutputTokens),
    temperature: input.temperature,
    egressAck: input.egressAck === true,
    budgetLimitCny: input.budgetLimitCny ?? null,
    updatedAt: new Date().toISOString(),
  };
  // 只落白名单字段：即使调用方多塞了字段（例如 apiKey）也不会进文件。
  const payload: Record<string, unknown> = {};
  for (const key of CONFIG_FIELDS) payload[key] = record[key];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* Windows 上 chmod 语义有限，尽力而为 */ }
  fs.renameSync(tmp, file);
  cache = null;
  return record;
}

export function clearModelConfig(dataRoot?: string): boolean {
  const file = modelConfigPath(dataRoot);
  cache = null;
  try {
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function asInt(value: unknown, min: number, max: number): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) return null;
  return n;
}
function asNum(value: unknown, min: number, max: number): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}
