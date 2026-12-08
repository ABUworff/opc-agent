//! 10 条已修 bug 的回归证据：每条一个测试，全部直接打 engine / proof 的真实实现。
//!
//! 对应 HANDOFF.md §3.3：
//! 1 ProofKey 用 CSPRNG（本文件 regression_proof_key_generate_uses_csprng）
//! 2 validate_id 拒绝目录穿越（regression_validate_id_blocks_traversal）
//! 3 CheckFileInfo 用落盘 mtime（regression_check_file_info_uses_stored_mtime）
//! 4 带锁回调必 LockConflict → 回调 ignore_lock、公开 put 仍校验（regression_callback_ignores_lock_but_public_put_respects_it）
//! 5 SaveError 分支不可达（regression_callback_saveerror_reported_before_persist）
//! 6 过期回调覆盖新版本（regression_callback_stale_key_rejected）
//! 7 require_proof 缺头静默放行（tests/e2e.rs::e2e_auth_rejects_unauthorized_requests）
//! 8 access_token 百分号解码（src/bin/gateway.rs::regression_percent_decode_only_decodes_hex_and_keeps_plus）
//! 9 回调 URL 注入（src/bin/gateway.rs::regression_fetch_url_rejects_non_http_and_option_injection）
//! 10 list_files 按 id 排序（regression_list_files_sorted_by_id）

use base64::Engine as _;
use relay_office::engine::TOKEN_TTL_SECS;
use relay_office::{
    generate_docx, EditCallback, Gateway, GatewayConfig, GatewayError, ProofKey,
};
use serde_json::{json, Value};
use std::cell::Cell;

fn gateway(dir: &std::path::Path) -> Gateway {
    let proof = ProofKey::generate();
    Gateway::with_proof_key(GatewayConfig::new(dir, proof.to_base64()), proof)
        .expect("初始化网关")
}

fn docx(title: &str) -> Vec<u8> {
    generate_docx(title, &[]).unwrap()
}

fn saved_callback(url: &str, key: Option<String>) -> EditCallback {
    EditCallback {
        status: 2,
        url: Some(url.to_string()),
        key,
        users: None,
        actions: None,
    }
}

// bug 1：旧实现用时间种子 LCG 生成 proof key，可预测；现在必须是 32 字节 CSPRNG。
#[test]
fn regression_proof_key_generate_uses_csprng() {
    let a = ProofKey::generate();
    let b = ProofKey::generate();
    assert_ne!(a.to_base64(), b.to_base64(), "两次生成不能相同");
    let raw = base64::engine::general_purpose::STANDARD
        .decode(a.to_base64())
        .expect("key 应是合法 base64");
    assert_eq!(raw.len(), 32, "proof key 必须是 32 字节");
    assert_ne!(
        a.sign("token", "1000000"),
        b.sign("token", "1000000"),
        "不同 key 对同一输入签名必须不同"
    );
    assert_ne!(raw.iter().filter(|byte| **byte == 0).count(), 32);
}

// bug 2：id 未校验 → "../x" 可逃出 root；现在只允许 ASCII 字母数字 - _。
#[test]
fn regression_validate_id_blocks_traversal() {
    let dir = tempfile::tempdir().unwrap();
    let g = gateway(dir.path());
    let bytes = docx("x");
    for bad in ["", "../evil", "a/b", "a\\b", "a.b", "id with space", "中文", "a?b"] {
        let err = g.create_file(bad, "x.docx", &bytes).unwrap_err();
        assert!(
            matches!(err, GatewayError::BadRequest(_)),
            "{bad:?} 应被拒绝，实际 {err:?}"
        );
    }
    assert!(g.list_files().is_empty(), "被拒绝的 id 不能登记");
    assert!(
        std::fs::read_dir(dir.path()).unwrap().next().is_none(),
        "被拒绝的 id 不能写盘"
    );
    assert!(matches!(
        g.get_bytes("../evil"),
        Err(GatewayError::BadRequest(_))
    ));
    assert!(matches!(
        g.lock("../evil", "L"),
        Err(GatewayError::BadRequest(_))
    ));
    g.create_file("ok-id_1", "x.docx", &bytes).expect("合法 id 仍可用");
}

// bug 3：CheckFileInfo 的 last_modified_time 旧实现返回当前时间；现在取落盘的 updated_at。
#[test]
fn regression_check_file_info_uses_stored_mtime() {
    let dir = tempfile::tempdir().unwrap();
    let proof = ProofKey::generate();
    let g = Gateway::with_proof_key(
        GatewayConfig::new(dir.path(), proof.to_base64()),
        proof.clone(),
    )
    .unwrap();
    g.create_file("mtime1", "a.docx", &docx("a")).unwrap();

    let meta_path = dir.path().join("mtime1.meta.json");
    let mut meta: Value =
        serde_json::from_str(&std::fs::read_to_string(&meta_path).unwrap()).unwrap();
    meta["updated_at"] = json!(1_000_000_000u64);
    std::fs::write(&meta_path, serde_json::to_string_pretty(&meta).unwrap()).unwrap();
    drop(g);

    let g2 = Gateway::with_proof_key(
        GatewayConfig::new(dir.path(), proof.to_base64()),
        proof,
    )
    .unwrap();
    let info = g2.check_file_info("mtime1").unwrap();
    assert_eq!(
        info.last_modified_time.as_deref(),
        Some("2001-09-09T01:46:40+00:00"),
        "必须返回落盘时间，而不是 now()"
    );
}

