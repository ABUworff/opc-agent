//! T1 门禁：Rust 版必须能直接读写旧版 relay.db 的结构。
//!
//! fixture 用的是**真实 1.0 的 DDL**（events.taskId/resourceJson/opId、meta(k,v)、
//! ops(opId,at)）。之前这里造的是 2.0 新表，等于自证，永远发现不了
//! `no such column: resource`。真实库结构见 artifacts/kimi-final-qa/legacy-schema.json。

use relay_core::DocStore;
use rusqlite::{params, Connection};
use tempfile::tempdir;

fn create_legacy_db(path: &std::path::Path) {
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        r#"
        CREATE TABLE blocks (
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
        CREATE TABLE epochs (key TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
        CREATE TABLE events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          type TEXT NOT NULL,
          actor TEXT NOT NULL,
          taskId TEXT,
          resourceKey TEXT,
          resourceJson TEXT,
          opId TEXT,
          payload TEXT NOT NULL
        );
        CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE ops (opId TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE blobs (
          name TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          bytes INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          data BLOB NOT NULL
        );
        "#,
    )
    .unwrap();
    db.execute("INSERT INTO meta (k, v) VALUES ('hello', 'world')", [])
        .unwrap();
    db.execute(
        "INSERT INTO events (seq, at, type, actor, taskId, resourceKey, resourceJson, opId, payload)
         VALUES (1, 1700000000000, 'block.commit', 'user',
                 'T-old', 'doc:r1#blk_01',
                 '{\"kind\":\"doc\",\"id\":\"r1\",\"blockId\":\"blk_01\"}',
                 'op-old', '{\"rev\":2}')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO ops (opId, at) VALUES ('op-old', 1700000000000)",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO blobs (name, created_at, bytes, sha256, data)
         VALUES ('logo', 1700000000000, 4, 'abcd', ?1)",
        params![b"PNG!".to_vec()],
    )
    .unwrap();
}

fn columns(path: &std::path::Path, table: &str) -> Vec<String> {
    let db = Connection::open(path).unwrap();
    let mut stmt = db
        .prepare(&format!("PRAGMA table_info({table})"))
        .unwrap();
    let mut names: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    names.sort();
    names
}

#[test]
fn opens_reads_and_writes_legacy_db() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("relay.db");
    create_legacy_db(&path);

    let store = DocStore::open(&path, "r1").unwrap();

    // 旧 meta 可读（k/v 已改名成 key/value）
    assert_eq!(
        store.ledger.meta("hello").unwrap().as_deref(),
        Some("world")
    );
    // 旧事件可读（resource 由 resourceJson 回填，task_id/op_id 由 taskId/opId 回填）
    let events = store.ledger.events(100).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event_type, "block.commit");
    assert_eq!(events[0].task_id.as_deref(), Some("T-old"));
    assert_eq!(events[0].op_id.as_deref(), Some("op-old"));
    assert_eq!(events[0].resource.as_ref().unwrap().key(), "doc:r1#blk_01");
    assert_eq!(events[0].payload["rev"], 2);
    // 旧幂等 journal 可读（opId 已改名成 op_id，result 补了默认值）
    assert!(store.ledger.op_applied("op-old").unwrap());
    // 旧 blob 可读
    assert_eq!(
        store.ledger.blob("logo").unwrap().as_deref(),
        Some(&b"PNG!"[..])
    );
    assert_eq!(store.ledger.blob_names().unwrap(), vec!["logo".to_string()]);

    // 新写入不破坏旧表：blob 保留，块与事件正常落库
    store.ledger.put_blob("logo2", b"JPG!").unwrap();
    assert_eq!(
        store.ledger.blob("logo2").unwrap().as_deref(),
        Some(&b"JPG!"[..])
    );

    let seed = relay_shared::seed_blocks();
    let mut store = store;
    store.reset(&seed).unwrap();
    assert_eq!(store.blocks().unwrap().len(), 2);
    assert_eq!(store.ledger.event_count().unwrap(), 0);
    // reset 只清业务表，不动 blobs
    assert_eq!(store.ledger.blob_names().unwrap().len(), 2);

    let epoch = store
        .leases
        .epoch_of(
            &store.ledger,
            &relay_shared::ResourceRef::doc_block("r1", "blk_02"),
        )
        .unwrap();
    let outcome = store
        .commit(relay_core::CommitRequest {
            actor: "user".into(),
            task_id: None,
            block_id: "blk_02".into(),
            write: relay_core::DocWrite::ReplaceNode {
                html: "<p>旧库新内容</p>".into(),
            },
            base_rev: Some(1),
            base_hash: None,
            lease_epoch: epoch,
            op_id: Some("op-new".into()),
            at: None,
            note: None,
            gate: None,
            op_name: None,
            must_preserve: vec![],
        })
        .unwrap();
    assert!(outcome.ok());
    assert_eq!(store.ledger.event_count().unwrap(), 2); // block.commit + op.applied
}

#[test]
fn migration_is_idempotent_and_keeps_seq() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("relay.db");
    create_legacy_db(&path);

    let first = DocStore::open(&path, "r1").unwrap();
    let events_after_first = first.ledger.events(100).unwrap();
    assert_eq!(events_after_first.len(), 1);
    let snapshot = (
        columns(&path, "events"),
        columns(&path, "meta"),
        columns(&path, "ops"),
    );
    drop(first);

    // 第二次打开不能再动结构，也不能丢行
    let second = DocStore::open(&path, "r1").unwrap();
    assert_eq!(second.ledger.events(100).unwrap().len(), 1);
    assert_eq!(second.ledger.events(100).unwrap()[0].seq, 1);
    assert_eq!(second.ledger.meta("hello").unwrap().as_deref(), Some("world"));
    assert!(second.ledger.op_applied("op-old").unwrap());
    assert_eq!(
        (
            columns(&path, "events"),
            columns(&path, "meta"),
            columns(&path, "ops")
        ),
        snapshot
    );

    // 迁移只加列/改名，新列在表里
    let events_cols = columns(&path, "events");
    for expected in ["resource", "task_id", "op_id"] {
        assert!(events_cols.iter().any(|c| c == expected), "{expected}: {events_cols:?}");
    }
    let meta_cols = columns(&path, "meta");
    assert!(meta_cols.iter().any(|c| c == "key"));
    assert!(meta_cols.iter().any(|c| c == "value"));
    let ops_cols = columns(&path, "ops");
    assert!(ops_cols.iter().any(|c| c == "op_id"));
    assert!(ops_cols.iter().any(|c| c == "result"));

    // user_version 只作观测：迁移后为 2
    let db = Connection::open(&path).unwrap();
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 2);
}
