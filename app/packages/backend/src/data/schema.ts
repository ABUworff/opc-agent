/**
 * SQLite 表定义（方案 v2.1 §4.3）
 * T1 先用 drizzle-orm 的 sqlite-core 声明 schema；DDL 由 db.ts 显式建表，
 * 不引入 drizzle-kit 迁移器（T1 地基不依赖 CLI 工具链）。
 */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const sessions = sqliteTable('sessions', {
  session_id: text('session_id').primaryKey(),
  tenant_id: text('tenant_id').notNull(),
  status: text('status').notNull().default('created'),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
  checkpoint: text('checkpoint'),
  /** §10-2：business 业务会话 / agent 独立 agent 上下文 */
  kind: text('kind').notNull().default('business'),
  agent: text('agent'),
  parent_session_id: text('parent_session_id'),
});

export const artifacts = sqliteTable('artifacts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  session_id: text('session_id').notNull(),
  tenant_id: text('tenant_id').notNull(),
  type: text('type').notNull(),
  path: text('path').notNull(),
  created_at: text('created_at').notNull(),
});

export const events = sqliteTable('events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  session_id: text('session_id').notNull(),
  tenant_id: text('tenant_id').notNull(),
  type: text('type').notNull(),
  payload: text('payload').notNull(),
  at: text('at').notNull(),
  /** T2 新增：session 内严格递增序号、事件来源、队列状态 */
  seq: integer('seq').notNull().default(0),
  actor: text('actor').notNull().default('system'),
  status: text('status').notNull().default('pending'),
});

export const traces = sqliteTable('traces', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  session_id: text('session_id').notNull(),
  tenant_id: text('tenant_id').notNull(),
  shard: text('shard').notNull(),
  tool: text('tool').notNull(),
  tier: text('tier').notNull(),
  input: text('input').notNull(),
  output: text('output').notNull(),
  error: text('error'),
  latency_ms: integer('latency_ms').notNull(),
  ok: integer('ok', { mode: 'boolean' }).notNull(),
  at: text('at').notNull(),
});

export const memories = sqliteTable('memories', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenant_id: text('tenant_id').notNull(),
  key: text('key').notNull(),
  value: text('value').notNull(),
  at: text('at').notNull(),
});

/** 建表 DDL：PRAGMA 与索引集中在此，保证 tenant 查询强制走索引 */
export const DDL = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id  TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'created',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  checkpoint  TEXT,
  kind        TEXT NOT NULL DEFAULT 'business',
  agent       TEXT,
  parent_session_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_tenant ON sessions(tenant_id);

CREATE TABLE IF NOT EXISTS artifacts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  tenant_id   TEXT NOT NULL,
  type        TEXT NOT NULL,
  path        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id, tenant_id);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  tenant_id   TEXT NOT NULL,
  type        TEXT NOT NULL,
  payload     TEXT NOT NULL,
  at          TEXT NOT NULL,
  seq         INTEGER NOT NULL DEFAULT 0,
  actor       TEXT NOT NULL DEFAULT 'system',
  status      TEXT NOT NULL DEFAULT 'pending'
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, tenant_id);
/* idx_events_queue 在 db.ts::migrate() 补列后创建，避免旧表缺列时 DDL 报错 */

CREATE TABLE IF NOT EXISTS traces (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  tenant_id   TEXT NOT NULL,
  shard       TEXT NOT NULL,
  tool        TEXT NOT NULL,
  tier        TEXT NOT NULL,
  input       TEXT NOT NULL,
  output      TEXT NOT NULL,
  error       TEXT,
  latency_ms  INTEGER NOT NULL,
  ok          INTEGER NOT NULL,
  at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_traces_session ON traces(session_id, tenant_id);
CREATE INDEX IF NOT EXISTS idx_traces_tenant  ON traces(tenant_id, at);

CREATE TABLE IF NOT EXISTS memories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL,
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_tenant ON memories(tenant_id, key);
`;
