/**
 * write 工具（工具清单 §4.2）——写类，retryable=false，绝不重试
 * 幂等判重：session_id + 目标路径 + 内容 hash 已写过 → 返回已有结果，不重复写。
 * create 模式文件已存在 → E_EXISTS（不覆盖）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ToolDefinition } from '@opc-agent/shared';
import { WriteInput, WriteOutput } from '@opc-agent/shared';
import { guardPath } from './guard.js';
import { tenantDir } from '@opc-agent/shared';
import { getDb, tx } from '../../data/db.js';

interface In { path: string; content: string; mode?: 'create' | 'overwrite' | 'append' }
interface Out { path: string; bytes: number; created: boolean; idempotent?: boolean }

/** 幂等台账：session_id + 绝对目标路径 → 内容 hash（进程内；T7 可持久化） */
const idempotencyLedger = new Map<string, string>();

function ledgerKey(sessionId: string, target: string): string {
  return `${sessionId}::${target}`;
}
function hash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export const tool: ToolDefinition<In, Out> = {
  name: 'write',
  shard: 'tools',
  tier: 'specific',
  description: '写文本文件（create/overwrite/append），路径限定 dataRoot 内，写类不重试且幂等',
  inputSchema: WriteInput,
  outputSchema: WriteOutput,
  errors: [
    { code: 'E_PATH_OUT_OF_SCOPE', meaning: '路径不在允许目录内' },
    { code: 'E_EXISTS', meaning: 'create 模式下文件已存在' },
    { code: 'E_IDEMPOTENT_CONFLICT', meaning: '同 session+路径已写过不同内容' },
    { code: 'E_ARTIFACT_USE_WRITE_ARTIFACT', meaning: '正式产物必须经 audit_check + write_artifact，禁止通用 write 绕过' },
    { code: 'E_AUDIT_STORE_PROTECTED', meaning: '审核规则/记录/报告只能由审核分片写入，通用 write 仅可写 audit/staging' },
  ],
  retryable: false,
  family: 'file',
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  approval: 'policy',
  rateLimit: { per_minute: 120, concurrency: 2 },
  timeoutMs: 30_000,
  exposures: ['agent', 'http', 'internal'],
  permissions: ['fs.write'],
  limits: { max_bytes: 25 * 1024 * 1024 },
  run: async (input, ctx) => {
    const root = tenantDir(getDb().dataRoot, ctx.tenantId);
    const target = await guardPath(input.path, root);
    const rel = path.relative(path.join(root, 'artifacts'), target);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new Error('E_ARTIFACT_USE_WRITE_ARTIFACT: 正式产物必须经 audit_check + write_artifact，禁止通用 write 绕过');
    }
    const auditRoot = path.join(root, 'audit');
    const auditRel = path.relative(auditRoot, target);
    const insideAudit = auditRel === '' || (!auditRel.startsWith('..') && !path.isAbsolute(auditRel));
    const stagingRoot = path.join(auditRoot, 'staging');
    const stagingRel = path.relative(stagingRoot, target);
    const insideStaging = stagingRel === '' || (!stagingRel.startsWith('..') && !path.isAbsolute(stagingRel));
    if (insideAudit && !insideStaging) {
      throw new Error('E_AUDIT_STORE_PROTECTED: 审核规则/记录/报告不能由通用 write 修改；仅可写 audit/staging 草稿');
    }
    const mode = input.mode ?? 'create';
    const digest = hash(input.content);
    const key = ledgerKey(ctx.sessionId, target);
    const priorRow = getDb().sqlite.prepare(
      'SELECT content_sha256 FROM write_idempotency WHERE session_id = ? AND path = ?'
    ).get(ctx.sessionId, target) as { content_sha256: string } | undefined;
    const prior = priorRow?.content_sha256 ?? idempotencyLedger.get(key);

    // 幂等命中：同内容且文件仍存在才直接返回；文件丢失时允许重建。
    if (prior === digest && await exists(target)) {
      const bytes = Buffer.byteLength(input.content, 'utf8');
      return { path: target, bytes, created: false, idempotent: true };
    }
    // 同 session+路径写过不同内容 → 冲突，拒绝（防重复产物内容漂移）
    if (prior !== undefined && prior !== digest) {
      throw new Error('E_IDEMPOTENT_CONFLICT: 同一 session+路径已写过不同内容');
    }

    await fs.mkdir(path.dirname(target), { recursive: true });
    let created = false;
    if (mode === 'create') {
      try {
        await fs.writeFile(target, input.content, { encoding: 'utf8', flag: 'wx' });
        created = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('E_EXISTS: create 模式下文件已存在');
        }
        throw err;
      }
    } else if (mode === 'overwrite') {
      created = !await exists(target);
      await fs.writeFile(target, input.content, 'utf8');
    } else {
      await fs.appendFile(target, input.content, 'utf8');
    }

    idempotencyLedger.set(key, digest);
    tx(() => {
      getDb().sqlite.prepare(`
        INSERT INTO write_idempotency (session_id, tenant_id, path, content_sha256, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id, path) DO UPDATE SET
          content_sha256=excluded.content_sha256, updated_at=excluded.updated_at
      `).run(ctx.sessionId, ctx.tenantId, target, digest, new Date().toISOString());
    });
    const bytes = Buffer.byteLength(input.content, 'utf8');
    return { path: target, bytes, created, idempotent: false };
  },
};

async function exists(p: string): Promise<boolean> {
  try { await fs.access(p); return true; } catch { return false; }
}

/** 测试/重置用：清空幂等台账 */
export function resetWriteLedger(): void {
  idempotencyLedger.clear();
}

/** 仅供 smoke 读取 dataRoot 一致性断言 */
export function writeDataRoot(): string {
  return getDb().dataRoot;
}
