/**
 * T7 按步骤/条目的 checkpoint。
 * 同 key 只保留当前状态，另写 checkpoint-history.jsonl 留痕；
 * 状态只能沿阶段前进，人工 rejected 后重新生成必须使用新 item_key/version。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { getDb, tx } from '../data/db.js';
import { tenantDir } from '@opc-agent/shared';

export type CheckpointStatus =
  | 'generated' | 'audited' | 'written' | 'review_requested'
  | 'approved' | 'rejected' | 'delivered' | 'failed';

export interface CheckpointInput {
  step: 'marketing' | 'secretary' | 'dev' | 'audit' | 'review' | 'delivery';
  item_key: string;
  status: CheckpointStatus;
  content_sha256?: string | null;
  detail?: Record<string, unknown> | null;
}

const ORDER: Record<CheckpointStatus, number> = {
  generated: 10, audited: 20, written: 30, review_requested: 40,
  approved: 50, delivered: 60, rejected: 45, failed: 0,
};

export interface CheckpointRow {
  session_id: string; tenant_id: string; step: string; item_key: string;
  status: CheckpointStatus; content_sha256: string | null;
  detail: Record<string, unknown> | null; at: string;
}

export function writeCheckpointDetailed(
  sessionId: string,
  tenantId: string,
  input: CheckpointInput,
  options: { ignoreRegression?: boolean } = {},
): CheckpointRow {
  if (!/^[A-Za-z0-9._:-]{1,160}$/.test(input.item_key)) {
    throw new Error('E_CHECKPOINT_KEY_INVALID: item_key 只能包含字母数字点下划线冒号短横线');
  }
  const now = new Date().toISOString();
  const db = getDb().sqlite;
  const existing = db.prepare(`
    SELECT status FROM workflow_checkpoints
    WHERE session_id=? AND tenant_id=? AND step=? AND item_key=?
  `).get(sessionId, tenantId, input.step, input.item_key) as { status: string } | undefined;
  if (existing && ORDER[input.status] < ORDER[existing.status as CheckpointStatus]) {
    if (options.ignoreRegression && ['generated', 'audited'].includes(input.status)
      && !['approved', 'rejected', 'delivered'].includes(existing.status)) {
      return mapRow({
        ...existing, content_sha256: null, detail: null, at: now,
      });
    }
    throw new Error(`E_CHECKPOINT_REGRESSION: ${existing.status} 不能回退为 ${input.status}；重新生成请使用新 item_key/version`);
  }
  const detail = input.detail ? JSON.stringify(input.detail) : null;
  tx(() => {
    db.prepare(`
      INSERT INTO workflow_checkpoints
        (session_id, tenant_id, step, item_key, status, content_sha256, detail, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, tenant_id, step, item_key) DO UPDATE SET
        status=excluded.status, content_sha256=excluded.content_sha256,
        detail=excluded.detail, at=excluded.at
    `).run(sessionId, tenantId, input.step, input.item_key, input.status,
      input.content_sha256 ?? null, detail, now);
    // sessions.checkpoint 只存阶段摘要；精确恢复以 workflow_checkpoints 为准。
    db.prepare('UPDATE sessions SET checkpoint=?, updated_at=? WHERE session_id=? AND tenant_id=?')
      .run(`${input.step}:${input.item_key}:${input.status}`, now, sessionId, tenantId);
  });
  const row: CheckpointRow = {
    session_id: sessionId, tenant_id: tenantId, step: input.step, item_key: input.item_key,
    status: input.status, content_sha256: input.content_sha256 ?? null,
    detail: input.detail ?? null, at: now,
  };
  void appendHistory(row);
  return row;
}

export function getCheckpoint(sessionId: string, tenantId: string, step: string, itemKey: string): CheckpointRow | null {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM workflow_checkpoints WHERE session_id=? AND tenant_id=? AND step=? AND item_key=?
  `).get(sessionId, tenantId, step, itemKey) as Record<string, unknown> | undefined;
  return row ? mapRow(row) : null;
}

export function listCheckpoints(sessionId: string, tenantId: string): CheckpointRow[] {
  const rows = getDb().sqlite.prepare(`
    SELECT * FROM workflow_checkpoints WHERE session_id=? AND tenant_id=? ORDER BY id ASC
  `).all(sessionId, tenantId) as Array<Record<string, unknown>>;
  return rows.map(mapRow);
}

export function isStepComplete(sessionId: string, tenantId: string, step: string, itemKey: string, minimum: CheckpointStatus): boolean {
  const row = getCheckpoint(sessionId, tenantId, step, itemKey);
  return Boolean(row && ORDER[row.status] >= ORDER[minimum] && row.status !== 'failed');
}

function mapRow(r: Record<string, unknown>): CheckpointRow {
  let detail: Record<string, unknown> | null = null;
  try { detail = r.detail ? JSON.parse(String(r.detail)) : null; } catch { detail = null; }
  return {
    session_id: String(r.session_id), tenant_id: String(r.tenant_id),
    step: String(r.step), item_key: String(r.item_key),
    status: String(r.status) as CheckpointStatus,
    content_sha256: r.content_sha256 ? String(r.content_sha256) : null,
    detail, at: String(r.at),
  };
}

async function appendHistory(row: CheckpointRow): Promise<void> {
  try {
    const file = path.join(tenantDir(getDb().dataRoot, row.tenant_id), 'checkpoint-history.jsonl');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, JSON.stringify(row) + '\n', 'utf8');
  } catch {
    // SQLite 是恢复主依据；旁挂历史失败不阻断主链，但 trace 由调用方记录。
  }
}
