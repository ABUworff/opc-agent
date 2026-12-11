/**
 * preload 桥接：contextBridge 暴露最小 API 给 renderer
 * 后端地址由主进程下发（additionalArguments），环境变量兜底；renderer 不直接拼 URL。
 *
 * 请求约定：后端错误体是 { error: { code, message } }。
 * 失败时 Promise 以「可克隆的普通对象」reject，而不是 Error 实例：
 *   { name: 'BridgeError', message: string, code: string, status?: number }
 * 原因：contextBridge 跨上下文只保留 Error 的标准 message（自定义字段会丢），
 * 普通对象才是可克隆的结构化载荷。message 仍是一句人可读的话（含后端错误码
 * 与 HTTP 状态），所以 renderer 里 catch (err) { err.message } 的写法保持可用；
 * 排障需要的 err.code / err.status 也能真正到达 renderer。
 * 零字节 / 空 body 的响应（包括 2xx）一律按非 JSON 处理并提示“空响应”，
 * 绝不作为 null 成功返回。
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { DataRootInfo } from '../main/data-root';

/**
 * 后端地址：与主进程共用同一份事实源。
 * 优先级：
 *   1. 主进程通过 webPreferences.additionalArguments 下发的 `--opc-backend-url=...`
 *      （主进程用 OPC_BACKEND_URL 或 OPC_PORT 算出来的同一个地址）；
 *   2. 兜底读环境变量 OPC_BACKEND_URL / OPC_PORT（裸跑 preload 的排障场景）；
 *   3. 最后才退回默认 4317。
 * 之前这里写死 4317：主进程用 OPC_PORT 拉起后端时，渲染进程会全站连不上。
 */
function resolveBackendBase(): string {
  const ARG_PREFIX = '--opc-backend-url=';
  for (const arg of process.argv ?? []) {
    if (typeof arg === 'string' && arg.startsWith(ARG_PREFIX)) {
      const value = arg.slice(ARG_PREFIX.length).trim();
      if (value) return value.replace(/\/+$/, '');
    }
  }
  const fromEnv = (process.env.OPC_BACKEND_URL ?? '').trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, '');
  const port = (process.env.OPC_PORT ?? '').trim() || '4317';
  return `http://127.0.0.1:${port}`;
}

const BACKEND = resolveBackendBase();
/** 单次请求上限；真实演习链较慢，默认 60s，可用 OPC_REQUEST_TIMEOUT_MS 覆盖。 */
const REQUEST_TIMEOUT_MS = Number(process.env.OPC_REQUEST_TIMEOUT_MS ?? 60000);

interface BridgeFailure {
  name: 'BridgeError';
  message: string;
  code: string;
  status?: number;
}

function bridgeFailure(message: string, code: string, status?: number): BridgeFailure {
  const failure: BridgeFailure = { name: 'BridgeError', message, code };
  if (status !== undefined) failure.status = status;
  return failure;
}

function brief(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '空响应';
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}

function notJsonResponse(res: Response, detail: string): BridgeFailure {
  const statusText = res.statusText ? ` ${res.statusText}` : '';
  return bridgeFailure(
    `后端返回的不是 JSON（HTTP ${res.status}${statusText}）：${detail}`,
    'E_BRIDGE_NOT_JSON',
    res.status,
  );
}

async function request<T>(pathname: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${BACKEND}${pathname}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err) {
    if (controller.signal.aborted) {
      throw bridgeFailure(
        `请求超时（${REQUEST_TIMEOUT_MS}ms）：${pathname}。后端可能仍在处理，稍后刷新确认。`,
        'E_BRIDGE_TIMEOUT',
      );
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw bridgeFailure(`无法连接后端（${BACKEND}）：${detail}`, 'E_BRIDGE_UNREACHABLE');
  } finally {
    clearTimeout(timer);
  }

  let body: unknown;
  // 零字节 200 不是成功：JSON.parse('') 会抛错，归类为 E_BRIDGE_NOT_JSON，
  // 否则 renderer 会把 null 当结果用（health.ok / reviews.length 直接 TypeError）。
  if (!text.trim()) throw notJsonResponse(res, '空响应');
  try {
    body = JSON.parse(text);
  } catch {
    // 网关 502 / 代理返回 HTML / 空响应都可能走到这里，不能当成正常结果。
    throw notJsonResponse(res, brief(text));
  }
  // 文本是字面量 null 时同样不能当成功返回。
  if (body === null) throw notJsonResponse(res, '空响应');

  const apiError = (body as { error?: { code?: string; message?: string } } | null)?.error;
  if (!res.ok) {
    const code = apiError?.code ?? `E_HTTP_${res.status}`;
    const message = apiError?.message || res.statusText || '请求失败';
    throw bridgeFailure(`${message}（${code} · HTTP ${res.status}）`, code, res.status);
  }
  return body as T;
}

/** 主窗消息页主体要读的三个业务列表端点：只读放行，且必须排除 /api/sessions/<id> 这类子路径。 */
const READONLY_API_PATH = /^\/api\/(sessions|artifacts|reviews)(\?|$)/;

