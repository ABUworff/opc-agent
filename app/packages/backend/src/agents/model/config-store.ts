/**
 * 模型配置存储层：密钥与非密钥配置分开，各自只有一条读写通道。
 *
 * 密钥（KeyStore）：
 * - `env`    ：只读，读 `OPC_MODEL_API_KEY`。设置页不能写/清；写入会显式报错，不假装成功。
 * - `memory` ：进程内内存，进程重启即丢失（重启后回退 fake，不静默续用）。
 * - `dpapi`  ：Windows DPAPI 加密持久化到 `<dataRoot>/keys/model-key.bin`
 *              （`ProtectedData.Protect(..., DataProtectionScope.CurrentUser)`，固定应用 entropy）。
 *              默认值（owner 拍板 = HANDOFF §2.2 方案 C）。
 * - 通过 `OPC_MODEL_KEYSTORE=env|memory|dpapi` 选择。
 * - 密钥解析优先级：环境变量 `OPC_MODEL_API_KEY`（运维显式覆盖）> DPAPI 文件。
 * - 非 Windows / PowerShell 不可用时不静默：回落进程内存并在状态里给出 `dpapi_unavailable` 原因。
 *
 * 非密钥配置：`<dataRoot>/model-config.json`，白名单字段，绝不含 apiKey。
 * 读损坏时 fail-closed：返回 config=null + 明确原因，绝不拿半截数据当有效配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getDb } from '../../data/db.js';

export type KeyStoreKind = 'env' | 'memory' | 'dpapi';

export const KEYSTORE_ENV = 'OPC_MODEL_KEYSTORE';
export const API_KEY_ENV = 'OPC_MODEL_API_KEY';
export const MODEL_CONFIG_FILE = 'model-config.json';
export const MODEL_KEY_DIR = 'keys';
export const MODEL_KEY_FILE = 'model-key.bin';
/** DPAPI 附加熵：固定应用常量，换掉它就解不开旧密文（换用户/换机器同理）。 */
export const DPAPI_ENTROPY = 'opc-agent/model-key/v1';

export interface KeyStore {
  /** 实际生效的存储种类（dpapi 不可用时会动态变成 memory）。 */
  readonly kind: KeyStoreKind;
  /** 当前密钥；未配置为 null。实现不得把明文写进日志。 */
  get(): string | null;
  /** 保存密钥；只读实现必须抛错，不能静默丢弃。 */
  set(key: string): void;
  /** 清除密钥；只读实现必须抛错。 */
  clear(): void;
  /** 不可用/回落/解密失败的原因（`dpapi_*` 前缀）；正常为 null。 */
  readonly degradeReason: string | null;
}

/** 环境变量密钥存储：只读，进程外配置由运维/启动脚本决定。 */
export class EnvKeyStore implements KeyStore {
  readonly kind = 'env' as const;
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  get(): string | null {
    const value = this.env[API_KEY_ENV]?.trim();
    return value ? value : null;
  }

  readonly degradeReason: string | null = null;

