/**
 * 租户隔离：tenant_id 字段 + 独立物理目录双保险（方案 v2.1 §4.2）
 * 硬规矩：所有查询强制带 tenant_id；任何跨租户读取必须显式拒绝。
 */
import path from 'node:path';
import { tenantDir, tenantArtifactsDir, tenantReviewDir, tenantMemoryDir, assertInside } from '@opc-agent/shared';
import { ensureDir, getDb, isInside, provisionTenant } from './db.js';

export interface TenantInfo {
  tenant_id: string;
  data_dir: string;
  dirs: {
    artifacts: string;
    review: string;
    memory: string;
  };
}

/** 占位租户：账号体系未启用前由系统分配 */
export function ensureTenant(dataRoot: string, tenantId: string): TenantInfo {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) {
    throw new Error(`E_TENANT_ID_INVALID: 非法 tenant_id "${tenantId}"`);
  }
  const root = tenantDir(dataRoot, tenantId);
  const artifacts = tenantArtifactsDir(dataRoot, tenantId);
  const review = tenantReviewDir(dataRoot, tenantId);
  const memory = tenantMemoryDir(dataRoot, tenantId);
  for (const dir of [root, artifacts, review, memory]) ensureDir(dir);

  // 新租户首次使用时幂等补齐 owner 与内置员工；旧租户在 initDb 迁移时补齐。
  provisionTenant(getDb().sqlite, tenantId);
  return { tenant_id: tenantId, data_dir: root, dirs: { artifacts, review, memory } };
}

/** 校验 target 是否在该租户目录内，防 ../ 穿越与跨租户读取 */
export function assertTenantPath(dataRoot: string, tenantId: string, target: string): string {
  const root = tenantDir(dataRoot, tenantId);
  const resolved = assertInside(root, target);
  if (!isInside(root, resolved)) {
    throw new Error(`E_CROSS_TENANT: 路径越出租户 ${tenantId} 目录`);
  }
  return resolved;
}

/** 强制带 tenant 的 trace 查询（防跨租户泄漏） */
export function queryTracesByTenant(tenantId: string, limit: number): Array<Record<string, unknown>> {
  const { sqlite } = getDb();
  return sqlite
    .prepare('SELECT * FROM traces WHERE tenant_id = ? ORDER BY at DESC, id DESC LIMIT ?')
    .all(tenantId, limit) as Array<Record<string, unknown>>;
}
