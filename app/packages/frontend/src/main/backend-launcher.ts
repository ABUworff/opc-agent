/**
 * 后端进程拉起 + 健康探活（纯 Node，不依赖 Electron）。
 *
 * 目标：安装版不再依赖“人工/脚本对齐 OPC_DATA_DIR”，也不会出现“窗口打开但没数据”。
 * 前端主进程在 app ready 后调用 startBackend()，由它决定这次到底是
 *   - 复用已经在跑的健康后端（spawned:false，绝不重复起第二个进程）；
 *   - 只探活不启动（OPC_SKIP_BACKEND_SPAWN=1 或显式 OPC_BACKEND_URL，dev/start 就是这种形态）；
 *   - 从安装包 resources/ 拉起打包好的后端 exe，并注入 OPC_DATA_DIR / OPC_PORT / OPC_HOST。
 *
 * 边界：
 *   - 不读 Electron API；打包与否用 process.resourcesPath + process.defaultApp 判断，
 *     调用方也可以显式传 backendExe 覆盖（main 用 app.isPackaged 作为权威信号）。
 *   - 开发态后端不在线时返回 spawned:false + reason，绝不擅自起一个 dev 后端，
 *     避免和 npm run dev / npm run start 各自起的后端抢同一端口。
 *   - 所有失败路径都带回可展示的 reason（含后端日志尾部），便于主进程显示错误页而不是白窗。
 */
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** 健康探活路径（后端 routes.ts 的 /api/health）。 */
export const HEALTH_PATH = '/api/health';
/** 只认本服务，避免把占用同一端口的其他本地服务当成“后端已就绪”。 */
export const SERVICE_NAME = 'opc-agent-backend';
/** 与 dev/start/后端默认值一致。 */
export const DEFAULT_PORT = 4317;
/** 默认探活超时：只是探活，不是等启动，必须快。 */
export const DEFAULT_HEALTH_TIMEOUT_MS = 800;
/** 拉起来之后最多等多久 health（pkg 启动 + better-sqlite3 释放原生模块需要时间）。 */
export const DEFAULT_WAIT_MS = 20_000;

const HEALTH_POLL_MS = 250;
const LOG_TAIL_LIMIT = 6_000;
const EXIT_TIMEOUT_MS = 10_000;
/** taskkill 自身也可能卡住（句柄被占用/权限问题）；它不能无限阻塞退货流程。 */
const TASKKILL_TIMEOUT_MS = 15_000;

export interface StartBackendOptions {
  /** 后端根地址，例如 http://127.0.0.1:4317（不含路径）。 */
  baseUrl: string;
  /** 前端解析出的数据根，注入 OPC_DATA_DIR；与 renderer 使用同一份。 */
  dataRoot: string;
  /** 显式指定后端可执行文件；不传时在打包态用 resourcesPath/opc-agent-backend.exe。 */
  backendExe?: string;
  /** 后端监听端口；不传时从 baseUrl 推断，再退回 4317。 */
  port?: number;
  /** 追加/覆盖注入子进程的环境变量。 */
  env?: Record<string, string>;
  /** spawn 后等待 health 的总时长，默认 20s。 */
  waitMs?: number;
  /** 允许注入 spawn（测试用）；默认 node:child_process.spawn。 */
  spawn?: typeof import('node:child_process').spawn;
}

export interface StartBackendResult {
  /** 本次是否真的新起了一个后端进程。 */
  spawned: boolean;
  /** spawned 为 true 时的进程 PID。 */
  pid?: number;
  baseUrl: string;
  /** 幂等停止：仅对本次 spawn 的进程有效，复用/未 spawn 时是空操作。 */
  stop: () => Promise<void>;
  /** 未 spawn（复用/跳过/失败）的原因；失败时可直接展示给用户。 */
  reason?: string;
}

function isEnabled(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function nonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** fetch 的网络错误信息很空（"fetch failed"），把底层 code/原因带出来，错误页才有用。 */
function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return '探活超时';
  const cause = (err as { cause?: unknown }).cause;
  const causeCode = cause && typeof cause === 'object'
    ? (cause as { code?: unknown }).code
    : undefined;
  if (typeof causeCode === 'string' && causeCode) return `${err.message}（${causeCode}）`;
  if (cause instanceof Error && cause.message) return `${err.message}（${cause.message}）`;
  return err.message;
}