  set(): void {
    throw new Error(
      `E_MODEL_KEYSTORE_READONLY: 当前密钥存储为环境变量（只读），设置页不能保存密钥；`
      + `请设置 ${KEYSTORE_ENV}=dpapi（默认）或 memory 后重试，或直接配置 ${API_KEY_ENV}`,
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
  readonly degradeReason: string | null;

  /** reason 只在“本该用 dpapi 却回落内存”时给，让状态能说清为什么重启会丢。 */
  constructor(reason: string | null = null) {
    this.degradeReason = reason;
  }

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

/* ---------- DPAPI 持久化（HANDOFF §2.2 方案 C） ---------- */

export function modelKeyPath(dataRoot?: string): string {
  return path.join(dataRoot ?? getDb().dataRoot, MODEL_KEY_DIR, MODEL_KEY_FILE);
}

/**
 * Windows DPAPI 加密持久化。
 *
 * 铁律（owner 要求）：
 * - 明文只走 stdin，密文只走 stdout；**密钥绝不出现在命令行参数**（会进进程列表）、不落临时明文文件。
 * - 存 `<dataRoot>/keys/model-key.bin`，内容是 DPAPI 密文的 base64 文本（单行 + 换行）：
 *   选文本是为了原子写（临时文件 → rename）与“肉眼可确认不是明文”，且避免二进制换行/编码坑。
 * - 解密失败（换用户/换机器/密文损坏）必须显式降级 fake，不崩、不猜。
 * - PowerShell 不可用（非 Windows/缺失）时回落进程内存，并把 `dpapi_unavailable` 写进状态。
 */
export class DpapiKeyStore implements KeyStore {
  private cache: string | null = null;
  private loaded = false;
  private unavailable = false;
  private reason: string | null = null;
  private readonly fallback = new MemoryKeyStore();

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly root?: string,
  ) {}

  get kind(): KeyStoreKind {
    // dpapi 不可用时如实报 memory：状态里 kind 与 degradeReason 必须自洽。
    return this.unavailable ? 'memory' : 'dpapi';
  }

  get degradeReason(): string | null {
    return this.reason;
  }

  get(): string | null {
    // 环境变量优先（与 loadModelSelection 的“环境变量 > 持久化配置”一致）。
    const envKey = this.env[API_KEY_ENV]?.trim();
    if (envKey) return envKey;
    if (this.unavailable) return this.fallback.get();
    if (!this.loaded) this.load();
    return this.cache;
  }

  set(key: string): void {
    const value = String(key ?? '').trim();
    if (!value) throw new Error('E_MODEL_CONFIG_INVALID: 密钥不能为空字符串；清除密钥请调用 DELETE /api/model/key');
    if (this.unavailable) {
      this.fallback.set(value);
      return;
    }
    const file = modelKeyPath(this.root);
    try {
      const cipher = dpapiEncrypt(value);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${cipher}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch { /* Windows 上 chmod 语义有限，尽力而为 */ }
      fs.renameSync(tmp, file);
      this.cache = value;
      this.loaded = true;
      this.reason = null;
    } catch (err) {
      // 落盘失败不丢用户的 Key：进程内暂存，但把“重启会丢”写清楚，绝不假装已持久化。
      this.cache = value;
      this.loaded = true;
      const code = errorCodeOf(err);
      if (code === 'E_MODEL_DPAPI_UNAVAILABLE') {
        this.unavailable = true;
        this.reason = `dpapi_unavailable: ${scrub(err)}；已回落进程内存（重启丢失）`;
        this.fallback.set(value);
        this.cache = null;
      } else {
        this.reason = `dpapi_persist_failed: ${scrub(err)}；密钥只在本次进程内存中（重启丢失）`;
      }
    }
  }

  clear(): void {
    if (this.unavailable) {
      this.fallback.clear();
      this.cache = null;
      this.loaded = true;
      this.reason = null;
      return;
    }
    const file = modelKeyPath(this.root);
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // 删不掉就不能说“已清除”：否则界面显示 fake 但重启后旧密文又生效。
        throw new Error(`E_MODEL_KEYSTORE_CLEAR_FAILED: 无法删除 DPAPI 密钥文件 ${file}：${scrub(err)}`);
      }
    }
    this.cache = null;
    this.loaded = true;
    this.reason = null;
  }

  /** 首次读取：解密成功则用密文还原密钥；任何失败都只记录原因并返回 null（启动不崩）。 */
  private load(): void {
    this.loaded = true;
    const file = modelKeyPath(this.root);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.reason = `dpapi_read_failed: ${scrub(err)}`;
      return;
    }
    const cipher = raw.trim();
    if (!cipher) {
      this.reason = 'dpapi_corrupt: DPAPI 密钥文件为空，已按未配置处理';
      return;
    }
    try {
      const plain = dpapiDecrypt(cipher);
      if (!plain.trim()) {
        this.reason = 'dpapi_corrupt: DPAPI 解密结果为空，已按未配置处理';
        return;
      }
      this.cache = plain;
      this.reason = null;
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === 'E_MODEL_DPAPI_UNAVAILABLE') {
        this.unavailable = true;
        this.reason = `dpapi_unavailable: ${scrub(err)}；已回落进程内存（无密钥，需重新填写）`;
        return;
      }
      // 换 Windows 用户 / 换机器 / 密文损坏都走这里：显式降级，不猜、不崩。
      this.reason = `dpapi_decrypt_failed: ${scrub(err)}；密文只能由同一 Windows 用户在同一台机器解开，`
        + '若换了用户或迁移了数据目录，需要重新填写密钥';
    }
  }
}

