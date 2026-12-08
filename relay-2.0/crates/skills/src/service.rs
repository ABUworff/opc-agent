//! 插件与技能服务：声明式、不执行第三方代码。

use crate::manifest::{
    validate_manifest, PluginManifest, PluginPackage, PluginView, SkillManifest, SkillStep,
};
use crate::zip::{read_zip, safe_zip_name, ZipEntry};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PluginState {
    enabled: BTreeMap<String, bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginEvent {
    pub kind: String,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

pub struct PluginService {
    root: PathBuf,
    state: PluginState,
    events: Vec<PluginEvent>,
}

impl PluginService {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let _ = fs::create_dir_all(&root);
        let state = fs::read_to_string(root.join("state.json"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        Self {
            root,
            state,
            events: Vec::new(),
        }
    }

    pub fn events(&self) -> &[PluginEvent] {
        &self.events
    }

    fn save(&self) {
        let _ = fs::write(
            self.root.join("state.json"),
            serde_json::to_string_pretty(&self.state).unwrap_or_default(),
        );
    }

    fn emit(&mut self, kind: &str, payload: serde_json::Value) {
        self.events.push(PluginEvent {
            kind: kind.into(),
            payload,
        });
    }

    pub fn list(&self) -> Vec<PluginView> {
        let Ok(items) = fs::read_dir(&self.root) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for item in items.flatten() {
            if !item.path().is_dir() {
                continue;
            }
            let Ok(text) = fs::read_to_string(item.path().join("plugin.json")) else {
                continue;
            };
            let Ok(manifest) = serde_json::from_str::<PluginManifest>(&text) else {
                continue;
            };
            out.push(PluginView {
                id: manifest.id.clone(),
                name: manifest.name.clone(),
                version: manifest.version.clone(),
                description: manifest.description.clone(),
                author: manifest.author.clone(),
                license: manifest.license.clone(),
                relay_version: manifest.relay_version.clone(),
                source: "community".into(),
                enabled: self
                    .state
                    .enabled
                    .get(&manifest.id)
                    .copied()
                    .unwrap_or(false),
                trusted: false,
                tools: manifest.tools.len(),
                skills: manifest.skills.len(),
                resources: manifest.resources.len(),
            });
        }
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    pub fn skills_of(&self, enabled_only: bool) -> Vec<SkillManifest> {
        let mut out = Vec::new();
        for view in self.list() {
            if enabled_only && !view.enabled {
                continue;
            }
            let Ok(text) = fs::read_to_string(self.root.join(&view.id).join("plugin.json")) else {
                continue;
            };
            let Ok(manifest) = serde_json::from_str::<PluginManifest>(&text) else {
                continue;
            };
            for mut skill in manifest.skills {
                skill.source = "community".into();
                out.push(skill);
            }
        }
        out
    }

    pub fn enable(&mut self, id: &str, enabled: bool) -> bool {
        let Some(view) = self.list().into_iter().find(|p| p.id == id) else {
            return false;
        };
        self.state.enabled.insert(id.to_string(), enabled);
        self.save();
        self.emit(
            if enabled {
                "plugin.enabled"
            } else {
                "plugin.disabled"
            },
            serde_json::json!({ "pluginId": id, "name": view.name }),
        );
        true
    }

    pub fn uninstall(&mut self, id: &str) -> bool {
        let Some(view) = self.list().into_iter().find(|p| p.id == id) else {
            return false;
        };
        if fs::remove_dir_all(self.root.join(id)).is_err() {
            return false;
        }
        self.state.enabled.remove(id);
        self.save();
        self.emit(
            "plugin.uninstalled",
            serde_json::json!({ "pluginId": id, "name": view.name }),
        );
        true
    }

    pub fn install_zip_file(&mut self, file: &Path) -> InstallResult {
        match fs::read(file) {
            Ok(buf) => self.install_zip(&buf),
            Err(e) => self.reject("", format!("无法读取文件：{e}")),
        }
    }

    /// 安装：校验 manifest + 全量静态扫描 + 落盘（不执行 entry）。
    pub fn install_zip(&mut self, buf: &[u8]) -> InstallResult {
        let entries = match read_zip(buf) {
            Ok(e) => e,
            Err(e) => return self.reject("", format!("无法读取 ZIP：{e}")),
        };
        let manifest_entry = entries
            .iter()
            .find(|e| e.name == "plugin.json" || e.name.ends_with("/plugin.json"));
        let Some(manifest_entry) = manifest_entry else {
            return self.reject("", "缺少 plugin.json");
        };
        let manifest: PluginManifest = match serde_json::from_slice(&manifest_entry.data) {
            Ok(m) => m,
            Err(_) => return self.reject("", "plugin.json 不是合法 JSON"),
        };
        let mut issues = validate_manifest(&manifest);
        for entry in &entries {
            if let Some(reason) = relay_design::scan_text(&String::from_utf8_lossy(&entry.data)) {
                issues.push(format!("{}: {reason}", entry.name));
            }
        }
        if !issues.is_empty() {
            return self.reject(&manifest.id, issues.join("；"));
        }

        let dir = self.root.join(&manifest.id);
        if fs::create_dir_all(&dir).is_err() {
            return self.reject(&manifest.id, "无法创建插件目录");
        }
        let _ = fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&manifest).unwrap_or_default(),
        );
        for entry in &entries {
            if entry.name == manifest_entry.name {
                continue;
            }
            let Ok(safe) = safe_zip_name(&entry.name) else {
                return self.reject(&manifest.id, format!("非法条目：{}", entry.name));
            };
            let relative = safe.strip_prefix("plugin/").unwrap_or(&safe).to_string();
            let target = dir.join(&relative);
            if !crate::path_inside(&dir, &target) {
                return self.reject(&manifest.id, format!("越界条目：{}", entry.name));
            }
            if let Some(parent) = target.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(&target, &entry.data);
        }
        self.state.enabled.insert(manifest.id.clone(), true);
        self.save();
        self.emit(
            "plugin.installed",
            serde_json::json!({
                "pluginId": manifest.id,
                "name": manifest.name,
                "skills": manifest.skills.len()
            }),
        );
        InstallResult {
            ok: true,
            id: Some(manifest.id),
            detail: None,
        }
    }

    fn reject(&mut self, id: &str, detail: impl Into<String>) -> InstallResult {
        let detail = detail.into();
        self.emit(
            "plugin.rejected",
            serde_json::json!({ "pluginId": id, "detail": detail }),
        );
        InstallResult {
            ok: false,
            id: if id.is_empty() { None } else { Some(id.into()) },
            detail: Some(detail),
        }
    }

    /// 开发者模板包（hello-world），返回 zip 字节。
    pub fn export_dev_template(&self) -> Result<Vec<u8>, String> {
        let manifest = PluginManifest {
            id: "relay.hello-world".into(),
            version: "0.1.0".into(),
            name: "Hello World 插件".into(),
            description: "最小插件模板：一个 tool 声明 + 一个 skill".into(),
            author: "you".into(),
            license: "MIT".into(),
            relay_version: ">=1.0.0".into(),
            entry: None,
            tools: vec![crate::manifest::ToolDecl {
                name: "hello.echo".into(),
                desc: "回显输入".into(),
                args: "{ \"text\": string }".into(),
            }],
            skills: vec![SkillManifest {
                id: "relay.hello".into(),
                version: "0.1.0".into(),
                name: "Hello".into(),
                description: "写一句话到画布".into(),
                author: "you".into(),
                license: "MIT".into(),
                input: serde_json::json!({ "text": { "type": "string", "required": true } }),
                output: serde_json::json!({ "node": "string" }),
                tools: vec!["canvas.addNode".into()],
                prompt: "在画布上写「{{input.text}}」".into(),
                steps: vec![SkillStep {
                    tool: "canvas.addNode".into(),
                    args: serde_json::json!({ "kind": "mind", "label": "{{input.text}}" }),
                    note: "建一张卡".into(),
                }],
                source: "community".into(),
            }],
            resources: vec![],
            ui: serde_json::json!({ "panels": ["hello"] }),
        };
        let readme = "# Relay 插件模板\n\n1. 改 plugin.json 的 id / name / author。\n2. 打入 ZIP（根目录 plugin.json）后导入。\n";
        zip_entries(&[
            ("plugin.json", serde_json::to_string_pretty(&manifest).unwrap_or_default().into_bytes()),
            ("README.md", readme.as_bytes().to_vec()),
            ("skills/hello.md", b"# Hello\n\n\xe5\x9c\xa8\xe7\x94\xbb\xe5\xb8\x83\xe5\x86\x99\xe4\xb8\x80\xe5\xbc\xa0\xe5\x8d\xa1\xe3\x80\x82\n".to_vec()),
        ])
    }

    /// 画布 → 插件草稿（不执行任何代码）。
    pub fn compile_from_canvas(
        &self,
        name: &str,
        cards: &[(String, String, String)],
    ) -> PluginPackage {
        let resources: Vec<crate::manifest::ResourceDecl> = cards
            .iter()
            .take(20)
            .map(|(id, kind, _)| crate::manifest::ResourceDecl {
                path: format!("resources/{id}.md"),
                kind: if kind == "design" {
                    "design".into()
                } else if kind == "template" {
                    "template".into()
                } else {
                    "data".into()
                },
            })
            .collect();
        let manifest = PluginManifest {
            id: format!("relay.canvas-{}", crate::now_ms()),
            version: "0.1.0".into(),
            name: name.into(),
            description: format!("由画布 {} 张卡生成的插件草稿", cards.len()),
            author: "agent:T-main".into(),
            license: "MIT".into(),
            relay_version: ">=1.0.0".into(),
            entry: None,
            tools: vec![],
            skills: vec![],
            resources,
            ui: serde_json::Value::Null,
        };
        let mut files = BTreeMap::new();
        for (id, kind, label) in cards.iter().take(20) {
            files.insert(
                format!("resources/{id}.md"),
                format!("# {label}\n\nkind={kind}\n"),
            );
        }
        PluginPackage { manifest, files }
    }
}

pub fn zip_entries(entries: &[(&str, Vec<u8>)]) -> Result<Vec<u8>, String> {
    let cursor = Cursor::new(Vec::new());
    let mut writer = zip::ZipWriter::new(cursor);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (name, data) in entries {
        writer
            .start_file(*name, options)
            .map_err(|e| e.to_string())?;
        writer.write_all(data).map_err(|e| e.to_string())?;
    }
    let cursor = writer.finish().map_err(|e| e.to_string())?;
    Ok(cursor.into_inner())
}

/// 技能注册表：模板化 prompt 与步骤，不做任意代码执行。
#[derive(Default)]
pub struct SkillRegistry {
    skills: BTreeMap<String, SkillManifest>,
}

impl SkillRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, skill: SkillManifest) {
        self.skills.insert(skill.id.clone(), skill);
    }

    pub fn list(&self) -> Vec<&SkillManifest> {
        self.skills.values().collect()
    }

    pub fn find(&self, id: &str) -> Option<&SkillManifest> {
        self.skills.get(id)
    }

    /// 把 `{{input.key}}` 替换为调用方提供的值；未提供的保留占位符。
    pub fn render_prompt(&self, id: &str, input: &serde_json::Value) -> Option<String> {
        let skill = self.skills.get(id)?;
        Some(substitute(&skill.prompt, input))
    }

    pub fn steps_for(&self, id: &str, input: &serde_json::Value) -> Option<Vec<SkillStep>> {
        let skill = self.skills.get(id)?;
        Some(
            skill
                .steps
                .iter()
                .map(|step| SkillStep {
                    tool: step.tool.clone(),
                    args: substitute_json(&step.args, input),
                    note: substitute(&step.note, input),
                })
                .collect(),
        )
    }
}

fn substitute(text: &str, input: &serde_json::Value) -> String {
    let Ok(re) = regex::Regex::new(r"\{\{input\.([a-zA-Z0-9_]+)\}\}") else {
        return text.to_string();
    };
    re.replace_all(text, |caps: &regex::Captures| {
        input
            .get(&caps[1])
            .map(|v| match v {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .unwrap_or_else(|| caps[0].to_string())
    })
    .to_string()
}

fn substitute_json(value: &serde_json::Value, input: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::String(s) => serde_json::Value::String(substitute(s, input)),
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(|v| substitute_json(v, input)).collect())
        }
        serde_json::Value::Object(map) => serde_json::Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), substitute_json(v, input)))
                .collect(),
        ),
        other => other.clone(),
    }
}

pub fn parse_zip_entries(buf: &[u8]) -> Result<Vec<ZipEntry>, String> {
    read_zip(buf)
}
