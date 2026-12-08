/**
 * 路径与隔离契约（方案 v2.1 §4.2：tenant_id 字段 + 独立数据目录双保险）
 * 所有路径函数在 shared 层集中定义，避免各分片各自拼路径导致隔离被绕过。
 */
import path from 'node:path';

/** 应用数据根目录：相对 app/ 的 data/ */
export const DEFAULT_DATA_ROOT = path.resolve(process.cwd(), 'data');

export function tenantDir(dataRoot: string, tenantId: string): string {
  return path.join(dataRoot, 'tenants', tenantId);
}

export function tenantArtifactsDir(dataRoot: string, tenantId: string, sessionId?: string): string {
  const root = path.join(tenantDir(dataRoot, tenantId), 'artifacts');
  // T7：不同 session 的事件 seq 都从 1 开始，必须再按 session 分目录，
  // 否则同租户第二个 session 会复用第一个 session 的 seq3-task1 文件名。
  return sessionId ? path.join(root, sessionId) : root;
}

export function tenantReviewDir(dataRoot: string, tenantId: string, sessionId?: string): string {
  const root = path.join(tenantDir(dataRoot, tenantId), 'review');
  return sessionId ? path.join(root, sessionId) : root;
}

export function tenantMemoryDir(dataRoot: string, tenantId: string): string {
  return path.join(tenantDir(dataRoot, tenantId), 'memory');
}

/** T5：规则/样例/审核结论；与 memory、artifacts 分目录 */
export function tenantPlansDir(dataRoot: string, tenantId: string, sessionId?: string): string {
  const root = path.join(tenantDir(dataRoot, tenantId), 'plans');
  return sessionId ? path.join(root, sessionId) : root;
}

export function tenantAuditDir(dataRoot: string, tenantId: string): string {
  return path.join(tenantDir(dataRoot, tenantId), 'audit');
}

/** T5：待审草稿。正式 artifacts 只能在审核通过后由 write_artifact 写入 */
export function tenantAuditStagingDir(dataRoot: string, tenantId: string, sessionId?: string): string {
  const root = path.join(tenantAuditDir(dataRoot, tenantId), 'staging');
  return sessionId ? path.join(root, sessionId) : root;
}

/** T5：审核报告（不含敏感原文，仅证据位置/哈希） */
export function tenantAuditReportsDir(dataRoot: string, tenantId: string): string {
  return path.join(tenantAuditDir(dataRoot, tenantId), 'reports');
}

export function dbPath(dataRoot: string): string {
  return path.join(dataRoot, 'opc-agent.db');
}

export function traceJsonlPath(dataRoot: string, sessionId: string): string {
  return path.join(dataRoot, 'traces', `${sessionId}.jsonl`);
}

/**
 * 双重路径校验：resolve + realpath 语义（工具清单 §1 / 安全红线 5）
 * 纯函数版只做词法解析；真实 realpath 校验在 backend 写工具里做。
 */
export function assertInside(root: string, target: string): string {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`E_PATH_OUT_OF_SCOPE: ${target} 不在允许目录 ${resolvedRoot} 内`);
  }
  return resolvedTarget;
}
