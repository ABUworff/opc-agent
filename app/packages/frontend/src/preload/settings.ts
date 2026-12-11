/**
 * 设置窗口专用 preload：只暴露窗口控制与外观同步这类最小能力。
 * 后端地址与主窗口共用同一份事实源（主进程通过 additionalArguments 下发）。
 */
import { contextBridge, ipcRenderer } from 'electron';

const BRIDGE = {
  /* 窗口控制：min / max / close */
  win: (action: string) => ipcRenderer.invoke('settings:win', action),
  /* 重新拉起设置窗口（主窗口被关掉后仍可恢复） */
  open: () => ipcRenderer.invoke('settings:open'),
  /* 后端健康信息：版本号、连接状态 */
  health: () => ipcRenderer.invoke('settings:health'),
  /* 主题：读当前值 / 写新值并同步主窗口 */
  getTheme: () => ipcRenderer.invoke('settings:theme:get'),
  setTheme: (value: string) => ipcRenderer.invoke('settings:theme:set', value),
  setZoom: (value: number) => ipcRenderer.invoke('settings:zoom:set', value),
  /* 数据目录：复用主窗口那套受控的打开/定位通道 */
  revealPath: (target: string) => ipcRenderer.invoke('shell:reveal-path', target),
  openPath: (target: string) => ipcRenderer.invoke('shell:open-path', target),
};

contextBridge.exposeInMainWorld('opcSettings', BRIDGE);
