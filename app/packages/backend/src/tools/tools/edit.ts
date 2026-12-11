/**
 * edit 工具（工具补全需求 v1.0 §4.1 / AC-3）
 * 精确字符串替换：默认唯一匹配，replace_all 可替换全部并校验期望次数。
 * 路径/产物/审核保护与 write 一致；失败不写文件，成功使用同目录临时文件 + rename。
 *
 * 幂等边界：只有同一 session 对同一文件、同一规范化编辑指令的成功记录，
 * 且当前文件仍等于该次编辑的结果时，才把 old_string 已消失识别为重放。
 * 不凭“new_string 存在”猜测，避免把另一次相同替换误判为已应用。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { diff as lineDiff } from 'node:util';
import type { ToolDefinition } from '@opc-agent/shared';
import { EditInput, EditOutput, tenantDir } from '@opc-agent/shared';
import { guardPath, MAX_FILE_BYTES } from './guard.js';
import { getDb } from '../../data/db.js';

interface In {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
  expected_occurrences?: number;
}

interface DiffSummary {
  lines_added: number;
  lines_removed: number;
}

interface Out {
  path: string;
  replaced: number;
  bytes_before: number;
  bytes_after: number;
  diff_summary: DiffSummary;
  idempotent?: boolean;
}

/** 跟随当前 SQLite 连接初始化；closeDb/initDb 重开后会在新库上重新建表。 */
let ledgerConnection: unknown = null;

