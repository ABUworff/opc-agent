//! 项目工作区：把授权表与真实文件读写绑在一起。
//!
//! 写入采用「先取令牌、再提交」：令牌里带授权代际（generation），
//! 撤销/切换/归档后旧令牌立即失效，避免在途写入落到已撤销的目录。

use crate::boundary::{path_inside, resolve_within};
use crate::files::sha12;
use crate::grants::{
    now_ms, verify_root_still_valid, AuthCode, AuthFailure, LifecycleResult, ProjectGrants,
    ProjectRecord, ProjectSelector, ProjectView,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_SNAPSHOT_ENTRIES: usize = 4000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAuth {
    pub project_id: String,
    pub root: PathBuf,
    pub generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteToken {
    pub id: String,
    pub abs: PathBuf,
    pub relative: String,
    pub generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveOk {
    pub abs: PathBuf,
    pub relative: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectWriteResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub abs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relative: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<AuthCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl ProjectWriteResult {
    fn fail(e: AuthFailure) -> Self {
        Self {
            ok: false,
            abs: None,
            relative: None,
            size: None,
            hash: None,
            code: Some(e.code),
            detail: Some(format!("{}：{}", e.code.as_str(), e.detail)),
        }
    }
    fn fail_detail(detail: impl Into<String>) -> Self {
        Self {
            ok: false,
            abs: None,
            relative: None,
            size: None,
            hash: None,
            code: None,
            detail: Some(detail.into()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectReadResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub abs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relative: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<AuthCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectListOk {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub abs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entries: Option<Vec<crate::files::DirEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<AuthCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiskSnapshot {
    pub exists: bool,
    pub entries: usize,
    pub bytes: u64,
    pub digest: String,
}

pub fn snapshot_disk(root_abs: &Path, max_entries: usize) -> DiskSnapshot {
    if !root_abs.is_dir() {
        return DiskSnapshot {
            exists: false,
            entries: 0,
            bytes: 0,
            digest: sha12(b"missing"),
        };
    }
    let mut entries = 0usize;
    let mut bytes = 0u64;
    let mut names: Vec<String> = Vec::new();
    let mut stack = vec![root_abs.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(items) = fs::read_dir(&dir) else {
            continue;
        };
        for item in items.flatten() {
            if entries >= max_entries {
                break;
            }
            let path = item.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            entries += 1;
            names.push(path.to_string_lossy().to_string());
            if meta.is_dir() {
                stack.push(path);
            } else {
                bytes += meta.len();
            }
        }
        if entries >= max_entries {
            break;
        }
    }
    names.sort();
    DiskSnapshot {
        exists: true,
        entries,
        bytes,
        digest: sha12(names.join("\n").as_bytes()),
    }
}

pub struct ProjectWorkspace {
    pub grants: ProjectGrants,
    tokens: HashMap<String, WriteToken>,
    seq: u64,
}

impl ProjectWorkspace {
    pub fn new(grants: ProjectGrants) -> Self {
        Self {
            grants,
            tokens: HashMap::new(),
            seq: 0,
        }
    }

    pub fn project_id(&mut self) -> Option<String> {
        self.grants.active_project_id()
    }

    pub fn bound(&mut self) -> bool {
        self.grants.active_project_id().is_some()
    }

    /// 当前可写授权；未绑定 / 撤销 / 非 active / 磁盘失效都会返回错误。
    pub fn access(&mut self) -> Result<ProjectAuth, AuthFailure> {
        let Some(record) = self.grants.active_record() else {
            return Err(AuthFailure::new(AuthCode::AuthRequired, "尚未绑定项目"));
        };
        if record.revoked_at.is_some() {
            return Err(AuthFailure::new(
                AuthCode::AuthRevoked,
                "项目授权已撤销，请重新授权",
            ));
        }
        if record.lifecycle != crate::grants::Lifecycle::Active {
            return Err(AuthFailure::new(
                AuthCode::AuthLifecycle,
                "项目不在活动状态",
            ));
        }
        let root = PathBuf::from(&record.root);
        verify_root_still_valid(&root)?;
        Ok(ProjectAuth {
            project_id: record.project_id,
            root,
            generation: record.generation,
        })
    }

    /// FileTools / BashTools 的拒绝钩子：绑定项目但授权不可用时返回文案。
    pub fn deny(&mut self) -> Option<String> {
        self.grants.active_project_id()?;
        self.access()
            .err()
            .map(|e| format!("{}：{}", e.code.as_str(), e.detail))
    }

    /// 工具根目录：绑定项目就用项目 root，否则回落到会话沙箱。
    pub fn tool_root(&mut self, fallback: &Path) -> PathBuf {
        match self.access() {
            Ok(auth) => auth.root,
            Err(_) => fallback.to_path_buf(),
        }
    }

    /// FileTools 的 scope 钩子：未绑定项目返回 None（走沙箱）。
    pub fn scope(&mut self, input: &str) -> Option<Result<PathBuf, String>> {
        self.grants.active_project_id()?;
        Some(
            self.resolve(input)
                .map(|r| r.abs)
                .map_err(|e| format!("{}：{}", e.code.as_str(), e.detail)),
        )
    }

    pub fn resolve(&mut self, input: &str) -> Result<ResolveOk, AuthFailure> {
        let auth = self.access()?;
        let abs = resolve_within(&auth.root, input, false)
            .map_err(|e| AuthFailure::new(AuthCode::AuthInvalidRoot, e.to_string()))?;
        if abs != auth.root && !path_inside(&auth.root, &abs) {
            return Err(AuthFailure::new(AuthCode::AuthInvalidRoot, "越界"));
        }
        let relative = abs
            .strip_prefix(&auth.root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        Ok(ResolveOk { abs, relative })
    }

    pub fn begin_write(&mut self, input: &str) -> Result<WriteToken, AuthFailure> {
        let auth = self.access()?;
        let resolved = self.resolve(input)?;
        self.seq += 1;
        let token = WriteToken {
            id: format!("wt_{}", self.seq),
            abs: resolved.abs,
            relative: resolved.relative,
            generation: auth.generation,
        };
        self.tokens.insert(token.id.clone(), token.clone());
        Ok(token)
    }

    /// 提交写入：再次校验授权代际，旧令牌（撤销/切换前的）立即失效。
    pub fn commit_write(&mut self, token_id: &str, content: &[u8]) -> ProjectWriteResult {
        let Some(token) = self.tokens.get(token_id).cloned() else {
            return ProjectWriteResult::fail_detail("写入令牌不存在或已使用");
        };
        match self.access() {
            Ok(auth) if auth.generation == token.generation => {}
            Ok(_) => return ProjectWriteResult::fail_detail("授权代际已变化，旧写入令牌失效"),
            Err(e) => return ProjectWriteResult::fail(e),
        }
        if !path_inside(&self.access_root_for(token.generation), &token.abs) {
            return ProjectWriteResult::fail_detail("越界");
        }
        if let Some(dir) = token.abs.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let tmp = token.abs.with_file_name(format!(".{}.relay.tmp", now_ms()));
        if let Err(e) = fs::write(&tmp, content) {
            return ProjectWriteResult::fail_detail(format!("写入失败：{e}"));
        }
        if let Err(e) = fs::rename(&tmp, &token.abs) {
            let _ = fs::remove_file(&tmp);
            return ProjectWriteResult::fail_detail(format!("写入失败：{e}"));
        }
        self.tokens.remove(token_id);
        ProjectWriteResult {
            ok: true,
            abs: Some(token.abs.to_string_lossy().to_string()),
            relative: Some(token.relative),
            size: Some(content.len() as u64),
            hash: Some(sha12(content)),
            code: None,
            detail: None,
        }
    }

    fn access_root_for(&mut self, generation: u64) -> PathBuf {
        match self.access() {
            Ok(auth) if auth.generation == generation => auth.root,
            _ => PathBuf::new(),
        }
    }

    /// 一步写入（begin + commit），带可选 baseHash CAS。
    pub fn write_file(
        &mut self,
        input: &str,
        content: &[u8],
        base_hash: Option<&str>,
    ) -> ProjectWriteResult {
        let auth = match self.access() {
            Ok(a) => a,
            Err(e) => return ProjectWriteResult::fail(e),
        };
        let resolved = match self.resolve(input) {
            Ok(r) => r,
            Err(e) => return ProjectWriteResult::fail(e),
        };
        let current = fs::read(&resolved.abs)
            .ok()
            .map(|b| sha12(&b))
            .unwrap_or_default();
        if let Some(expected) = base_hash {
            if expected != current || current.is_empty() {
                return ProjectWriteResult::fail_detail(format!(
                    "BASE_HASH_MISMATCH：期望 {expected}，实际 {}",
                    if current.is_empty() {
                        "(不存在)"
                    } else {
                        &current
                    }
                ));
            }
        }
        if auth.generation != self.current_generation() {
            return ProjectWriteResult::fail_detail("授权代际已变化，写入被拒绝");
        }
        if let Some(dir) = resolved.abs.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let tmp = resolved
            .abs
            .with_file_name(format!(".{}.relay.tmp", now_ms()));
        if let Err(e) = fs::write(&tmp, content) {
            return ProjectWriteResult::fail_detail(format!("写入失败：{e}"));
        }
        if let Err(e) = fs::rename(&tmp, &resolved.abs) {
            let _ = fs::remove_file(&tmp);
            return ProjectWriteResult::fail_detail(format!("写入失败：{e}"));
        }
        ProjectWriteResult {
            ok: true,
            abs: Some(resolved.abs.to_string_lossy().to_string()),
            relative: Some(resolved.relative),
            size: Some(content.len() as u64),
            hash: Some(sha12(content)),
            code: None,
            detail: None,
        }
    }

    fn current_generation(&mut self) -> u64 {
        self.access().map(|a| a.generation).unwrap_or(0)
    }

    pub fn read_text(&mut self, input: &str) -> ProjectReadResult {
        let resolved = match self.resolve(input) {
            Ok(r) => r,
            Err(e) => {
                return ProjectReadResult {
                    ok: false,
                    abs: None,
                    relative: None,
                    content: None,
                    size: None,
                    hash: None,
                    code: Some(e.code),
                    detail: Some(e.detail),
                }
            }
        };
        let bytes = match fs::read(&resolved.abs) {
            Ok(b) => b,
            Err(e) => {
                return ProjectReadResult {
                    ok: false,
                    abs: None,
                    relative: None,
                    content: None,
                    size: None,
                    hash: None,
                    code: None,
                    detail: Some(format!("读取失败：{e}")),
                }
            }
        };
        ProjectReadResult {
            content: Some(String::from_utf8_lossy(&bytes).to_string()),
            size: Some(bytes.len() as u64),
            hash: Some(sha12(&bytes)),
            ok: true,
            abs: Some(resolved.abs.to_string_lossy().to_string()),
            relative: Some(resolved.relative),
            code: None,
            detail: None,
        }
    }

    pub fn list_dir(&mut self, input: &str) -> ProjectListOk {
        let resolved = match self.resolve(input) {
            Ok(r) => r,
            Err(e) => {
                return ProjectListOk {
                    ok: false,
                    abs: None,
                    entries: None,
                    code: Some(e.code),
                    detail: Some(e.detail),
                }
            }
        };
        let items = match fs::read_dir(&resolved.abs) {
            Ok(i) => i,
            Err(e) => {
                return ProjectListOk {
                    ok: false,
                    abs: None,
                    entries: None,
                    code: None,
                    detail: Some(format!("目录读取失败：{e}")),
                }
            }
        };
        let mut entries: Vec<crate::files::DirEntry> = items
            .flatten()
            .map(|item| {
                let meta = item.metadata().ok();
                let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                crate::files::DirEntry {
                    name: item.file_name().to_string_lossy().to_string(),
                    kind: if is_dir { "dir" } else { "file" }.into(),
                    size: if is_dir {
                        0
                    } else {
                        meta.map(|m| m.len()).unwrap_or(0)
                    },
                }
            })
            .take(400)
            .collect();
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        ProjectListOk {
            ok: true,
            abs: Some(resolved.abs.to_string_lossy().to_string()),
            entries: Some(entries),
            code: None,
            detail: None,
        }
    }

    /// 当前项目磁盘快照（用于「工程模式只动代码、不动产物」的前后对比）。
    pub fn disk_snapshot(&mut self) -> DiskSnapshot {
        match self.access() {
            Ok(auth) => snapshot_disk(&auth.root, MAX_SNAPSHOT_ENTRIES),
            Err(_) => DiskSnapshot {
                exists: false,
                entries: 0,
                bytes: 0,
                digest: String::new(),
            },
        }
    }

    pub fn artifacts(&mut self) -> (Option<String>, Vec<String>) {
        let auth = match self.access() {
            Ok(a) => a,
            Err(_) => return (None, Vec::new()),
        };
        let mut files = Vec::new();
        let mut stack = vec![auth.root.clone()];
        while let Some(dir) = stack.pop() {
            let Ok(items) = fs::read_dir(&dir) else {
                continue;
            };
            for item in items.flatten() {
                let path = item.path();
                let Ok(meta) = item.metadata() else { continue };
                if meta.is_dir() {
                    if !path.to_string_lossy().contains("/node_modules/") {
                        stack.push(path);
                    }
                } else if files.len() < 400 {
                    if let Ok(rel) = path.strip_prefix(&auth.root) {
                        files.push(rel.to_string_lossy().to_string());
                    }
                }
            }
        }
        files.sort();
        (Some(auth.project_id), files)
    }

    pub fn grant(
        &mut self,
        project_id: Option<String>,
        root: &str,
        name: Option<String>,
    ) -> Result<ProjectView, AuthFailure> {
        self.grants.grant(project_id, root, name, None, true)
    }

    pub fn revoke(
        &mut self,
        selector: impl Into<ProjectSelector>,
    ) -> Result<ProjectView, AuthFailure> {
        self.grants.revoke(selector, None)
    }

    pub fn switch_to(
        &mut self,
        selector: impl Into<ProjectSelector>,
    ) -> Result<ProjectView, AuthFailure> {
        self.grants.activate(selector).map(|(view, _)| view)
    }

    pub fn leave(&mut self) {
        self.grants.leave();
    }

    pub fn status(&mut self, selector: impl Into<ProjectSelector>) -> ProjectView {
        self.grants.status(selector)
    }

    pub fn list(&mut self) -> Vec<ProjectView> {
        self.grants.list()
    }

    pub fn lifecycle(
        &mut self,
        action: &str,
        selector: impl Into<ProjectSelector>,
    ) -> Result<LifecycleResult, AuthFailure> {
        self.grants.set_lifecycle(action, selector, None)
    }

    pub fn records(&mut self) -> Vec<ProjectRecord> {
        self.grants.records()
    }
}
