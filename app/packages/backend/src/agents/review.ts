/**
 * T7 人工复核投递与决定。
 * 批准只代表“可由用户手动发布”，绝不调用平台/不自动 deliver。
 * 复核记录与文件均强制 session + tenant；决定必须带理由（批准也可留空模板，但打回必填）。
 *
 * M9：复核包创建必须可重放。
 * - 文件 → 记录 → checkpoint → review.requested 每一步都可能中断，重放要能从任一状态恢复，
 *   同内容文件/记录复用而不是报冲突；review.requested 按派活去重，全链最多一条。
 * - 已批准/打回的复核重放不得回退 checkpoint/session 状态，也不得重复投递。
 * - item_key 以 dev 写入 checkpoint 为准（派活 seq + task_index），dev/audit/review 同源。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { DomainEvent, ArtifactManifest } from '@opc-agent/shared';
import { tenantReviewDir, tenantArtifactsDir } from '@opc-agent/shared';
import { getDb } from '../data/db.js';
import { guardPath } from '../tools/tools/guard.js';
import { writeCheckpointDetailed, getCheckpoint, listCheckpoints } from '../session/checkpoint.js';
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

/** 这些状态表示人工已决定，重放不得回退到 review_requested。 */
const DECIDED_STATUSES = new Set(['approved', 'rejected', 'delivered']);