export const tool: ToolDefinition<In, Out> = {
  name: 'edit',
  shard: 'tools',
  tier: 'specific',
  description: '按非空原文精确替换文件内容；默认要求唯一匹配，支持全部替换、次数校验和原子写入',
  inputSchema: EditInput,
  outputSchema: EditOutput,
  errors: [
    { code: 'E_PATH_OUT_OF_SCOPE', meaning: '路径不在当前租户允许目录内' },
    { code: 'E_NOT_FOUND', meaning: '文件不存在、不可读或不是普通文件' },
    { code: 'E_TOO_LARGE', meaning: '原文件或替换结果超过 5MB 上限' },
    { code: 'E_OLD_STRING_EMPTY', meaning: 'old_string 不能为空' },
    { code: 'E_NO_MATCH', meaning: 'old_string 在文件中零匹配，或无法确认是同一次编辑的幂等重放' },
    { code: 'E_MULTI_MATCH', meaning: '非 replace_all 时 old_string 出现多次，拒绝猜测位置' },
    { code: 'E_OCCURRENCE_MISMATCH', meaning: '实际出现次数与 expected_occurrences 不一致，文件未修改' },
    { code: 'E_ENCODING_INVALID', meaning: '文件不是合法 UTF-8 文本' },
    { code: 'E_ARTIFACT_USE_WRITE_ARTIFACT', meaning: '正式产物必须经 audit_check + write_artifact，禁止通用 edit 绕过' },
    { code: 'E_AUDIT_STORE_PROTECTED', meaning: '审核规则/记录/报告不能由通用 edit 修改；仅可改 audit/staging 草稿' },
    { code: 'E_WRITE_FAILED', meaning: '原子写入或重命名失败，原文件保持不变' },
  ],
  retryable: false,
  family: 'file',
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  approval: 'policy',
  exposures: ['agent', 'http', 'internal'],
  timeoutMs: 10_000,
  limits: { maxFileBytes: MAX_FILE_BYTES, expectedOccurrences: 100 },
  run: async (input, ctx) => {
    // 防御直接调用 tool.run 的旧路径；正常 invoke 还会做 draft-07 校验。
    if (typeof input.old_string !== 'string' || input.old_string.length === 0) {
      throw new Error('E_OLD_STRING_EMPTY: old_string 不能为空');
    }
    const replaceAll = input.replace_all === true;
    const expected = input.expected_occurrences;
    if (!replaceAll && expected !== undefined && expected !== 1) {
      throw new Error('E_OCCURRENCE_MISMATCH: 非 replace_all 时 expected_occurrences 必须为 1');
    }

    const root = tenantDir(getDb().dataRoot, ctx.tenantId);
    const target = await guardPath(input.path, root);
    assertWritableTarget(root, target);

    let stat;
    try { stat = await fs.stat(target); }
    catch { throw new Error('E_NOT_FOUND: 文件不存在或不可读'); }
    if (!stat.isFile()) throw new Error('E_NOT_FOUND: 目标不是普通文件');
    if (stat.size > MAX_FILE_BYTES) {
      throw new Error(`E_TOO_LARGE: 文件 ${stat.size} 字节超过上限 ${MAX_FILE_BYTES}`);
    }

    const beforeBuffer = await fs.readFile(target);
    assertUtf8(beforeBuffer);
    const before = beforeBuffer.toString('utf8');
    const bytesBefore = beforeBuffer.byteLength;
    const occurrences = countOccurrences(before, input.old_string);
    const ledgerKey = editLedgerKey(ctx.sessionId, target, input);
    const resultHash = sha256(before);

    if (occurrences === 0) {
      if (isConfirmedReplay(ctx.tenantId, ledgerKey, resultHash)) {
        return {
          path: target,
          replaced: 0,
          bytes_before: bytesBefore,
          bytes_after: bytesBefore,
          diff_summary: { lines_added: 0, lines_removed: 0 },
          idempotent: true,
        };
      }
      throw new Error('E_NO_MATCH: old_string 未匹配；只有同一编辑已成功应用且内容未被后续修改时才允许幂等重放');
    }

    if (!replaceAll && occurrences > 1) {
      throw new Error(`E_MULTI_MATCH: old_string 出现 ${occurrences} 次；如确需全部替换请设置 replace_all=true`);
    }
    if (expected !== undefined && occurrences !== expected) {
      throw new Error(`E_OCCURRENCE_MISMATCH: 实际匹配 ${occurrences} 次，期望 ${expected} 次；文件未修改`);
    }

    const after = replaceAll
      ? before.split(input.old_string).join(input.new_string)
      : replaceFirst(before, input.old_string, input.new_string);
    const afterBuffer = Buffer.from(after, 'utf8');
    if (afterBuffer.byteLength > MAX_FILE_BYTES) {
      throw new Error(`E_TOO_LARGE: 替换结果 ${afterBuffer.byteLength} 字节超过上限 ${MAX_FILE_BYTES}`);
    }
    // old_string === new_string 时内容不变；仍按精确命中返回 replaced，不制造写入。
    if (after === before) {
      const summary = { lines_added: 0, lines_removed: 0 };
      rememberAppliedEdit(ctx.sessionId, ctx.tenantId, ledgerKey, resultHash);
      return {
        path: target,
        replaced: occurrences,
        bytes_before: bytesBefore,
        bytes_after: bytesBefore,
        diff_summary: summary,
        idempotent: false,
      };
    }

    const summary = summarizeLineChanges(before, after);
    await atomicWrite(target, afterBuffer, stat.mode);
    rememberAppliedEdit(ctx.sessionId, ctx.tenantId, ledgerKey, sha256(after));

    return {
      path: target,
      replaced: occurrences,
      bytes_before: bytesBefore,
      bytes_after: afterBuffer.byteLength,
      diff_summary: summary,
      idempotent: false,
    };
  },
};

/** 与 write 相同的目录门禁；只依赖 edit 自身，避免修改 write.ts。 */
function assertWritableTarget(root: string, target: string): void {
  const artifactsRoot = path.join(root, 'artifacts');
  const artifactsRel = path.relative(artifactsRoot, target);
  if (artifactsRel === '' || (!artifactsRel.startsWith('..') && !path.isAbsolute(artifactsRel))) {
    throw new Error('E_ARTIFACT_USE_WRITE_ARTIFACT: 正式产物必须经 audit_check + write_artifact，禁止通用 edit 绕过');
  }

  const auditRoot = path.join(root, 'audit');
  const auditRel = path.relative(auditRoot, target);
  const insideAudit = auditRel === '' || (!auditRel.startsWith('..') && !path.isAbsolute(auditRel));
  const stagingRel = path.relative(path.join(auditRoot, 'staging'), target);
  const insideStaging = stagingRel === '' || (!stagingRel.startsWith('..') && !path.isAbsolute(stagingRel));
  if (insideAudit && !insideStaging) {
    throw new Error('E_AUDIT_STORE_PROTECTED: 审核规则/记录/报告不能由通用 edit 修改；仅可改 audit/staging 草稿');
  }
}

