use relay_context::bm25::{Bm25Doc, Bm25Index};
use relay_context::{ContextLayer, SkillLine, ToolLine};
use tempfile::tempdir;

#[test]
fn layer_writes_and_reads_whitelisted_files() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("ws");
    let sandbox = dir.path().join("sandbox");
    std::fs::create_dir_all(&sandbox).unwrap();
    let mut layer = ContextLayer::new(&ws, &sandbox);
    layer.ensure().unwrap();

    let catalog = vec![Bm25Doc {
        name: "doc.replaceBlock".into(),
        desc: "改写块".into(),
        args: "html".into(),
    }];
    let index = layer.index(
        &[ToolLine {
            name: "doc.replaceBlock".into(),
            desc: "改写块".into(),
        }],
        &[SkillLine {
            id: "sk1".into(),
            name: "写周报".into(),
        }],
        &[],
        &["doc.replaceBlock".to_string()],
        &catalog,
    );
    assert!(index.contains("doc.replaceBlock — 改写块"));
    assert!(index.contains("sk1 — 写周报"));
    assert!(index.contains("本任务已发现（1）"));
    layer.write_index(&index).unwrap();

    let pointer = layer.write_observation(3, "【页面】example.com\n正文内容");
    assert_eq!(pointer.version, 3);
    assert_eq!(pointer.pointer, "context/latest.md#v3");
    assert!(pointer.summary.contains("【页面】"));

    let line = layer
        .append_history(
            3,
            "doc.replaceBlock",
            "改标题",
            &serde_json::json!({"blockId":"b1"}),
            true,
            "ok",
        )
        .unwrap();
    assert_eq!(line, 1);
    assert_eq!(layer.history_line_count(), 1);

    // 只允许 context/design/pages
    assert!(!layer.read("../secret", None).ok);
    assert!(!layer.read("src/main.rs", None).ok);

    let read = layer.read("context/index.md", Some("1-3"));
    assert!(read.ok);
    assert_eq!(read.count, Some(3));
    assert!(read.text.starts_with("1: "));

    let latest = layer.read("context/latest.md", None);
    assert!(latest.ok);
    assert_eq!(latest.version, Some(3));

    // design/pages 从沙箱读取
    std::fs::create_dir_all(sandbox.join("design")).unwrap();
    std::fs::write(sandbox.join("design/design.md"), "# 设计\n品牌蓝 #6ee7b7").unwrap();
    let design = layer.read("design/design.md", None);
    assert!(design.ok);
    assert!(design.text.contains("品牌蓝"));
}

#[test]
fn bm25_golden_ranking_matches_legacy_formula() {
    let docs = vec![
        Bm25Doc {
            name: "canvas.addNode".into(),
            desc: "在画布上新增一张卡片".into(),
            args: "kind, x, y".into(),
        },
        Bm25Doc {
            name: "canvas.connect".into(),
            desc: "连接画布上的两张卡片".into(),
            args: "from, to".into(),
        },
        Bm25Doc {
            name: "doc.replaceBlock".into(),
            desc: "改写文档中的某个块".into(),
            args: "blockId, html".into(),
        },
        Bm25Doc {
            name: "browser.snapshot".into(),
            desc: "读取当前页面结构".into(),
            args: "tabId".into(),
        },
    ];
    let index = Bm25Index::new(docs);
    let ranked: Vec<String> = index
        .search("画布 卡片", 4)
        .into_iter()
        .map(|h| h.name)
        .collect();
    // 旧版 TS bm25 用同一公式与同一语料，排序结果固定。
    assert_eq!(ranked, vec!["canvas.connect", "canvas.addNode"]);
}

// ---------------------------------------------------------------------------
// bug #7：只做字符串 ".." 检查挡不住软链 / Windows 目录联接，必须 realpath 后校验前缀
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn link_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(unix)]
fn link_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[cfg(windows)]
fn link_file(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::os::windows::fs::symlink_file(target, link).is_ok()
}

#[cfg(unix)]
fn link_file(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[test]
fn layer_read_rejects_directory_link_escape() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("ws");
    let sandbox = dir.path().join("sandbox");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&sandbox).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.md"), "越界机密").unwrap();

    let layer = ContextLayer::new(&ws, &sandbox);
    layer.ensure().unwrap();

    // sandbox/pages -> outside（Windows 用目录联接，Unix 用符号链接）
    let link = sandbox.join("pages");
    if !link_dir(&outside, &link) {
        eprintln!("跳过：本机无法创建目录链接（需要 mklink /J 或 symlink 权限）");
        return;
    }
    let escaped = layer.read("pages/secret.md", None);
    assert!(!escaped.ok, "目录联接逃逸必须失败，实际：{escaped:?}");
    assert!(
        escaped.detail.as_deref().unwrap_or_default().contains("路径越界"),
        "错误信息应说明越界：{:?}",
        escaped.detail
    );

    // context/ 根下的联接同样要挡住
    let inner = ws.join("context").join("evil");
    if link_dir(&outside, &inner) {
        let escaped = layer.read("context/evil/secret.md", None);
        assert!(!escaped.ok, "context/ 下联接逃逸必须失败");
        assert!(escaped.detail.as_deref().unwrap_or_default().contains("路径越界"));
    }

    // 合法文件仍然可读（由 layer_read_still_works_for_regular_files_after_escape_guard 覆盖）
}

#[test]
fn layer_read_still_works_for_regular_files_after_escape_guard() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("ws");
    let sandbox = dir.path().join("sandbox");
    std::fs::create_dir_all(&sandbox).unwrap();
    let layer = ContextLayer::new(&ws, &sandbox);
    layer.ensure().unwrap();

    std::fs::create_dir_all(sandbox.join("pages")).unwrap();
    std::fs::write(sandbox.join("pages/ok.md"), "正常内容").unwrap();
    let ok = layer.read("pages/ok.md", None);
    assert!(ok.ok, "正常文件必须可读：{ok:?}");
    assert!(ok.text.contains("正常内容"));

    // 字面量 ".." 仍然被拒（原白名单检查保留）
    assert!(!layer.read("context/../secret", None).ok);
    // 不存在的文件给出明确失败
    let missing = layer.read("context/nope.md", None);
    assert!(!missing.ok);
    assert!(missing.detail.as_deref().unwrap_or_default().contains("不存在"));
}

#[test]
fn layer_read_rejects_file_symlink_escape() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("ws");
    let sandbox = dir.path().join("sandbox");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&sandbox).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.md"), "越界机密").unwrap();

    let layer = ContextLayer::new(&ws, &sandbox);
    layer.ensure().unwrap();
    std::fs::create_dir_all(ws.join("context")).unwrap();

    if !link_file(&outside.join("secret.md"), &ws.join("context/evil.md")) {
        eprintln!("跳过：本机无法创建文件符号链接");
        return;
    }
    let escaped = layer.read("context/evil.md", None);
    assert!(!escaped.ok, "文件软链逃逸必须失败");
    assert!(
        escaped.detail.as_deref().unwrap_or_default().contains("路径越界"),
        "错误信息应说明越界：{:?}",
        escaped.detail
    );
}

