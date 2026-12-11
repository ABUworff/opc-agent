/**
 * 数据库单例：better-sqlite3 13.2 + drizzle-orm 0.45.4
 * 选 better-sqlite3 的理由见组件选型 §2.3：v13 N-API 解决双 exe 打包原生模块问题。
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { dbPath } from '@opc-agent/shared';
import { DDL } from './schema.js';
import { PLATFORM_DDL } from './platform-schema.js';

let sqlite: Database.Database | null = null;
let orm: ReturnType<typeof drizzle> | null = null;
let activeDataRoot = '';

export interface DbHandle {
  sqlite: Database.Database;
  db: ReturnType<typeof drizzle>;
  dataRoot: string;
  close: () => void;
}

export function initDb(dataRoot: string): DbHandle {
  if (sqlite) return { sqlite, db: orm!, dataRoot, close: closeDb };

  activeDataRoot = path.resolve(dataRoot);
  fs.mkdirSync(activeDataRoot, { recursive: true });
  const file = dbPath(activeDataRoot);
  sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.exec(DDL);
  migrate(sqlite);

  orm = drizzle(sqlite);
  return { sqlite, db: orm, dataRoot, close: closeDb };
}

/**
 * 幂等迁移：给已存在的 events 表补 T2 新增列。
 * 用 PRAGMA table_info 检查，不靠删库（用户数据不能丢）。
 */