// bug 4：回调写回时 ONLYOFFICE 不传 X-WOPI-Lock，旧实现一律 LockConflict；现在回调 ignore_lock，
// 但公开 put_file 仍然尊重锁。
#[test]
fn regression_callback_ignores_lock_but_public_put_respects_it() {
    let dir = tempfile::tempdir().unwrap();
    let g = gateway(dir.path());
    g.create_file("cb1", "a.docx", &docx("v1")).unwrap();
    g.lock("cb1", "lock-A").unwrap();

    let v2 = docx("v2");
    g.handle_callback("cb1", &saved_callback("http://ds/cache/a.docx", None), |_| {
        Ok(v2.clone())
    })
    .expect("带锁回调必须能写回");

    assert_eq!(g.capability_extract("cb1").unwrap(), "v2");
    let file = g.list_files().into_iter().find(|f| f.id == "cb1").unwrap();
    assert_eq!(file.lock_id.as_deref(), Some("lock-A"), "回调不应清锁");
    assert!(
        matches!(g.put_file("cb1", &v2, None), Err(GatewayError::LockConflict(_))),
        "公开 put_file 仍必须校验锁"
    );
}

// bug 5：旧实现先 should_persist 再判 SaveError，导致 SaveError 分支不可达；
// 现在 SaveError 直接报错，且不会去下载。
#[test]
fn regression_callback_saveerror_reported_before_persist() {
    let dir = tempfile::tempdir().unwrap();
    let g = gateway(dir.path());
    g.create_file("se1", "a.docx", &docx("old")).unwrap();

    let called = Cell::new(false);
    let cb = EditCallback {
        status: 3,
        url: Some("http://ds/cache/se1.docx".into()),
        key: None,
        users: None,
        actions: None,
    };
    let err = g
        .handle_callback("se1", &cb, |_| {
            called.set(true);
            Ok(Vec::new())
        })
        .unwrap_err();
    assert!(matches!(err, GatewayError::Document(_)), "{err:?}");
    assert!(!called.get(), "SaveError 不应下载文件");
    assert_eq!(g.capability_extract("se1").unwrap(), "old");
}

// bug 6：旧实现里过期 key 的回调会覆盖新版本；现在 key 与当前 version 不符即 400。
#[test]
fn regression_callback_stale_key_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let g = gateway(dir.path());
    g.create_file("st1", "a.docx", &docx("old")).unwrap();

    let err = g
        .handle_callback(
            "st1",
            &saved_callback("http://ds/cache/st1.docx", Some("stale-key".into())),
            |_| Ok(docx("hacked")),
        )
        .unwrap_err();
    assert!(matches!(err, GatewayError::BadRequest(_)), "{err:?}");
    assert!(err.to_string().contains("过期"), "{err}");
    assert_eq!(
        g.capability_extract("st1").unwrap(),
        "old",
        "过期回调不能覆盖内容"
    );

    // 当前 version 的回调仍然成功
    let current = g.check_file_info("st1").unwrap().version;
    g.handle_callback(
        "st1",
        &saved_callback("http://ds/cache/st1.docx", Some(current.clone())),
        |_| Ok(docx("v2")),
    )
    .unwrap();
    assert_eq!(g.capability_extract("st1").unwrap(), "v2");

    // 同一个 key 再用一次就已经过期（版本已变）
    let err = g
        .handle_callback(
            "st1",
            &saved_callback("http://ds/cache/st1.docx", Some(current)),
            |_| Ok(docx("stale")),
        )
        .unwrap_err();
    assert!(matches!(err, GatewayError::BadRequest(_)), "{err:?}");
}

// 配合 bug 7：access_token 过去只是 proof 的签名材料，可以挪到别的文件用；
// 现在 token 参与 file id 签名，换文件 / 坏签名 / 过期 / 未来时间一律拒绝。
#[test]
fn regression_token_bound_to_file_and_expiry() {
    let dir = tempfile::tempdir().unwrap();
    let g = gateway(dir.path());
    let issued = g.issue_token("f1", 1_700_000_000);
    assert!(g.verify_token("f1", &issued, 1_700_000_001).is_ok());

    let wrong_file = g.verify_token("f2", &issued, 1_700_000_001).unwrap_err();
    assert!(wrong_file.to_string().contains("不匹配"), "{wrong_file}");

    let mut tampered = issued.clone();
    let last = tampered.pop().expect("token 非空");
    tampered.push(if last == 'A' { 'B' } else { 'A' });
    assert!(
        g.verify_token("f1", &tampered, 1_700_000_001).is_err(),
        "篡改签名必须失败"
    );

    assert!(
        g.verify_token("f1", &issued, 1_700_000_000 + TOKEN_TTL_SECS + 1)
            .is_err(),
        "超过 TTL 必须失败"
    );
    assert!(
        g.verify_token("f1", &issued, 1_700_000_000 - 120).is_err(),
        "签发时间在未来必须失败"
    );
    assert!(g.verify_token("f1", "no-dots", 1_700_000_000).is_err());
}

// bug 10：list_files 旧实现按 HashMap 遍历顺序返回；现在必须按 id 升序。
#[test]
fn regression_list_files_sorted_by_id() {
    let dir = tempfile::tempdir().unwrap();
    let g = gateway(dir.path());
    for id in ["zeta", "alpha", "mid"] {
        g.create_file(id, &format!("{id}.docx"), &docx(id)).unwrap();
    }
    let ids: Vec<String> = g.list_files().into_iter().map(|f| f.id).collect();
    assert_eq!(ids, vec!["alpha", "mid", "zeta"]);
}
