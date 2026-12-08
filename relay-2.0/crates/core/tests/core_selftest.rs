//! 移植旧版 `selftest.ts` 中与 core 相关的 1–10 号用例。

use relay_core::ledger::block_hash;
use relay_core::{
    AcquireOutcome, AcquireRequest, CommitOutcome, CommitRequest, DocStore, DocWrite,
    InsertRequest, PatchMode, PolicyEngine,
};
use relay_shared::{LeaseMode, LeaseReason, ReasonCode, ResourceRef, SeedBlock};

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
        SeedBlock {
            id: "blk_03".into(),
            kind: "section".into(),
            label: "章节".into(),
            author: Some("agent:T-main".into()),
            rev: 1,
            html: "<h2>章节</h2><ul></ul>".into(),
            placeholder: None,
            position: 30,
        },
        SeedBlock {
            id: "blk_04".into(),
            kind: "quote".into(),
            label: "引用".into(),
            author: Some("user".into()),
            rev: 2,
            html: "<p>用户写的内容</p>".into(),
            placeholder: None,
            position: 40,
        },
    ]
}

fn store() -> DocStore {
    let mut store = DocStore::in_memory("r1").expect("open");
    store.reset(&seed()).expect("seed");
    store
}

fn replace(actor: &str, block: &str, html: &str, epoch: u64) -> CommitRequest {
    CommitRequest {
        actor: actor.into(),
        task_id: Some("T-main".into()),
        block_id: block.into(),
        write: DocWrite::ReplaceNode { html: html.into() },
        base_rev: None,
        base_hash: None,
        lease_epoch: epoch,
        op_id: None,
        at: None,
        note: None,
        gate: None,
        op_name: None,
        must_preserve: vec![],
    }
}

fn acquire_agent(store: &mut DocStore, block: &str) -> u64 {
    let res = ResourceRef::doc_block("r1", block);
    match store
        .leases
        .acquire(
            &store.ledger,
            AcquireRequest {
                resource: res,
                holder: "agent:T-main".into(),
                mode: LeaseMode::Exclusive,
                reason: LeaseReason::TaskClaim,
                task_id: Some("T-main".into()),
                at: None,
            },
        )
        .unwrap()
    {
        AcquireOutcome::Ok(l) => l.epoch,
        AcquireOutcome::Rejected { code, hint } => panic!("lease rejected: {code} {hint}"),
    }
}

#[test]
fn t01_unknown_tool_denied() {
    let engine = PolicyEngine::new();
    let op = relay_core::Operation {
        op_id: "op_bad".into(),
        task_id: "T1".into(),
        step_id: "s1".into(),
        rationale: "test".into(),
        tool: "shell".into(),
        primitive: "act".into(),
        target: ResourceRef::doc_block("r1", "blk_03"),
        lease_epoch: 0,
        payload: serde_json::json!({}),
    };
    let verdict = engine.check_operation(&op);
    assert!(!verdict.is_ok());
    assert_eq!(verdict.code(), Some(ReasonCode::PolicyDenied));
}

#[test]
fn t02_hash_deterministic_and_sensitive() {
    let h1 = block_hash("<p>abc</p>");
    let h2 = block_hash("<p>abc</p>");
    let h3 = block_hash("<p>abd</p>");
    assert_eq!(h1, h2);
    assert_ne!(h1, h3);
    assert_eq!(h1.len(), 8);
    // 行尾空白不影响指纹
    assert_eq!(block_hash("<p>abc</p>   "), h1);
}

#[test]
fn t03_stale_base_rev_rejected() {
    let store = store();
    let epoch = store
        .leases
        .epoch_of(&store.ledger, &ResourceRef::doc_block("r1", "blk_03"))
        .unwrap();
    let mut req = replace("agent:T-main", "blk_03", "<h2>x</h2>", epoch);
    req.base_rev = Some(999);
    match store.commit(req).unwrap() {
        CommitOutcome::Rejected { code, .. } => assert_eq!(code, ReasonCode::BaseRevMismatch),
        other => panic!("expected rejection, got {other:?}"),
    }
}

