/**
 * 消息总线：进程内 EventEmitter（工具清单 §10.1：不启真进程）
 * 每条消息落 events 表，带 session_id + tenant_id，可用 trace 三件套定位。
 */
import { EventEmitter } from 'node:events';
import type { TraceRecord } from '@opc-agent/shared';
import { getDb, tx } from '../data/db.js';

export interface BusMessage {
  session_id: string;
  tenant_id: string;
  type: string;
  payload: unknown;
  at: string;
}

class SessionBus extends EventEmitter {
  private static instance: SessionBus | null = null;

  static get(): SessionBus {
    if (!SessionBus.instance) SessionBus.instance = new SessionBus();
    return SessionBus.instance;
  }

  emitEvent(sessionId: string, tenantId: string, type: string, payload: unknown): BusMessage {
    const msg: BusMessage = {
      session_id: sessionId,
      tenant_id: tenantId,
      type,
      payload,
      at: new Date().toISOString(),
    };
    tx(() => {
      getDb().sqlite
        .prepare('INSERT INTO events (session_id, tenant_id, type, payload, at) VALUES (?, ?, ?, ?, ?)')
        .run(msg.session_id, msg.tenant_id, msg.type, JSON.stringify(msg.payload), msg.at);
    });
    this.emit(type, msg);
    return msg;
  }

  /** 按 session 取事件（强制带 tenant 防泄漏） */
  eventsFor(sessionId: string, tenantId: string, limit = 200): BusMessage[] {
    const rows = getDb().sqlite
      .prepare('SELECT * FROM events WHERE session_id = ? AND tenant_id = ? ORDER BY id ASC LIMIT ?')
      .all(sessionId, tenantId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      session_id: String(r.session_id),
      tenant_id: String(r.tenant_id),
      type: String(r.type),
      payload: JSON.parse(String(r.payload)),
      at: String(r.at),
    }));
  }
}

/** 让 trace 类型在包内被引用，避免 tree-shaking 时类型丢失（T4 会用到） */
export type BusTraceHook = (trace: TraceRecord) => void;

export const bus = SessionBus.get();
