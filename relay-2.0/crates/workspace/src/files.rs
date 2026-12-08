//! 文件工具：路径锁在会话沙箱内，写操作 CAS + 原子替换。

use crate::boundary::{resolve_within, BoundaryError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

pub const MAX_READ: usize = 200_000;
pub const MAX_WRITE: usize = 1_000_000;
pub const MAX_BINARY: u64 = 50_000_000;

#[derive(Debug, Clone, Copy)]
pub struct FileImportLimits {
    pub max_file_bytes: u64,
    pub max_total_bytes: u64,
}

impl Default for FileImportLimits {
    fn default() -> Self {
        Self {
            max_file_bytes: 50_000_000,
            max_total_bytes: 200_000_000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileReadResult {
    pub ok: bool,
    pub path: Option<String>,
    pub content: Option<String>,
    pub hash: Option<String>,
    pub size: Option<u64>,
    pub lines: Option<usize>,
    pub truncated: Option<bool>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWriteResult {
    pub ok: bool,
    pub path: Option<String>,
    pub hash: Option<String>,
    pub size: Option<u64>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileListResult {
    pub ok: bool,
    pub path: Option<String>,
    pub entries: Option<Vec<DirEntry>>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileImportResult {
    pub ok: bool,
    pub source_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parsed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl FileImportResult {
    fn fail(source: &str, detail: impl Into<String>) -> Self {
        Self {
            ok: false,
            source_path: source.to_string(),
            relative_path: None,
            file_name: None,
            file_path: None,
            kind: None,
            size: None,
            hash: None,
            card_kind: None,
            content: None,
            parsed: None,
            warning: None,
            detail: Some(detail.into()),
        }
    }
}

pub fn sha256_hex_bytes(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex::encode(h.finalize())
}

/// 12 位内容指纹（文件工具默认口径）。
pub fn sha12(data: &[u8]) -> String {
    sha256_hex_bytes(data)[..12].to_string()
}

fn import_card_kind(ext: &str) -> (&'static str, &'static str, Option<String>) {
    match ext {
        "md" | "markdown" => ("md", "text", None),
        "html" | "htm" => ("html", "html", None),
        "csv" => ("sheet", "csv", None),
        "txt" | "text" | "log" | "json" | "xml" | "yaml" | "yml" | "ts" | "tsx" | "js" | "jsx"
        | "css" => ("source", "text", None),
        "docx" | "xlsx" | "pptx" => (
            "file",
            "none",
            Some(format!(
                "{ext} 解析将在后续版本支持（I2）；已按原文件保留，可外部打开"
            )),
        ),
        _ => ("file", "none", None),
    }
}

pub struct FileTools {
    sandbox: PathBuf,
    limits: FileImportLimits,
}

impl FileTools {
    pub fn new(sandbox: impl Into<PathBuf>) -> Self {
        Self {
            sandbox: sandbox.into(),
            limits: FileImportLimits::default(),
        }
    }

    pub fn with_limits(sandbox: impl Into<PathBuf>, limits: FileImportLimits) -> Self {
        Self {
            sandbox: sandbox.into(),
            limits,
        }
    }

    pub fn sandbox(&self) -> PathBuf {
        let _ = fs::create_dir_all(&self.sandbox);
        self.sandbox.clone()
    }

    /// 对外暴露的路径闸门。
    pub fn resolve(&self, input: &str) -> std::result::Result<PathBuf, String> {
        let sandbox = self.sandbox();
        resolve_within(&sandbox, input, false).map_err(|e: BoundaryError| e.to_string())
    }

    pub fn read(&self, input: &str, max_chars: usize) -> FileReadResult {
        let abs = match self.resolve(input) {
            Ok(p) => p,
            Err(detail) => {
                return FileReadResult {
                    ok: false,
                    detail: Some(detail),
                    path: None,
                    content: None,
                    hash: None,
                    size: None,
                    lines: None,
                    truncated: None,
                }
            }
        };
        let meta = match fs::metadata(&abs) {
            Ok(m) => m,
            Err(_) => return read_fail(format!("文件不存在：{input}")),
        };
        if !meta.is_file() {
            return read_fail(format!("不是文件：{input}"));
        }
        if meta.len() > 2_000_000 {
            return read_fail(format!("文件过大（{} 字节），拒绝直接读取", meta.len()));
        }
        let bytes = match fs::read(&abs) {
            Ok(b) => b,
            Err(e) => return read_fail(format!("读取失败：{e}")),
        };
        let full = String::from_utf8_lossy(&bytes).to_string();
        let content: String = full.chars().take(max_chars).collect();
        FileReadResult {
            ok: true,
            path: Some(abs.to_string_lossy().to_string()),
            content: Some(content.clone()),
            hash: Some(sha12(&bytes)),
            size: Some(bytes.len() as u64),
            lines: Some(full.split('\n').count()),
            truncated: Some(full != content),
            detail: None,
        }
    }

    pub fn read_binary(&self, input: &str) -> std::result::Result<(PathBuf, Vec<u8>), String> {
        let abs = self.resolve(input)?;
        let meta = fs::metadata(&abs).map_err(|_| format!("文件不存在：{input}"))?;
        if !meta.is_file() {
            return Err(format!("不是文件：{input}"));
        }
        if meta.len() > MAX_BINARY {
            return Err(format!("文件过大（{} 字节，上限 50MB）", meta.len()));
        }
        let data = fs::read(&abs).map_err(|e| format!("读取失败：{e}"))?;
        Ok((abs, data))
    }

    pub fn list(&self, input: &str) -> FileListResult {
        let abs = match self.resolve(input) {
            Ok(p) => p,
            Err(detail) => {
                return FileListResult {
                    ok: false,
                    path: None,
                    entries: None,
                    detail: Some(detail),
                }
            }
        };
        let items = match fs::read_dir(&abs) {
            Ok(items) => items,
            Err(_) => {
                return FileListResult {
                    ok: false,
                    path: None,
                    entries: None,
                    detail: Some(format!("目录不存在：{input}")),
                }
            }
        };
        let mut entries: Vec<DirEntry> = items
            .flatten()
            .map(|item| {
                let meta = item.metadata().ok();
                let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                DirEntry {
                    name: item.file_name().to_string_lossy().to_string(),
                    kind: if is_dir { "dir" } else { "file" }.into(),
                    size: if is_dir {
                        0
                    } else {
                        meta.map(|m| m.len()).unwrap_or(0)
                    },
                }
            })
            .take(200)
            .collect();
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        FileListResult {
            ok: true,
            path: Some(abs.to_string_lossy().to_string()),
            entries: Some(entries),
            detail: None,
        }
    }

    /// 文本写入：可选 baseHash CAS，临时文件 + rename 原子替换。
    pub fn write(&self, input: &str, content: &str, base_hash: Option<&str>) -> FileWriteResult {
        let abs = match self.resolve(input) {
            Ok(p) => p,
            Err(detail) => return write_fail(detail),
        };
        if content.len() > MAX_WRITE {
            return write_fail("STORAGE_FULL：单文件存储空间不足");
        }
        let current_hash = fs::read(&abs).ok().map(|b| sha12(&b)).unwrap_or_default();
        if let Some(expected) = base_hash {
            if expected != current_hash {
                return write_fail(format!(
                    "BASE_HASH_MISMATCH：期望 {expected}，实际 {}",
                    if current_hash.is_empty() {
                        "(不存在)"
                    } else {
                        &current_hash
                    }
                ));
            }
            if current_hash.is_empty() {
                return write_fail("BASE_HASH_MISMATCH：目标文件不存在");
            }
        }
        if let Some(dir) = abs.parent() {
            if let Err(e) = fs::create_dir_all(dir) {
                return write_fail(format!("写入失败：{e}"));
            }
        }
        let tmp = abs.with_file_name(format!(".{}.relay.tmp", now_ms()));
        if let Err(e) = fs::write(&tmp, content) {
            return write_fail(format!("写入失败：{e}"));
        }
        if let Err(e) = fs::rename(&tmp, &abs) {
            let _ = fs::remove_file(&tmp);
            return write_fail(format!("写入失败：{e}"));
        }
        FileWriteResult {
            ok: true,
            path: Some(abs.to_string_lossy().to_string()),
            hash: Some(sha12(content.as_bytes())),
            size: Some(content.len() as u64),
            detail: None,
        }
    }

    pub fn write_binary(&self, input: &str, data: &[u8]) -> FileWriteResult {
        let abs = match self.resolve(input) {
            Ok(p) => p,
            Err(detail) => return write_fail(detail),
        };
        if data.len() > 20_000_000 {
            return write_fail("单文件超过 20MB 上限");
        }
        if let Some(dir) = abs.parent() {
            if let Err(e) = fs::create_dir_all(dir) {
                return write_fail(format!("写入失败：{e}"));
            }
        }
        let tmp = abs.with_file_name(format!(".{}.relay.tmp", now_ms()));
        if let Err(e) = fs::write(&tmp, data) {
            return write_fail(format!("写入失败：{e}"));
        }
        if let Err(e) = fs::rename(&tmp, &abs) {
            let _ = fs::remove_file(&tmp);
            return write_fail(format!("写入失败：{e}"));
        }
        FileWriteResult {
            ok: true,
            path: Some(abs.to_string_lossy().to_string()),
            hash: Some(sha12(data)),
            size: Some(data.len() as u64),
            detail: None,
        }
    }

    /// 导入外部文件到 `<sandbox>/files/`：扩展名白名单、单文件/总容量限额、sha256 命名。
    pub async fn import_files(&self, paths: &[String]) -> Vec<FileImportResult> {
        let dir = self.sandbox().join("files");
        let _ = tokio::fs::create_dir_all(&dir).await;
        let mut used: u64 = 0;
        if let Ok(mut rd) = tokio::fs::read_dir(&dir).await {
            while let Ok(Some(entry)) = rd.next_entry().await {
                if let Ok(meta) = entry.metadata().await {
                    if meta.is_file() {
                        used += meta.len();
                    }
                }
            }
        }

        let mut results = Vec::new();
        for (index, input) in paths.iter().enumerate() {
            let source = PathBuf::from(input);
            let source_display = source.to_string_lossy().to_string();
            let ext = source
                .extension()
                .map(|e| e.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            let is_image = matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif");
            let is_preview = is_image
                || matches!(
                    ext.as_str(),
                    "html" | "htm" | "md" | "markdown" | "docx" | "xlsx" | "pptx"
                );
            let is_text = matches!(
                ext.as_str(),
                "txt"
                    | "text"
                    | "log"
                    | "json"
                    | "csv"
                    | "xml"
                    | "yaml"
                    | "yml"
                    | "ts"
                    | "tsx"
                    | "js"
                    | "jsx"
                    | "css"
            );
            if !is_preview && !is_text {
                results.push(FileImportResult::fail(
                    &source_display,
                    format!(
                        "格式不支持：{}",
                        if ext.is_empty() { "无扩展名" } else { &ext }
                    ),
                ));
                continue;
            }
            let meta = match tokio::fs::metadata(&source).await {
                Ok(m) => m,
                Err(e) => {
                    results.push(FileImportResult::fail(
                        &source_display,
                        format!("导入失败：{e}"),
                    ));
                    continue;
                }
            };
            if !meta.is_file() {
                results.push(FileImportResult::fail(&source_display, "不是可导入的文件"));
                continue;
            }
            if meta.len() > self.limits.max_file_bytes {
                results.push(FileImportResult::fail(
                    &source_display,
                    format!(
                        "文件过大：{} 字节，单文件上限 {} 字节",
                        meta.len(),
                        self.limits.max_file_bytes
                    ),
                ));
                continue;
            }
            if used + meta.len() > self.limits.max_total_bytes {
                results.push(FileImportResult::fail(
                    &source_display,
                    format!(
                        "STORAGE_FULL：沙箱容量已满，会话上限 {} 字节",
                        self.limits.max_total_bytes
                    ),
                ));
                continue;
            }
            let bytes = match tokio::fs::read(&source).await {
                Ok(b) => b,
                Err(e) => {
                    results.push(FileImportResult::fail(
                        &source_display,
                        format!("导入失败：{e}"),
                    ));
                    continue;
                }
            };
            let hash = sha256_hex_bytes(&bytes);
            let raw_name = source
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "import".into());
            let safe_name: String = raw_name
                .chars()
                .map(|c| {
                    if "<>:\"/\\|?*".contains(c) || c.is_control() {
                        '_'
                    } else {
                        c
                    }
                })
                .collect();
            let safe_name: String = safe_name
                .chars()
                .rev()
                .take(120)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            let target_name = format!(
                "{}-{}-{}-{}",
                &hash[..12],
                base36(now_ms()),
                index,
                safe_name
            );
            let target = dir.join(&target_name);
            let tmp = target.with_extension("tmp");
            if let Err(e) = tokio::fs::write(&tmp, &bytes).await {
                results.push(FileImportResult::fail(
                    &source_display,
                    format!("导入失败：{e}"),
                ));
                continue;
            }
            if let Err(e) = tokio::fs::rename(&tmp, &target).await {
                let _ = tokio::fs::remove_file(&tmp).await;
                results.push(FileImportResult::fail(
                    &source_display,
                    format!("导入失败：{e}"),
                ));
                continue;
            }

            let (card_kind, parse, mut warning) = import_card_kind(&ext);
            let mut content = None;
            let mut parsed = parse != "none";
            if parse != "none" {
                let mut text = String::from_utf8_lossy(&bytes).to_string();
                if text.contains('\u{FFFD}') {
                    warning = Some("编码无法识别，已按 UTF-8 尽力解析".into());
                }
                if parse == "csv" {
                    let rows: Vec<&str> = text.split('\n').collect();
                    if rows.len() > 500 {
                        text = rows[..500].join("\n");
                        warning = Some("表格超过 500 行，已截断前 500 行".into());
                    }
                }
                content = Some(text);
            } else {
                parsed = false;
            }

            used += meta.len();
            results.push(FileImportResult {
                ok: true,
                source_path: source_display,
                relative_path: Some(format!("files/{target_name}")),
                file_name: Some(raw_name),
                file_path: Some(target.to_string_lossy().to_string()),
                kind: Some(
                    if is_image {
                        "image"
                    } else if ext == "docx" {
                        "docx"
                    } else {
                        "other"
                    }
                    .into(),
                ),
                size: Some(meta.len()),
                hash: Some(hash),
                card_kind: Some(if is_image { "file" } else { card_kind }.into()),
                content,
                parsed: Some(parsed),
                warning,
                detail: None,
            });
        }
        results
    }

    /// 应用侧二进制写入（截图等），固定落运行时沙箱。
    pub fn write_runtime_binary(&self, input: &str, data: &[u8]) -> FileWriteResult {
        self.write_binary(input, data)
    }

    /// 在沙箱里预置一个可被 agent 修改、可 npm build 的最小官网。
    pub fn ensure_demo_site(&self) {
        let sandbox = self.sandbox();
        let index = sandbox.join("index.html");
        if !index.exists() {
            let _ = fs::write(&index, "<!doctype html>\n<html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>Relay Demo</title></head>\n<body><h1>Relay Demo</h1><p>由 Relay 沙箱生成的演示站点。</p></body></html>\n");
        }
        let build = sandbox.join("build.js");
        if !build.exists() {
            let _ = fs::write(&build, "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});const html=fs.readFileSync('index.html','utf8');fs.writeFileSync('dist/index.html',html.replace('</body>','<footer>built by Relay</footer></body>'));console.log('build ok');\n");
        }
        let pkg = sandbox.join("package.json");
        if !pkg.exists() {
            let _ = fs::write(&pkg, "{\n  \"name\": \"relay-demo\",\n  \"private\": true,\n  \"scripts\": { \"build\": \"node build.js\" }\n}\n");
        }
    }
}

fn read_fail(detail: impl Into<String>) -> FileReadResult {
    FileReadResult {
        ok: false,
        path: None,
        content: None,
        hash: None,
        size: None,
        lines: None,
        truncated: None,
        detail: Some(detail.into()),
    }
}

fn write_fail(detail: impl Into<String>) -> FileWriteResult {
    FileWriteResult {
        ok: false,
        path: None,
        hash: None,
        size: None,
        detail: Some(detail.into()),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn base36(mut n: i64) -> String {
    if n <= 0 {
        return "0".into();
    }
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while n > 0 {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap()
}

/// 供预览使用的绝对路径校验。
pub fn artifact_path_ok(root: &Path, abs: &Path) -> bool {
    crate::boundary::path_inside(root, abs)
}