function trimTrailingSlash(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function portOf(baseUrl: string): number {
  try {
    const url = new URL(baseUrl);
    if (url.port) {
      const parsed = Number(url.port);
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
    }
  } catch {
    // 非法 URL：用默认端口，最终由 health/spawn 失败路径报出来。
  }
  return DEFAULT_PORT;
}

function hostOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).hostname || null;
  } catch {
    return null;
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Electron 打包态判定（不引入 electron 依赖）：开发启动时 defaultApp 为 true。 */
function isPackagedRuntime(): boolean {
  if (!process.versions.electron) return false;
  if (process.defaultApp) return false;
  return typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0;
}

function backendExeName(): string {
  return process.platform === 'win32' ? 'opc-agent-backend.exe' : 'opc-agent-backend';
}

/**
 * 后端 exe 位置：显式参数 > 打包态 resourcesPath/opc-agent-backend.exe > 默认空（开发态）。
 * 返回 null 表示“本次不该由前端 spawn”。
 */
function resolveBackendExe(explicit: string | undefined): string | null {
  if (nonEmpty(explicit)) return path.resolve(explicit.trim());
  if (!isPackagedRuntime()) return null;
  return path.join(process.resourcesPath, backendExeName());
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<'done' | 'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), ms);
    void promise.then(() => {
      clearTimeout(timer);
      resolve('done');
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 异步 taskkill /PID <pid> /T /F（全部子进程）。
 * 不返回任何可抛异常：调用方据此决定是否用 child.kill() 兜底。
 */
function runTaskkillTree(pid: number): Promise<{ ok: boolean; detail?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let killer: ChildProcess;
    const finish = (result: { ok: boolean; detail?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      // taskkill 自己挂住：杀掉它，交由调用方用 child.kill() 兜底。
      try { killer.kill(); } catch { /* 已退出 */ }
      finish({ ok: false, detail: `taskkill 超过 ${TASKKILL_TIMEOUT_MS}ms 未返回` });
    }, TASKKILL_TIMEOUT_MS);
    try {
      killer = nodeSpawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err) {
      finish({ ok: false, detail: `taskkill 无法启动：${messageOf(err)}` });
      return;
    }
    killer.once('error', (err) => finish({ ok: false, detail: messageOf(err) }));
    killer.once('exit', (code) => finish({
      ok: code === 0,
      detail: code === 0 ? undefined : `taskkill exit=${code ?? 'null'}`,
    }));
  });
}

/**
 * 探活结果：比 bool 多带「是谁在应答」和「用哪个数据根」。
 * ok 严格 = HTTP 200 + body.ok===true + body.service===SERVICE_NAME；
 * service 缺失/不同一律不算我们的后端（同一端口上的别的 200 服务绝不能当后端用）。
 */
export interface BackendInfo {
  ok: boolean;
  /** 健康体里的 service 标识（可能缺失：那就是别的服务）。 */
  service?: string;
  /** 健康体里上报的数据根；后端尚未接线时为 undefined（未知，不做比对）。 */
  data_root?: string;
  version?: string;
  /** 收到过 HTTP 响应时的状态码；连接被拒/超时则为 undefined（说明端口上没有应答者）。 */
  status?: number;
  /** ok=false 时的人可读原因，可直接显示在错误页上。 */
  reason?: string;
}

/**
 * 读一次 /api/health 的完整信息（不抛异常）。
 * 与 checkBackendHealth 的区别：这里把「不是我们的后端」「ok:false」「连不上」区分开，
 * 调用方（startBackend/主进程错误页）才能给出准确原因而不是笼统的"启动失败"。
 */
export async function readBackendInfo(baseUrl: string, timeoutMs?: number): Promise<BackendInfo> {
  let url: URL;
  try {
    url = new URL(HEALTH_PATH, baseUrl);
  } catch {
    return { ok: false, reason: `后端地址非法：${baseUrl}` };
  }
  const budget = Number.isFinite(timeoutMs) && (timeoutMs as number) > 0
    ? (timeoutMs as number)
    : DEFAULT_HEALTH_TIMEOUT_MS;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json' },
      // 超时覆盖到 body 读取：桩只收不回时也必须尽快返回。
      signal: AbortSignal.timeout(Math.max(1, Math.ceil(budget))),
    });
  } catch (err) {
    return { ok: false, reason: `探针连不上该端口：${describeFetchError(err)}` };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const service = nonEmpty(typeof record.service === 'string' ? record.service : undefined)
    ? (record.service as string)
    : undefined;
  const dataRoot = nonEmpty(typeof record.data_root === 'string' ? record.data_root : undefined)
    ? (record.data_root as string)
    : undefined;
  const version = typeof record.version === 'string' ? record.version : undefined;

  if (response.status !== 200) {
    return {
      ok: false, status: response.status, service, data_root: dataRoot, version,
      reason: `${HEALTH_PATH} 返回 HTTP ${response.status}`,
    };
  }
  if (record.ok !== true) {
    return {
      ok: false, status: response.status, service, data_root: dataRoot, version,
      reason: `${HEALTH_PATH} 的 ok 不是 true（后端进程在但未就绪）`,
    };
  }
  if (service === undefined) {
    return {
      ok: false, status: response.status, data_root: dataRoot, version,
      reason: `端口上的服务没有 service 标识，不是 ${SERVICE_NAME}`,
    };
  }
  if (service !== SERVICE_NAME) {
    return {
      ok: false, status: response.status, service, data_root: dataRoot, version,
      reason: `端口上跑的是 ${service}，不是 ${SERVICE_NAME}`,
    };
  }
  return { ok: true, status: response.status, service, data_root: dataRoot, version };
}

