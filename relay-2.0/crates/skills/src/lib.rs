//! 技能 / 插件：zip 解析、清单校验、声明式安装。

pub mod manifest;
pub mod service;
pub mod zip;

pub use manifest::{
    validate_manifest, PluginManifest, PluginPackage, PluginView, SkillManifest, SkillStep,
};
pub use service::{InstallResult, PluginEvent, PluginService, SkillRegistry};
pub use zip::{read_zip, safe_zip_name, ZipEntry};

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn path_inside(parent: &std::path::Path, child: &std::path::Path) -> bool {
    let norm = |p: &std::path::Path| {
        let mut out = std::path::PathBuf::new();
        for c in p.components() {
            if c != std::path::Component::CurDir {
                out.push(c.as_os_str());
            }
        }
        out
    };
    let p = norm(parent);
    let c = norm(child);
    c == p || c.starts_with(&p)
}
