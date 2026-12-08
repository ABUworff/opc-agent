//! 项目目录真实授权表（主进程持有，渲染层只是显示）。
//!
//! 事实来源：`<stateDir>/grants.json`。每条记录绑定 projectId -> 规范化绝对 root +
//! grantedAt/revokedAt + generation + 生命周期。generation 单调递增：撤销、切换、归档、
//! 回收站、恢复都会 +1，让「撤销前已解析出 root / 已排队写入」的在途操作立即失效。

use crate::boundary::path_inside;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_PROJECTS: usize = 200;
const STATE_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AuthCode {
    AuthInvalidRoot,
    AuthRootUnc,
    AuthRootTooBroad,
    AuthProtectedRoot,
    AuthRequired,
    AuthRevoked,
    AuthLifecycle,
}

impl AuthCode {
    pub fn as_str(self) -> &'static str {
        match self {
            AuthCode::AuthInvalidRoot => "AUTH_INVALID_ROOT",
            AuthCode::AuthRootUnc => "AUTH_ROOT_UNC",
            AuthCode::AuthRootTooBroad => "AUTH_ROOT_TOO_BROAD",
            AuthCode::AuthProtectedRoot => "AUTH_PROTECTED_ROOT",
            AuthCode::AuthRequired => "AUTH_REQUIRED",
            AuthCode::AuthRevoked => "AUTH_REVOKED",
            AuthCode::AuthLifecycle => "AUTH_LIFECYCLE",
        }
    }
}

impl std::fmt::Display for AuthCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, thiserror::Error)]
#[error("{code}：{detail}")]
pub struct AuthFailure {
    pub code: AuthCode,
    pub detail: String,
}

