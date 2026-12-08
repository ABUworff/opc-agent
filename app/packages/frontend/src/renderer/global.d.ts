interface OpcBridge {
  health(): Promise<{ ok: boolean; version: string; service: string }>;
  createSession(tenantId: string): Promise<{ session_id: string; tenant_id: string }>;
  getSession(sessionId: string, tenantId: string): Promise<{ session_id: string; status: string }>;
  traces(sessionId: string, tenantId: string): Promise<{ traces: unknown[] }>;
  latestSession(tenantId: string): Promise<{ sessions: Array<{ session_id: string; status: string }> }>;
  injectLead(tenantId: string, sessionId: string | null, payload: Record<string, unknown>): Promise<{ session_id: string }>;
  reviews(sessionId: string, tenantId: string): Promise<{ reviews: Array<Record<string, unknown>>; checkpoints: unknown[] }>;
  decideReview(sessionId: string, tenantId: string, itemKey: string, decision: 'approved' | 'rejected', reason: string): Promise<{ review: Record<string, unknown>; publish_allowed: boolean; memory_warning?: string }>;
  audit(sessionId: string, tenantId: string): Promise<{ records: Array<{ conclusion: Record<string, unknown> }> }>;
  resume(sessionId: string, tenantId: string): Promise<{ resumed_events: number; status: string }>;
  openPath(filePath: string): Promise<{ ok: boolean; error?: string }>;
  revealPath(filePath: string): Promise<{ ok: boolean; error?: string }>;
  windowMinimize(): void;
  windowMaximize(): void;
  windowClose(): void;
}

declare global {
  interface Window {
    opc?: OpcBridge;
  }
}

export {};
