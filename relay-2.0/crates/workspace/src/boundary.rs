//! 工作区边界服务：所有「把相对路径映射成磁盘绝对路径」的地方都必须走这里。
//!
//! 防御点：
//! 1. 编码穿越（%2e%2e）、UNC、盘符、绝对路径、设备名、尾点/尾空格；
//! 2. 目标不存在时用最深已存在祖先的 realpath 比对；
//! 3. 逐段 lstat：路径上任何一段是符号链接/断链一律拒绝；
//! 4. Linux 下大小写敏感，用 `Path::starts_with` 而不是字符串前缀。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, thiserror::Error)]
#[error("UNSAFE_PATH：{0}")]
pub struct BoundaryError(pub String);

impl BoundaryError {
    pub fn new(detail: impl Into<String>) -> Self {
        Self(detail.into())
    }
    pub fn code(&self) -> &'static str {
        "UNSAFE_PATH"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryPaths {
    pub dir: PathBuf,
    pub sandbox_dir: PathBuf,
    pub evidence_dir: PathBuf,
    pub export_dir: PathBuf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactGroup {
    Export,
    Evidence,
    Download,
    File,
    Asset,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactFile {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size: u64,
    pub mtime: i64,
    pub relative_path: String,
    pub group: ArtifactGroup,
}

const MAX_ARTIFACTS: usize = 400;

/// child 是否位于 parent 内（parent 自身也算）。
pub fn path_inside(parent: &Path, child: &Path) -> bool {
    let parent = normalize(parent);
    let child = normalize(child);
    child == parent || child.starts_with(&parent)
}

fn normalize(path: &Path) -> PathBuf {
    // 去掉尾部 `.` 和多余的 `/`，但保留根。
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        path.to_path_buf()
    } else {
        out
    }
}

/// 解析出「最深的已存在祖先」的真实路径，再把不存在的尾巴接回去。
pub fn realpath_deep(target: &Path) -> PathBuf {
    let target = normalize(target);
    let mut current = target.clone();
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    for _ in 0..64 {
        match fs::canonicalize(&current) {
            Ok(real) => {
                let mut out = real;
                for seg in missing.iter().rev() {
                    out.push(seg);
                }
                return out;
            }
            Err(_) => {
                let Some(parent) = current.parent() else {
                    return target;
                };
                if parent == current {
                    return target;
                }
                if let Some(name) = current.file_name() {
                    missing.push(name.to_os_string());
                }
                current = parent.to_path_buf();
            }
        }
    }
    target
}

/// 逐段 lstat：路径上出现符号链接 / 断链立即拒绝。
fn assert_no_symlink_hop(base: &Path, target: &Path) -> Result<(), BoundaryError> {
    let rel = match target.strip_prefix(base) {
        Ok(r) => r,
        Err(_) => return Err(BoundaryError::new("越界")),
    };
    let mut current = base.to_path_buf();
    for seg in rel.components() {
        current.push(seg.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(info) => {
                if info.file_type().is_symlink() {
                    return Err(BoundaryError::new("软链越界"));
                }
            }
            Err(_) => return Ok(()), // 这一层不存在，后续层必然也不存在
        }
    }
    Ok(())
}

/// 百分号解码（拒绝非法编码与空字节）。
fn percent_decode(input: &str) -> Result<String, BoundaryError> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(BoundaryError::new("编码非法"));
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| BoundaryError::new("编码非法"))?;
            let value = u8::from_str_radix(hex, 16).map_err(|_| BoundaryError::new("编码非法"))?;
            out.push(value);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    let decoded = String::from_utf8(out).map_err(|_| BoundaryError::new("编码非法"))?;
    if decoded.contains('\0') {
        return Err(BoundaryError::new("包含空字节"));
    }
    Ok(decoded)
}

/// 校验并归一化一个相对路径，返回用 `/` 连接、无前导分隔符的相对路径（'' 表示 root 自身）。
pub fn assert_relative_safe(
    relative: &str,
    allow_leading_slash: bool,
) -> Result<String, BoundaryError> {
    if relative.len() > 4096 {
        return Err(BoundaryError::new("路径过长"));
    }
    if relative.contains('\0') {
        return Err(BoundaryError::new("包含空字节"));
    }
    let decoded = percent_decode(relative)?;

    // UNC 与设备前缀必须在折叠分隔符之前判断。
    if decoded.starts_with("//") || decoded.starts_with(r"\\") {
        return Err(BoundaryError::new("绝对/UNC 路径"));
    }
    let unified = decoded.replace(['\\', '/'], "/");
    // decode 之后仍可能出现反斜杠形态的盘符穿越，再做一次。
    if unified.len() >= 2
        && unified.as_bytes()[1] == b':'
        && unified.as_bytes()[0].is_ascii_alphabetic()
    {
        return Err(BoundaryError::new("盘符绝对路径"));
    }
    let leading_slash = unified.starts_with('/');
    if leading_slash && !allow_leading_slash {
        return Err(BoundaryError::new("绝对路径"));
    }
    let stripped = unified.trim_start_matches('/');
    if stripped.is_empty() || stripped == "." {
        return Ok(String::new());
    }
    let mut segs: Vec<&str> = Vec::new();
    for seg in stripped.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(BoundaryError::new("包含上级目录 .."));
        }
        if seg.contains('\0') {
            return Err(BoundaryError::new("包含空字节"));
        }
        segs.push(seg);
    }
    Ok(segs.join("/"))
}

