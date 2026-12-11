/**
 * Electron 主进程（T1：前端 exe 骨架）
 * 职责边界：只展示会话/产物/复核入口，不判断业务状态、不算状态（方案 v2.1 §3）
 */
import { app, BrowserWindow, shell, Menu, ipcMain } from 'electron';
import type { WebContents } from 'electron';
import path from 'node:path';

import fs from 'node:fs';

import { getDataRootInfo } from './data-root';
import { initSettingsWindow, openSettingsWindow, settingsWindow } from './settings-window';
import { readBackendInfo, startBackend } from './backend-launcher';
import type { StartBackendResult } from './backend-launcher';

// esbuild/Forge 均输出 CJS；__dirname 由 Node/Electron 直接提供。
const mainDir = __dirname;
/** 外部开发服务器地址（可选）；生产默认加载本地 .vite/renderer。 */
const VITE_DEV_URL = process.env.OPC_RENDERER_URL ?? process.env.VITE_DEV_SERVER_URL;
const FORGE_DEV_URL = process.env.OPC_AGENT_RENDERER_VITE_DEV_SERVER_URL;
const RENDERER_NAME = 'opc-agent-renderer';

/** 后端启动失败后的自愈节奏：每 5s 重试一次，最多 6 次（约 30s），期间窗口一直给出原因。 */
const BOOT_RETRY_INTERVAL_MS = 5_000;
const BOOT_RETRY_MAX = 6;
/** 退出时给后端回收的上限：卡住也必须退出，不能因为 taskkill 挂住而关不掉应用。 */
const STOP_TIMEOUT_MS = 5_000;

