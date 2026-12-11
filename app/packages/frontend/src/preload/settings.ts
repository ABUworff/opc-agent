/**
 * 设置窗口专用 preload：只暴露窗口控制、外观同步与模型配置这几类最小能力。
 * 后端地址与主窗口共用同一份事实源（主进程通过 additionalArguments 下发）。
 *
 * 模型配置桥接的铁律：
 * - renderer 拿不到后端地址，也拿不到一次性令牌：所有请求都在主进程发起；
 * - renderer 只能传“配置内容”（baseUrl/model/apiKey 等），不能传任意 URL 让主进程去请求；
 * - 主进程只回传后端的响应体，密钥永不回传（后端也只回 hasKey 布尔）。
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

  /* 模型配置（真实后端）：主进程代发请求并附带本机一次性令牌 */
  getModelConfig: () => ipcRenderer.invoke('settings:model:get'),
  saveModelConfig: (input: unknown) => ipcRenderer.invoke('settings:model:save', input),
  testModelConnection: (input?: unknown) => ipcRenderer.invoke('settings:model:test', input ?? {}),
  clearModelKey: () => ipcRenderer.invoke('settings:model:clear-key'),
};

contextBridge.exposeInMainWorld('opcSettings', BRIDGE);
