/**
 * T7 人工复核投递与决定。
 * 批准只代表“可由用户手动发布”，绝不调用平台/不自动 deliver。
 * 复核记录与文件均强制 session + tenant；决定必须带理由（批准也可留空模板，但打回必填）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { DomainEvent } from '@opc-agent/shared';
import { tenantReviewDir } from '@opc-agent/shared';
import { getDb, tx } from '../data/db.js';
import { guardPath } from '../tools/tools/guard.js';
import { tenantDir } from '@opc-agent/shared';
import { writeCheckpointDetailed } from '../session/checkpoint.js';
import { updateStatus } from '../session/session.js';
import { eventQueue } from '../trigger/queue.js';
import { writeTrace } from '../trace/tracer.js';
import { scanSensitiveText } from './audit/sensitive.js';

export interface ReviewRecord {
  session_id: string;
  tenant_id: string;
  item_key: string;
  artifact_path: string;
  review_path: string;
  content_sha256: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewer_reason: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export async function createReviewPackage(
  event: DomainEvent,
  manifestFiles: Array<{ path: string; type: string; bytes: number }>,
  auditHash: string,
): Promise<ReviewRecord[]> {
  const records: ReviewRecord[] = [];
  const reviewDir = tenantReviewDir(getDb().dataRoot, event.tenant_id, event.session_id);
  await fs.mkdir(reviewDir, { recursive: true });

  for (let i = 0; i < manifestFiles.length; i++) {
    const file = manifestFiles[i]!;
    const artifactPath = await guardPath(file.path, tenantDir(getDb().dataRoot, event.tenant_id));
    const content = await fs.readFile(artifactPath);
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    const itemKey = `seq${event.seq}-task${i + 1}-v1`;
    const base = path.basename(artifactPath).replace(/\.(md|txt)$/i, '');
    const reviewPath = path.join(reviewDir, `${base}.review.md`);
    const reviewBody = [
      `# 待人工复核 · ${base}`,
      '',
      '> 批准仅表示可由你手动复制发布；系统不会自动发布。',
      `> 审核结论哈希：${auditHash}`,
      `> 产物 SHA-256：${hash}`,
      '',
      '## 产物正文（只读副本）',
      '',
      content.toString('utf8'),
      '',
    ].join('\n');
    // wx：同版本重复投递不覆盖已经可能被用户批注的复核文件。
    await fs.writeFile(reviewPath, reviewBody, { encoding: 'utf8', flag: 'wx' }).catch(async (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const prior = await readReviewByItem(event.session_id, event.tenant_id, itemKey);
      if (!prior || prior.content_sha256 !== hash) throw new Error('E_REVIEW_CONFLICT: 同名复核文件已存在且内容不同');
    });

    const now = new Date().toISOString();
    const db = getDb().sqlite;
    tx(() => {
      db.prepare(`
        INSERT INTO reviews (session_id, tenant_id, item_key, artifact_path, review_path,
          content_sha256, status, reviewer_reason, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, 1, ?, ?)
        ON CONFLICT(session_id, tenant_id, item_key, version) DO NOTHING
      `).run(event.session_id, event.tenant_id, itemKey, artifactPath, reviewPath, hash, now, now);
    });
    const record = await readReviewByItem(event.session_id, event.tenant_id, itemKey);
    if (!record) throw new Error('E_REVIEW_CREATE_FAILED');
    records.push(record);
    writeCheckpointDetailed(event.session_id, event.tenant_id, {
      step: 'review', item_key: itemKey, status: 'review_requested', content_sha256: hash,
      detail: { review_path: reviewPath, artifact_path: artifactPath },
    });
  }

  updateStatus(event.session_id, event.tenant_id, 'awaiting_review');
  await eventQueue.enqueue({
    tenant_id: event.tenant_id, session_id: event.session_id,
    kind: 'review.requested', actor: 'system',
    payload: {
      dispatch_seq: event.seq,
      reviews: records.map((r) => ({
        item_key: r.item_key, review_path: r.review_path,
        artifact_path: r.artifact_path, content_sha256: r.content_sha256,
      })),
    },
  }, event.session_id);

  writeTrace({
    session_id: event.session_id, tenant_id: event.tenant_id, shard: 'review',
    tool: 'write_review', tier: 'specific',
    input: { dispatch_seq: event.seq, file_count: manifestFiles.length },
    output: { reviews: records.map((r) => ({ path: r.review_path, status: r.status })) },
    latency_ms: 0, ok: true,
  });
  return records;
}

export async function decideReview(
  sessionId: string,
  tenantId: string,
  itemKey: string,
  decision: 'approved' | 'rejected',
  reason: string,
): Promise<ReviewRecord> {
  if (decision === 'rejected' && !reason.trim()) {
    throw new Error('E_REVIEW_REASON_REQUIRED: 打回必须填写具体理由，供下次作业使用');
  }
  if (reason.length > 4000) throw new Error('E_REVIEW_REASON_TOO_LONG');
  if (scanSensitiveText(reason).length) {
    throw new Error('E_REVIEW_REASON_SENSITIVE: 复核理由含联系方式/凭据等敏感信息，禁止原样入库或转记忆');
  }
  const current = await readReviewByItem(sessionId, tenantId, itemKey);
  if (!current) throw new Error('E_REVIEW_NOT_FOUND');
  if (current.status !== 'pending') throw new Error(`E_REVIEW_ALREADY_DECIDED: 当前状态 ${current.status}`);
  // 决定前再次核对正式产物未被替换。
  const artifact = await fs.readFile(current.artifact_path);
  const actual = crypto.createHash('sha256').update(artifact).digest('hex');
  if (actual !== current.content_sha256) throw new Error('E_REVIEW_ARTIFACT_CHANGED: 正式产物哈希变化，禁止按旧结论决定');

  const now = new Date().toISOString();
  // 原子抢占：两个并发请求可能都通过上面的 pending 预检，但只有实际 UPDATE
  // 命中 1 行的请求才能写 checkpoint / 事件 / 记忆。不能用先查后更新的结果代替。
  const claim = getDb().sqlite.prepare(`
    UPDATE reviews SET status=?, reviewer_reason=?, updated_at=?
    WHERE session_id=? AND tenant_id=? AND item_key=? AND version=? AND status='pending'
  `).run(decision, reason.trim() || (decision === 'approved' ? '人工复核通过' : ''), now,
    sessionId, tenantId, itemKey, current.version);
  if (claim.changes !== 1) {
    const latest = await readReviewByItem(sessionId, tenantId, itemKey);
    throw new Error(`E_REVIEW_ALREADY_DECIDED: 当前状态 ${latest?.status ?? 'unknown'}`);
  }
  const updated = await readReviewByItem(sessionId, tenantId, itemKey);
  if (!updated || updated.status !== decision) throw new Error('E_REVIEW_DECISION_CONFLICT: 状态已被其他操作改变');

  writeCheckpointDetailed(sessionId, tenantId, {
    step: 'review', item_key: itemKey,
    status: decision === 'approved' ? 'approved' : 'rejected',
    content_sha256: current.content_sha256,
    detail: { reason: reason.trim(), review_path: current.review_path },
  });
  await eventQueue.enqueue({
    tenant_id: tenantId, session_id: sessionId,
    kind: decision === 'approved' ? 'audit.passed' : 'error.raised', actor: 'reviewer',
    payload: {
      review_decision: decision, item_key: itemKey,
      reason: reason.trim(), artifact_path: current.artifact_path,
      // approved 只允许人工发布；这里明确记录未调用任何 deliver。
      publish_allowed: false, manual_delivery_only: true,
    },
  }, sessionId);

  if (decision === 'rejected') updateStatus(sessionId, tenantId, 'failed');
  else {
    const pending = listReviewRows(sessionId, tenantId).some((r) => r.status === 'pending');
    if (!pending) updateStatus(sessionId, tenantId, 'awaiting_review');
  }
  return updated;
}

export async function readReviewByItem(sessionId: string, tenantId: string, itemKey: string): Promise<ReviewRecord | null> {
  const row = getDb().sqlite.prepare(`
    SELECT * FROM reviews WHERE session_id=? AND tenant_id=? AND item_key=?
    ORDER BY version DESC LIMIT 1
  `).get(sessionId, tenantId, itemKey) as Record<string, unknown> | undefined;
  return row ? mapReview(row) : null;
}

export function listReviewRows(sessionId: string, tenantId: string): ReviewRecord[] {
  const rows = getDb().sqlite.prepare(`
    SELECT * FROM reviews WHERE session_id=? AND tenant_id=? ORDER BY id ASC
  `).all(sessionId, tenantId) as Array<Record<string, unknown>>;
  return rows.map(mapReview);
}

function mapReview(r: Record<string, unknown>): ReviewRecord {
  return {
    session_id: String(r.session_id), tenant_id: String(r.tenant_id),
    item_key: String(r.item_key), artifact_path: String(r.artifact_path),
    review_path: String(r.review_path), content_sha256: String(r.content_sha256),
    status: String(r.status) as ReviewRecord['status'],
    reviewer_reason: r.reviewer_reason ? String(r.reviewer_reason) : null,
    version: Number(r.version), created_at: String(r.created_at), updated_at: String(r.updated_at),
  };
}