let win: BrowserWindow | null = null;
/** 当前窗口显示的是哪一页：避免重复加载同一页，也用来判断失败自愈后要不要换页。 */
type PageState = 'pending' | 'ready' | 'error';
let pageState: PageState = 'pending';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 内联错误页：页面加载失败与后端未启动共用同一套样式，任何失败都不留纯白窗口。 */
function errorPageHtml(opts: { title: string; heading: string; detail: string; hint: string; footer?: string }): string {
  const footer = opts.footer ? `<p style="color:#999;word-break:break-all">${escapeHtml(opts.footer)}</p>` : '';
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(opts.title)}</title>
      <body style="margin:0;display:grid;place-items:center;height:100vh;font:14px/1.6 system-ui;background:#ECEEF1;color:#333">
      <div style="max-width:560px;padding:28px;border:1px solid #d5d9df;border-radius:12px;background:#fff">
      <h2 style="margin:0 0 12px">${escapeHtml(opts.heading)}</h2>
      <p style="word-break:break-word">${escapeHtml(opts.detail)}</p>
      <p style="color:#666">${escapeHtml(opts.hint)}</p>
      ${footer}</div></body>`;
}

/** 首帧内联页：后端还在启动时先给一个明确状态，绝不留 20~60s 的纯白窗口。 */
function loadingPageHtml(): string {
  return `<!doctype html><meta charset="utf-8"><title>OWNER</title>
      <body style="margin:0;display:grid;place-items:center;height:100vh;font:14px/1.6 system-ui;background:#ECEEF1;color:#333">
      <div style="text-align:center;max-width:420px;padding:24px">
      <h2 style="margin:0 0 10px;font-size:16px">正在启动本地后端…</h2>
      <p style="margin:0;color:#666">首次启动需要几秒。如果启动失败，这里会直接显示原因并自动重试。</p>
      </div></body>`;
}

/**
 * 载入内联页。换页前先停掉所有 SSE 订阅：错误页/启动页不消费事件，
 * 留着订阅只会产生没人接收的推送与无用的重连定时器。
 */
function loadErrorPage(target: BrowserWindow, html: string): void {
  if (target.isDestroyed()) return;
  stopAllStreams();
  void target.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  target.show();
}

/** 加载真实 renderer（dev server 地址优先，否则 loadFile 静态产物）。 */
async function loadRenderer(target: BrowserWindow): Promise<void> {
  if (target.isDestroyed()) return;
  // 换页会销毁页面里的订阅者：先收掉旧订阅，避免主进程继续往无人接收的通道推送。
  stopAllStreams();
  const externalUrl = VITE_DEV_URL ?? FORGE_DEV_URL;
  try {
    if (externalUrl) {
      await target.loadURL(externalUrl);
    } else {
      // 统一 .vite/build/main.cjs → .vite/renderer/<name>/index.html
      await target.loadFile(path.join(mainDir, `../renderer/${RENDERER_NAME}/index.html`));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // 从启动页/错误页切到真实页面时，旧导航会被 ERR_ABORTED(-3)；这不是加载失败。
    if (message.includes('ERR_ABORTED') || message.includes('(-3)')) return;
    // 具体原因由 did-fail-load 显示成错误页，这里只留日志，不覆盖更详细的那一页。
    console.error(`[frontend] 页面加载失败：${message}`);
    return;
  }
  if (!target.isDestroyed()) target.show();
}

function createWindow(): void {
  // 单实例：重复启动只聚焦已有窗口，避免叠加出多个无内容/失控的窗口。
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }

  win = new BrowserWindow({
    width: 1280,
    height: 820,
    // 窄屏产品：420px 的窗口必须真的能拖出来，minWidth 不能大于它。
    minWidth: 360,
    minHeight: 640,
    show: false,
    backgroundColor: '#ECEEF1',
    // 窗口/任务栏图标：与打包图标同源（开发态也能看到）
    icon: path.join(mainDir, '../renderer/opc-agent-renderer/assets/brand/icon.ico'),
    title: 'OWNER',
    // 无边框：去掉系统标题栏 + 默认 File/Edit/View 菜单，应用内容直接铺满
    frame: false,
    webPreferences: {
      preload: path.join(mainDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 后端地址的单一事实源：主进程把同一份 baseUrl 传给 preload，
      // 渲染进程不再自己猜 4317，改端口（OPC_PORT）后不会"全站不可达"。
      additionalArguments: [`--opc-backend-url=${backendBase}`],
    },
  });
  const created = win;
  pageState = 'pending';

  // 页面首帧就绪后再显示，避免长时间白屏/空白死窗口。
  created.once('ready-to-show', () => {
    if (!created.isDestroyed()) created.show();
  });
  created.on('closed', () => {
    if (win === created) win = null;
    const sw = settingsWindow();
    if (sw && !sw.isDestroyed()) sw.close();
  });

  created.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === ',' && (input.control || input.meta)) {
      event.preventDefault();
      openSettingsWindow({
        rendererDir: settingsRendererDir(),
        preload: path.join(mainDir, 'settings-preload.cjs'),
        backendUrl: backendBase,
      });
    }
  });
  created.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || created.isDestroyed()) return;
    // -3 = ERR_ABORTED（我们主动换页时会触发），不是真的加载失败。
    if (errorCode === -3) return;
    console.error(`[frontend] 页面加载失败 ${errorCode} ${errorDescription} ${validatedURL}`);
    pageState = 'error';
    // 不留下一个纯白窗口：显示可操作的错误信息，用户能判断是构建缺失还是路径错误。
    loadErrorPage(created, errorPageHtml({
      title: '界面加载失败',
      heading: '界面加载失败',
      detail: `无法加载前端页面（${errorCode} ${errorDescription}）。`,
      hint: '请确认已执行 npm run build -w @opc-agent/frontend，或重新运行 npm run dev。',
      footer: validatedURL,
    }));
  });

  // 渲染进程崩溃/被杀时不再保留空壳窗口；关闭后由 window-all-closed 正常退出。
  created.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[frontend] 渲染进程退出：${details.reason} (exitCode=${details.exitCode})`);
    if (!created.isDestroyed()) created.destroy();
  });

  // 首帧：先显示"正在启动后端…"，后端就绪后再由 bootAndShow() 换成真实页面。
  loadErrorPage(created, loadingPageHtml());

  // 外部链接用系统浏览器打开，不在应用内导航
  created.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
}

