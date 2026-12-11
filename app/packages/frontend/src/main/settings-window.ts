/**
 * 设置窗口：独立 BrowserWindow（非主窗口路由页）。
 * 规格来源：opc-agent_设置页设计令牌与交互说明_v1.0.md §1
 *   1080×720（最小 920×620）、居中打开并记住位置、单实例聚焦、
 *   Esc 关闭、Ctrl/Cmd+, 打开、非模态、主窗口关闭时一起关。
 * 位置记忆落在数据根目录 settings-window.json；写不进去也不影响使用。
 */
import { BrowserWindow, screen } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

let settingsWin: BrowserWindow | null = null;
let boundsFile = '';

export interface SettingsWindowOptions {
  /** renderer 产物目录（.vite/renderer/opc-agent-renderer） */
  rendererDir: string;
  /** 设置窗口自己的 preload（.vite/build/settings-preload.cjs） */
  preload: string;
  /** 后端地址，透传给设置窗口的 preload */
  backendUrl: string;
}

interface SavedBounds {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export function initSettingsWindow(dataRoot: string): void {
  boundsFile = path.join(dataRoot, 'settings-window.json');
}

function readBounds(): SavedBounds {
  try {
    return JSON.parse(fs.readFileSync(boundsFile, 'utf8')) as SavedBounds;
  } catch {
    return {};
  }
}

function writeBounds(b: SavedBounds): void {
  try {
    fs.mkdirSync(path.dirname(boundsFile), { recursive: true });
    fs.writeFileSync(boundsFile, JSON.stringify(b), 'utf8');
  } catch {
    /* 记不住位置只是下次再居中，不该因此报错 */
  }
}

/** 越界保护：尺寸不够就撑回最小值，位置必须落在某个显示器的可见区域内 */
function sanitize(b: SavedBounds): SavedBounds | null {
  if (typeof b.width !== 'number' || typeof b.height !== 'number') return null;
  const width = Math.max(920, Math.round(b.width));
  const height = Math.max(620, Math.round(b.height));
  if (typeof b.x !== 'number' || typeof b.y !== 'number') return { width, height };
  const area = screen.getDisplayMatching({ x: b.x, y: b.y, width, height }).workArea;
  const x = Math.min(Math.max(b.x, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(b.y, area.y), area.y + area.height - height);
  return { x, y, width, height };
}

export function settingsWindow(): BrowserWindow | null {
  return settingsWin && !settingsWin.isDestroyed() ? settingsWin : null;
}

export function openSettingsWindow(opts: SettingsWindowOptions): BrowserWindow {
  const existing = settingsWindow();
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return existing;
  }
  const saved = sanitize(readBounds());
  const win = new BrowserWindow({
    width: saved?.width ?? 1080,
    height: saved?.height ?? 720,
    x: saved?.x,
    y: saved?.y,
    minWidth: 920,
    minHeight: 620,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    title: 'OWNER · 设置',
    webPreferences: {
      preload: opts.preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: [`--opc-backend-url=${opts.backendUrl}`],
    },
  });
  settingsWin = win;
  win.loadFile(path.join(opts.rendererDir, 'settings', 'index.html'));
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });
  win.on('close', () => {
    if (!win.isDestroyed()) writeBounds(win.getNormalBounds());
  });
  win.on('closed', () => {
    if (settingsWin === win) settingsWin = null;
  });
  return win;
}