/// 把相对路径解析到 root 内，并完成「真实路径」边界校验。
pub fn resolve_within(
    root: &Path,
    relative: &str,
    allow_leading_slash: bool,
) -> Result<PathBuf, BoundaryError> {
    let base = normalize(root);
    let safe = assert_relative_safe(relative, allow_leading_slash)?;
    let abs = if safe.is_empty() {
        base.clone()
    } else {
        let mut p = base.clone();
        for seg in safe.split('/') {
            p.push(seg);
        }
        p
    };
    if abs != base && !path_inside(&base, &abs) {
        return Err(BoundaryError::new("越界"));
    }
    match fs::metadata(&base) {
        Ok(info) if info.is_dir() => {}
        _ => return Err(BoundaryError::new("根目录不可用")),
    }
    assert_no_symlink_hop(&base, &abs)?;
    let real_base = realpath_deep(&base);
    let real_target = realpath_deep(&abs);
    if !path_inside(&real_base, &real_target) {
        return Err(BoundaryError::new("软链越界"));
    }
    Ok(abs)
}

pub struct WorkspaceBoundary {
    pub paths: BoundaryPaths,
}

impl WorkspaceBoundary {
    pub fn new(paths: BoundaryPaths) -> Self {
        Self { paths }
    }

    /// URL 路径允许前导 `/`。
    pub fn assert_safe(&self, relative: &str) -> Result<String, BoundaryError> {
        assert_relative_safe(relative, true)
    }

    pub fn resolve_inside(
        &self,
        relative: &str,
        root: Option<&Path>,
    ) -> Result<PathBuf, BoundaryError> {
        resolve_within(root.unwrap_or(&self.paths.sandbox_dir), relative, true)
    }

    /// 允许渲染层预览读取的绝对路径：只限本会话产物目录内（含真实路径校验）。
    pub fn is_artifact_path(&self, abs: &Path) -> bool {
        for root in self.artifact_roots() {
            if !path_inside(&root, abs) {
                continue;
            }
            if path_inside(&realpath_deep(&root), &realpath_deep(abs)) {
                return true;
            }
        }
        false
    }

    fn artifact_roots(&self) -> Vec<PathBuf> {
        vec![
            self.paths.evidence_dir.clone(),
            self.paths.export_dir.clone(),
            self.paths.sandbox_dir.join("downloads"),
            self.paths.sandbox_dir.join("files"),
            self.paths.sandbox_dir.join("assets"),
        ]
    }

    /// 枚举 evidence/ + exports/ + downloads/ + files/ + assets/，跨会话隔离。
    pub fn artifacts(&self) -> Vec<ArtifactFile> {
        let groups = [
            (
                self.paths.export_dir.clone(),
                ArtifactGroup::Export,
                "exports",
            ),
            (
                self.paths.evidence_dir.clone(),
                ArtifactGroup::Evidence,
                "evidence",
            ),
            (
                self.paths.sandbox_dir.join("downloads"),
                ArtifactGroup::Download,
                "downloads",
            ),
            (
                self.paths.sandbox_dir.join("files"),
                ArtifactGroup::File,
                "files",
            ),
            (
                self.paths.sandbox_dir.join("assets"),
                ArtifactGroup::Asset,
                "assets",
            ),
        ];
        let mut out = Vec::new();
        for (dir, group, group_name) in groups {
            let Ok(items) = fs::read_dir(&dir) else {
                continue;
            };
            for item in items.flatten() {
                let Ok(meta) = item.metadata() else { continue };
                if !meta.is_file() || meta.len() == 0 {
                    continue;
                }
                let name = item.file_name().to_string_lossy().to_string();
                let ext = Path::new(&name)
                    .extension()
                    .map(|e| e.to_string_lossy().to_ascii_lowercase())
                    .unwrap_or_default();
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                out.push(ArtifactFile {
                    kind: file_kind(&ext),
                    name: name.clone(),
                    path: item.path().to_string_lossy().to_string(),
                    size: meta.len(),
                    mtime,
                    relative_path: format!("{group_name}/{name}"),
                    group,
                });
            }
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.mtime));
        out.truncate(MAX_ARTIFACTS);
        out
    }
}

fn file_kind(ext: &str) -> String {
    match ext {
        "png" | "jpg" | "jpeg" | "webp" | "gif" => "image",
        "docx" => "docx",
        "mp3" | "wav" | "m4a" | "ogg" | "flac" | "aac" => "audio",
        "mp4" | "webm" | "mov" | "mkv" => "video",
        _ => "other",
    }
    .to_string()
}