let memoryStore: MemoryKeyStore | null = null;
let dpapiStore: DpapiKeyStore | null = null;

/** 请求的存储种类（未设置时默认 dpapi；非 Windows 会在 getKeyStore 里回落 memory）。 */
export function keyStoreKindOf(env: NodeJS.ProcessEnv = process.env): KeyStoreKind {
  const raw = (env[KEYSTORE_ENV] ?? '').trim().toLowerCase();
  if (raw === 'env' || raw === 'memory' || raw === 'dpapi') return raw;
  return 'dpapi';
}

/** 按环境变量返回密钥存储；memory/dpapi 为进程单例（一个进程一份密钥状态）。 */
export function getKeyStore(env: NodeJS.ProcessEnv = process.env): KeyStore {
  const kind = keyStoreKindOf(env);
  if (kind === 'env') return new EnvKeyStore(env);
  if (kind === 'memory') {
    memoryStore ??= new MemoryKeyStore();
    return memoryStore;
  }
  if (process.platform !== 'win32') {
    // 非 Windows：DPAPI 不可用，显式回落内存并说明原因（不静默）。
    memoryStore ??= new MemoryKeyStore(
      `dpapi_unavailable: 当前平台 ${process.platform} 不支持 Windows DPAPI；已回落进程内存（重启丢失）`,
    );
    return memoryStore;
  }
  dpapiStore ??= new DpapiKeyStore(env);
  return dpapiStore;
}

/** 进程重启语义：密钥缓存与内存副本随进程消失，服务端据此回到 fake。 */
export function resetKeyStoreState(): void {
  memoryStore = null;
  dpapiStore = null;
}

/* ---------- PowerShell 调 DPAPI：明文 stdin / 密文 stdout ---------- */

const PS_TIMEOUT_MS = 20_000;
const PS_MAX_OUTPUT = 64 * 1024;
/** 失败时 PowerShell 用这个 ASCII 标记报到 stdout，避免中文错误在 OEM 代码页下变乱码。 */
const PS_FAIL_MARKER = 'E_DPAPI_PS';

/** 失败分支：只输出 ASCII（异常类型 + HResult），不输出本地化消息（编码不可控会乱码）。 */
const PS_CATCH = [
  '} catch {',
  '  $t=$_.Exception.GetType().Name',
  "  $hr=('0x{0:X8}' -f $_.Exception.HResult)",
  `  [Console]::Out.Write('${PS_FAIL_MARKER}:' + $t + ':' + $hr)`,
  '  exit 1',
  '}',
].join('\n');

/** 加密脚本：从 stdin 读明文的 base64（全 ASCII，避免控制台编码差异），向 stdout 写 DPAPI 密文的 base64。 */
const PS_ENCRYPT = [
  "$ErrorActionPreference='Stop'",
  'try {',
  '  Add-Type -AssemblyName System.Security',
  `  $entropy=[System.Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
  '  $b64=([Console]::In.ReadToEnd()).Trim()',
  '  $bytes=[Convert]::FromBase64String($b64)',
  '  $prot=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$entropy,'
    + '[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '  [Console]::Out.Write([Convert]::ToBase64String($prot))',
  PS_CATCH,
].join('\n');

/** 解密脚本：从 stdin 读密文 base64，向 stdout 写明文。 */
const PS_DECRYPT = [
  "$ErrorActionPreference='Stop'",
  'try {',
  '  Add-Type -AssemblyName System.Security',
  `  $entropy=[System.Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
  '  $b64=([Console]::In.ReadToEnd()).Trim()',
  '  $cipher=[Convert]::FromBase64String($b64)',
  '  $plain=[System.Security.Cryptography.ProtectedData]::Unprotect($cipher,$entropy,'
    + '[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '  [Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain))',
  PS_CATCH,
].join('\n');

export function dpapiEncrypt(plaintext: string): string {
  // 明文以 base64 走 stdin：全 ASCII，不受控制台代码页影响；明文本身仍只经 stdin 管道传递。
  return runPowerShell(PS_ENCRYPT, Buffer.from(plaintext, 'utf8').toString('base64'), plaintext).trim();
}