/**
 * 探活：GET {baseUrl}/api/health，必须 200 且 body.ok === true 且 service 恰为本服务。
 * 任何异常（拒连、超时、非 JSON、其他服务、service 缺失）一律 false，绝不“猜”后端可用。
 */
export async function checkBackendHealth(baseUrl: string, timeoutMs: number): Promise<boolean> {
  const info = await readBackendInfo(baseUrl, timeoutMs);
  return info.ok;
}

/**
 * 数据根比较：Windows 大小写/分隔符不敏感；只用于「明显不是同一份数据」的判定。
 * 两个路径都非空才会走到这里（缺失按"未知"处理，不做拦截）。
 */
function sameDataRoot(a: string, b: string): boolean {
  const normalize = (value: string): string => {
    let out = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (process.platform === 'win32') out = out.toLowerCase();
    return out;
  };
  return normalize(a) === normalize(b);
}

/** 组装子进程环境：进程环境 + 显式覆盖，再强制注入数据根/端口/主机。 */
function buildChildEnv(
  merged: Record<string, string | undefined>,
  ctx: { dataRoot: string; port: number; baseUrl: string },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (typeof value === 'string') env[key] = value;
  }
  // Electron 以 Node 模式启动时会带这个变量；后端 exe 不受影响，但保持统一清理口径。
  delete env.ELECTRON_RUN_AS_NODE;
  env.OPC_DATA_DIR = ctx.dataRoot;
  env.OPC_PORT = String(ctx.port);
  const host = hostOf(ctx.baseUrl);
  if (host) env.OPC_HOST = host;
  return env;
}

/**
 * 启动中的同一端口共享同一个 Promise：并发调用（冷启动双击、主进程重试叠加）
 * 只会真的启动一次，且两个调用方拿到同一个 stop 句柄，不会出现“败者覆盖句柄 → 后端孤儿”。
 */
const inflightStarts = new Map<string, Promise<StartBackendResult>>();

/** 单飞入口：startBackend 的公开签名不变，内部按 baseUrl+exe 去重。 */
export function startBackend(opts: StartBackendOptions): Promise<StartBackendResult> {
  const key = `${trimTrailingSlash(opts.baseUrl)}|${opts.backendExe ?? ''}`;
  const running = inflightStarts.get(key);
  if (running) return running;
  let guarded: Promise<StartBackendResult>;
  const release = (): void => {
    if (inflightStarts.get(key) === guarded) inflightStarts.delete(key);
  };
  guarded = runStartBackend(opts).then(
    (result) => { release(); return result; },
    (err: unknown) => { release(); throw err; },
  );
  inflightStarts.set(key, guarded);
  return guarded;
}