#[test]
fn t04_op_id_is_idempotent() {
    let mut store = store();
    let epoch = acquire_agent(&mut store, "blk_03");
    let base = store.block("blk_03").unwrap().unwrap().rev;

    let mut first = replace("agent:T-main", "blk_03", "<h2>幂等</h2>", epoch);
    first.base_rev = Some(base);
    first.op_id = Some("op_dup".into());
    assert!(matches!(
        store.commit(first).unwrap(),
        CommitOutcome::Ok { .. }
    ));

    let mut second = replace("agent:T-main", "blk_03", "<h2>幂等</h2>", epoch);
    second.base_rev = Some(base + 1);
    second.op_id = Some("op_dup".into());
    match store.commit(second).unwrap() {
        CommitOutcome::Rejected { code, .. } => assert_eq!(code, ReasonCode::DuplicateOp),
        other => panic!("expected duplicate rejection, got {other:?}"),
    }
}

#[test]
fn t05_stale_epoch_rejected() {
    let mut store = store();
    let epoch = acquire_agent(&mut store, "blk_03");
    let base = store.block("blk_03").unwrap().unwrap().rev;
    let mut write = replace("agent:T-main", "blk_03", "<h2>幂等</h2>", epoch);
    write.base_rev = Some(base);
    assert!(store.commit(write).unwrap().ok());

    store
        .leases
        .release_all_by(&store.ledger, "agent:T-main", None)
        .unwrap();
    store
        .leases
        .takeover(&store.ledger, &ResourceRef::browser("tab_1"), None)
        .unwrap();

    let before = store.block("blk_03").unwrap().unwrap().rev;
    let mut stale = replace("agent:T-main", "blk_03", "<h2>晚到</h2>", epoch);
    stale.base_rev = Some(before);
    stale.op_id = Some("op_stale".into());
    match store.commit(stale).unwrap() {
        CommitOutcome::Rejected { code, .. } => assert_eq!(code, ReasonCode::StaleLeaseEpoch),
        other => panic!("expected stale epoch, got {other:?}"),
    }
}

#[test]
fn t06_user_lease_blocks_agent() {
    let mut store = store();
    let user_lease = match store
        .leases
        .acquire(
            &store.ledger,
            AcquireRequest {
                resource: ResourceRef::doc_block("r1", "blk_04"),
                holder: "user".into(),
                mode: LeaseMode::Exclusive,
                reason: LeaseReason::UserAuthoring,
                task_id: None,
                at: None,
            },
        )
        .unwrap()
    {
        AcquireOutcome::Ok(l) => l,
        AcquireOutcome::Rejected { code, hint } => panic!("{code} {hint}"),
    };
    match store
        .commit(replace("agent:T-main", "blk_04", "覆盖", user_lease.epoch))
        .unwrap()
    {
        CommitOutcome::Rejected { code, .. } => assert_eq!(code, ReasonCode::LeaseHeldByUser),
        other => panic!("expected user lease rejection, got {other:?}"),
    }
}

#[test]
fn t07_user_content_is_preserved() {
    let mut store = store();
    store
        .leases
        .release_all_by(&store.ledger, "user", None)
        .unwrap();
    let epoch = store
        .leases
        .epoch_of(&store.ledger, &ResourceRef::doc_block("r1", "blk_04"))
        .unwrap();
    match store
        .commit(replace("agent:T-main", "blk_04", "覆盖", epoch))
        .unwrap()
    {
        CommitOutcome::Rejected { code, .. } => assert_eq!(code, ReasonCode::PreserveViolation),
        other => panic!("expected preserve violation, got {other:?}"),
    }
}

#[test]
fn t08_must_preserve_assertion() {
    let store = store();
    let epoch = store
        .leases
        .epoch_of(&store.ledger, &ResourceRef::doc_block("r1", "blk_03"))
        .unwrap();
    let mut req = replace("agent:T-main", "blk_03", "新内容", epoch);
    req.must_preserve = vec!["必须出现这句话".into()];
    match store.commit(req).unwrap() {
        CommitOutcome::Rejected { code, .. } => assert_eq!(code, ReasonCode::PreserveViolation),
        other => panic!("expected preserve violation, got {other:?}"),
    }
}