export function dpapiDecrypt(cipherBase64: string): string {
  return runPowerShell(PS_DECRYPT, cipherBase64);
}

/**
 * 唯一的外部调用通道：`powershell.exe -NoProfile -NonInteractive -EncodedCommand <base64 脚本>`。
 * 用 -EncodedCommand 避免引号/换行转义问题；脚本是常量，密钥与密文都只经 stdin/stdout。
 *
 * 必须是同步调用：KeyStore 接口是同步的（`loadModelSelection` 等热路径都同步），
 * 且解密只在进程首次读取时发生一次，之后走内存缓存，不会给每次模型调用加延迟。
 */
function runPowerShell(script: string, stdin: string, secret?: string): string {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    input: stdin,
    encoding: 'utf8',
    timeout: PS_TIMEOUT_MS,
    maxBuffer: PS_MAX_OUTPUT,
    windowsHide: true,
  });
  const spawnError = result.error as NodeJS.ErrnoException | undefined;
  if (spawnError) {
    const code = spawnError.code === 'ENOENT'
      ? 'E_MODEL_DPAPI_UNAVAILABLE'
      : spawnError.code === 'ETIMEDOUT' ? 'E_MODEL_DPAPI_TIMEOUT' : 'E_MODEL_DPAPI_FAILED';
    throw wrapCode(code, spawnError, secret);
  }
  if (result.status !== 0) {
    const stdout = String(result.stdout ?? '');
    const marker = new RegExp(`${PS_FAIL_MARKER}:([A-Za-z0-9_.]+):(0x[0-9A-Fa-f]{8})`).exec(stdout);
    if (marker) {
      throw new Error(`E_MODEL_DPAPI_FAILED: DPAPI 调用失败（${marker[1]}，HResult ${marker[2]}）`);
    }
    throw new Error(`E_MODEL_DPAPI_FAILED: PowerShell 退出码 ${result.status}：${cleanStderr(String(result.stderr ?? ''), secret)}`);
  }
  return String(result.stdout ?? '');
}

function wrapCode(code: string, err: unknown, secret?: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`${code}: ${secret ? message.split(secret).join('[redacted]') : message}`);
}

/** PowerShell 的错误输出常被 CLIXML 包裹且可能是 OEM 编码：去掉标签与非 ASCII，绝不留乱码或明文。 */
function cleanStderr(stderr: string, secret?: string): string {
  let text = stderr
    .replace(/<[^>]+>/g, ' ')
    .replace(/[^\x20-\x7E]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (secret) text = text.split(secret).join('[redacted]');
  return text.slice(0, 300) || '（无可用错误输出）';
}

function errorCodeOf(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return /^E_[A-Z0-9_]+/.exec(message)?.[0] ?? 'E_MODEL_DPAPI_FAILED';
}

function scrub(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/^E_[A-Z0-9_]+:\s*/, '').slice(0, 300);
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
  /** 单价（人民币元 / 1k tokens）；null = 不折算金额（不是 0 元） */
  pricePer1kTokensCny: number | null;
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
  'temperature', 'egressAck', 'budgetLimitCny', 'pricePer1kTokensCny', 'updatedAt',
] as const;
/** 单价上限（元 / 1k tokens）：挡住“填了个 1e9 结果界面炸掉”的误输入。 */
export const PRICE_PER_1K_TOKENS_MAX_CNY = 1000;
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
  const pricePer1kTokensCny = obj.pricePer1kTokensCny === null || obj.pricePer1kTokensCny === undefined
    ? null
    : asNum(obj.pricePer1kTokensCny, 0, PRICE_PER_1K_TOKENS_MAX_CNY);
  if (obj.pricePer1kTokensCny !== null && obj.pricePer1kTokensCny !== undefined && pricePer1kTokensCny === null) {
    return { error: `pricePer1kTokensCny 取值非法（应是 0 - ${PRICE_PER_1K_TOKENS_MAX_CNY} 之间的数字）` };
  }
  return {
    config: {
      provider, baseUrl, model, timeoutMs, maxOutputTokens, temperature,
      egressAck: obj.egressAck,
      budgetLimitCny,
      pricePer1kTokensCny,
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
  pricePer1kTokensCny: number | null;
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
    pricePer1kTokensCny: input.pricePer1kTokensCny ?? null,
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