export async function createReviewPackage(
  event: DomainEvent,
  manifest: ArtifactManifest,
  auditHash: string,
): Promise<ReviewRecord[]> {
  const { dataRoot } = getDb();
  if (manifest.session_id !== event.session_id || manifest.tenant_id !== event.tenant_id) {
    throw new Error('E_REVIEW_MANIFEST_SCOPE: 产物 manifest 不属于当前 session/tenant，禁止跨 session 复核');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('E_REVIEW_MANIFEST_INVALID: 复核包缺少产物文件清单');
  }

  const reviewDir = tenantReviewDir(dataRoot, event.tenant_id, event.session_id);
  const artifactsDir = tenantArtifactsDir(dataRoot, event.tenant_id, event.session_id);
  await fs.mkdir(reviewDir, { recursive: true });

  const records: ReviewRecord[] = [];
  const seenItemKeys = new Set<string>();
  let recoveredRecords = 0;

  for (const file of manifest.files) {
    if (!file || typeof file.path !== 'string' || !file.path) {
      throw new Error('E_REVIEW_ARTIFACT_INVALID: manifest.files 缺少合法 path');
    }
    // 正式产物只能位于本 session 的 artifacts 目录；guardPath 含 realpath 防符号链接逃逸。
    const artifactPath = await guardPath(file.path, artifactsDir);
    const stat = await fs.stat(artifactPath).catch(() => null);
    if (!stat?.isFile()) {
      throw new Error(`E_REVIEW_ARTIFACT_MISSING: 产物不存在或不是文件 ${artifactPath}`);
    }
    const content = await fs.readFile(artifactPath);
    const hash = crypto.createHash('sha256').update(content).digest('hex');

    // item_key 不复用复核事件 seq：dev/audit 用派活 seq + task_index。
    // 绑定必须同时匹配「realpath 后的产物路径 + 内容哈希 + 正确派活关系」，
    // 否则同批同内容的不同 task 会被误绑到同一个 key。
    const itemKey = await findDevItemKey(event.session_id, event.tenant_id, event.seq, artifactPath, hash);
    if (seenItemKeys.has(itemKey)) {
      throw new Error(`E_REVIEW_ITEM_KEY_DUPLICATE: 同一次复核出现重复 item_key ${itemKey}`);
    }
    seenItemKeys.add(itemKey);

    const base = path.basename(artifactPath).replace(/\.(md|txt)$/i, '');
    const reviewPath = path.join(reviewDir, `${base}.review.md`);
    const reviewBody = buildReviewBody(base, auditHash, hash, content);

    let record = await readReviewByItem(event.session_id, event.tenant_id, itemKey);
    if (record && record.content_sha256 !== hash) {
      throw new Error('E_REVIEW_CONFLICT: 同名复核记录已存在且内容不同');
    }
    if (await fileExists(reviewPath)) {
      // 文件可能来自“写完文件、记录未落”的中断；同内容就复用，绝不覆盖用户批注。
      await assertReviewFileMatches(reviewPath, hash);
    } else {
      await fs.writeFile(reviewPath, reviewBody, { encoding: 'utf8', flag: 'wx' }).catch(async (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        await assertReviewFileMatches(reviewPath, hash);
      });
    }

    if (!record) {
      const now = new Date().toISOString();
      getDb().sqlite.prepare(`
        INSERT INTO reviews (session_id, tenant_id, item_key, artifact_path, review_path,
          content_sha256, status, reviewer_reason, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, 1, ?, ?)
        ON CONFLICT(session_id, tenant_id, item_key, version) DO NOTHING
      `).run(event.session_id, event.tenant_id, itemKey, artifactPath, reviewPath, hash, now, now);
      recoveredRecords++;
    }
    record = await readReviewByItem(event.session_id, event.tenant_id, itemKey);
    if (!record) throw new Error('E_REVIEW_CREATE_FAILED');
    if (record.content_sha256 !== hash) {
      throw new Error('E_REVIEW_CONFLICT: 复核记录内容哈希与产物不一致');
    }

    // 已批准/打回后重放只复用记录，禁止写回 review_requested（会触发 checkpoint 回退）。
    const priorCheckpoint = getCheckpoint(event.session_id, event.tenant_id, 'review', itemKey);
    if (!priorCheckpoint || !DECIDED_STATUSES.has(priorCheckpoint.status)) {
      writeCheckpointDetailed(event.session_id, event.tenant_id, {
        step: 'review', item_key: itemKey, status: 'review_requested', content_sha256: hash,
        detail: { review_path: reviewPath, artifact_path: artifactPath },
      });
    }
    records.push(record);
  }

  // 人工已决定的复核拥有 session 状态；重放不得把 failed/approved 回写成 awaiting_review。
  const allRows = listReviewRows(event.session_id, event.tenant_id);
  if (!allRows.some((r) => r.status !== 'pending')) {
    updateStatus(event.session_id, event.tenant_id, 'awaiting_review');
  } else if (allRows.some((r) => r.status === 'rejected')) {
    updateStatus(event.session_id, event.tenant_id, 'failed');
  } else {
    updateStatus(event.session_id, event.tenant_id, 'awaiting_review');
  }

  const alreadyRequested = hasReviewRequested(event.session_id, event.tenant_id, event.seq);
  if (!alreadyRequested) {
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
  }

  writeTrace({
    session_id: event.session_id, tenant_id: event.tenant_id, shard: 'review',
    tool: 'write_review', tier: 'specific',
    input: { dispatch_seq: event.seq, file_count: manifest.files.length },
    output: {
      reviews: records.map((r) => ({ item_key: r.item_key, status: r.status })),
      recovered_records: recoveredRecords,
      review_requested_reused: alreadyRequested,
    },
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

/**
 * 按「realpath 后的产物路径 + 内容哈希 + 正确派活关系」回查本 session 的 dev 写入 checkpoint。
 * checkpoint 的 item_key 形如 seq<dispatch_seq>-task<task_index>-v1；
 * 只接受派活 seq 早于本次复核事件的记录，避免把别的派活/别的 session 绑进来。
 * 候选必须恰好一个：0 个（没有 dev 写入证据）或 >1 个（同路径同内容出现多个 key）都 fail-closed。
 */
async function findDevItemKey(
  sessionId: string,
  tenantId: string,
  reviewSeq: number,
  artifactPath: string,
  contentHash: string,
): Promise<string> {
  const candidates: string[] = [];
  for (const checkpoint of listCheckpoints(sessionId, tenantId)) {
    if (checkpoint.step !== 'dev' || checkpoint.status !== 'written') continue;
    if (checkpoint.content_sha256 !== contentHash) continue;
    const match = /^seq(\d+)-task\d+-v1$/.exec(checkpoint.item_key);
    if (!match || Number(match[1]) >= reviewSeq) continue;
    const detailPath = checkpoint.detail?.path;
    if (typeof detailPath !== 'string') continue;
    const realDetailPath = await fs.realpath(detailPath).catch(() => null);
    if (!realDetailPath || !samePath(realDetailPath, artifactPath)) continue;
    candidates.push(checkpoint.item_key);
  }
  if (candidates.length === 0) {
    throw new Error(
      `E_REVIEW_ITEM_KEY_UNBOUND: 产物 ${path.basename(artifactPath)} 没有本 session 的 dev 写入 checkpoint，禁止绑定`,
    );
  }
  if (candidates.length > 1) {
    throw new Error(
      `E_REVIEW_ITEM_KEY_AMBIGUOUS: 产物 ${path.basename(artifactPath)} 命中多个 dev 写入 checkpoint（${candidates.join(', ')}），禁止绑定`,
    );
  }
  return candidates[0]!;
}

/** Windows 路径大小写不敏感；两侧都来自 guardPath/realpath，语义上应完全一致。 */
function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** review.requested 按派活 seq 去重：崩溃重放不得重复投递。 */
function hasReviewRequested(sessionId: string, tenantId: string, dispatchSeq: number): boolean {
  return eventQueue.list(sessionId, tenantId, 10_000).some((event) => {
    if (event.kind !== 'review.requested') return false;
    const payload = event.payload as { dispatch_seq?: unknown };
    return Number(payload?.dispatch_seq) === dispatchSeq;
  });
}

function buildReviewBody(base: string, auditHash: string, hash: string, content: Buffer): string {
  return [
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
}

async function fileExists(target: string): Promise<boolean> {
  try { await fs.access(target); return true; } catch { return false; }
}

/** 已存在的复核文件只有在确实是同一产物时才允许复用（保留用户批注，不重写）。 */
async function assertReviewFileMatches(reviewPath: string, hash: string): Promise<void> {
  const body = await fs.readFile(reviewPath, 'utf8').catch(() => null);
  if (body === null || !body.includes(`产物 SHA-256：${hash}`)) {
    throw new Error(`E_REVIEW_CONFLICT: 已有复核文件与当前产物哈希不一致 ${reviewPath}`);
  }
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
