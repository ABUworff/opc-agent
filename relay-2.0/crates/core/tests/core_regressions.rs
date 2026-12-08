//! 回归测试：core 两处高危缺陷。
//!
//! 1) `lease.rs::epoch_of` 用祖先计数求和，折叠（子树并入整篇 / 节点重建）会碰撞，
//!    导致旧 agent op 的旧 `lease_epoch` 在新折叠形态下仍被接受；
//! 2) `ledger.rs::events` 用 `ORDER BY seq ASC LIMIT`，返回的是最旧 N 条，
//!    事件流超过 N 条后看不到最新事件。

use relay_core::{CommitOutcome, CommitRequest, DocStore, DocWrite, Ledger};
use relay_shared::{ReasonCode, ResourceRef, SeedBlock};

fn seed() -> Vec<SeedBlock> {
    vec![
        SeedBlock {
            id: "blk_01".into(),
            kind: "title".into(),
            label: "标题".into(),
            author: Some("agent:T-main".into()),
            rev: 1,
            html: "测试标题".into(),
            placeholder: None,
            position: 10,
        },
        SeedBlock {
            id: "blk_02".into(),
            kind: "p".into(),
            label: "正文".into(),
            author: Some("agent:T-main".into()),
            rev: 1,
            html: "<p>正文</p>".into(),
            placeholder: None,
            position: 20,
        },
    ]
}

fn store() -> DocStore {
    let mut store = DocStore::in_memory("r1").expect("open");
    store.reset(&seed()).expect("seed");
    store
}

// ResourceRef::ancestors() 对块返回的三级键（见 crates/shared/src/lib.rs:233）。
const BLOCK: &str = "doc:r1#blk_01";
const SUBTREE: &str = "doc:r1#blk_01.subtree";
const DOC: &str = "doc:r1#*";

fn replace(html: &str, epoch: u64, op_id: Option<&str>) -> CommitRequest {
    CommitRequest {
        actor: "agent:T-main".into(),
        task_id: Some("T-main".into()),
        block_id: "blk_01".into(),
        write: DocWrite::ReplaceNode { html: html.into() },
        base_rev: Some(1),
        base_hash: None,
        lease_epoch: epoch,
        op_id: op_id.map(str::to_string),
        at: Some(1_700_000_000_000),
        note: None,
        gate: None,
        op_name: None,
        must_preserve: vec![],
    }
}

/// 精确复现「旧 agent op 在 fold 之后仍被接受」：
/// 折叠前 [块=2, 子树=1, 整篇=1] 求和为 4；折叠把子树计入整篇、块/子树计数重建后
/// [块=1, 子树=1, 整篇=2] 求和同样是 4 —— 求和口径下盖章值不变，闸门放行。
/// 改成有序 (key, epoch) 哈希后，键集合与计数分布都变了，盖章值必须变、op 必须被拒。
#[test]
fn regression_epoch_fold_collision_rejects_stale_op() {
    let store = store();
    let block_ref = ResourceRef::doc_block("r1", "blk_01");
    let rev_before = store.block("blk_01").unwrap().unwrap().rev;

    // 折叠前：块自身被 bump 过一次，子树与整篇各 1。
    store.ledger.set_epoch(BLOCK, 2).unwrap();
    store.ledger.set_epoch(SUBTREE, 1).unwrap();
    store.ledger.set_epoch(DOC, 1).unwrap();
    let sealed = store.leases.epoch_of(&store.ledger, &block_ref).unwrap();
    assert_ne!(sealed, 0, "折叠纪元必须非零");

    // 折叠：子树并入整篇（整篇 1 -> 2），块与子树的计数被重建（回到 1）。
    store
        .ledger
        .connection()
        .execute("DELETE FROM epochs WHERE key = ?1", [BLOCK])
        .unwrap();
    store
        .ledger
        .connection()
        .execute("DELETE FROM epochs WHERE key = ?1", [SUBTREE])
        .unwrap();
    store.ledger.set_epoch(DOC, 2).unwrap();

    assert_eq!(2u64 + 1 + 1, 1u64 + 1 + 2, "求和口径下两种形态同值（旧实现的碰撞点）");
    let after_fold = store.leases.epoch_of(&store.ledger, &block_ref).unwrap();
    assert_ne!(after_fold, sealed, "折叠后折叠纪元读数必须变化");

    // 旧 agent op（折叠前盖章）晚到：必须被 STALE_LEASE_EPOCH 拒绝。
    let stale = store
        .commit(replace("<h1>旧 op 不该落库</h1>", sealed, Some("op_fold_stale")))
        .unwrap();
    match stale {
        CommitOutcome::Rejected { code, .. } => assert_eq!(code, ReasonCode::StaleLeaseEpoch),
        other => panic!("旧 epoch 在 fold 后仍被接受: {other:?}"),
    }
    let untouched = store.block("blk_01").unwrap().unwrap();
    assert_eq!(untouched.rev, rev_before);
    assert_eq!(untouched.html, "测试标题");

    // 用折叠后的当前纪元提交则应当通过：证明闸门不是无脑拒绝。
    let fresh = store
        .commit(replace("<h1>折叠后新 op</h1>", after_fold, Some("op_fold_fresh")))
        .unwrap();
    assert!(fresh.ok(), "当前纪元应可提交: {fresh:?}");
}