function countOccurrences(content: string, needle: string): number {
  let count = 0;
  let from = 0;
  while (from <= content.length - needle.length) {
    const index = content.indexOf(needle, from);
    if (index < 0) break;
    count++;
    from = index + needle.length;
  }
  return count;
}

function replaceFirst(content: string, needle: string, replacement: string): string {
  const index = content.indexOf(needle);
  if (index < 0) return content;
  return content.slice(0, index) + replacement + content.slice(index + needle.length);
}

function editLedgerKey(sessionId: string, target: string, input: In): string {
  const canonical = JSON.stringify([
    target,
    input.old_string,
    input.new_string,
    input.replace_all === true,
    input.expected_occurrences ?? null,
  ]);
  return crypto.createHash('sha256').update(`${sessionId}\0${canonical}`, 'utf8').digest('hex');
}

function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * 独立编辑回执表：不改公共 db.ts，避免与并行数据迁移互相影响。
 * key 已包含 session、规范化绝对路径和全部替换参数；不存 old/new 正文。
 */
function ensureLedger(): void {
  const { sqlite } = getDb();
  if (ledgerConnection === sqlite) return;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS edit_idempotency (
      ledger_key TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      result_sha256 TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_edit_idem_tenant_session
      ON edit_idempotency(tenant_id, session_id);
  `);
  ledgerConnection = sqlite;
}

function rememberAppliedEdit(
  sessionId: string,
  tenantId: string,
  ledgerKey: string,
  resultSha256: string,
): void {
  ensureLedger();
  getDb().sqlite.prepare(`
    INSERT INTO edit_idempotency (ledger_key, tenant_id, session_id, result_sha256, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(ledger_key) DO UPDATE SET
      result_sha256=excluded.result_sha256,
      updated_at=excluded.updated_at
  `).run(ledgerKey, tenantId, sessionId, resultSha256, new Date().toISOString());
}

function isConfirmedReplay(tenantId: string, ledgerKey: string, currentSha256: string): boolean {
  ensureLedger();
  const row = getDb().sqlite.prepare(`
    SELECT result_sha256 FROM edit_idempotency
    WHERE ledger_key = ? AND tenant_id = ?
  `).get(ledgerKey, tenantId) as { result_sha256: string } | undefined;
  return row?.result_sha256 === currentSha256;
}

/** 严格 UTF-8：拒绝非法序列与 UTF-16 文本，避免按错误编码改写文件。 */
function assertUtf8(buffer: Buffer): void {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try { decoder.decode(buffer); }
  catch { throw new Error('E_ENCODING_INVALID: 仅支持合法 UTF-8 文本文件'); }
}

/** 只输出增删行数，不保留任何 old/new 正文片段。 */
function summarizeLineChanges(before: string, after: string): DiffSummary {
  const beforeLines = splitLinesForDiff(before);
  const afterLines = splitLinesForDiff(after);
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const [operation, value] of lineDiff(beforeLines, afterLines)) {
    // node:util.diff 对数组：1 = actual(before) 中删除，-1 = expected(after) 中新增。
    if (operation === 1) linesRemoved += countLogicalLines(value);
    else if (operation === -1) linesAdded += countLogicalLines(value);
  }
  return { lines_added: linesAdded, lines_removed: linesRemoved };
}

function splitLinesForDiff(content: string): string[] {
  if (content === '') return [];
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function countLogicalLines(value: string): number {
  return value.split(/\r?\n/).length;
}

async function atomicWrite(target: string, content: Buffer, mode: number): Promise<void> {
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.edit-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let renamed = false;
  try {
    await fs.writeFile(temp, content, { encoding: 'utf8', flag: 'wx', mode });
    await fs.rename(temp, target);
    renamed = true;
  } catch (err) {
    throw new Error(`E_WRITE_FAILED: 原子写入失败，原文件未替换（${errorCode(err)}）`);
  } finally {
    if (!renamed) {
      try { await fs.rm(temp, { force: true }); } catch { /* 清理失败不覆盖原始写入错误 */ }
    }
  }
}

function errorCode(err: unknown): string {
  return err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : 'UNKNOWN';
}
