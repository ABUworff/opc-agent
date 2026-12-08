/**
 * preload 桥接：contextBridge 暴露最小 API 给 renderer
 * 后端地址由环境变量指定（默认 127.0.0.1:4317），renderer 不直接拼 URL。
 */
import { contextBridge, ipcRenderer } from 'electron';

const BACKEND = process.env.OPC_BACKEND_URL ?? 'http://127.0.0.1:4317';

async function request<T>(pathname: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BACKEND}${pathname}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json() as T & { error?: { code: string; message: string } };
  if (!res.ok) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  return body;
}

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
  openPath: (filePath: string) => ipcRenderer.invoke('shell:open-path', filePath) as Promise<{ ok: boolean; error?: string }>,
  revealPath: (filePath: string) => ipcRenderer.invoke('shell:reveal-path', filePath) as Promise<{ ok: boolean; error?: string }>,
  /** 无边框窗口控制 */
  windowMinimize: () => ipcRenderer.send('window:minimize'),
  windowMaximize: () => ipcRenderer.send('window:maximize'),
  windowClose: () => ipcRenderer.send('window:close'),
};

contextBridge.exposeInMainWorld('opc', api);