function migrate(sqlite: Database.Database): void {
  const cols = new Set(
    sqlite.prepare('PRAGMA table_info(events)').all().map((r) => String((r as { name: string }).name))
  );
  if (!cols.has('seq')) sqlite.exec('ALTER TABLE events ADD COLUMN seq INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('actor')) sqlite.exec("ALTER TABLE events ADD COLUMN actor TEXT NOT NULL DEFAULT 'system'");
  if (!cols.has('status')) sqlite.exec("ALTER TABLE events ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'");
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_events_queue ON events(status, session_id, seq)');

  // §10-2：sessions 增加 kind/agent/parent_session_id，业务会话默认 business。
  const sessionCols = new Set(
    sqlite.prepare('PRAGMA table_info(sessions)').all().map((r) => String((r as { name: string }).name))
  );
  if (!sessionCols.has('kind')) sqlite.exec("ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'business'");
  if (!sessionCols.has('agent')) sqlite.exec('ALTER TABLE sessions ADD COLUMN agent TEXT');
  if (!sessionCols.has('parent_session_id')) sqlite.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT');
  sqlite.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_agent_unique
      ON sessions(tenant_id, parent_session_id, agent) WHERE kind = 'agent';
    CREATE INDEX IF NOT EXISTS idx_sessions_kind ON sessions(tenant_id, kind, updated_at);
  `);

  // T6：memories 从 append-only 占位表升级为按 tenant+category+key 的当前版本表。
  const memoryCols = new Set(
    sqlite.prepare('PRAGMA table_info(memories)').all().map((r) => String((r as { name: string }).name))
  );
  if (!memoryCols.has('category')) sqlite.exec("ALTER TABLE memories ADD COLUMN category TEXT NOT NULL DEFAULT 'user_experience'");
  if (!memoryCols.has('version')) sqlite.exec('ALTER TABLE memories ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
  if (!memoryCols.has('source_session_id')) sqlite.exec('ALTER TABLE memories ADD COLUMN source_session_id TEXT');
  if (!memoryCols.has('created_at')) sqlite.exec('ALTER TABLE memories ADD COLUMN created_at TEXT');
  if (!memoryCols.has('updated_at')) sqlite.exec('ALTER TABLE memories ADD COLUMN updated_at TEXT');
  if (!memoryCols.has('deleted_at')) sqlite.exec('ALTER TABLE memories ADD COLUMN deleted_at TEXT');
  // 旧记录 created_at/updated_at 为空时用 at 回填，不丢数据。
  sqlite.exec('UPDATE memories SET created_at = COALESCE(created_at, at), updated_at = COALESCE(updated_at, at)');
  archiveAndMergeDuplicateMemories(sqlite);
  sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_unique_key ON memories(tenant_id, category, key)');
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(tenant_id, category, updated_at)');
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS memory_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL,
      memory_session_id TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      result TEXT,
      ok INTEGER NOT NULL,
      error TEXT,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_messages_tenant ON memory_messages(tenant_id, memory_session_id, id);
    CREATE TABLE IF NOT EXISTS agent_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL,
      business_session_id TEXT NOT NULL,
      agent_session_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      direction TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_messages_key
      ON agent_messages(tenant_id, business_session_id, agent, event_seq, direction);
    CREATE INDEX IF NOT EXISTS idx_agent_messages_session
      ON agent_messages(agent_session_id, tenant_id, id);
    CREATE INDEX IF NOT EXISTS idx_agent_messages_business
      ON agent_messages(tenant_id, business_session_id, agent, id);
    CREATE TABLE IF NOT EXISTS workflow_checkpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      step TEXT NOT NULL,
      item_key TEXT NOT NULL,
      status TEXT NOT NULL,
      content_sha256 TEXT,
      detail TEXT,
      at TEXT NOT NULL,
      UNIQUE(session_id, tenant_id, step, item_key)
    );
    CREATE INDEX IF NOT EXISTS idx_checkpoints_session
      ON workflow_checkpoints(session_id, tenant_id, step, status);
    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      artifact_path TEXT NOT NULL,
      review_path TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      reviewer_reason TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(session_id, tenant_id, item_key, version)
    );
    CREATE INDEX IF NOT EXISTS idx_reviews_session ON reviews(session_id, tenant_id, status);
    CREATE TABLE IF NOT EXISTS write_idempotency (
      session_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      path TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(session_id, path)
    );
    CREATE INDEX IF NOT EXISTS idx_write_idem_tenant ON write_idempotency(tenant_id, session_id);
  `);

  // 通用 Agent 工具层：全部为新增表/索引，旧表结构与历史数据保持原样。
  sqlite.exec(PLATFORM_DDL);
  // 心跳 claim 从 last_error 编码升级为独立列（持有者/令牌/过期/周期/阶段）；旧库靠 ALTER 补齐。
  const heartbeatCols = new Set(
    sqlite.prepare('PRAGMA table_info(heartbeats)').all().map((r) => String((r as { name: string }).name))
  );
  for (const column of ['claim_holder', 'claim_token', 'claim_expires_at', 'claim_cycle_at', 'claim_phase']) {
    if (!heartbeatCols.has(column)) sqlite.exec(`ALTER TABLE heartbeats ADD COLUMN ${column} TEXT`);
  }
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_heartbeats_claim ON heartbeats(claim_expires_at)');
  const traceCols = new Set(
    sqlite.prepare('PRAGMA table_info(traces)').all().map((r) => String((r as { name: string }).name))
  );
  if (!traceCols.has('agent_id')) sqlite.exec('ALTER TABLE traces ADD COLUMN agent_id TEXT');
  if (!traceCols.has('run_id')) sqlite.exec('ALTER TABLE traces ADD COLUMN run_id TEXT');
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_traces_agent ON traces(tenant_id, agent_id, tool, at)');
  const messageCols = new Set(
    sqlite.prepare('PRAGMA table_info(messages)').all().map((r) => String((r as { name: string }).name)),
  );
  if (messageCols.size && !messageCols.has('from_user_id')) sqlite.exec('ALTER TABLE messages ADD COLUMN from_user_id TEXT');
  ensureOwnerAndBuiltinAgents(sqlite);
}

/** 一期 owner 与四员工的幂等映射；不覆盖用户改过的名称、角色或授权。 */
function ensureOwnerAndBuiltinAgents(sqlite: Database.Database): void {
  const now = new Date().toISOString();
  const insertUser = sqlite.prepare(`
    INSERT OR IGNORE INTO users (id, tenant_id, name, role, preferences, created_at)
    VALUES (?, ?, ?, 'owner', '{}', ?)
  `);
  const insertAgent = sqlite.prepare(`
    INSERT OR IGNORE INTO agents
      (id, tenant_id, name, name_key, role, autonomy, status, memory_scope,
       created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', 'tenant', 'system', ?, ?)
  `);
  const tenants = sqlite.prepare("SELECT DISTINCT tenant_id FROM sessions WHERE tenant_id NOT LIKE 'probe-%'").all() as Array<{ tenant_id: string }>;
  // 新租户在首次请求时由 tenant.ensureTenant 调 provisionTenant；这里只迁移已有租户。
  for (const { tenant_id: tenantId } of tenants) {
    provisionTenant(sqlite, tenantId, now, { insertUser, insertAgent });
  }
}