#[test]
fn t09_whole_doc_lease_blocks_block_write() {
    let mut store = store();
    store
        .leases
        .acquire(
            &store.ledger,
            AcquireRequest {
                resource: ResourceRef::doc("r1"),
                holder: "user".into(),
                mode: LeaseMode::Exclusive,
                reason: LeaseReason::UserTakeover,
                task_id: None,
                at: None,
            },
        )
        .unwrap();
    let epoch = store
        .leases
        .epoch_of(&store.ledger, &ResourceRef::doc_block("r1", "blk_03"))
        .unwrap();
    match store
        .commit(replace("agent:T-main", "blk_03", "x", epoch))
        .unwrap()
    {
        CommitOutcome::Rejected { code, .. } => assert_eq!(code, ReasonCode::LeaseHeldByUser),
        other => panic!("expected whole-doc lease rejection, got {other:?}"),
    }
}

#[test]
fn t10_rejection_leaves_content_untouched() {
    let mut store = store();
    let before = store.block("blk_03").unwrap().unwrap();
    store
        .leases
        .release_all_by(&store.ledger, "user", None)
        .unwrap();
    let epoch = store
        .leases
        .epoch_of(&store.ledger, &ResourceRef::doc_block("r1", "blk_03"))
        .unwrap();
    let mut req = replace("agent:T-main", "blk_03", "这段不该落库", epoch);
    req.must_preserve = vec!["不存在的句子".into()];
    let outcome = store.commit(req).unwrap();
    assert!(!outcome.ok());
    let after = store.block("blk_03").unwrap().unwrap();
    assert_eq!(after.html, before.html);
    assert_eq!(after.hash, before.hash);
    assert_eq!(after.rev, before.rev);
}

#[test]
fn patch_append_inserts_before_closing_tag() {
    let mut store = store();
    let epoch = acquire_agent(&mut store, "blk_03");
    let base = store.block("blk_03").unwrap().unwrap().rev;
    let req = CommitRequest {
        actor: "agent:T-main".into(),
        task_id: Some("T-main".into()),
        block_id: "blk_03".into(),
        write: DocWrite::Patch {
            mode: PatchMode::Append,
            html: "<li>新条目</li>".into(),
        },
        base_rev: Some(base),
        base_hash: None,
        lease_epoch: epoch,
        op_id: None,
        at: None,
        note: None,
        gate: None,
        op_name: None,
        must_preserve: vec![],
    };
    let outcome = store.commit(req).unwrap();
    assert!(outcome.ok());
    let block = store.block("blk_03").unwrap().unwrap();
    assert_eq!(block.html, "<h2>章节</h2><ul><li>新条目</li></ul>");
}

#[test]
fn insert_uses_position_midpoint() {
    let store = store();
    let epoch = store
        .leases
        .epoch_of(&store.ledger, &ResourceRef::doc("r1"))
        .unwrap();
    let outcome = store
        .insert(InsertRequest {
            actor: "agent:T-main".into(),
            task_id: Some("T-main".into()),
            after_block_id: "blk_01".into(),
            new_block_id: "blk_new".into(),
            kind: "p".into(),
            html: "<p>新块</p>".into(),
            lease_epoch: epoch,
            op_id: Some("op_ins".into()),
            at: None,
        })
        .unwrap();
    match outcome {
        CommitOutcome::Ok { block, .. } => {
            // blk_01(10) 与 blk_02(20) 之间取中点 15
            assert_eq!(block.position, 15);
            assert_eq!(block.rev, 1);
        }
        other => panic!("insert failed: {other:?}"),
    }
    // 同一个 opId 再插入应被判重
    let dup = store
        .insert(InsertRequest {
            actor: "agent:T-main".into(),
            task_id: Some("T-main".into()),
            after_block_id: "blk_01".into(),
            new_block_id: "blk_new2".into(),
            kind: "p".into(),
            html: "<p>x</p>".into(),
            lease_epoch: epoch,
            op_id: Some("op_ins".into()),
            at: None,
        })
        .unwrap();
    assert_eq!(dup.code(), Some(ReasonCode::DuplicateOp));
}
