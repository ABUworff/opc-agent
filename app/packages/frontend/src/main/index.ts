/**
 * Electron 主进程（T1：前端 exe 骨架）
 * 职责边界：只展示会话/产物/复核入口，不判断业务状态、不算状态（方案 v2.1 §3）
 */
import { app, BrowserWindow, shell, Menu, ipcMain } from 'electron';
import path from 'node:path';

import fs from 'node:fs';

// esbuild/Forge 均输出 CJS；__dirname 由 Node/Electron 直接提供。
const mainDir = __dirname;
/** 外部开发服务器地址（可选）；生产默认加载本地 .vite/renderer。 */
const VITE_DEV_URL = process.env.OPC_RENDERER_URL ?? process.env.VITE_DEV_SERVER_URL;
const FORGE_DEV_URL = process.env.OPC_AGENT_RENDERER_VITE_DEV_SERVER_URL;
const RENDERER_NAME = 'opc-agent-renderer';

let win: BrowserWindow | null = null;

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#101318',
    title: 'Owner · 员工工作台',
    // 无边框：去掉系统标题栏 + 默认 File/Edit/View 菜单，应用内容直接铺满
    frame: false,
    webPreferences: {
      preload: path.join(mainDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (VITE_DEV_URL || FORGE_DEV_URL) {
    void win.loadURL((VITE_DEV_URL ?? FORGE_DEV_URL)!);
  } else {
    // 统一 .vite/build/main.cjs → .vite/renderer/<name>/index.html
    void win.loadFile(path.join(mainDir, `../renderer/${RENDERER_NAME}/index.html`));
  }

  // 外部链接用系统浏览器打开，不在应用内导航
  win.webContents.setWindowOpenHandler(({ url }) => {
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

// 显式 OPC_DATA_DIR 优先。Squirrel 为 <应用名>/app-<版本>/exe，数据放版本目录上一级；
// 源码为 app/packages/frontend（上两级到 app），portable 为 opc-agent/frontend（上一级）。
function defaultDataRoot(): string {
  if (app.isPackaged) return path.join(path.dirname(process.execPath), '..', 'data');
  const appPath = app.getAppPath();
  const parent = path.dirname(appPath);
  const projectRoot = path.basename(parent) === 'packages'
    ? path.resolve(appPath, '..', '..')
    : path.resolve(appPath, '..');
  return path.join(projectRoot, 'data');
}
const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? defaultDataRoot());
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

app.whenReady().then(() => {
  // 移除默认菜单栏（File/Edit/View/Window/Help）
  Menu.setApplicationMenu(null);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
