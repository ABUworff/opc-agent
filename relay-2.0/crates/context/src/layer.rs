//! 三层上下文的外置层：
//! - L1：`context/index.md`（工具索引 + 文件清单，确定性）
//! - L2：`context/latest.md`、`context/history.jsonl`、`design/`、`pages/`、`tools/*.schema.json`
//!
//! 静态层逐字节稳定，动态内容只写文件、prompt 里放指针。

use crate::bm25::Bm25Doc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolLine {
    pub name: String,
    pub desc: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillLine {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationPointer {
    pub version: u64,
    pub pointer: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadResult {
    pub ok: bool,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() > n {
        let mut out: String = s.chars().take(n).collect();
        out.push('…');
        out
    } else {
        s.to_string()
    }
}

pub struct ContextLayer {
    pub root: PathBuf,
    tools_dir: PathBuf,
    sandbox_dir: PathBuf,
    latest_version: u64,
}

impl ContextLayer {
    pub fn new(workspace_dir: impl AsRef<Path>, sandbox_dir: impl AsRef<Path>) -> Self {
        let root = workspace_dir.as_ref().join("context");
        Self {
            tools_dir: root.join("tools"),
            root,
            sandbox_dir: sandbox_dir.as_ref().to_path_buf(),
            latest_version: 1,
        }
    }

    pub fn ensure(&self) -> std::io::Result<()> {
        fs::create_dir_all(&self.root)?;
        fs::create_dir_all(&self.tools_dir)?;
        let latest = self.root.join("latest.md");
        if !latest.exists() {
            fs::write(&latest, "# 当前观测\n\n（还没有观测）\n")?;
        }
        let history = self.root.join("history.jsonl");
        if !history.exists() {
            fs::write(&history, "")?;
        }
        let log = self.root.join("read-log.md");
        if !log.exists() {
            fs::write(&log, "# context.read 读取记录\n\n")?;
        }
        Ok(())
    }

    /// L1 索引：只播第一层常驻工具；`discovered` 是本任务里被真实调用过的专有工具。
    pub fn index(
        &self,
        first_tier: &[ToolLine],
        skills: &[SkillLine],
        design_files: &[String],
        discovered: &[String],
        catalog: &[Bm25Doc],
    ) -> String {
        let tools = first_tier
            .iter()
            .map(|t| format!("{} — {}", t.name, t.desc))
            .collect::<Vec<_>>()
            .join("\n");
        let found = discovered
            .iter()
            .filter_map(|name| catalog.iter().find(|t| &t.name == name))
            .take(12)
            .map(|t| {
                format!(
                    "{} — {}",
                    t.name,
                    clip(t.desc.split('；').next().unwrap_or(&t.desc), 40)
                )
            })
            .collect::<Vec<_>>();
        let mut lines = vec![
            "### 工具索引（第一层常驻；做不了再 tools.search 检索专有工具）".to_string(),
            tools,
        ];
        if !found.is_empty() {
            lines.push(String::new());
            lines.push(format!("本任务已发现（{}）：", found.len()));
            lines.extend(found);
        }
        lines.extend(
            [
                "",
                "### 外置上下文",
                "context/latest.md — 当前观测全文（每轮递增版本）",
                "context/history.jsonl — 完整决策/结果（用 context.read 取行）",
                "context/handoff.md — 交接包",
                "context/index.md — 本文件",
                "design/ — 六份设计规范",
                "pages/ — 生成的页面",
                "",
                "### 设计文件",
            ]
            .iter()
            .map(|s| s.to_string()),
        );
        if design_files.is_empty() {
            lines.push("design/（首轮 seed）".into());
        } else {
            lines.extend(design_files.iter().map(|f| format!("design/{f}")));
        }
        lines.push(String::new());
        lines.push("### 技能".into());
        if skills.is_empty() {
            lines.push("（暂无）".into());
        } else {
            lines.extend(skills.iter().map(|s| format!("{} — {}", s.id, s.name)));
        }
        lines.join("\n")
    }

    pub fn write_index(&self, text: &str) -> std::io::Result<()> {
        self.ensure()?;
        fs::write(self.root.join("index.md"), text)
    }

    pub fn write_handoff(&self, text: &str) -> std::io::Result<()> {
        self.ensure()?;
        fs::write(self.root.join("handoff.md"), text)
    }

    /// 写观测全文，返回版本号与变化摘要指针。
    pub fn write_observation(&mut self, round: u64, full: &str) -> ObservationPointer {
        let _ = self.ensure();
        self.latest_version = round;
        let _ = fs::write(
            self.root.join("latest.md"),
            format!("# 当前观测 v{round}\n\n{full}\n"),
        );
        let summary = full
            .lines()
            .filter(|l| {
                l.starts_with("【页面】")
                    || l.starts_with("【文档】")
                    || l.starts_with("【画布】")
                    || l.starts_with("【权限】")
                    || l.starts_with("【接管】")
            })
            .map(|l| clip(l, 120))
            .collect::<Vec<_>>()
            .join(" · ");
        let summary = if summary.is_empty() {
            format!("观测 {} 字", full.chars().count())
        } else {
            clip(&summary, 480)
        };
        ObservationPointer {
            version: round,
            summary,
            pointer: format!("context/latest.md#v{round}"),
        }
    }

    /// 完整一步追加到 history.jsonl，返回可引用的行号。
    pub fn append_history(
        &self,
        round: u64,
        tool: &str,
        rationale: &str,
        args: &serde_json::Value,
        ok: bool,
        observation: &str,
    ) -> std::io::Result<usize> {
        self.ensure()?;
        let line = self.history_line_count() + 1;
        let entry = serde_json::json!({
            "at": crate::now_ms(),
            "round": round,
            "tool": tool,
            "rationale": rationale,
            "args": args,
            "ok": ok,
            "observation": observation,
        });
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.root.join("history.jsonl"))?;
        writeln!(file, "{entry}")?;
        Ok(line)
    }

    pub fn history_line_count(&self) -> usize {
        fs::read_to_string(self.root.join("history.jsonl"))
            .map(|t| t.lines().filter(|l| !l.trim().is_empty()).count())
            .unwrap_or(0)
    }

    /// context.read：白名单目录内，带行号。
    pub fn read(&self, path: &str, lines: Option<&str>) -> ReadResult {
        let rel = path.replace('\\', "/");
        let rel = rel.strip_prefix("./").unwrap_or(&rel).to_string();
        if !(rel.starts_with("context/") || rel.starts_with("design/") || rel.starts_with("pages/"))
            || rel.contains("..")
        {
            return ReadResult {
                ok: false,
                text: String::new(),
                detail: Some("只允许读取 context/、design/、pages/ 下的文件".into()),
                count: None,
                version: None,
            };
        }
        let (base, file) = if let Some(rest) = rel.strip_prefix("context/") {
            (self.root.as_path(), self.root.join(rest))
        } else {
            (self.sandbox_dir.as_path(), self.sandbox_dir.join(&rel))
        };
        // 只做字符串 `..` 检查挡不住软链 / Windows 目录联接：必须 realpath 后校验前缀。
        // 根目录不存在时按失败处理，不信任未解析路径。
        let Ok(base_real) = fs::canonicalize(base) else {
            return ReadResult {
                ok: false,
                text: String::new(),
                detail: Some(format!("根目录不存在：{}", base.display())),
                count: None,
                version: None,
            };
        };
        let Ok(file_real) = fs::canonicalize(&file) else {
            return ReadResult {
                ok: false,
                text: String::new(),
                detail: Some(format!("文件不存在：{rel}")),
                count: None,
                version: None,
            };
        };
        if !crate::path_inside(&base_real, &file_real) {
            return ReadResult {
                ok: false,
                text: String::new(),
                detail: Some(format!("路径越界（软链/联接逃逸）：{rel}")),
                count: None,
                version: None,
            };
        }
        match fs::metadata(&file_real) {
            Ok(m) if m.is_file() => {}
            _ => {
                return ReadResult {
                    ok: false,
                    text: String::new(),
                    detail: Some(format!("文件不存在：{rel}")),
                    count: None,
                    version: None,
                }
            }
        }
        let Ok(text) = fs::read_to_string(&file_real) else {
            return ReadResult {
                ok: false,
                text: String::new(),
                detail: Some(format!("无法读取：{rel}")),
                count: None,
                version: None,
            };
        };
        let rows: Vec<&str> = text.split('\n').collect();
        let mut from = 1usize;
        let mut to = rows.len();
        if let Some(spec) = lines {
            if let Some((a, b)) = parse_range(spec.trim()) {
                from = a.max(1);
                to = b.unwrap_or(a + 120).min(rows.len());
            }
        }
        if from > rows.len() {
            return ReadResult {
                ok: true,
                text: String::new(),
                detail: None,
                count: Some(0),
                version: None,
            };
        }
        let slice = &rows[from - 1..to.min(rows.len())];
        let numbered = slice
            .iter()
            .enumerate()
            .map(|(i, l)| format!("{}: {l}", from + i))
            .collect::<Vec<_>>()
            .join("\n");
        let _ = self.log_read(&rel, lines);
        let version = if rel == "context/latest.md" {
            Some(self.latest_version)
        } else {
            None
        };
        ReadResult {
            ok: true,
            text: clip(&numbered, 12000),
            detail: None,
            count: Some(slice.len()),
            version,
        }
    }

    fn log_read(&self, rel: &str, lines: Option<&str>) -> std::io::Result<()> {
        use std::io::Write;
        fs::create_dir_all(&self.root)?;
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.root.join("read-log.md"))?;
        writeln!(
            f,
            "- {} {}{}",
            crate::now_ms(),
            rel,
            lines.map(|l| format!(" L{l}")).unwrap_or_default()
        )
    }

    /// 工具 schema 首访写入 tools/<name>.schema.json，之后 memoize。
    pub fn ensure_schema(&self, name: &str, args: &str, desc: &str) -> Option<String> {
        let file = self.tools_dir.join(format!("{name}.schema.json"));
        if !file.exists() {
            let _ = fs::create_dir_all(&self.tools_dir);
            let value = serde_json::json!({
                "name": name,
                "args": args,
                "description": desc,
                "returns": "ToolOutcome",
                "version": 1,
            });
            let _ = fs::write(
                &file,
                serde_json::to_string_pretty(&value).unwrap_or_default(),
            );
        }
        fs::read_to_string(file).ok()
    }

    pub fn static_hash(parts: &[&str]) -> String {
        let mut h = Sha256::new();
        h.update(parts.join("\u{0}").as_bytes());
        hex::encode(h.finalize())[..16].to_string()
    }

    /// 导出上下文包：把 L2 目录打包为 Markdown 摘要。
    pub fn bundle_markdown(&self) -> String {
        let read = |p: &Path| fs::read_to_string(p).unwrap_or_default();
        let design_dir = self.sandbox_dir.join("design");
        let mut sections: Vec<String> = Vec::new();
        for name in [
            "design.md",
            "design-tokens.md",
            "design-components.md",
            "design-pages.md",
            "design-interactions.md",
            "design-evidence.md",
        ] {
            let text = read(&design_dir.join(name));
            if !text.is_empty() {
                sections.push(format!("## design/{name}\n\n{text}"));
            }
        }
        if let Ok(items) = fs::read_dir(self.sandbox_dir.join("pages")) {
            let mut pages: Vec<PathBuf> = items
                .flatten()
                .map(|i| i.path())
                .filter(|p| p.extension().map(|e| e == "html").unwrap_or(false))
                .collect();
            pages.sort();
            for page in pages {
                if let Some(name) = page.file_name().and_then(|n| n.to_str()) {
                    sections.push(format!(
                        "## pages/{name}\n\n```html\n{}\n```",
                        clip(&read(&page), 4000)
                    ));
                }
            }
        }
        let latest = read(&self.root.join("latest.md"));
        let index = read(&self.root.join("index.md"));
        [
            "# Relay 上下文包".to_string(),
            String::new(),
            "## 索引".into(),
            String::new(),
            index,
            String::new(),
            "## 当前观测".into(),
            String::new(),
            latest,
            String::new(),
        ]
        .into_iter()
        .chain(sections)
        .collect::<Vec<_>>()
        .join("\n")
    }

    /// 安全拼接：确保路径不越界。
    pub fn inside(&self, p: &str) -> bool {
        crate::path_inside(&self.root, Path::new(p))
    }
}

fn parse_range(spec: &str) -> Option<(usize, Option<usize>)> {
    let (a, b) = match spec.split_once('-') {
        Some((a, b)) => (a.trim(), Some(b.trim())),
        None => (spec, None),
    };
    let from = a.parse::<usize>().ok()?;
    let to = match b {
        Some("") => None,
        Some(v) => Some(v.parse::<usize>().ok()?),
        None => None,
    };
    Some((from, to))
}
