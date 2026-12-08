//! 本地 primitive：限定在给定根目录内的 doc/export 工具。
//!
//! 这是 agent 在「没有任何 MCP 服务」时也能做真实工作的最小集合；
//! doc/browser/export 其余能力由各自 MCP 服务提供，注册表统一合并。

use crate::tools::{ToolRegistry, ToolSpec};
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};

/// 默认读取上限 256 KiB，硬上限 1 MiB。
const DEFAULT_READ_BYTES: u64 = 256 * 1024;
const MAX_READ_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone)]
pub struct FsPrimitives {
    root: PathBuf,
}

impl FsPrimitives {
    /// 根目录不存在时创建；随后 canonicalize 作为所有路径比较的基准。
    pub fn new(root: impl Into<PathBuf>) -> Result<Self, String> {
        let root = root.into();
        std::fs::create_dir_all(&root).map_err(|err| format!("创建根目录 {} 失败：{err}", root.display()))?;
        let root = root
            .canonicalize()
            .map_err(|err| format!("规范化根目录 {} 失败：{err}", root.display()))?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 注册 doc.list / doc.read / export.write 三个真实工具。
    pub fn register(&self, registry: &mut ToolRegistry) {
        {
            let this = self.clone();
            registry.register(ToolSpec::local(
                "doc.list",
                "列出根目录下某个子目录的文件（只读，路径被限制在根目录内）。",
                json!({
                    "type": "object",
                    "properties": { "path": { "type": "string", "description": "相对根目录的子路径，默认 \".\"" } }
                }),
                move |args| this.list(args),
            ));
        }
        {
            let this = self.clone();
            registry.register(ToolSpec::local(
                "doc.read",
                "读取根目录内的文本文件（默认上限 256 KiB，超出按字节截断并标注）。",
                json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "max_bytes": { "type": "integer", "description": "默认 262144，硬上限 1048576" }
                    },
                    "required": ["path"]
                }),
                move |args| this.read(args),
            ));
        }
        {
            let this = self.clone();
            registry.register(ToolSpec::local(
                "export.write",
                "在根目录内写文本文件（父目录自动创建）；返回写入字节数。",
                json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" }
                    },
                    "required": ["path", "content"]
                }),
                move |args| this.write(args),
            ));
        }
    }

    fn list(&self, args: &Value) -> Result<Value, String> {
        let raw = args.get("path").and_then(Value::as_str).unwrap_or(".");
        let dir = self.resolve_existing(raw)?;
        if !dir.is_dir() {
            return Err(format!("{raw} 不是目录"));
        }
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(&dir).map_err(|err| err.to_string())? {
            let entry = entry.map_err(|err| err.to_string())?;
            let metadata = entry.metadata().map_err(|err| err.to_string())?;
            entries.push(json!({
                "name": entry.file_name().to_string_lossy(),
                "kind": if metadata.is_dir() { "dir" } else { "file" },
                "bytes": metadata.len(),
            }));
        }
        entries.sort_by(|a, b| {
            a["name"]
                .as_str()
                .unwrap_or("")
                .cmp(b["name"].as_str().unwrap_or(""))
        });
        Ok(json!({ "path": display_relative(&self.root, &dir), "entries": entries }))
    }

    fn read(&self, args: &Value) -> Result<Value, String> {
        let raw = args
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "缺少 path".to_string())?;
        let file = self.resolve_existing(raw)?;
        if !file.is_file() {
            return Err(format!("{raw} 不是文件"));
        }
        let requested = args
            .get("max_bytes")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_READ_BYTES)
            .min(MAX_READ_BYTES);
        let bytes = std::fs::read(&file).map_err(|err| err.to_string())?;
        let truncated = bytes.len() as u64 > requested;
        let slice = &bytes[..(requested as usize).min(bytes.len())];
        let text = String::from_utf8_lossy(slice).into_owned();
        Ok(json!({
            "path": display_relative(&self.root, &file),
            "bytes": bytes.len(),
            "truncated": truncated,
            "text": text,
        }))
    }

    fn write(&self, args: &Value) -> Result<Value, String> {
        let raw = args
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "缺少 path".to_string())?;
        let content = args
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| "缺少 content".to_string())?;
        let file = self.resolve_for_write(raw)?;
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
        }
        std::fs::write(&file, content).map_err(|err| err.to_string())?;
        Ok(json!({
            "path": display_relative(&self.root, &file),
            "bytes": content.len(),
        }))
    }

    fn resolve_existing(&self, raw: &str) -> Result<PathBuf, String> {
        let relative = checked_relative(raw)?;
        let joined = self.root.join(relative);
        let canonical = joined
            .canonicalize()
            .map_err(|err| format!("路径 {} 不可访问：{err}", joined.display()))?;
        if !canonical.starts_with(&self.root) {
            return Err(format!("路径 {raw} 越出根目录"));
        }
        Ok(canonical)
    }

    fn resolve_for_write(&self, raw: &str) -> Result<PathBuf, String> {
        let relative = checked_relative(raw)?;
        let joined = self.root.join(relative);
        // 找到已存在的最近祖先并规范化，再拼回尚未创建的部分（组件已校验过，无 .. 逃逸）。
        let mut existing = joined.as_path();
        while !existing.exists() {
            existing = existing
                .parent()
                .ok_or_else(|| format!("路径 {raw} 非法"))?;
        }
        let canonical = existing
            .canonicalize()
            .map_err(|err| format!("路径 {} 不可访问：{err}", existing.display()))?;
        if !canonical.starts_with(&self.root) {
            return Err(format!("路径 {raw} 越出根目录"));
        }
        Ok(joined)
    }
}