// 无边框后提供窗口控制 IPC（renderer 的拖拽条调用）
ipcMain.on('window:minimize', () => win?.minimize());
ipcMain.on('window:maximize', () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on('window:close', () => win?.close());

/* ── 设置窗口（独立 BrowserWindow）── */
let currentTheme = 'light';
function broadcast(channel: string, payload: unknown): void {
  for (const target of BrowserWindow.getAllWindows()) {
    if (!target.isDestroyed()) target.webContents.send(channel, payload);
  }
}
function settingsRendererDir(): string {
  return path.join(mainDir, '../renderer/opc-agent-renderer');
}
ipcMain.handle('settings:open', () => {
  openSettingsWindow({
    rendererDir: settingsRendererDir(),
    preload: path.join(mainDir, 'settings-preload.cjs'),
    backendUrl: backendBase,
  });
  return true;
});
ipcMain.handle('settings:win', (_event, action: string) => {
  const target = settingsWindow();
  if (!target) return false;
  if (action === 'min') target.minimize();
  else if (action === 'max') { if (target.isMaximized()) target.unmaximize(); else target.maximize(); }
  else target.close();
  return true;
});
ipcMain.handle('settings:health', async () => {
  try {
    const res = await fetch(backendBase + '/api/health');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const body = (await res.json()) as { ok?: boolean; version?: string; data_root?: string };
    return { ok: true, version: body.version ?? '', dataRoot: body.data_root ?? '' };
  } catch (err) {
    return { ok: false, version: '', dataRoot: '', error: err instanceof Error ? err.message : String(err) };
  }
});
ipcMain.handle('settings:theme:get', () => currentTheme);
ipcMain.handle('settings:theme:set', (_event, value: string) => {
  currentTheme = value;
  broadcast('shell:theme', value);
  return true;
});
ipcMain.handle('shell:set-theme', (_event, value: string) => {
  currentTheme = value;
  broadcast('shell:theme', value);
  return true;
});
ipcMain.handle('settings:zoom:set', (_event, value: number) => {
  broadcast('shell:zoom', value);
  return true;
});

// 解析前端用于打开/定位文件的数据根，并把同一份数据根注入后端（OPC_DATA_DIR），
// 避免安装版前后端各自默认、出现“窗口打开但没数据”。此处无法替已运行的后端切换数据库，
// 因此后端必须由 bootBackend() 以 DATA_ROOT 拉起，或由 dev/start 脚本显式对齐后先行启动。
const DATA_ROOT_INFO = getDataRootInfo({
  isPackaged: app.isPackaged,
  execPath: process.execPath,
  appPath: app.getAppPath(),
  userDataPath: app.getPath('userData'),
});
const DATA_ROOT = DATA_ROOT_INFO.dataRoot;
initSettingsWindow(DATA_ROOT);
console.log(`[frontend] dataRoot=${DATA_ROOT} (${DATA_ROOT_INFO.mode})`);
if (DATA_ROOT_INFO.migration.needsMigration && DATA_ROOT_INFO.migration.message) {
  console.warn(`[frontend] ${DATA_ROOT_INFO.migration.message}`);
}
ipcMain.handle('data:root-info', () => DATA_ROOT_INFO);

// 后端地址：显式 OPC_BACKEND_URL 优先；否则按 OPC_PORT（默认 4317）拼，
// 保证“探活地址”与“spawn 注入的 OPC_PORT”永远是同一个端口。
const backendPort = Number(process.env.OPC_PORT ?? '') || undefined;
const backendBase = process.env.OPC_BACKEND_URL ?? `http://127.0.0.1:${backendPort ?? 4317}`;

/* ── 模型配置（设置页真实状态）：主进程代发请求并带上本机一次性令牌 ──
   设计边界：
   - 一次性令牌由后端启动时写到 <DATA_ROOT>/local-token，这里按同一份数据根读取；
     令牌只用于本进程到本机后端的请求头，不落盘、不写日志、绝不回传 renderer。
   - renderer 只传“配置内容”，不传目标地址；能请求哪个后端由主进程固定。
   - 后端返回体原样回传（后端本身已保证不含密钥），主进程不再二次加工。 */
const LOCAL_TOKEN_FILE = 'local-token';

/** 读本机一次性令牌；读不到返回 null（后端可能还没起，或不是同一数据根）。 */
function readLocalToken(): string | null {
  try {
    const raw = fs.readFileSync(path.join(DATA_ROOT, LOCAL_TOKEN_FILE), 'utf8').trim();
    return raw || null;
  } catch {
    return null;
  }
}

interface BackendCallResult {
  ok: boolean;
  status: number;
  /** 后端响应体（成功或错误信封）；网络层失败时为 null */
  body: unknown;
  /** 网络层失败原因（不含令牌） */
  error?: string;
}

/** 调后端 /api/model/*：写接口带 x-opc-local-token，读接口不需要。 */
async function callModelApi(
  pathname: string,
  init: { method: 'GET' | 'PUT' | 'POST' | 'DELETE'; body?: unknown; requireToken?: boolean },
): Promise<BackendCallResult> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.requireToken) {
    const token = readLocalToken();
    if (!token) {
      return {
        ok: false,
        status: 0,
        body: null,
        error: `读不到本机一次性令牌（${path.join(DATA_ROOT, LOCAL_TOKEN_FILE)}）：后端可能尚未启动完成，请稍后重试`,
      };
    }
    headers['x-opc-local-token'] = token;
  }
  try {
    const res = await fetch(`${backendBase}${pathname}`, {
      method: init.method,
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await res.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { error: { code: 'E_BACKEND_BAD_JSON', message: text.slice(0, 300) } }; }
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    // 只报网络错误类别，绝不把请求头（含令牌）带进错误文本。
    return { ok: false, status: 0, body: null, error: `无法连接本地后端：${err instanceof Error ? err.message : String(err)}` };
  }
}

