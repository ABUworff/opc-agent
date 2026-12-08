//! T2 门禁：路径越界 / 命令白名单 / 项目授权代际等安全用例。

use relay_workspace::boundary::{path_inside, resolve_within, WorkspaceBoundary};
use relay_workspace::files::{sha256_hex_bytes, FileImportLimits, FileTools};
use relay_workspace::grants::{canonical_project_root, verify_root_still_valid, ProjectGrants};
use relay_workspace::project::ProjectWorkspace;
use relay_workspace::{bash_deny_reason, AuthCode, BashTools};
use std::fs;
use std::path::Path;
use tempfile::tempdir;

/// 路径比较归一化：Windows 大小写不敏感、分隔符不统一、canonicalize 带 verbatim 前缀。
fn normalized_path(value: &str) -> String {
    let mut s = value.trim().replace('\\', "/");
    if cfg!(windows) {
        if let Some(rest) = s.strip_prefix("//?/").or_else(|| s.strip_prefix("//./")) {
            s = rest.to_string();
        }
        if let Some(rest) = s.strip_prefix("UNC/") {
            s = format!("//{rest}");
        }
    }
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    if cfg!(windows) {
        s = s.to_lowercase();
    }
    s
}

/// 创建指向目录的链接：unix 用 symlink；Windows 符号链接要管理员权限，改用 junction
/// （同样是指向目录的重解析点，能验证 realpath 边界）。
#[cfg(unix)]
fn link_dir(target: &Path, link: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[cfg(windows)]
fn link_dir(target: &Path, link: &Path) -> bool {
    std::process::Command::new("cmd")
        .args(["/d", "/s", "/c", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
}

#[cfg(not(any(unix, windows)))]
fn link_dir(_target: &Path, _link: &Path) -> bool {
    false
}

#[test]
fn rejects_path_traversal_and_absolute_paths() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    for bad in [
        "../etc/passwd",
        "a/../../b",
        "%2e%2e/secret",
        "..%2fsecret",
        "/etc/passwd",
        "//server/share",
        r"\\server\share",
        "C:\\Windows\\system32",
        "a\0b",
        "foo/./../../bar",
    ] {
        assert!(
            resolve_within(root, bad, false).is_err(),
            "should reject: {bad}"
        );
    }
    assert!(resolve_within(root, "a/b.txt", false).is_ok());
    assert_eq!(resolve_within(root, "", false).unwrap(), root);
}

#[test]
fn rejects_symlink_escape() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("root");
    let outside = dir.path().join("outside");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.txt"), "top secret").unwrap();
    let link = root.join("link");
    if !link_dir(&outside, &link) {
        eprintln!("skip rejects_symlink_escape：当前环境无法创建目录链接（权限不足）");
        return;
    }

    let resolved = resolve_within(&root, "link/secret.txt", false);
    assert!(
        resolved.is_err(),
        "symlink escape must be rejected: {resolved:?}"
    );
    // 链接本身（指向 root 之外）也不允许通过边界解析。
    assert!(resolve_within(&root, "link", false).is_err());
}

#[test]
fn path_inside_is_component_wise() {
    assert!(path_inside(
        std::path::Path::new("/a/b"),
        std::path::Path::new("/a/b/c")
    ));
    assert!(path_inside(
        std::path::Path::new("/a/b"),
        std::path::Path::new("/a/b")
    ));
    assert!(!path_inside(
        std::path::Path::new("/a/b"),
        std::path::Path::new("/a/bc")
    ));
    assert!(!path_inside(
        std::path::Path::new("/a/b"),
        std::path::Path::new("/a")
    ));
}

#[test]
fn bash_whitelist_and_dangerous_patterns() {
    for bad in [
        "rm -rf .",
        "curl http://x",
        "wget http://x",
        "cat ../../x",
        "cat /etc/passwd",
        "echo x > y",
        "cp a b",
        "git push",
        "python x.py",
    ] {
        assert!(bash_deny_reason(bad).is_some(), "should deny {bad}");
    }
    for ok in [
        "echo hi",
        "ls -la",
        "cat package.json",
        "git status",
        "git log --oneline",
        "node --version",
    ] {
        assert!(
            bash_deny_reason(ok).is_none(),
            "should allow {ok}: {:?}",
            bash_deny_reason(ok)
        );
    }
}

#[tokio::test]
async fn bash_runs_inside_sandbox() {
    let dir = tempdir().unwrap();
    let tools = BashTools::new(dir.path());
    // Windows 走 cmd.exe（pwd 可能命中 Git 的 pwd.exe 并输出 /tmp 形态），用 cmd 内建 %CD%。
    let command = if cfg!(windows) { "echo %CD%" } else { "pwd" };
    let out = tools.run(command, 5_000).await;
    assert!(out.ok, "{}", out.stderr);
    assert_eq!(
        normalized_path(&out.stdout),
        normalized_path(&dir.path().canonicalize().unwrap().to_string_lossy())
    );
    let denied = tools.run("rm -rf .", 5_000).await;
    assert!(!denied.ok);
    assert!(denied.denied.is_some());
}

#[tokio::test]
async fn import_files_limits_and_cards() {
    let dir = tempdir().unwrap();
    let source = dir.path().join("source");
    let sandbox = dir.path().join("sandbox");
    fs::create_dir_all(&source).unwrap();
    let md_text = "# 导入标题\n\nabc";
    let txt_text = "plain text";
    let md = source.join("note.md");
    let txt = source.join("note.txt");
    let exe = source.join("bad.exe");
    let big = source.join("big.txt");
    let quota = source.join("quota.txt");
    fs::write(&md, md_text).unwrap();
    fs::write(&txt, txt_text).unwrap();
    fs::write(&exe, "no").unwrap();
    fs::write(&big, "x".repeat(65)).unwrap();
    fs::write(&quota, "q".repeat(40)).unwrap();

    let tools = FileTools::with_limits(
        &sandbox,
        FileImportLimits {
            max_file_bytes: 64,
            max_total_bytes: 50,
        },
    );
    let imported = tools
        .import_files(&[
            md.to_string_lossy().into(),
            txt.to_string_lossy().into(),
            exe.to_string_lossy().into(),
            big.to_string_lossy().into(),
        ])
        .await;
    assert_eq!(imported.len(), 4);

    let md_import = &imported[0];
    assert!(md_import.ok, "{:?}", md_import.detail);
    assert_eq!(md_import.card_kind.as_deref(), Some("md"));
    assert_eq!(md_import.content.as_deref(), Some(md_text));
    assert_eq!(
        md_import.hash.as_deref(),
        Some(sha256_hex_bytes(md_text.as_bytes()).as_str())
    );
    let md_file = md_import.file_path.as_ref().unwrap();
    assert!(md_file.starts_with(&sandbox.join("files").to_string_lossy().to_string()));
    assert!(std::path::Path::new(md_file).exists());

    assert_eq!(imported[1].card_kind.as_deref(), Some("source"));
    assert_eq!(imported[1].content.as_deref(), Some(txt_text));
    assert!(!imported[2].ok);
    assert!(imported[2]
        .detail
        .as_deref()
        .unwrap_or_default()
        .contains("格式不支持"));
    assert!(!imported[3].ok);
    assert!(imported[3]
        .detail
        .as_deref()
        .unwrap_or_default()
        .contains("文件过大"));

    let quota_result = tools.import_files(&[quota.to_string_lossy().into()]).await;
    assert!(!quota_result[0].ok);
    assert!(quota_result[0]
        .detail
        .as_deref()
        .unwrap_or_default()
        .contains("沙箱容量已满"));
}

#[tokio::test]
async fn file_write_cas_and_escape() {
    let dir = tempdir().unwrap();
    let tools = FileTools::new(dir.path());
    let first = tools.write("notes/a.txt", "hello", None);
    assert!(first.ok);
    let hash = first.hash.clone().unwrap();
    let stale = tools.write("notes/a.txt", "world", Some("deadbeef"));
    assert!(!stale.ok);
    assert!(stale.detail.unwrap().contains("BASE_HASH_MISMATCH"));
    let ok = tools.write("notes/a.txt", "world", Some(&hash));
    assert!(ok.ok);
    assert!(!tools.write("../escape.txt", "x", None).ok);
    assert!(!tools.write("/etc/passwd", "x", None).ok);
    let read = tools.read("notes/a.txt", 100);
    assert!(read.ok);
    assert_eq!(read.content.as_deref(), Some("world"));
}

/// 回归（中危#3）：盘符根 / 文件系统根不能当项目文件夹（旧实现字符串比较放行）。
#[test]
fn regression_grants_rejects_filesystem_root() {
    // Unix 的 / 是文件系统根；Windows 盘符根（含正/反斜杠写法）同样是文件系统根。
    let mut cases: Vec<String> = Vec::new();
    if cfg!(windows) {
        let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string());
        cases.push(format!("{drive}\\"));
        cases.push(format!("{drive}/"));
        // Windows 上裸 / 没有盘符前缀，先被判「必须是绝对路径」，同样拒绝即可。
        let bare = match canonical_project_root("/", None) {
            Ok(_) => panic!("应拒绝 /"),
            Err(err) => err,
        };
        assert_eq!(bare.code, AuthCode::AuthInvalidRoot, "/ -> {bare}");
    } else {
        cases.push("/".to_string());
    }
    for raw in cases {
        let err = match canonical_project_root(&raw, None) {
            Ok(_) => panic!("应拒绝文件系统根：{raw}"),
            Err(err) => err,
        };
        assert_eq!(err.code, AuthCode::AuthRootTooBroad, "{raw} -> {err}");
    }
}