/** 为任意新建/已有租户补齐 owner 与内置员工；幂等且不重置授权。 */
export function provisionTenant(
  sqlite: Database.Database,
  tenantId: string,
  now = new Date().toISOString(),
  stmts?: {
    insertUser: Database.Statement;
    insertAgent: Database.Statement;
  },
): void {
  const insertUser = stmts?.insertUser ?? sqlite.prepare(`
    INSERT OR IGNORE INTO users (id, tenant_id, name, role, preferences, created_at)
    VALUES (?, ?, ?, 'owner', '{}', ?)
  `);
  const insertAgent = stmts?.insertAgent ?? sqlite.prepare(`
    INSERT OR IGNORE INTO agents
      (id, tenant_id, name, name_key, role, autonomy, status, memory_scope,
       created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', 'tenant', 'system', ?, ?)
  `);
  insertUser.run(`user_owner_${tenantId}`, tenantId, '老板', now);
  const builtin = [
    ['marketing', '营销', 'marketing', 'normal'],
    ['secretary', '秘书', 'secretary', 'normal'],
    ['dev', '开发', 'dev', 'normal'],
    ['audit', '校验', 'audit', 'normal'],
    ['memory', '记忆', 'memory', 'low'],
  ] as const;
  for (const [key, name, role, autonomy] of builtin) {
    insertAgent.run(`agent_${key}_${tenantId}`, tenantId, name, key, role, autonomy, now, now);
  }
}

/** 仅旧 memories 升级时合并重复键；归档后删除旧重复行，保证唯一索引可建立。 */
function archiveAndMergeDuplicateMemories(sqlite: Database.Database): void {
  const groups = sqlite.prepare(`
    SELECT tenant_id, category, key, COUNT(*) AS n
    FROM memories GROUP BY tenant_id, category, key HAVING n > 1
  `).all() as Array<{ tenant_id: string; category: string; key: string; n: number }>;
  if (!groups.length) return;
  // better-sqlite3 的 name 是数据库文件完整路径，dataRoot 即其父目录。
  const dataRoot = path.dirname(sqlite.name);
  for (const g of groups) {
    const rows = sqlite.prepare(`
      SELECT * FROM memories WHERE tenant_id = ? AND category = ? AND key = ? ORDER BY id ASC
    `).all(g.tenant_id, g.category, g.key) as Array<Record<string, unknown>>;
    const archiveFile = path.join(dataRoot, 'tenants', g.tenant_id, 'memory', 'migration-archive.jsonl');
    fs.mkdirSync(path.dirname(archiveFile), { recursive: true });
    const lines = rows.slice(0, -1).map((r) => JSON.stringify({ archived_at: new Date().toISOString(), reason: 'T6_UNIQUE_KEY_MERGE', row: r }));
    fs.appendFileSync(archiveFile, lines.join('\n') + '\n', 'utf8');
    const ids = rows.slice(0, -1).map((r) => Number(r.id));
    const del = sqlite.prepare('DELETE FROM memories WHERE id = ?');
    // 归档文件先落盘；数据库删除单独事务，失败则下次启动重新归档（重复归档可接受，数据不丢）。
    sqlite.transaction(() => { for (const id of ids) del.run(id); })();
  }
}

export function getDb(): DbHandle {
  if (!sqlite || !orm) throw new Error('E_DB_NOT_INITIALIZED: 请先调用 initDb()');
  return { sqlite, db: orm, dataRoot: activeDataRoot, close: closeDb };
}

export function closeDb(): void {
  sqlite?.close();
  sqlite = null;
  orm = null;
  activeDataRoot = '';
}

/** 事务包装：better-sqlite3 的 transaction 是同步的，避免 async 边界 */
export function tx<T>(fn: () => T): T {
  return getDb().sqlite.transaction(fn)();
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
