//! 插件 / 技能清单。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ToolDecl {
    pub name: String,
    #[serde(default)]
    pub desc: String,
    #[serde(default)]
    pub args: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SkillStep {
    pub tool: String,
    #[serde(default)]
    pub args: serde_json::Value,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SkillManifest {
    pub id: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub input: serde_json::Value,
    #[serde(default)]
    pub output: serde_json::Value,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub steps: Vec<SkillStep>,
    #[serde(default)]
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResourceDecl {
    pub path: String,
    #[serde(rename = "type", default)]
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub version: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub relay_version: String,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default)]
    pub tools: Vec<ToolDecl>,
    #[serde(default)]
    pub skills: Vec<SkillManifest>,
    #[serde(default)]
    pub resources: Vec<ResourceDecl>,
    #[serde(default)]
    pub ui: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginView {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub author: String,
    pub license: String,
    pub relay_version: String,
    pub source: String,
    pub enabled: bool,
    pub trusted: bool,
    pub tools: usize,
    pub skills: usize,
    pub resources: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPackage {
    pub manifest: PluginManifest,
    pub files: std::collections::BTreeMap<String, String>,
}

/// 校验 manifest：必需字段、许可证、声明式（不执行 entry）、静态扫描。
pub fn validate_manifest(manifest: &PluginManifest) -> Vec<String> {
    let mut issues = Vec::new();
    for (key, value) in [
        ("id", &manifest.id),
        ("version", &manifest.version),
        ("name", &manifest.name),
        ("description", &manifest.description),
        ("author", &manifest.author),
        ("license", &manifest.license),
        ("relayVersion", &manifest.relay_version),
    ] {
        if value.trim().is_empty() {
            issues.push(format!("缺少字段 {key}"));
        }
    }
    if manifest.license.trim().is_empty() || manifest.license.to_lowercase().contains("gpl") {
        issues.push("许可证缺失或为 GPL 类（请确认后再发布）".into());
    }
    if manifest.entry.is_some() {
        issues.push("本版不执行插件代码（entry 会被忽略）".into());
    }
    if manifest.id.contains('/') || manifest.id.contains("..") {
        issues.push("插件 id 不得包含路径分隔符".into());
    }
    issues
}