fn checked_relative(raw: &str) -> Result<&Path, String> {
    if raw.trim().is_empty() {
        return Err("path 不能为空".into());
    }
    let path = Path::new(raw);
    for component in path.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir => return Err(format!("路径 {raw} 含 ..，禁止")),
            Component::RootDir | Component::Prefix(_) => {
                return Err(format!("路径 {raw} 是绝对路径，禁止"))
            }
        }
    }
    Ok(path)
}

fn display_relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .map(|p| {
            let text = p.to_string_lossy().replace('\\', "/");
            if text.is_empty() { ".".into() } else { text }
        })
        .unwrap_or_else(|_| path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn registry() -> (tempfile::TempDir, ToolRegistry) {
        let dir = tempfile::tempdir().unwrap();
        let fs = FsPrimitives::new(dir.path()).unwrap();
        let mut registry = ToolRegistry::new();
        fs.register(&mut registry);
        (dir, registry)
    }

    #[test]
    fn read_write_list_roundtrip() {
        let (dir, registry) = registry();
        let written = registry
            .call("export.write", &json!({ "path": "notes/a.md", "content": "hello 中文" }))
            .unwrap();
        assert_eq!(written["bytes"], "hello 中文".len());
        assert!(dir.path().join("notes/a.md").is_file());

        let read = registry.call("doc.read", &json!({ "path": "notes/a.md" })).unwrap();
        assert_eq!(read["text"], "hello 中文");
        assert_eq!(read["truncated"], false);

        let listed = registry.call("doc.list", &json!({ "path": "notes" })).unwrap();
        assert_eq!(listed["entries"][0]["name"], "a.md");
        assert_eq!(listed["entries"][0]["kind"], "file");
    }

    #[test]
    fn read_is_capped_and_marks_truncation() {
        let (_dir, registry) = registry();
        registry
            .call("export.write", &json!({ "path": "big.txt", "content": "0123456789" }))
            .unwrap();
        let read = registry
            .call("doc.read", &json!({ "path": "big.txt", "max_bytes": 4 }))
            .unwrap();
        assert_eq!(read["truncated"], true);
        assert_eq!(read["text"], "0123");
        assert_eq!(read["bytes"], 10);
    }

    #[test]
    fn path_escape_is_rejected() {
        let (_dir, registry) = registry();
        let err = registry
            .call("doc.read", &json!({ "path": "../outside.txt" }))
            .unwrap_err();
        assert!(err.to_string().contains(".."), "{err}");
        let err = registry
            .call("export.write", &json!({ "path": "C:\\Windows\\x.txt", "content": "x" }))
            .unwrap_err();
        assert!(err.to_string().contains("绝对路径"), "{err}");
    }
}