/// 回归（中危#3）：Windows 大小写不同的同一路径不能被判成「真实路径已变化」。
#[cfg(windows)]
#[test]
fn regression_verify_root_is_case_insensitive() {
    let dir = tempdir().unwrap();
    let project = dir.path().join("ProjectDir");
    fs::create_dir_all(&project).unwrap();
    let canonical = fs::canonicalize(&project).unwrap();
    let parent = canonical.parent().unwrap();
    let shouty = parent.join(canonical.file_name().unwrap().to_string_lossy().to_uppercase());
    if !shouty.exists() {
        eprintln!("skip regression_verify_root_is_case_insensitive：文件系统大小写敏感");
        return;
    }
    assert_ne!(shouty, canonical);
    verify_root_still_valid(&shouty).expect("大小写不同的同一路径应视为未变化");
    verify_root_still_valid(&canonical).expect("canonical 路径应通过复检");
}

/// 已删除的项目目录必须被复检拒绝，真实目录必须通过（跨平台）。
#[test]
fn regression_verify_root_rejects_missing_root() {
    let dir = tempdir().unwrap();
    let missing = dir.path().join("gone");
    let err = verify_root_still_valid(&missing).expect_err("不存在的目录必须拒绝");
    assert_eq!(err.code, AuthCode::AuthInvalidRoot);
    verify_root_still_valid(dir.path()).expect("真实目录应通过复检");
}

