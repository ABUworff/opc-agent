//! 证据包：把截图、事件摘要、脚本等打成一个 zip，供用户复核。

use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;

#[derive(Debug, Clone)]
pub struct BundleEntry {
    pub name: String,
    pub data: Vec<u8>,
}

impl BundleEntry {
    pub fn text(name: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            data: text.into().into_bytes(),
        }
    }

    pub fn binary(name: impl Into<String>, data: Vec<u8>) -> Self {
        Self {
            name: name.into(),
            data,
        }
    }
}

pub fn zip_buffer(entries: &[BundleEntry]) -> Result<Vec<u8>, String> {
    let cursor = Cursor::new(Vec::new());
    let mut writer = zip::ZipWriter::new(cursor);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut names = std::collections::HashSet::new();
    for entry in entries {
        let name = sanitize_name(&entry.name);
        if name.is_empty() || !names.insert(name.clone()) {
            continue;
        }
        writer
            .start_file(name, options)
            .map_err(|e| format!("zip start_file: {e}"))?;
        writer
            .write_all(&entry.data)
            .map_err(|e| format!("zip write: {e}"))?;
    }
    let cursor = writer.finish().map_err(|e| format!("zip finish: {e}"))?;
    Ok(cursor.into_inner())
}

fn sanitize_name(name: &str) -> String {
    name.replace('\\', "/")
        .split('/')
        .filter(|seg| !seg.is_empty() && *seg != "." && *seg != "..")
        .collect::<Vec<_>>()
        .join("/")
}

pub struct EvidenceBundle {
    pub file: PathBuf,
    pub entries: Vec<String>,
}

/// 写出 `evidence-<ts>.zip`，返回文件名与条目清单。
pub fn build_evidence_bundle(
    out_dir: &Path,
    entries: Vec<BundleEntry>,
) -> Result<EvidenceBundle, String> {
    fs::create_dir_all(out_dir).map_err(|e| e.to_string())?;
    let names: Vec<String> = entries
        .iter()
        .map(|e| sanitize_name(&e.name))
        .filter(|n| !n.is_empty())
        .collect();
    let data = zip_buffer(&entries)?;
    let file = out_dir.join(format!("evidence-{}.zip", crate::grants::now_ms()));
    fs::write(&file, data).map_err(|e| e.to_string())?;
    Ok(EvidenceBundle {
        file,
        entries: names,
    })
}

/// 给证据包补上可复现的演示脚本。
pub fn write_demo_scripts(dir: &Path) -> Result<Vec<String>, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let readme = dir.join("README.md");
    fs::write(
        &readme,
        "# Relay 证据包\n\n本目录由 Relay 自动生成，用于复核一次任务的可观测事实。\n",
    )
    .map_err(|e| e.to_string())?;
    let replay = dir.join("replay.sh");
    fs::write(
        &replay,
        "#!/usr/bin/env bash\nset -euo pipefail\necho \"按 evidence.json 中的顺序复盘\"\n",
    )
    .map_err(|e| e.to_string())?;
    Ok(vec![
        readme.to_string_lossy().to_string(),
        replay.to_string_lossy().to_string(),
    ])
}
