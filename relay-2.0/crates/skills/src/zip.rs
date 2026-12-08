//! ZIP 读取：复用 `zip` crate，额外做路径 / 体积 / 条目数防御。

use std::io::{Cursor, Read};
use zip::ZipArchive;

#[derive(Debug, Clone)]
pub struct ZipEntry {
    pub name: String,
    pub data: Vec<u8>,
}

pub const MAX_ENTRIES: usize = 512;
pub const MAX_ENTRY_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;

/// 读取全部文件条目（跳过目录，拒绝 zip-slip 与超限）。
pub fn read_zip(buf: &[u8]) -> Result<Vec<ZipEntry>, String> {
    let cursor = Cursor::new(buf);
    let mut archive = ZipArchive::new(cursor).map_err(|e| format!("不是合法的 ZIP：{e}"))?;
    if archive.len() > MAX_ENTRIES {
        return Err(format!("ZIP 条目过多（{} > {MAX_ENTRIES}）", archive.len()));
    }
    let mut out = Vec::new();
    let mut total = 0u64;
    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| format!("ZIP 条目损坏：{e}"))?;
        if file.is_dir() {
            continue;
        }
        let raw_name = file.name().to_string();
        let name = safe_zip_name(&raw_name)?;
        if file.size() > MAX_ENTRY_BYTES {
            return Err(format!("{name} 超过单文件上限 8MB"));
        }
        total += file.size();
        if total > MAX_TOTAL_BYTES {
            return Err("ZIP 解压总量超过 64MB".into());
        }
        let mut data = Vec::with_capacity(file.size() as usize);
        file.read_to_end(&mut data)
            .map_err(|e| format!("读取 {name} 失败：{e}"))?;
        out.push(ZipEntry { name, data });
    }
    Ok(out)
}

/// 统一分隔符、去掉 . 与空段；拒绝绝对路径和 `..`。
pub fn safe_zip_name(raw: &str) -> Result<String, String> {
    let unified = raw.replace('\\', "/");
    if unified.starts_with('/') {
        return Err(format!("ZIP 内出现绝对路径：{raw}"));
    }
    let mut segs = Vec::new();
    for seg in unified.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("ZIP 内出现上级目录：{raw}"));
        }
        segs.push(seg);
    }
    if segs.is_empty() {
        return Err("ZIP 条目名为空".into());
    }
    Ok(segs.join("/"))
}