/// 求和把三种不同的祖先计数分布压成同一个 4；有序哈希必须让它们互不相同。
#[test]
fn regression_epoch_sum_collision_distributions_stay_distinct() {
    let store = store();
    let block_ref = ResourceRef::doc_block("r1", "blk_01");
    let mut folded = Vec::new();
    for (block, subtree, doc) in [(2u64, 1u64, 1u64), (1, 2, 1), (1, 1, 2)] {
        store.ledger.set_epoch(BLOCK, block).unwrap();
        store.ledger.set_epoch(SUBTREE, subtree).unwrap();
        store.ledger.set_epoch(DOC, doc).unwrap();
        // 旧实现这里三行都是 4。
        assert_eq!(block + subtree + doc, 4);
        folded.push(store.leases.epoch_of(&store.ledger, &block_ref).unwrap());
    }
    assert!(folded.iter().all(|v| *v != 0));
    assert_ne!(folded[0], folded[1], "分布 (2,1,1) 与 (1,2,1) 不得同值");
    assert_ne!(folded[1], folded[2], "分布 (1,2,1) 与 (1,1,2) 不得同值");
    assert_ne!(folded[0], folded[2], "分布 (2,1,1) 与 (1,1,2) 不得同值");
}

/// 语义保真：任一祖先上的 bump 都必须改变折叠纪元（整篇租约因此仍能挡住某个块）。
#[test]
fn epoch_of_reacts_to_every_ancestor_bump() {
    let store = store();
    let block_ref = ResourceRef::doc_block("r1", "blk_01");
    assert_ne!(store.leases.epoch_of(&store.ledger, &block_ref).unwrap(), 0);
    for key in [BLOCK, SUBTREE, DOC] {
        let before = store.leases.epoch_of(&store.ledger, &block_ref).unwrap();
        let counter = store.ledger.epoch(key).unwrap();
        store.ledger.set_epoch(key, counter + 1).unwrap();
        let after = store.leases.epoch_of(&store.ledger, &block_ref).unwrap();
        assert_ne!(after, before, "祖先 {key} bump 后折叠纪元必须变化");
        assert_ne!(after, 0);
    }
}

/// 写 30 条事件查 10 条：必须是最新的 seq 21..=30，且按正序返回。
#[test]
fn regression_events_returns_newest_n_in_ascending_order() {
    let ledger = Ledger::open_in_memory().unwrap();
    for i in 0..30i64 {
        ledger
            .append_event(
                1_700_000_000_000 + i,
                "test.tick",
                "agent:T-main",
                None,
                None,
                None,
                &serde_json::json!({ "i": i }),
            )
            .unwrap();
    }

    let latest = ledger.events(10).unwrap();
    assert_eq!(latest.len(), 10);
    let seqs: Vec<i64> = latest.iter().map(|e| e.seq).collect();
    assert_eq!(seqs, (21..=30).collect::<Vec<i64>>());
    // 顺序是时间正序：最旧的是 21 号（i = 20），最新的是 30 号（i = 29）。
    assert_eq!(latest[0].payload["i"], serde_json::json!(20));
    assert_eq!(latest[9].payload["i"], serde_json::json!(29));

    // limit 大于总数时返回全部，仍然正序（兼容旧调用方）。
    let all = ledger.events(100).unwrap();
    assert_eq!(all.len(), 30);
    assert_eq!(all.first().unwrap().seq, 1);
    assert_eq!(all.last().unwrap().seq, 30);

    assert!(ledger.events(0).unwrap().is_empty());
}