ipcMain.handle('settings:model:get', () => callModelApi('/api/model/config', { method: 'GET' }));
ipcMain.handle('settings:model:save', (_event, input: unknown) => {
  // 只允许对象；具体字段由后端 draft-07 校验（main 不做第二套规则，避免两处漂移）。
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, status: 400, body: { error: { code: 'E_SCHEMA_INVALID', message: '配置必须是对象' } } };
  }
  return callModelApi('/api/model/config', { method: 'PUT', body: input, requireToken: true });
});
ipcMain.handle('settings:model:test', (_event, input: unknown) => {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return callModelApi('/api/model/test', { method: 'POST', body, requireToken: true });
});
ipcMain.handle('settings:model:clear-key', () => callModelApi('/api/model/key', { method: 'DELETE', requireToken: true }));

/** 安装包内后端 exe：由 forge extraResource 放到 resources/ 根目录（bin/ 同级）。 */
function packagedBackendExe(): string | undefined {
  if (!app.isPackaged) return undefined;
  return path.join(process.resourcesPath, process.platform === 'win32' ? 'opc-agent-backend.exe' : 'opc-agent-backend');
}

function backendFailurePage(reason: string): string {
  return errorPageHtml({
    title: '后端未启动',
    heading: '后端未启动',
    detail: `无法连接本地后端 ${backendBase}/api/health。原因：${reason}`,
    hint: `数据目录：${DATA_ROOT}。应用会每 ${BOOT_RETRY_INTERVAL_MS / 1000}s 自动重试（最多 ${BOOT_RETRY_MAX} 次），`
      + '无需重启应用；也可以确认安装包内 resources/opc-agent-backend.exe 可用，'
      + '或先运行发布目录里的 start-backend 脚本。',
  });
}

/** 只在 result.spawned 时非 null：复用/失败分支不再伪造"已启动"状态，否则失败自愈会被挡住。 */
let backend: StartBackendResult | null = null;
let backendStartupError: string | null = null;
let backendStopPromise: Promise<void> | null = null;
/** 单飞：并发触发（whenReady + second-instance + 重试定时器）只跑一次真正的启动。 */
let bootPromise: Promise<boolean> | null = null;
let bootAttempts = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let quitting = false;

/**
 * 启动后端（或复用已在跑的那个）一次，返回是否已有可用后端。
 * dev/start 已先起后端并传 OPC_BACKEND_URL，这里 health 直接命中 → 不重复 spawn；
 * 安装版则从 resources/ 拉起后端 exe，OPC_DATA_DIR 由前端唯一决定，避免两端数据根不一致。
 *
 * 失败时 backend 置回 null（不再留下 truthy 的 {spawned:false}），下一次调用会真的重试。
 */
