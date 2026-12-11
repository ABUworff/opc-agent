/**
 * owner_requests 的数据访问（老板收件箱：员工提问/通知）。
 *
 * 背景：`POST /api/platform/owner-requests/:id/respond` 原先在路由里直接拼 SELECT/UPDATE，
 * 属于「路由自己写业务 SQL」；这里把读写收进一个薄仓储，路由只负责鉴权、等待事件与响应，
 * 与其它写接口「路由 → 服务/仓储 → 表」的分层保持一致。
 *
 * 不变量：
 * - 所有查询都带 tenant_id：跨租户一律按「不存在」处理（E_OWNER_REQUEST_NOT_FOUND）；
 * - 幂等：已回答的请求再回答只返回既有答复（duplicate=true），不覆盖原答复、不改 responded_at；
 * - 状态迁移用条件 UPDATE `status='pending'` 守卫，并发回答只有一个能写入。
 */
import { getDb } from './db.js';

/** 老板答复入口的返回值：路由据此回响应，并决定是否再推进等待事件。 */
export interface OwnerRequestAnswer {
  request_id: string;
  status: 'responded';
  response: string;
  responded_at: string;
  /** true 表示这次没有再写库（此前已回答）。 */
  duplicate: boolean;
}

export interface OwnerRequestRow {
  id: string;
  tenant_id: string;
  status: string;
  response: string | null;
  responded_at: string | null;
  [key: string]: unknown;
}

export function getOwnerRequest(tenantId: string, requestId: string): OwnerRequestRow | null {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM owner_requests WHERE id = ? AND tenant_id = ?
  `).get(requestId, tenantId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    ...row,
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    status: String(row.status),
    response: row.response === null || row.response === undefined ? null : String(row.response),
    responded_at: row.responded_at === null || row.responded_at === undefined ? null : String(row.responded_at),
  };
}

/**
 * 记录老板答复。missing → E_OWNER_REQUEST_NOT_FOUND；已回答 → 既有答复（不重复写）；
 * 否则条件 UPDATE 落库。空答复按调用方错误处理（路由已校验，这里再兜一层）。
 */
export function respondOwnerRequest(tenantId: string, requestId: string, response: string): OwnerRequestAnswer {
  const answer = String(response ?? '').trim();
  if (!answer) throw new Error('E_SCHEMA_INVALID: response 长度必须为 1–4000');
  const current = getOwnerRequest(tenantId, requestId);
  if (!current) throw new Error('E_OWNER_REQUEST_NOT_FOUND');
  if (current.status === 'responded') {
    return {
      request_id: current.id, status: 'responded',
      response: current.response ?? answer, responded_at: current.responded_at ?? new Date().toISOString(),
      duplicate: true,
    };
  }
  const at = new Date().toISOString();
  const update = getDb().sqlite.prepare(`
    UPDATE owner_requests SET status = 'responded', response = ?, responded_at = ?
    WHERE id = ? AND tenant_id = ? AND status = 'pending'
  `).run(answer, at, requestId, tenantId);
  if (update.changes === 0) {
    // 并发回答：别人先写成功，按幂等语义返回既有答复。
    const fresh = getOwnerRequest(tenantId, requestId);
    if (!fresh) throw new Error('E_OWNER_REQUEST_NOT_FOUND');
    return {
      request_id: fresh.id, status: 'responded',
      response: fresh.response ?? answer, responded_at: fresh.responded_at ?? at,
      duplicate: true,
    };
  }
  return { request_id: requestId, status: 'responded', response: answer, responded_at: at, duplicate: false };
}