impl AuthFailure {
    pub fn new(code: AuthCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Lifecycle {
    Active,
    Archived,
    Trashed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    pub project_id: String,
    pub name: String,
    pub root: String,
    pub root_raw: String,
    pub granted_at: i64,
    pub revoked_at: Option<i64>,
    pub generation: u64,
    pub lifecycle: Lifecycle,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trashed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_switch_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GrantState {
    #[serde(default = "state_version")]
    version: u32,
    #[serde(default)]
    seq: u64,
    #[serde(default)]
    active_project_id: Option<String>,
    #[serde(default)]
    projects: Vec<ProjectRecord>,
}

fn state_version() -> u32 {
    STATE_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectView {
    pub project_id: Option<String>,
    pub name: Option<String>,
    pub root: Option<String>,
    pub root_raw: Option<String>,
    pub status: String,
    pub granted_at: Option<i64>,
    pub revoked_at: Option<i64>,
    pub generation: u64,
    pub lifecycle: Option<Lifecycle>,
    pub active: bool,
    pub disk_exists: bool,
}

#[derive(Debug, Clone)]
pub enum ProjectSelector {
    Id(String),
    Root(String),
}

impl From<&str> for ProjectSelector {
    fn from(value: &str) -> Self {
        ProjectSelector::Id(value.to_string())
    }
}

impl From<String> for ProjectSelector {
    fn from(value: String) -> Self {
        ProjectSelector::Id(value)
    }
}

pub struct CanonicalRoot {
    pub root: PathBuf,
    pub raw: String,
}

/// 路径比较前的规范化：Windows 大小写不敏感、分隔符不统一，且 canonicalize
/// 会带 \\?\ verbatim 前缀，直接字符串比较会把同一目录误判成「已变化」（中危#3）。
fn normalize_for_compare(path: &Path) -> String {
    let mut s = path.to_string_lossy().to_string();
    if cfg!(windows) {
        s = s.replace('\\', "/");
        // 去掉 \\?\ / \\.\ verbatim 前缀；\\?\UNC\srv\share 还原成 //srv/share。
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

fn same_path(a: &Path, b: &Path) -> bool {
    normalize_for_compare(a) == normalize_for_compare(b)
}

/// 是否是文件系统根（/、盘符根、\\?\ 盘符根）：磁盘根不能当项目文件夹。
fn is_filesystem_root(path: &Path) -> bool {
    use std::path::Component;
    let mut comps = path.components();
    match comps.next() {
        None => true,
        Some(Component::RootDir) => comps.next().is_none(),
        // Windows 盘符根是 Prefix + RootDir 且没有后续组件。
        Some(Component::Prefix(_)) => {
            matches!(comps.next(), Some(Component::RootDir)) && comps.next().is_none()
        }
        _ => false,
    }
}

/// 由规范化 root 派生稳定 projectId。
pub fn project_id_for_root(root: &Path) -> String {
    let mut h = Sha1::new();
    h.update(root.to_string_lossy().as_bytes());
    format!("p_{}", &hex::encode(h.finalize())[..12])
}

/// 校验并规范化项目根目录：拒绝空值、相对路径、UNC、磁盘根、不存在、与应用授权目录重叠。
pub fn canonical_project_root(
    raw: &str,
    protected_dir: Option<&Path>,
) -> Result<CanonicalRoot, AuthFailure> {
    let input = raw.trim();
    if input.is_empty() {
        return Err(AuthFailure::new(
            AuthCode::AuthInvalidRoot,
            "文件夹路径为空",
        ));
    }
    if input.len() > 2048 {
        return Err(AuthFailure::new(AuthCode::AuthInvalidRoot, "路径过长"));
    }
    if input.contains('\0') {
        return Err(AuthFailure::new(
            AuthCode::AuthInvalidRoot,
            "路径包含空字节",
        ));
    }
    if input.starts_with("//") || input.starts_with(r"\\") {
        return Err(AuthFailure::new(
            AuthCode::AuthRootUnc,
            "不支持 UNC / 设备路径",
        ));
    }
    let abs = PathBuf::from(input);
    if !abs.is_absolute() {
        return Err(AuthFailure::new(
            AuthCode::AuthInvalidRoot,
            "必须是绝对路径",
        ));
    }
    let abs = std::path::absolute(&abs).unwrap_or(abs);
    if is_filesystem_root(&abs) {
        return Err(AuthFailure::new(
            AuthCode::AuthRootTooBroad,
            "不能把磁盘根目录作为项目文件夹",
        ));
    }
    let meta = fs::metadata(&abs)
        .map_err(|_| AuthFailure::new(AuthCode::AuthInvalidRoot, "文件夹不存在或无法访问"))?;
    if !meta.is_dir() {
        return Err(AuthFailure::new(
            AuthCode::AuthInvalidRoot,
            "选择的路径不是文件夹",
        ));
    }
    let real = fs::canonicalize(&abs)
        .map_err(|_| AuthFailure::new(AuthCode::AuthInvalidRoot, "无法解析文件夹真实路径"))?;
    if is_filesystem_root(&real) {
        return Err(AuthFailure::new(
            AuthCode::AuthRootTooBroad,
            "不能把磁盘根目录作为项目文件夹",
        ));
    }
    if let Some(protected) = protected_dir {
        let protected_abs =
            std::path::absolute(protected).unwrap_or_else(|_| protected.to_path_buf());
        let protected_real = fs::canonicalize(&protected_abs).unwrap_or(protected_abs);
        if path_inside(&real, &protected_real) || path_inside(&protected_real, &real) {
            return Err(AuthFailure::new(
                AuthCode::AuthProtectedRoot,
                "该文件夹与应用授权数据目录重叠，不能授权",
            ));
        }
    }
    Ok(CanonicalRoot {
        root: real,
        raw: input.to_string(),
    })
}

/// 在 root 上做一次「仍然安全」复检：存在、是目录、realpath 未变化。
pub fn verify_root_still_valid(root: &Path) -> Result<(), AuthFailure> {
    let meta = fs::metadata(root)
        .map_err(|_| AuthFailure::new(AuthCode::AuthInvalidRoot, "项目文件夹不存在或无法访问"))?;
    if !meta.is_dir() {
        return Err(AuthFailure::new(
            AuthCode::AuthInvalidRoot,
            "项目路径已不是文件夹",
        ));
    }
    let real = fs::canonicalize(root)
        .map_err(|_| AuthFailure::new(AuthCode::AuthInvalidRoot, "无法解析项目文件夹真实路径"))?;
    if !same_path(&real, root) {
        return Err(AuthFailure::new(
            AuthCode::AuthInvalidRoot,
            "项目文件夹真实路径已变化，请重新授权",
        ));
    }
    Ok(())
}

pub struct ProjectGrants {
    state_dir: PathBuf,
    state: GrantState,
    loaded: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleResult {
    pub action: String,
    pub view: ProjectView,
    pub disk_untouched: bool,
    pub root_exists: bool,
}

impl ProjectGrants {
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self {
            state_dir: state_dir.into(),
            state: GrantState::default(),
            loaded: false,
        }
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    pub fn state_path(&self) -> PathBuf {
        self.state_dir.join("grants.json")
    }

    pub fn log_path(&self) -> PathBuf {
        self.state_dir.join("lifecycle.log")
    }

    pub fn load(&mut self) {
        if self.loaded {
            return;
        }
        self.loaded = true;
        let Ok(text) = fs::read_to_string(self.state_path()) else {
            return;
        };
        match serde_json::from_str::<GrantState>(&text) {
            Ok(mut state) => {
                state.version = STATE_VERSION;
                state.projects.truncate(MAX_PROJECTS);
                self.state = state;
            }
            Err(_) => {
                // 损坏文件不静默丢弃：备份后从空表开始。
                let backup = self
                    .state_path()
                    .with_extension(format!("corrupt-{}", now_ms()));
                let _ = fs::rename(self.state_path(), backup);
            }
        }
    }

    fn persist(&self) {
        let _ = fs::create_dir_all(&self.state_dir);
        let text = serde_json::to_string_pretty(&self.state).unwrap_or_else(|_| "{}".into());
        let tmp = self
            .state_dir
            .join(format!(".grants.{}.{}.tmp", std::process::id(), now_ms()));
        if fs::write(&tmp, &text).is_ok() && fs::rename(&tmp, self.state_path()).is_ok() {
            return;
        }
        let _ = fs::write(self.state_path(), text);
    }

    fn audit(&self, event: &str, record: Option<&ProjectRecord>, extra: serde_json::Value) {
        let _ = fs::create_dir_all(&self.state_dir);
        let line = serde_json::json!({
            "at": now_ms(),
            "event": event,
            "projectId": record.map(|r| r.project_id.clone()),
            "root": record.map(|r| r.root.clone()),
            "generation": record.map(|r| r.generation),
            "activeProjectId": self.state.active_project_id,
            "extra": extra,
        });
        if let Ok(mut file) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.log_path())
        {
            use std::io::Write;
            let _ = writeln!(file, "{line}");
        }
    }

    pub fn active_project_id(&mut self) -> Option<String> {
        self.load();
        self.state.active_project_id.clone()
    }

    pub fn active_record(&mut self) -> Option<ProjectRecord> {
        let id = self.active_project_id()?;
        self.record(ProjectSelector::Id(id))
    }

    pub fn record(&mut self, selector: impl Into<ProjectSelector>) -> Option<ProjectRecord> {
        self.load();
        match selector.into() {
            ProjectSelector::Id(id) => self
                .state
                .projects
                .iter()
                .find(|p| p.project_id == id)
                .cloned(),
            ProjectSelector::Root(raw) => {
                let raw = raw.trim().to_string();
                if raw.is_empty() {
                    return None;
                }
                if let Some(hit) =
                    self.state.projects.iter().find(|p| {
                        same_path(Path::new(&p.root), Path::new(&raw)) || p.root_raw == raw
                    })
                {
                    return Some(hit.clone());
                }
                fs::canonicalize(&raw).ok().and_then(|real| {
                    self.state
                        .projects
                        .iter()
                        .find(|p| same_path(Path::new(&p.root), &real))
                        .cloned()
                })
            }
        }
    }

    pub fn records(&mut self) -> Vec<ProjectRecord> {
        self.load();
        self.state.projects.clone()
    }

    pub fn list(&mut self) -> Vec<ProjectView> {
        self.load();
        let projects = self.state.projects.clone();
        projects.iter().map(|p| self.view(p)).collect()
    }

    pub fn status(&mut self, selector: impl Into<ProjectSelector>) -> ProjectView {
        let selector = selector.into();
        match self.record(selector.clone()) {
            Some(rec) => self.view(&rec),
            None => ProjectView {
                project_id: match selector {
                    ProjectSelector::Id(id) => Some(id),
                    ProjectSelector::Root(_) => None,
                },
                name: None,
                root: None,
                root_raw: None,
                status: "none".into(),
                granted_at: None,
                revoked_at: None,
                generation: 0,
                lifecycle: None,
                active: false,
                disk_exists: false,
            },
        }
    }

    pub fn view(&self, record: &ProjectRecord) -> ProjectView {
        let disk_exists = fs::metadata(&record.root)
            .map(|m| m.is_dir())
            .unwrap_or(false);
        ProjectView {
            project_id: Some(record.project_id.clone()),
            name: Some(record.name.clone()),
            root: Some(record.root.clone()),
            root_raw: Some(record.root_raw.clone()),
            status: if record.revoked_at.is_some() {
                "revoked"
            } else {
                "granted"
            }
            .into(),
            granted_at: Some(record.granted_at),
            revoked_at: record.revoked_at,
            generation: record.generation,
            lifecycle: Some(record.lifecycle),
            active: self.state.active_project_id.as_deref() == Some(&record.project_id),
            disk_exists,
        }
    }

    /// 授权：写入/刷新授权表并成为当前项目（activate 默认 true）。
    pub fn grant(
        &mut self,
        project_id: Option<String>,
        root: &str,
        name: Option<String>,
        now: Option<i64>,
        activate: bool,
    ) -> Result<ProjectView, AuthFailure> {
        self.load();
        let canonical = canonical_project_root(root, Some(&self.state_dir))?;
        let existing = self.record(ProjectSelector::Root(
            canonical.root.to_string_lossy().to_string(),
        ));
        let explicit = project_id.unwrap_or_default().trim().to_string();
        let explicit_taken = !explicit.is_empty()
            && self.state.projects.iter().any(|p| {
                p.project_id == explicit && !same_path(Path::new(&p.root), &canonical.root)
            });
        let pid = existing
            .as_ref()
            .map(|p| p.project_id.clone())
            .unwrap_or_else(|| {
                if !explicit.is_empty() && !explicit_taken {
                    explicit.clone()
                } else {
                    project_id_for_root(&canonical.root)
                }
            });
        if existing.is_none() && self.state.projects.len() >= MAX_PROJECTS {
            return Err(AuthFailure::new(
                AuthCode::AuthInvalidRoot,
                "授权项目数量已达上限",
            ));
        }
        let ts = now.unwrap_or_else(now_ms);
        let generation = self.next_generation();
        let default_name = canonical
            .root
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "project".into());
        let record = ProjectRecord {
            project_id: pid.clone(),
            name: name
                .map(|n| n.trim().to_string())
                .filter(|n| !n.is_empty())
                .or_else(|| existing.as_ref().map(|p| p.name.clone()))
                .unwrap_or(default_name)
                .chars()
                .take(120)
                .collect(),
            root: canonical.root.to_string_lossy().to_string(),
            root_raw: canonical.raw.clone(),
            granted_at: ts,
            revoked_at: None,
            generation,
            lifecycle: Lifecycle::Active,
            archived_at: None,
            trashed_at: None,
            last_switch_at: existing.as_ref().and_then(|p| p.last_switch_at),
        };
        if let Some(old) = &existing {
            if let Some(slot) = self
                .state
                .projects
                .iter_mut()
                .find(|p| p.project_id == old.project_id)
            {
                *slot = record.clone();
            }
        } else {
            self.state.projects.push(record.clone());
        }
        if activate {
            self.state.active_project_id = Some(pid);
        }
        self.persist();
        self.audit(
            "grant",
            Some(&record),
            serde_json::json!({ "rootRaw": canonical.raw }),
        );
        Ok(self.view(&record))
    }

    pub fn revoke(
        &mut self,
        selector: impl Into<ProjectSelector>,
        now: Option<i64>,
    ) -> Result<ProjectView, AuthFailure> {
        self.load();
        let mut record = self
            .record(selector)
            .ok_or_else(|| AuthFailure::new(AuthCode::AuthRequired, "没有该项目的授权记录"))?;
        record.revoked_at = Some(now.unwrap_or_else(now_ms));
        record.generation = self.next_generation();
        if let Some(slot) = self
            .state
            .projects
            .iter_mut()
            .find(|p| p.project_id == record.project_id)
        {
            *slot = record.clone();
        }
        self.persist();
        self.audit("revoke", Some(&record), serde_json::json!({}));
        Ok(self.view(&record))
    }

    /// 切换到某个已授权项目；校验授权、生命周期、磁盘可用性，并 bump generation。
    pub fn activate(
        &mut self,
        selector: impl Into<ProjectSelector>,
    ) -> Result<(ProjectView, ProjectRecord), AuthFailure> {
        self.load();
        let mut record = self
            .record(selector)
            .ok_or_else(|| AuthFailure::new(AuthCode::AuthRequired, "该项目尚未授权"))?;
        if record.revoked_at.is_some() {
            return Err(AuthFailure::new(
                AuthCode::AuthRevoked,
                "该项目授权已撤销，请重新授权",
            ));
        }
        if record.lifecycle != Lifecycle::Active {
            let label = if record.lifecycle == Lifecycle::Archived {
                "已归档"
            } else {
                "在回收站"
            };
            return Err(AuthFailure::new(
                AuthCode::AuthLifecycle,
                format!("项目当前{label}，不能切换"),
            ));
        }
        verify_root_still_valid(Path::new(&record.root))?;
        record.generation = self.next_generation();
        record.last_switch_at = Some(now_ms());
        self.state.active_project_id = Some(record.project_id.clone());
        if let Some(slot) = self
            .state
            .projects
            .iter_mut()
            .find(|p| p.project_id == record.project_id)
        {
            *slot = record.clone();
        }
        self.persist();
        self.audit("switch", Some(&record), serde_json::json!({}));
        let view = self.view(&record);
        Ok((view, record))
    }

    pub fn leave(&mut self) {
        self.load();
        let Some(prev) = self.state.active_project_id.take() else {
            return;
        };
        let record = self.record(ProjectSelector::Id(prev));
        self.persist();
        self.audit("leave", record.as_ref(), serde_json::json!({}));
    }

    /// 生命周期：只改应用内状态，绝不触碰项目文件夹里的任何文件。
    pub fn set_lifecycle(
        &mut self,
        action: &str,
        selector: impl Into<ProjectSelector>,
        now: Option<i64>,
    ) -> Result<LifecycleResult, AuthFailure> {
        self.load();
        let mut record = self
            .record(selector)
            .ok_or_else(|| AuthFailure::new(AuthCode::AuthRequired, "没有该项目的授权记录"))?;
        let ts = now.unwrap_or_else(now_ms);
        match action {
            "archive" => {
                record.lifecycle = Lifecycle::Archived;
                record.archived_at = Some(ts);
                record.generation = self.next_generation();
            }
            "trash" => {
                record.lifecycle = Lifecycle::Trashed;
                record.trashed_at = Some(ts);
                record.generation = self.next_generation();
            }
            "restore" => {
                if record.lifecycle == Lifecycle::Active {
                    return Err(AuthFailure::new(
                        AuthCode::AuthLifecycle,
                        "项目不在归档/回收站中",
                    ));
                }
                record.lifecycle = Lifecycle::Active;
                record.archived_at = None;
                record.trashed_at = None;
                record.generation = self.next_generation();
            }
            "purge" => {
                self.state
                    .projects
                    .retain(|p| p.project_id != record.project_id);
                if self.state.active_project_id.as_deref() == Some(&record.project_id) {
                    self.state.active_project_id = None;
                }
                self.persist();
                self.audit("purge", Some(&record), serde_json::json!({}));
                let root_exists = Path::new(&record.root).exists();
                return Ok(LifecycleResult {
                    action: action.into(),
                    view: ProjectView {
                        project_id: Some(record.project_id.clone()),
                        name: Some(record.name.clone()),
                        root: Some(record.root.clone()),
                        root_raw: Some(record.root_raw.clone()),
                        status: "none".into(),
                        granted_at: Some(record.granted_at),
                        revoked_at: record.revoked_at,
                        generation: record.generation,
                        lifecycle: None,
                        active: false,
                        disk_exists: root_exists,
                    },
                    disk_untouched: true,
                    root_exists,
                });
            }
            other => {
                return Err(AuthFailure::new(
                    AuthCode::AuthLifecycle,
                    format!("未知生命周期动作 {other}"),
                ))
            }
        }
        if self.state.active_project_id.as_deref() == Some(&record.project_id) {
            self.state.active_project_id = None;
        }
        if let Some(slot) = self
            .state
            .projects
            .iter_mut()
            .find(|p| p.project_id == record.project_id)
        {
            *slot = record.clone();
        }
        self.persist();
        self.audit(action, Some(&record), serde_json::json!({}));
        let root_exists = Path::new(&record.root).exists();
        Ok(LifecycleResult {
            action: action.into(),
            view: self.view(&record),
            disk_untouched: true,
            root_exists,
        })
    }

    /// 渲染层丢弃项目时用：只清应用状态，不动磁盘。
    pub fn forget(&mut self, selector: impl Into<ProjectSelector>) -> bool {
        self.load();
        let Some(record) = self.record(selector) else {
            return false;
        };
        self.state
            .projects
            .retain(|p| p.project_id != record.project_id);
        if self.state.active_project_id.as_deref() == Some(&record.project_id) {
            self.state.active_project_id = None;
        }
        self.persist();
        true
    }

    fn next_generation(&mut self) -> u64 {
        let max = self
            .state
            .projects
            .iter()
            .map(|p| p.generation)
            .max()
            .unwrap_or(0);
        self.state.seq = self.state.seq.max(max) + 1;
        self.state.seq
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_path_normalizes_trailing_separator() {
        assert!(same_path(
            Path::new("/tmp/relay-proj/"),
            Path::new("/tmp/relay-proj")
        ));
        assert!(!same_path(
            Path::new("/tmp/relay-proj-a"),
            Path::new("/tmp/relay-proj-b")
        ));
    }

    #[cfg(windows)]
    #[test]
    fn same_path_is_case_and_separator_insensitive_on_windows() {
        // canonicalize 返回 \\?\C:\...，授权时存的是用户输入的 C:\...
        assert!(same_path(
            Path::new(r"\\?\C:\Work\Relay"),
            Path::new(r"c:/work/relay/")
        ));
        assert!(same_path(
            Path::new(r"C:\Work\Relay"),
            Path::new(r"C:/Work/Relay")
        ));
        assert!(!same_path(
            Path::new(r"C:\Work\Relay"),
            Path::new(r"C:\Work\Other")
        ));
    }

    #[cfg(windows)]
    #[test]
    fn is_filesystem_root_detects_windows_drive_roots() {
        assert!(is_filesystem_root(Path::new(r"C:\")));
        assert!(is_filesystem_root(Path::new(r"\\?\C:\")));
        assert!(!is_filesystem_root(Path::new(r"C:\Users")));
    }

    #[test]
    fn is_filesystem_root_detects_unix_root() {
        assert!(is_filesystem_root(Path::new("/")));
        assert!(!is_filesystem_root(Path::new("/tmp")));
    }
}