async function runBootOnce(): Promise<boolean> {
  // 上一次回收还没结束就抢同一端口必然失败；先等它收尾。
  if (backendStopPromise) await backendStopPromise;
  backendStartupError = null;

  let result: StartBackendResult | null = null;
  try {
    result = await startBackend({
      baseUrl: backendBase,
      dataRoot: DATA_ROOT,
      backendExe: packagedBackendExe(),
      port: backendPort,
    });
  } catch (err) {
    // startBackend 设计上不抛异常；真抛了也不能把上一次的停止句柄弄丢。
    backendStartupError = `启动后端异常：${err instanceof Error ? err.message : String(err)}`;
  }

  if (result?.spawned) {
    // 只有本次真的 spawn 出来才持有句柄；句柄丢失 = 后端变孤儿。
    backend = result;
    console.log(`[frontend] 已拉起后端 pid=${result.pid} ${result.baseUrl}（OPC_DATA_DIR=${DATA_ROOT}）`);
  } else if (result) {
    console.log(`[frontend] 未新建后端：${result.reason ?? ''}`);
  }

  // 复用/跳过分支也可能指向一个不可用地址，唯一判据仍是一次真实 health。
  const info = await readBackendInfo(backendBase, 1_500);
  if (info.ok) {
    backendStartupError = null;
    return true;
  }

  // 失败：本次刚起来的坏后端要回收，避免占着端口让下一次重试必然失败。
  if (backend) await stopBackend();
  backend = null;
  backendStartupError = info.reason ?? result?.reason ?? `无法连接 ${backendBase}/api/health`;
  console.error(`[frontend] 后端未启动：${backendStartupError}`);
  return false;
}

/** 单飞包装：并发的调用方拿到同一个 Promise，绝不会并发 spawn 两次。 */
function bootBackend(): Promise<boolean> {
  if (bootPromise) return bootPromise;
  const run = runBootOnce().catch((err: unknown) => {
    backendStartupError = `启动后端异常：${err instanceof Error ? err.message : String(err)}`;
    return false;
  });
  bootPromise = run.then((ok) => {
    bootPromise = null;
    return ok;
  });
  return bootPromise;
}

