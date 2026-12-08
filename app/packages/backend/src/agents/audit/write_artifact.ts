/**
 * write_artifact 业务工具（开发分片）。
 * RULES.md §3：写正式产物前必须有同 session、同方案、同派活、同内容哈希的 audit pass。
 * 本工具重新读取草稿并核验，不信任调用方传入的 passed 布尔值。
 * 写类不重试；同内容幂等返回，不重复覆盖。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolDefinition } from '@opc-agent/shared';
import { WriteArtifactInputSchema, WriteArtifactOutputSchema } from '@opc-agent/shared';
import { tenantArtifactsDir, tenantAuditDir, tenantDir } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';
import { guardPath } from '../../tools/tools/guard.js';
import { findValidApproval } from './approval-store.js';
import { sha256 } from './rules.js';

interface In {
  plan_path: string;
  dispatch_seq: number;
  draft_path: string;
  final_path: string;
  content_sha256: string;
}
interface Out {
  path: string; bytes: number; created: boolean;
  idempotent?: boolean; audit_conclusion_hash: string;
}

export const tool: ToolDefinition<In, Out> = {
  name: 'write_artifact',
  shard: 'dev',
  tier: 'specific',
  description: '凭同内容哈希的有效 audit pass 将待审草稿写成正式产物；无审核/内容漂移/跨租户均拒绝',
  inputSchema: WriteArtifactInputSchema,
  outputSchema: WriteArtifactOutputSchema,
  errors: [
    { code: 'E_AUDIT_APPROVAL_REQUIRED', meaning: '没有匹配的有效审核通过记录' },
    { code: 'E_AUDIT_CONTENT_MISMATCH', meaning: '草稿内容与送审哈希不一致' },
    { code: 'E_AUDIT_PATH_INVALID', meaning: '草稿或正式产物路径不符合租户分片约束' },
    { code: 'E_EXISTS', meaning: '正式产物已存在且不是同一内容' },
  ],
  retryable: false,
  run: async (input, ctx) => {
    const { dataRoot } = getDb();
    const tenantRoot = tenantDir(dataRoot, ctx.tenantId);
    const planPath = await guardPath(path.resolve(input.plan_path), tenantRoot);
    const draftPath = await guardPath(path.resolve(input.draft_path), tenantRoot);
    const finalPath = await guardPath(path.resolve(input.final_path), tenantRoot);
    const stagingDir = path.join(tenantAuditDir(dataRoot, ctx.tenantId), 'staging', ctx.sessionId);
    const artifactsDir = tenantArtifactsDir(dataRoot, ctx.tenantId, ctx.sessionId);
    if (path.dirname(draftPath) !== stagingDir) {
      throw new Error('E_AUDIT_PATH_INVALID: 草稿不在本租户 audit/staging');
    }
    if (path.dirname(finalPath) !== artifactsDir) {
      throw new Error('E_AUDIT_PATH_INVALID: 正式产物不在本租户 artifacts');
    }

    let draft: string;
    let plan: string;
    try {
      [draft, plan] = await Promise.all([fs.readFile(draftPath, 'utf8'), fs.readFile(planPath, 'utf8')]);
    } catch {
      throw new Error('E_AUDIT_DRAFT_OR_PLAN_MISSING: 草稿或方案不存在，fail-closed');
    }
    const actualHash = sha256(draft);
    if (actualHash !== input.content_sha256) {
      throw new Error('E_AUDIT_CONTENT_MISMATCH: 当前草稿哈希与提交值不一致，禁止写入');
    }

    const approval = await findValidApproval(ctx.tenantId, ctx.sessionId, {
      planHash: sha256(plan),
      dispatchSeq: input.dispatch_seq,
      finalPath,
      contentHash: actualHash,
    });
    if (!approval) {
      throw new Error('E_AUDIT_APPROVAL_REQUIRED: 无同方案/派活/路径/内容的有效审核通过记录');
    }

    await fs.mkdir(path.dirname(finalPath), { recursive: true });
    let existing: string | null = null;
    try { existing = await fs.readFile(finalPath, 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (existing !== null) {
      if (sha256(existing) === actualHash) {
        return {
          path: finalPath, bytes: Buffer.byteLength(existing, 'utf8'),
          created: false, idempotent: true,
          audit_conclusion_hash: approval.approval.conclusion_hash,
        };
      }
      throw new Error('E_EXISTS: 正式产物已存在且内容不同，禁止覆盖已审计版本');
    }

    // wx：正式产物只能新建；即使并发也不覆盖已有文件。
    await fs.writeFile(finalPath, draft, { encoding: 'utf8', flag: 'wx' });
    return {
      path: finalPath,
      bytes: Buffer.byteLength(draft, 'utf8'),
      created: true,
      idempotent: false,
      audit_conclusion_hash: approval.approval.conclusion_hash,
    };
  },
};