#[test]
fn grants_generation_and_lifecycle() {
    let dir = tempdir().unwrap();
    let project_root = dir.path().join("proj");
    fs::create_dir_all(&project_root).unwrap();
    fs::write(project_root.join("keep.txt"), "keep").unwrap();
    let mut grants = ProjectGrants::new(dir.path().join("state"));

    let view = grants
        .grant(
            None,
            project_root.to_str().unwrap(),
            Some("Proj".into()),
            Some(1_000),
            true,
        )
        .unwrap();
    let pid = view.project_id.clone().unwrap();
    assert_eq!(view.status, "granted");
    assert!(view.active);
    let g1 = view.generation;

    let revoked = grants.revoke(pid.clone(), Some(2_000)).unwrap();
    assert_eq!(revoked.status, "revoked");
    assert!(revoked.generation > g1);
    assert!(grants.activate(pid.clone()).is_err());

    // 重新授权后归档：活动项目被清空，但磁盘文件不动
    grants
        .grant(
            Some(pid.clone()),
            project_root.to_str().unwrap(),
            None,
            Some(3_000),
            true,
        )
        .unwrap();
    let archived = grants
        .set_lifecycle("archive", pid.clone(), Some(4_000))
        .unwrap();
    assert!(archived.disk_untouched);
    assert_eq!(
        archived.view.lifecycle,
        Some(relay_workspace::Lifecycle::Archived)
    );
    assert_eq!(archived.view.status, "granted");
    assert!(grants.active_project_id().is_none());
    assert!(project_root.join("keep.txt").exists());

    let restored = grants
        .set_lifecycle("restore", pid.clone(), Some(5_000))
        .unwrap();
    assert_eq!(
        restored.view.lifecycle,
        Some(relay_workspace::Lifecycle::Active)
    );
    let purged = grants.set_lifecycle("purge", pid, Some(6_000)).unwrap();
    assert_eq!(purged.view.status, "none");
    assert!(project_root.join("keep.txt").exists());
}

