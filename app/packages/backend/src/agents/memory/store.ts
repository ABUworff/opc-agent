/**
 * T6 记忆存储：memory agent 独占写入；其他 agent 只读。
 * SQLite 当前版本 + tenants/<tenant>/memory/<category>.jsonl 版本留痕。
 * 写入前：类别白名单 → key/值长度 → 敏感扫描 → 抽象边界检查 → 乐观版本。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  MemoryCategory, MemoryRecordView, MemoryWriteInput, MemoryWriteOutput,
} from '@opc-agent/shared';
import { MEMORY_CATEGORIES } from '@opc-agent/shared';
import { getDb, tx } from '../../data/db.js';
import { tenantMemoryDir } from '@opc-agent/shared';
import { scanSensitiveText } from '../audit/sensitive.js';
import { redactSensitiveText } from '../audit/sensitive.js';

interface MemoryRow {
  id: number;
  tenant_id: string;
  category: string;
  key: string;
  value: string;
  version: number;
  source_session_id: string | null;
  at: string;
  created_at: string | null;
  updated_at: string | null;
}

export function validateMemoryValue(category: MemoryCategory, value: string): void {
  const sensitive = scanSensitiveText(value, 'memory.value');
  if (sensitive.length) {
    const codes = [...new Set(sensitive.map((f) => f.rule_id))].join(',');
    throw new Error(`E_MEMORY_SENSITIVE_BLOCKED: 记忆命中敏感规则 ${codes}；未入库，原值未写入 trace`);
  }
  // 任何可识别自然人的标签值都不允许进入记忆；不依赖不可靠的中文姓名猜测。
  if (/(?:客户姓名|真实姓名|身份证号|手机号|联系方式|家庭住址|银行卡号|密码|密钥)\s*[：:=]/i.test(value)) {
    throw new Error('E_MEMORY_IDENTITY_BLOCKED: 禁止保存可识别自然人的身份/联系信息');
  }
  if (category === 'published_artifact') {
    // 只允许去重/定位元数据，不允许借成品类别保存对话或客户资料。
    let parsed: unknown;
    try { parsed = JSON.parse(value); }
    catch { throw new Error('E_MEMORY_VALUE_INVALID: published_artifact 的 value 必须是 JSON 元数据'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('E_MEMORY_VALUE_INVALID: published_artifact 元数据必须是对象');
    }
    const allowed = new Set(['content_sha256', 'artifact_path', 'task_type', 'published_at', 'session_id']);
    for (const key of Object.keys(parsed as Record<string, unknown>)) {
      if (!allowed.has(key)) throw new Error(`E_MEMORY_VALUE_INVALID: published_artifact 不允许字段 ${key}`);
    }
  }
}

export async function writeMemory(
  tenantId: string,
  input: MemoryWriteInput,
  writerSessionId: string,
): Promise<MemoryWriteOutput> {
  if (!MEMORY_CATEGORIES.includes(input.category)) throw new Error('E_MEMORY_CATEGORY_INVALID');
  validateMemoryValue(input.category, input.value);
  const now = new Date().toISOString();
  const { sqlite } = getDb();
  const existing = sqlite.prepare(
    'SELECT * FROM memories WHERE tenant_id = ? AND category = ? AND key = ?'
  ).get(tenantId, input.category, input.key) as MemoryRow | undefined;

  if (input.expected_version !== undefined) {
    const actual = existing?.version ?? 0;
    if (actual !== input.expected_version) {
      throw new Error(`E_MEMORY_VERSION_CONFLICT: 期望版本 ${input.expected_version}，实际 ${actual}`);
    }
  }

  let row: MemoryRow;
  let created = false;
  let idempotent = false;
  if (existing && existing.value === input.value) {
    row = existing;
    idempotent = true;
  } else if (existing) {
    const nextVersion = existing.version + 1;
    tx(() => {
      sqlite.prepare(`
        UPDATE memories SET value = ?, version = ?, source_session_id = ?, at = ?, updated_at = ?
        WHERE tenant_id = ? AND category = ? AND key = ? AND version = ?
      `).run(input.value, nextVersion, input.source_session_id ?? existing.source_session_id,
        now, now, tenantId, input.category, input.key, existing.version);
    });
    row = { ...existing, value: input.value, version: nextVersion, source_session_id: input.source_session_id ?? existing.source_session_id, at: now, updated_at: now };
  } else {
    created = true;
    tx(() => {
      sqlite.prepare(`
        INSERT INTO memories (tenant_id, key, value, at, category, version, source_session_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
      `).run(tenantId, input.key, input.value, now, input.category, input.source_session_id ?? null, now, now);
    });
    row = sqlite.prepare('SELECT * FROM memories WHERE tenant_id = ? AND category = ? AND key = ?')
      .get(tenantId, input.category, input.key) as MemoryRow;
  }

  await appendVersion(tenantId, row, created ? 'created' : idempotent ? 'idempotent' : 'updated');
  return { record: toView(row), created, idempotent };
}

export function readMemory(tenantId: string, filter: { key?: string; category?: MemoryCategory; limit?: number }): MemoryRecordView[] {
  const clauses = ['tenant_id = ?', 'deleted_at IS NULL'];
  const args: unknown[] = [tenantId];
  if (filter.key) { clauses.push('key = ?'); args.push(filter.key); }
  if (filter.category) { clauses.push('category = ?'); args.push(filter.category); }
  const limit = Math.min(filter.limit ?? 100, 500);
  args.push(limit);
  const rows = getDb().sqlite.prepare(`
    SELECT * FROM memories WHERE ${clauses.join(' AND ')}
    ORDER BY updated_at DESC, id DESC LIMIT ?
  `).all(...args) as MemoryRow[];
  return rows.map(toView);
}

async function appendVersion(tenantId: string, row: MemoryRow, action: string): Promise<void> {
  const dir = tenantMemoryDir(getDb().dataRoot, tenantId);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${row.category}.jsonl`);
  const entry = {
    action, at: new Date().toISOString(), category: row.category, key: row.key,
    version: row.version, source_session_id: row.source_session_id,
    // 文件是给人排障的版本留痕；仍做二次脱敏，防未来新增入口漏检。
    value: redactSensitiveText(row.value),
  };
  await fs.appendFile(file, JSON.stringify(entry) + '\n', 'utf8');
}

function toView(row: MemoryRow): MemoryRecordView {
  const created = row.created_at ?? row.at;
  const updated = row.updated_at ?? row.at;
  return {
    tenant_id: row.tenant_id,
    category: row.category as MemoryCategory,
    key: row.key,
    value: row.value,
    version: row.version,
    source_session_id: row.source_session_id,
    created_at: created,
    updated_at: updated,
  };
}

/** memory session id 由 memory-agent 模块维护；此处避免循环依赖，仅接受明确前缀的独立会话。 */
export function isMemorySession(sessionId: string, tenantId: string): boolean {
  return sessionId === memorySessionId(tenantId);
}

export function memorySessionId(tenantId: string): string {
  // 稳定、可查询；仍是 session_id 体系，不新增其他业务实体 id。
  return `memory-${tenantId}`;
}
