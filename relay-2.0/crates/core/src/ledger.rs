//! 唯一写入者：事件流、块版本、幂等 journal、资源纪元全部落在同一个 SQLite 库。
//!
//! 兼容性：表结构与旧版 `relay.db` 对齐（`meta(key,value)` / `events(...,resource,...)` /
//! `ops(op_id,at,result)` / `blobs(...)`）。打开旧文件不会破坏既有数据，只补齐新表。

use relay_shared::{BlockRow, EventRecord, Payload, ResourceRef, SeedBlock};
use rusqlite::{params, Connection, OptionalExtension, Row};
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("resource not found: {0}")]
    NotFound(String),
    #[error("{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, CoreError>;

pub fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

/// 规范化 digest 的前 8 位，作为块/资源的版本指纹。
pub fn short_hash(input: &str) -> String {
    sha256_hex(input)[..8].to_string()
}

/// 块哈希：忽略行尾空白，保证同一 HTML 的指纹稳定。
pub fn block_hash(html: &str) -> String {
    short_hash(html.trim_end())
}

pub struct Ledger {
    db: Connection,
}

impl Ledger {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let db = Connection::open(path)?;
        let ledger = Self { db };
        ledger.configure()?;
        ledger.migrate()?;
        Ok(ledger)
    }

    pub fn open_in_memory() -> Result<Self> {
        let ledger = Self {
            db: Connection::open_in_memory()?,
        };
        ledger.migrate()?;
        Ok(ledger)
    }

    fn configure(&self) -> Result<()> {
        self.db
            .execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
        Ok(())
    }

    /// 旧版 1.0 relay.db 的列名与 2.0 不同：events 用 taskId/resourceKey/resourceJson/opId，
    /// meta 用 (k,v)，ops 用 (opId,at) 且没有 result。CREATE TABLE IF NOT EXISTS 对已存在的
    /// 表不产生任何改动，所以必须在这里显式补齐，否则查询会报 no such column。
    ///
    /// 只做「加列 / 改名」：不重建 events，避免 AUTOINCREMENT 的 seq 被重排；
    /// 旧列（resourceKey/resourceJson）保留不动，方便回滚与取证。
    fn migrate_legacy(&self) -> Result<()> {
        let events = self.table_columns("events")?;
        if events.is_empty() {
            return Ok(());
        }
        let meta = self.table_columns("meta")?;
        let ops = self.table_columns("ops")?;

        let needs_events = !events.contains("resource")
            || !events.contains("task_id")
            || !events.contains("op_id");
        let needs_meta = !meta.contains("key") || !meta.contains("value");
        let needs_ops = !ops.contains("op_id") || !ops.contains("result");
        if !needs_events && !needs_meta && !needs_ops {
            return Ok(());
        }

        let tx = self.db.unchecked_transaction()?;
        if events.contains("taskId") && !events.contains("task_id") {
            tx.execute("ALTER TABLE events ADD COLUMN task_id TEXT", [])?;
        }
        if events.contains("resourceJson") && !events.contains("resource") {
            tx.execute("ALTER TABLE events ADD COLUMN resource TEXT", [])?;
        }
        if events.contains("opId") && !events.contains("op_id") {
            tx.execute("ALTER TABLE events ADD COLUMN op_id TEXT", [])?;
        }
        if events.contains("resourceJson") {
            tx.execute("UPDATE events SET resource = resourceJson WHERE resource IS NULL", [])?;
        }
        if events.contains("taskId") {
            tx.execute("UPDATE events SET task_id = taskId WHERE task_id IS NULL", [])?;
        }
        if events.contains("opId") {
            tx.execute("UPDATE events SET op_id = opId WHERE op_id IS NULL", [])?;
        }

        if meta.contains("k") && !meta.contains("key") {
            tx.execute("ALTER TABLE meta RENAME COLUMN k TO key", [])?;
        }
        if meta.contains("v") && !meta.contains("value") {
            tx.execute("ALTER TABLE meta RENAME COLUMN v TO value", [])?;
        }

        if ops.contains("opId") && !ops.contains("op_id") {
            tx.execute("ALTER TABLE ops RENAME COLUMN opId TO op_id", [])?;
        }
        if !ops.contains("result") {
            tx.execute(
                "ALTER TABLE ops ADD COLUMN result TEXT NOT NULL DEFAULT '{}'",
                [],
            )?;
        }

        // 仅作观测：1.0 与新 2.0 库的 user_version 都是 0，不能拿它当迁移开关。
        tx.pragma_update(None, "user_version", 2)?;
        tx.commit()?;
        Ok(())
    }

    fn table_columns(&self, table: &str) -> Result<std::collections::HashSet<String>> {
        let mut stmt = self.db.prepare(&format!("PRAGMA table_info({table})"))?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
        Ok(rows.collect::<rusqlite::Result<std::collections::HashSet<_>>>()?)
    }

    /// 建表。全部 IF NOT EXISTS：新库直接建，旧库先走 migrate_legacy 补列再复用。
    fn migrate(&self) -> Result<()> {
        self.migrate_legacy()?;
        self.db.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS events (
              seq INTEGER PRIMARY KEY AUTOINCREMENT,
              at INTEGER NOT NULL,
              type TEXT NOT NULL,
              actor TEXT NOT NULL,
              resource TEXT,
              task_id TEXT,
              op_id TEXT,
              payload TEXT
            );
            CREATE TABLE IF NOT EXISTS ops (
              op_id TEXT PRIMARY KEY,
              at INTEGER NOT NULL,
              result TEXT NOT NULL DEFAULT '{}'
            );
            CREATE TABLE IF NOT EXISTS meta (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS blobs (
              name TEXT PRIMARY KEY,
              created_at INTEGER NOT NULL,
              bytes INTEGER NOT NULL,
              sha256 TEXT NOT NULL,
              data BLOB NOT NULL
            );
            CREATE TABLE IF NOT EXISTS blocks (
              docId TEXT NOT NULL,
              blockId TEXT NOT NULL,
              kind TEXT NOT NULL,
              html TEXT NOT NULL,
              author TEXT,
              rev INTEGER NOT NULL,
              hash TEXT NOT NULL,
              hasUserContent INTEGER NOT NULL DEFAULT 0,
              position INTEGER NOT NULL,
              updatedAt INTEGER NOT NULL,
              PRIMARY KEY (docId, blockId)
            );
            CREATE TABLE IF NOT EXISTS epochs (
              key TEXT PRIMARY KEY,
              epoch INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
            "#,
        )?;
        Ok(())
    }

    /// 每个新会话都从空白文档开始；账本本身仍是崩溃可重放的事件流。
    pub fn reset(&mut self, seed: &[SeedBlock], doc_id: &str) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM events", [])?;
        tx.execute("DELETE FROM blocks", [])?;
        tx.execute("DELETE FROM ops", [])?;
        tx.execute("DELETE FROM epochs", [])?;
        tx.execute("DELETE FROM meta", [])?;
        let now = now_ms();
        for b in seed {
            tx.execute(
                "INSERT INTO blocks (docId, blockId, kind, html, author, rev, hash, hasUserContent, position, updatedAt)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    doc_id,
                    b.id,
                    b.kind,
                    b.html,
                    b.author,
                    b.rev,
                    if b.rev == 0 { "000000".to_string() } else { block_hash(&b.html) },
                    if b.author.as_deref() == Some("user") { 1 } else { 0 },
                    b.position,
                    now
                ],
            )?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('docRev', '0')",
            [],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('seededAt', ?1)",
            params![now.to_string()],
        )?;
        tx.commit()?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn append_event(
        &self,
        at: i64,
        event_type: &str,
        actor: &str,
        task_id: Option<&str>,
        resource: Option<&ResourceRef>,
        op_id: Option<&str>,
        payload: &Payload,
    ) -> Result<EventRecord> {
        let resource_json = resource.map(serde_json::to_string).transpose()?;
        self.db.execute(
            "INSERT INTO events (at, type, actor, resource, task_id, op_id, payload)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                at,
                event_type,
                actor,
                resource_json,
                task_id,
                op_id,
                serde_json::to_string(payload)?
            ],
        )?;
        Ok(EventRecord {
            seq: self.db.last_insert_rowid(),
            at,
            event_type: event_type.to_string(),
            actor: actor.to_string(),
            task_id: task_id.map(str::to_string),
            resource: resource.cloned(),
            op_id: op_id.map(str::to_string),
            payload: payload.clone(),
        })
    }

    /// 最新 `limit` 条事件，按 seq 正序返回。
    ///
    /// 旧实现是 `ORDER BY seq ASC LIMIT ?1`：库一旦超过 limit 条，返回的永远是最旧的
    /// N 条，审计面板看不到刚发生的事。这里先按 seq 倒序取最新 N 条，再反转发回。
    pub fn events(&self, limit: i64) -> Result<Vec<EventRecord>> {
        let mut stmt = self.db.prepare(
            "SELECT seq, at, type, actor, resource, task_id, op_id, payload
             FROM events ORDER BY seq DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit], |r| {
            let raw: Option<String> = r.get(4)?;
            let payload: Option<String> = r.get(7)?;
            let resource = raw
                .as_deref()
                .and_then(|s| serde_json::from_str::<ResourceRef>(s).ok());
            Ok(EventRecord {
                seq: r.get(0)?,
                at: r.get(1)?,
                event_type: r.get(2)?,
                actor: r.get(3)?,
                task_id: r.get(5)?,
                op_id: r.get(6)?,
                resource,
                payload: payload
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok())
                    .unwrap_or(Payload::Null),
            })
        })?;
        let mut out = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        out.reverse();
        Ok(out)
    }

    fn map_block(r: &Row<'_>) -> rusqlite::Result<BlockRow> {
        Ok(BlockRow {
            doc_id: r.get("docId")?,
            block_id: r.get("blockId")?,
            kind: r.get("kind")?,
            html: r.get("html")?,
            author: r.get("author")?,
            rev: r.get("rev")?,
            hash: r.get("hash")?,
            has_user_content: r.get::<_, i64>("hasUserContent")? != 0,
            position: r.get("position")?,
            updated_at: r.get("updatedAt")?,
        })
    }

    pub fn block(&self, doc_id: &str, block_id: &str) -> Result<Option<BlockRow>> {
        Ok(self
            .db
            .query_row(
                "SELECT * FROM blocks WHERE docId = ?1 AND blockId = ?2",
                params![doc_id, block_id],
                Self::map_block,
            )
            .optional()?)
    }

    pub fn blocks(&self, doc_id: &str) -> Result<Vec<BlockRow>> {
        let mut stmt = self
            .db
            .prepare("SELECT * FROM blocks WHERE docId = ?1 ORDER BY position ASC")?;
        let rows = stmt.query_map(params![doc_id], Self::map_block)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// 为新增文档写入空白骨架，不动已有文档与事件流（多 Word 文档）。
    pub fn seed_doc(&self, seed: &[SeedBlock], doc_id: &str) -> Result<()> {
        let now = now_ms();
        for b in seed {
            self.db.execute(
                "INSERT OR IGNORE INTO blocks
                 (docId, blockId, kind, html, author, rev, hash, hasUserContent, position, updatedAt)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    doc_id,
                    b.id,
                    b.kind,
                    b.html,
                    b.author,
                    b.rev,
                    if b.rev == 0 { "000000".to_string() } else { block_hash(&b.html) },
                    if b.author.as_deref() == Some("user") { 1 } else { 0 },
                    b.position,
                    now
                ],
            )?;
        }
        Ok(())
    }

    pub fn upsert_block(&self, row: &BlockRow) -> Result<()> {
        self.db.execute(
            "INSERT INTO blocks
             (docId, blockId, kind, html, author, rev, hash, hasUserContent, position, updatedAt)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(docId, blockId) DO UPDATE SET
               kind = excluded.kind, html = excluded.html, author = excluded.author,
               rev = excluded.rev, hash = excluded.hash,
               hasUserContent = excluded.hasUserContent, position = excluded.position,
               updatedAt = excluded.updatedAt",
            params![
                row.doc_id,
                row.block_id,
                row.kind,
                row.html,
                row.author,
                row.rev,
                row.hash,
                if row.has_user_content { 1 } else { 0 },
                row.position,
                row.updated_at
            ],
        )?;
        Ok(())
    }

    /// 在 after_block_id 之后插入新块，position 取相邻间隙的中点。
    pub fn insert_block_after(
        &self,
        doc_id: &str,
        after_block_id: &str,
        row: BlockRow,
    ) -> Result<BlockRow> {
        let after = self
            .block(doc_id, after_block_id)?
            .ok_or_else(|| CoreError::NotFound(format!("afterBlockId {after_block_id}")))?;
        let next: Option<i64> = self
            .db
            .query_row(
                "SELECT position FROM blocks WHERE docId = ?1 AND position > ?2
                 ORDER BY position ASC LIMIT 1",
                params![doc_id, after.position],
                |r| r.get(0),
            )
            .optional()?;
        let position = match next {
            Some(n) => (after.position + n) / 2,
            None => after.position + 10,
        };
        let full = BlockRow { position, ..row };
        self.upsert_block(&full)?;
        Ok(full)
    }

    pub fn op_applied(&self, op_id: &str) -> Result<bool> {
        Ok(self
            .db
            .query_row("SELECT 1 FROM ops WHERE op_id = ?1", params![op_id], |_| {
                Ok(())
            })
            .optional()?
            .is_some())
    }

    pub fn mark_op(&self, op_id: &str, at: i64) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO ops (op_id, at, result) VALUES (?1, ?2, '{}')",
            params![op_id, at],
        )?;
        Ok(())
    }

    pub fn epoch(&self, key: &str) -> Result<u64> {
        let value: Option<i64> = self
            .db
            .query_row(
                "SELECT epoch FROM epochs WHERE key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(value.unwrap_or(0).max(0) as u64)
    }

    pub fn set_epoch(&self, key: &str, epoch: u64) -> Result<()> {
        self.db.execute(
            "INSERT INTO epochs (key, epoch) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET epoch = excluded.epoch",
            params![key, epoch as i64],
        )?;
        Ok(())
    }

    pub fn meta(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn doc_rev(&self) -> Result<i64> {
        Ok(self
            .meta("docRev")?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0))
    }

    pub fn bump_doc_rev(&self) -> Result<i64> {
        let next = self.doc_rev()? + 1;
        self.set_meta("docRev", &next.to_string())?;
        Ok(next)
    }

    pub fn event_count(&self) -> Result<i64> {
        Ok(self
            .db
            .query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?)
    }

    /// 旧版 blobs 表：用于读写旧库中已有的二进制对象。
    pub fn blob(&self, name: &str) -> Result<Option<Vec<u8>>> {
        Ok(self
            .db
            .query_row(
                "SELECT data FROM blobs WHERE name = ?1",
                params![name],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn put_blob(&self, name: &str, data: &[u8]) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO blobs (name, created_at, bytes, sha256, data)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                name,
                now_ms(),
                data.len() as i64,
                {
                    let mut h = Sha256::new();
                    h.update(data);
                    hex::encode(h.finalize())
                },
                data
            ],
        )?;
        Ok(())
    }

    pub fn blob_names(&self) -> Result<Vec<String>> {
        let mut stmt = self.db.prepare("SELECT name FROM blobs ORDER BY name")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// 只读借用底层连接（迁移脚本 / 诊断用）。
    pub fn connection(&self) -> &Connection {
        &self.db
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