const api = {
  health: () => request<{ ok: boolean; version: string; service: string }>('/api/health'),
  createSession: (tenantId: string) => request<{ session_id: string; tenant_id: string }>('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ tenant_id: tenantId }),
  }),
  getSession: (sessionId: string, tenantId: string) =>
    request<{ session_id: string; status: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}?tenant_id=${encodeURIComponent(tenantId)}`
    ),
  traces: (sessionId: string, tenantId: string) =>
    request<{ traces: unknown[] }>(
      `/api/traces?session_id=${encodeURIComponent(sessionId)}&tenant_id=${encodeURIComponent(tenantId)}`
    ),
  injectLead: (tenantId: string, sessionId: string | null, payload: Record<string, unknown>) =>
    request<{ session_id: string }>('/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: tenantId, ...(sessionId ? { session_id: sessionId } : {}),
        kind: 'lead.inbound', actor: 'customer',
        payload: { name: '前端演习', channel: '小红书', intent: '验证真实部门链与复核', source: 'inbound', ...payload },
      }),
    }),
  latestSession: (tenantId: string) =>
    request<{ sessions: Array<{ session_id: string; status: string }> }>(
      `/api/sessions?tenant_id=${encodeURIComponent(tenantId)}`
    ),
  reviews: (sessionId: string, tenantId: string) =>
    request<{ reviews: Array<Record<string, unknown>>; checkpoints: unknown[] }>(
      `/api/reviews?session_id=${encodeURIComponent(sessionId)}&tenant_id=${encodeURIComponent(tenantId)}`
    ),
  decideReview: (sessionId: string, tenantId: string, itemKey: string, decision: 'approved' | 'rejected', reason: string) =>
    request<{ review: Record<string, unknown>; publish_allowed: boolean; memory_warning?: string }>(
      '/api/reviews/decide', {
        method: 'POST',
        body: JSON.stringify({ session_id: sessionId, tenant_id: tenantId, item_key: itemKey, decision, reason }),
      }
    ),
  audit: (sessionId: string, tenantId: string) =>
    request<{ records: Array<{ conclusion: Record<string, unknown> }> }>(
      `/api/audit?session_id=${encodeURIComponent(sessionId)}&tenant_id=${encodeURIComponent(tenantId)}`
    ),
  resume: (sessionId: string, tenantId: string) =>
    request<{ resumed_events: number; status: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/resume`, {
        method: 'POST', body: JSON.stringify({ tenant_id: tenantId }),
      }
    ),
  /**
   * 通用平台 API：默认只允许 /api/platform/ 与 /api/tools/ 路径，token 不进入 renderer。
   * 主窗消息页主体要读会话 / 产物 / 复核：这三个列表端点按只读放行且只认 GET，
   * 写操作（决定复核、建会话）仍走上面那几个专用方法，不给 renderer 留第二条写路径。
   */
  platform: (pathname: string, init?: { method?: string; body?: unknown }) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const safePath = pathname.startsWith('/api/platform/') || pathname.startsWith('/api/tools/');
    const readOnlyPath = method === 'GET' && READONLY_API_PATH.test(pathname);
    if ((!safePath && !readOnlyPath) || pathname.includes('..')) return Promise.reject(bridgeFailure('非法 API 路径', 'E_BRIDGE_PATH'));
    return request<unknown>(pathname, {
      method: init?.method ?? 'GET',
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  },
  /** SSE 不能走 contextBridge 的 EventSource；由主进程代理事件并按租户订阅。 */
  platformEvents: (tenantId: string, afterId: number, onEvent: (event: unknown) => void) => {
    const listener = (_event: unknown, payload: unknown) => onEvent(payload);
    ipcRenderer.on('platform:event', listener);
    ipcRenderer.send('platform:subscribe', { tenantId, afterId });
    return () => {
      ipcRenderer.removeListener('platform:event', listener);
      ipcRenderer.send('platform:unsubscribe', { tenantId });
    };
  },
  /** 只读的数据根/迁移提示；不暴露完整环境变量，也不触发迁移。 */
  dataRootInfo: () => ipcRenderer.invoke('data:root-info') as Promise<DataRootInfo>,
  openPath: (filePath: string) => ipcRenderer.invoke('shell:open-path', filePath) as Promise<{ ok: boolean; error?: string }>,
  /** 打开设置窗口（独立 BrowserWindow） */
  openSettings: () => ipcRenderer.invoke('settings:open') as Promise<boolean>,
  /** 主题：写给主进程，由主进程广播到所有窗口 */
  setTheme: (value: string) => ipcRenderer.invoke('shell:set-theme', value) as Promise<boolean>,
  /** 订阅主题变化（设置窗口改了主题，主窗口跟着变） */
  onTheme: (cb: (value: string) => void) => { ipcRenderer.on('shell:theme', (_e, value: string) => cb(value)); },
  /** 订阅界面缩放变化 */
  onZoom: (cb: (value: number) => void) => { ipcRenderer.on('shell:zoom', (_e, value: number) => cb(value)); },
  revealPath: (filePath: string) => ipcRenderer.invoke('shell:reveal-path', filePath) as Promise<{ ok: boolean; error?: string }>,
  /** 无边框窗口控制 */
  windowMinimize: () => ipcRenderer.send('window:minimize'),
  windowMaximize: () => ipcRenderer.send('window:maximize'),
  windowClose: () => ipcRenderer.send('window:close'),
};

contextBridge.exposeInMainWorld('opc', api);
