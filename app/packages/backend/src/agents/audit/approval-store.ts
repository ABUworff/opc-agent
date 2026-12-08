/**
 * 审核结论与通过记录持久化（T5）。
 * 存在租户 audit/records/<session_id>.json；通用 write 禁止写 audit/，
 * write_artifact 只通过本模块核验，不接受调用方自报 passed。
 *
 * 不新增业务实体 id：记录以 session_id 归档，以 conclusion_hash 区分版本。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AuditApproval, AuditConclusion } from '@opc-agent/shared';
import { tenantAuditDir } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';
import { sha256 } from './rules.js';

export interface StoredAuditRecord {
  conclusion: AuditConclusion;
  approval: AuditApproval | null;
}

interface RecordFile {
  schema: 'opc-audit-records-v1';
  session_id: string;
  records: StoredAuditRecord[];
}

const queues = new Map<string, Promise<void>>();

export async function saveAuditRecord(
  tenantId: string,
  sessionId: string,
  record: StoredAuditRecord,
): Promise<void> {
  const file = recordPath(tenantId, sessionId);
  const key = file.toLowerCase();
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const current = await readRecordFile(file, sessionId);
    const hash = record.approval?.conclusion_hash ?? sha256(JSON.stringify(record.conclusion));
    const checkedAt = record.conclusion.checked_at;
    const filtered = current.records.filter((r) => {
      const sameConclusion = sha256(JSON.stringify(r.conclusion)) === hash
        || r.approval?.conclusion_hash === hash;
      // checked_at 相同才视为同一次审核重试；不同时间的结论全部保留为证据。
      const sameAttempt = r.conclusion.checked_at === checkedAt;
      return !(sameConclusion && sameAttempt);
    });
    filtered.push(record);
    // 仅保留最近 100 次审核证据；正式报告按 session 保留最新结论，避免长期无限增长。
    const bounded = filtered.slice(-100);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ schema: 'opc-audit-records-v1', session_id: sessionId, records: bounded }, null, 2), 'utf8');
    await fs.rename(tmp, file);
  });
  queues.set(key, next);
  try { await next; } finally { if (queues.get(key) === next) queues.delete(key); }
}

export async function listAuditRecords(tenantId: string, sessionId: string): Promise<StoredAuditRecord[]> {
  return (await readRecordFile(recordPath(tenantId, sessionId), sessionId)).records;
}

export async function latestAuditRecord(tenantId: string, sessionId: string): Promise<StoredAuditRecord | null> {
  const records = await listAuditRecords(tenantId, sessionId);
  return records.length ? records[records.length - 1]! : null;
}

export interface ApprovalQuery {
  planHash: string;
  dispatchSeq: number | null;
  finalPath: string;
  contentHash: string;
}

export async function findValidApproval(
  tenantId: string,
  sessionId: string,
  query: ApprovalQuery,
): Promise<{ approval: AuditApproval; conclusion: AuditConclusion } | null> {
  const records = await listAuditRecords(tenantId, sessionId);
  const now = Date.now();
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    const a = record.approval;
    const c = record.conclusion;
    if (!a || a.verdict !== 'pass' || !c.passed || c.verdict !== 'pass') continue;
    if (a.session_id !== sessionId || a.tenant_id !== tenantId) continue;
    if (a.plan_sha256 !== query.planHash) continue;
    if (a.dispatch_seq !== query.dispatchSeq) continue;
    if (a.content_hashes[query.finalPath] !== query.contentHash) continue;
    if (Date.parse(a.expires_at) <= now) continue;
    if (a.conclusion_hash !== sha256(JSON.stringify(c))) continue;
    if (!c.artifacts.some((x) => x.final_path === query.finalPath && x.sha256 === query.contentHash)) continue;
    return { approval: a, conclusion: c };
  }
  return null;
}

function recordPath(tenantId: string, sessionId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    throw new Error('E_SESSION_ID_INVALID: session_id 不能用于审核记录文件名');
  }
  const { dataRoot } = getDb();
  return path.join(tenantAuditDir(dataRoot, tenantId), 'records', `${sessionId}.json`);
}

async function readRecordFile(file: string, sessionId: string): Promise<RecordFile> {
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { schema: 'opc-audit-records-v1', session_id: sessionId, records: [] };
    }
    throw new Error('E_AUDIT_RECORD_READ_FAILED: 审核记录存在但不可读，fail-closed');
  }
  try {
    const parsed = JSON.parse(raw) as RecordFile;
    if (parsed.schema !== 'opc-audit-records-v1' || parsed.session_id !== sessionId || !Array.isArray(parsed.records)) {
      throw new Error('bad schema');
    }
    return parsed;
  } catch {
    throw new Error('E_AUDIT_RECORD_CORRUPT: 审核记录损坏，fail-closed');
  }
}

/** 供审计报告/API 使用：结论哈希与持久化算法一致 */
export function conclusionHash(conclusion: AuditConclusion): string {
  return sha256(JSON.stringify(conclusion));
}