/**
 * 拉起后端（若需要）并等到 health 通过。
 * 绝不抛异常：失败一律以 { spawned:false, reason } 返回，调用方负责展示。
 */
async function runStartBackend(opts: StartBackendOptions): Promise<StartBackendResult> {
  const baseUrl = trimTrailingSlash(opts.baseUrl);
  const port = opts.port ?? portOf(baseUrl);
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const merged: Record<string, string | undefined> = { ...process.env, ...(opts.env ?? {}) };
  const skip = async (reason: string): Promise<StartBackendResult> => ({
    spawned: false,
    baseUrl,
    stop: async () => {},
    reason,
  });

  // 1) 已有健康后端：只有确认「确实是本服务」且「数据根一致」才复用。
  //    之前的实现只看 200 + ok:true，会把别的本地服务、以及开发版后端（app/data）当成自己的。
  const existing = await readBackendInfo(baseUrl, DEFAULT_HEALTH_TIMEOUT_MS);
  if (existing.ok) {
    const remoteRoot = existing.data_root;
    if (remoteRoot && opts.dataRoot && !sameDataRoot(remoteRoot, opts.dataRoot)) {
      // 明确拒绝而不是"复用后再解释"：读到别的数据根是数据事故，宁可不启动。
      return skip(
        `端口 ${port} 上已有一个 ${SERVICE_NAME}，但它的数据根是 ${remoteRoot}，`
        + `与本次期望的 ${opts.dataRoot} 不一致：为避免静默读到另一份数据（例如开发版 app/data），`
        + '本次既不复用该后端也不启动新后端。请关闭占用该端口的后端后重试，'
        + '或用 OPC_PORT / OPC_DATA_DIR 显式指定数据根。',
      );
    }
    const rootNote = remoteRoot
      ? `，data_root=${remoteRoot}`
      : `，health 未上报 data_root（数据根未知，无法比对 ${opts.dataRoot}）`;
    return skip(`${baseUrl}${HEALTH_PATH} 已有健康后端（service=${SERVICE_NAME}${rootNote}），直接复用（不再启动第二个）`);
  }
  // 端口上有应答者但不是我们的后端（别的本地服务 / 非 200）：不抢端口、不把别人的服务当后端。
  if (existing.status !== undefined) {
    return skip(
      `端口 ${port} 已被其他服务占用：${existing.reason ?? `HTTP ${existing.status}`}。`
      + `不复用、也不启动 ${SERVICE_NAME}（避免把别的服务当成后端）。`
      + '请释放该端口，或设置 OPC_PORT / OPC_BACKEND_URL 指向其他端口。',
    );
  }

  // 2) 显式声明“只检查不启动”：dev/start 通过 OPC_BACKEND_URL 走这条，OPC_SKIP_BACKEND_SPAWN 供排障用。
  if (isEnabled(merged.OPC_SKIP_BACKEND_SPAWN)) {
    return skip('OPC_SKIP_BACKEND_SPAWN 已启用：只检查健康，不启动后端');
  }
  if (nonEmpty(merged.OPC_BACKEND_URL)) {
    return skip(`显式 OPC_BACKEND_URL=${merged.OPC_BACKEND_URL}：只检查健康，不启动后端`);
  }

  // 3) 定位 exe：开发态不擅自起 dev 后端。
  const exe = resolveBackendExe(opts.backendExe);
  if (!exe) {
    return skip('开发态（非安装包）且后端未在线：不擅自启动 dev 后端，请用 npm run dev / npm run start');
  }
  if (!isFile(exe)) {
    return skip(`后端 exe 不存在：${exe}（打包前请先运行 npm run pack:backend-exe）`);
  }

  // 4) spawn：cwd 固定为 exe 目录，保证 bin/cu-server.exe 与 pkg 原生缓存等相对布局成立。
  const spawnImpl = opts.spawn ?? nodeSpawn;
  const childEnv = buildChildEnv(merged, { dataRoot: opts.dataRoot, port, baseUrl });
  let child: ChildProcess;
  try {
    child = spawnImpl(exe, [], {
      cwd: path.dirname(exe),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    return skip(`后端 spawn 失败：${messageOf(err)}`);
  }

  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: string | null = null;
  let logTail = '';

  const appendLog = (chunk: unknown): void => {
    logTail = (logTail + String(chunk)).slice(-LOG_TAIL_LIMIT);
  };
  child.stdout?.on('data', appendLog);
  child.stderr?.on('data', appendLog);

  const exitedPromise = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      resolve();
    });
    // spawn 异步失败（如权限不足）只发 error，不会再有 exit。
    child.once('error', (err) => {
      spawnError = messageOf(err);
      if (!exited) {
        exited = true;
        resolve();
      }
    });
  });

  /**
   * Windows 用 taskkill /T /F 整树回收；其他平台 SIGTERM，超时补 SIGKILL。
   *
   * 关键：不用 spawnSync（会阻塞主线程，窗口在退出时卡死）；taskkill 失败/超时也不放手——
   * 我们还持有 child 句柄，直接 child.kill() 兜底，绝不留一个没人能停的后端在后台。
   */
  const terminate = async (): Promise<void> => {
    const pid = child.pid;
    if (!pid || exited) return;
    if (process.platform === 'win32') {
      const killed = await runTaskkillTree(pid);
      if (!killed.ok) {
        console.error(`[launcher] taskkill 未能回收 PID ${pid}（${killed.detail ?? '未知原因'}），改用 child.kill() 兜底`);
        try { child.kill(); } catch { /* 已退出 */ }
      }
    } else {
      try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
      if (await withTimeout(exitedPromise, EXIT_TIMEOUT_MS) === 'timeout') {
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      }
    }
    // 两种平台都再等一次退出：stop() 返回时端口应已释放，否则紧跟的"重试启动"必然抢不到端口。
    await withTimeout(exitedPromise, EXIT_TIMEOUT_MS);
  };

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (!stopPromise) stopPromise = terminate();
    return stopPromise;
  };

  // 5) 等 health：进程提前退出立刻失败，不空等到 20s。
  const deadline = Date.now() + Math.max(1_000, waitMs);
  let healthy = false;
  while (Date.now() < deadline) {
    if (exited) break;
    const remaining = deadline - Date.now();
    if (await checkBackendHealth(baseUrl, Math.min(DEFAULT_HEALTH_TIMEOUT_MS, Math.max(200, remaining)))) {
      healthy = !exited;
      break;
    }
    await sleep(HEALTH_POLL_MS);
  }

  if (!healthy) {
    const head = spawnError
      ? `后端未能启动：${spawnError}`
      : exited
        ? `后端进程已退出（code=${exitCode ?? 'null'}${exitSignal ? ` signal=${exitSignal}` : ''}）`
        : `等待 ${HEALTH_PATH} 超时（${Math.round(waitMs / 1000)}s）`;
    const portHint = /EADDRINUSE/i.test(logTail) ? `；端口 ${port} 已被占用` : '';
    const tail = logTail.trim();
    const detail = tail ? `${head}${portHint}；后端日志尾部：${tail.slice(-1_500)}` : `${head}${portHint}；后端无输出`;
    await stop();
    // 失败分支也带回真实 stop（已执行过、幂等）：调用方再回收一次不会变成"没有句柄"。
    return { spawned: false, baseUrl, stop, reason: detail };
  }

  // 6) 起来之后再核一次数据根：exe 若无视 OPC_DATA_DIR（例如读死了别的默认目录），
  //    宁可回收也不让前端对着另一份数据跑。
  const info = await readBackendInfo(baseUrl, DEFAULT_HEALTH_TIMEOUT_MS);
  if (!info.ok) {
    await stop();
    return { spawned: false, baseUrl, stop, reason: `后端已启动但 ${HEALTH_PATH} 不再通过：${info.reason ?? '未知原因'}` };
  }
  if (info.data_root && opts.dataRoot && !sameDataRoot(info.data_root, opts.dataRoot)) {
    await stop();
    return {
      spawned: false, baseUrl, stop,
      reason: `后端报告的数据根 ${info.data_root} 与注入的 OPC_DATA_DIR=${opts.dataRoot} 不一致，已回收该进程（避免读到另一份数据）`,
    };
  }

  return { spawned: true, pid: child.pid, baseUrl, stop };
}