/** 幂等停止：重复调用共享同一次回收；没有本次 spawn 的进程时是空操作。 */
function stopBackend(): Promise<void> {
  if (backendStopPromise) return backendStopPromise;
  const current = backend;
  backend = null;
  if (!current) return Promise.resolve();
  backendStopPromise = current.stop()
    .catch((err: unknown) => {
      console.error(`[frontend] 停止后端失败：${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => { backendStopPromise = null; });
  return backendStopPromise;
}

/* ------------------------------------------------------------------ *
 * 启动结果落到窗口上：成功 → 真实页面；失败 → 可读错误页 + 定时重试。
 * 窗口在 boot 之前就已经开出来了（内联"正在启动…"），首帧不再被后端启动阻塞。
 * ------------------------------------------------------------------ */

function clearBootRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleBootRetry(): void {
  if (quitting || retryTimer) return;
  if (bootAttempts >= BOOT_RETRY_MAX) {
    console.error(`[frontend] 后端重试 ${BOOT_RETRY_MAX} 次仍未就绪，停止自动重试（窗口保留错误页与原因）`);
    return;
  }
  bootAttempts += 1;
  console.log(`[frontend] ${BOOT_RETRY_INTERVAL_MS / 1000}s 后重试启动后端（第 ${bootAttempts}/${BOOT_RETRY_MAX} 次）`);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void bootAndShow();
  }, BOOT_RETRY_INTERVAL_MS);
}

/** 把一次启动结果应用到当前窗口（幂等：同一页不会被重复加载）。 */
async function applyBootOutcome(ok: boolean): Promise<void> {
  if (quitting) return;
  if (!win || win.isDestroyed()) createWindow();
  const target = win;
  if (!target || target.isDestroyed()) return;

  if (ok) {
    if (pageState === 'ready') return; // 真实页面已在，不打断用户
    pageState = 'ready';
    await loadRenderer(target);
    return;
  }

  if (pageState === 'error') return; // 已经是错误页：原因由本次重试更新日志，不反复重载
  pageState = 'error';
  loadErrorPage(target, backendFailurePage(backendStartupError ?? `无法连接 ${backendBase}/api/health`));
}

/** 启动一次后端并落地到窗口（失败自动排下一次重试）。 */
async function bootAndShow(): Promise<void> {
  const ok = await bootBackend();
  if (quitting) return;
  if (ok) {
    bootAttempts = 0;
    clearBootRetry();
  }
  await applyBootOutcome(ok);
  if (!ok) scheduleBootRetry();
}

/* SSE 订阅：断线后由主进程指数退避重连（1s→30s），续连带最后事件 id 作为 after_id。
 * 页面只订阅一次，不自行重连；主进程通过 stream.connected / stream.disconnected 报告状态。 */
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

interface EventStream {
  tenantId: string;
  senderId: number;
  afterId: number;
  attempt: number;
  closed: boolean;
  controller: AbortController | null;
  timer: ReturnType<typeof setTimeout> | null;
  wake: (() => void) | null;
}

const eventStreams = new Map<string, EventStream>();
const hookedSenders = new WeakSet<WebContents>();

function streamKey(senderId: number, tenantId: string): string {
  return `${senderId}:${tenantId}`;
}

function sendEvent(sender: WebContents, payload: unknown): void {
  if (sender.isDestroyed()) return;
  try { sender.send('platform:event', payload); } catch { /* 页面已刷新或渲染进程已销毁 */ }
}

/** 停止订阅：立刻中止 fetch、清掉重连定时器并唤醒退避等待。 */
function stopStream(key: string): void {
  const stream = eventStreams.get(key);
  if (!stream) return;
  eventStreams.delete(key);
  stream.closed = true;
  if (stream.timer) { clearTimeout(stream.timer); stream.timer = null; }
  const wake = stream.wake;
  stream.wake = null;
  wake?.();
  stream.controller?.abort();
  stream.controller = null;
}

function backoffMs(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.max(0, attempt - 1));
}

/** 停掉所有订阅：换页/退出/显示错误页时调用，避免留下无人接收的推送。 */
function stopAllStreams(): void {
  for (const key of [...eventStreams.keys()]) stopStream(key);
}

function sleepAbortable(stream: EventStream, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    stream.timer = setTimeout(() => { stream.timer = null; stream.wake = null; resolve(); }, ms);
    stream.wake = () => {
      if (stream.timer) { clearTimeout(stream.timer); stream.timer = null; }
      stream.wake = null;
      resolve();
    };
  });
}

/** 解析单个 SSE 事件块：`id:` 行与拼接后的 `data:` 行。 */
function parseSseBlock(block: string): { id: number | null; data: string } {
  let id: number | null = null;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('id:')) {
      const parsed = Number(line.slice(3).trim());
      if (Number.isFinite(parsed)) id = parsed;
    } else if (line.startsWith('data:')) {
      data.push(line.slice(5).replace(/^ /, ''));
    }
  }
  return { id, data: data.join('\n') };
}

async function pumpStream(stream: EventStream, sender: WebContents): Promise<void> {
  while (!stream.closed) {
    const controller = new AbortController();
    stream.controller = controller;
    try {
      const url = new URL('/api/platform/events', backendBase);
      url.searchParams.set('tenant_id', stream.tenantId);
      url.searchParams.set('after_id', String(Math.max(0, stream.afterId)));
      const response = await fetch(url, { headers: { accept: 'text/event-stream' }, signal: controller.signal });
      if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
      stream.attempt = 0;
      sendEvent(sender, { type: 'stream.connected', tenant_id: stream.tenantId, after_id: stream.afterId });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!stream.closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';
        for (const block of blocks) {
          const parsed = parseSseBlock(block);
          if (parsed.id !== null) stream.afterId = Math.max(stream.afterId, parsed.id);
          if (!parsed.data) continue;
          let payload: unknown;
          try { payload = JSON.parse(parsed.data); } catch { continue; }
          const eventId = Number((payload as { id?: number } | null)?.id ?? 0);
          if (Number.isFinite(eventId) && eventId > 0) stream.afterId = Math.max(stream.afterId, eventId);
          sendEvent(sender, payload);
        }
      }
      if (stream.closed || controller.signal.aborted) break;
      // 服务端正常结束流（例如后端重启）：同样按退避重连，绝不向页面伪造业务事件。
      throw new Error('SSE 流已结束');
    } catch (err) {
      if (stream.closed || controller.signal.aborted) break;
      stream.attempt += 1;
      const delay = backoffMs(stream.attempt);
      sendEvent(sender, {
        type: 'stream.disconnected', tenant_id: stream.tenantId, attempt: stream.attempt,
        retry_in_ms: delay, reason: err instanceof Error ? err.message : String(err),
      });
      await sleepAbortable(stream, delay);
    } finally {
      if (stream.controller === controller) stream.controller = null;
    }
  }
}

ipcMain.on('platform:subscribe', (event, payload: { tenantId?: string; afterId?: number }) => {
  const tenantId = String(payload?.tenantId ?? '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) return;
  const sender = event.sender;
  const key = streamKey(sender.id, tenantId);
  stopStream(key);
  const stream: EventStream = {
    tenantId, senderId: sender.id, afterId: Math.max(0, Number(payload?.afterId ?? 0)),
    attempt: 0, closed: false, controller: null, timer: null, wake: null,
  };
  eventStreams.set(key, stream);
  if (!hookedSenders.has(sender)) {
    hookedSenders.add(sender);
    // 窗口关闭时没有 unsubscribe，必须在这里收尾，否则重连定时器会常驻。
    sender.once('destroyed', () => {
      for (const activeKey of Array.from(eventStreams.keys())) {
        if (eventStreams.get(activeKey)?.senderId === sender.id) stopStream(activeKey);
      }
    });
  }
  void pumpStream(stream, sender);
});
ipcMain.on('platform:unsubscribe', (event, payload: { tenantId?: string }) => {
  stopStream(streamKey(event.sender.id, String(payload?.tenantId ?? '')));
});

function safeTenantFile(target: string): string {
  const root = path.resolve(DATA_ROOT, 'tenants');
  const resolved = path.resolve(target);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('E_PATH_OUT_OF_SCOPE');
  const real = fs.realpathSync(resolved);
  const realRoot = fs.realpathSync(root);
  const realRel = path.relative(realRoot, real);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) throw new Error('E_PATH_OUT_OF_SCOPE');
  return real;
}
ipcMain.handle('shell:open-path', async (_event, filePath: string) => {
  try {
    const result = await shell.openPath(safeTenantFile(filePath));
    return result ? { ok: false, error: result } : { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});
ipcMain.handle('shell:reveal-path', async (_event, filePath: string) => {
  try {
    shell.showItemInFolder(safeTenantFile(filePath));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

/** 给一个 Promise 加超时上限：用于"绝不能卡住退出"的回收路径。 */
function settleWithin(promise: Promise<void>, ms: number): Promise<'done' | 'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), ms);
    const done = (): void => { clearTimeout(timer); resolve('done'); };
    void promise.then(done, done);
  });
}

// 单实例锁：第二次启动不再创建新窗口，只唤醒并聚焦已有窗口。
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // 第二个实例绝不自己再 boot：只跟随主实例正在进行的那次启动（单飞），
    // 否则冷启动双击会让两次 boot 并发 spawn，败者覆盖 backend 句柄 → 后端成孤儿。
    if (!win || win.isDestroyed()) createWindow();
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    const pending = bootPromise;
    if (pending) {
      void pending.then((ok) => applyBootOutcome(ok));
      return;
    }
    if (pageState !== 'pending') return; // 已有结论（真实页面/错误页），聚焦即可
    void bootAndShow();
  });

  app.whenReady().then(() => {
    // 移除默认菜单栏（File/Edit/View/Window/Help）
    Menu.setApplicationMenu(null);
    // 先开窗（内联"正在启动后端…"），再异步启动后端：首帧不再被 20~60s 的启动等待挡住。
    createWindow();
    void bootAndShow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length !== 0) return;
      // macOS 重新激活：后端可能已在 window-all-closed 回收，需要重新探活/拉起（仍是单飞）。
      createWindow();
      if (backend) {
        void applyBootOutcome(true);
        return;
      }
      void bootAndShow();
    });
  });

  app.on('before-quit', (event) => {
    stopAllStreams();
    clearBootRetry();
    if (quitting) return;
    quitting = true;
    // 先整树回收后端再退出，否则 Electron 退出后后端 exe 会留在后台占着数据根；
    // 但 taskkill 万一卡住不能把应用也一起卡住 → 5s 兜底后照样退出。
    event.preventDefault();
    void settleWithin(stopBackend(), STOP_TIMEOUT_MS).then((outcome) => {
      if (outcome === 'timeout') {
        console.error(`[frontend] 后端回收超过 ${STOP_TIMEOUT_MS}ms，强制退出应用（后端进程可能残留）`);
      }
      app.quit();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // 保持既有行为：非 macOS 关窗即退出，后端由 before-quit 统一回收。
    app.quit();
    return;
  }
  // macOS 关窗不退出应用：没有窗口时不再占着后端进程、数据库句柄与重试定时器。
  clearBootRetry();
  stopAllStreams();
  void stopBackend();
});