#[test]
fn project_write_token_dies_on_revoke() {
    let dir = tempdir().unwrap();
    let project_root = dir.path().join("proj");
    fs::create_dir_all(&project_root).unwrap();
    let mut ws = ProjectWorkspace::new(ProjectGrants::new(dir.path().join("state")));
    let view = ws
        .grant(None, project_root.to_str().unwrap(), None)
        .unwrap();
    let pid = view.project_id.unwrap();

    let token = ws.begin_write("a.txt").unwrap();
    let written = ws.commit_write(&token.id, b"hello");
    assert!(written.ok, "{:?}", written.detail);

    let token2 = ws.begin_write("b.txt").unwrap();
    ws.revoke(pid).unwrap();
    let result = ws.commit_write(&token2.id, b"nope");
    assert!(!result.ok);
    assert_eq!(result.code, Some(relay_workspace::AuthCode::AuthRevoked));
    assert!(!project_root.join("b.txt").exists());

    // 撤销后所有读写都被拒
    assert!(!ws.read_text("a.txt").ok);
}

#[test]
fn workspace_store_and_search() {
    let dir = tempdir().unwrap();
    let mut store = relay_workspace::WorkspaceStore::new(dir.path().join("sessions"));
    let ws = store.create("写一份周报");
    let ws = store.update(&ws, "写一份季度总结");
    assert!(ws.dir.contains(&ws.meta.id));
    let current = store.current().unwrap();
    assert_eq!(current.meta.goal, "写一份季度总结");

    let file = std::path::Path::new(&ws.dir).join("context.jsonl");
    let mut log = relay_workspace::ContextLog::new(&file);
    log.append("user", "请总结这周的进展");
    log.append("agent", "这是周报草稿");
    let entries = store.read_context(&ws.meta.id, 0, 99);
    assert_eq!(entries.len(), 2);
    let hits = store.search("周报", 10);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, ws.meta.id);
}

#[test]
fn evidence_bundle_contains_entries() {
    let dir = tempdir().unwrap();
    let bundle = relay_workspace::build_evidence_bundle(
        dir.path(),
        vec![
            relay_workspace::BundleEntry::text("events.json", "[]"),
            relay_workspace::BundleEntry::binary("shot.png", vec![1, 2, 3]),
        ],
    )
    .unwrap();
    assert!(bundle.file.exists());
    let file = fs::File::open(&bundle.file).unwrap();
    let mut zip = zip::ZipArchive::new(file).unwrap();
    assert_eq!(zip.len(), 2);
    let mut names: Vec<String> = (0..zip.len())
        .map(|i| zip.by_index(i).unwrap().name().to_string())
        .collect();
    names.sort();
    assert_eq!(names, vec!["events.json", "shot.png"]);
}

#[test]
fn workspace_boundary_artifact_containment() {
    let dir = tempdir().unwrap();
    let sandbox = dir.path().join("sandbox");
    let evidence = dir.path().join("evidence");
    let exports = dir.path().join("exports");
    fs::create_dir_all(&sandbox).unwrap();
    fs::create_dir_all(&evidence).unwrap();
    fs::create_dir_all(&exports).unwrap();
    fs::write(evidence.join("a.txt"), "x").unwrap();
    fs::write(dir.path().join("outside.txt"), "x").unwrap();
    let boundary = WorkspaceBoundary::new(relay_workspace::BoundaryPaths {
        dir: dir.path().to_path_buf(),
        sandbox_dir: sandbox.clone(),
        evidence_dir: evidence.clone(),
        export_dir: exports,
    });
    assert!(boundary.is_artifact_path(&evidence.join("a.txt")));
    assert!(!boundary.is_artifact_path(&dir.path().join("outside.txt")));
    let artifacts = boundary.artifacts();
    assert_eq!(artifacts.len(), 1);
    assert_eq!(artifacts[0].relative_path, "evidence/a.txt");
}
