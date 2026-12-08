//! 模板库：内置模板 + 槽位渲染 + 社区模板包安全扫描。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub scenario: String,
    pub tags: Vec<String>,
    pub author: String,
    pub license: String,
    pub source: String,
    pub version: String,
    pub preview: String,
    pub structure: String,
    pub slots: Vec<String>,
    #[serde(default)]
    pub file_ext: String,
}

/// 12 款内置模板（Office 类只保留结构，不生成二进制）。
pub fn builtin_templates() -> Vec<Template> {
    let mk = |id: &str, kind: &str, name: &str, scenario: &str, slots: &[&str]| {
        Template {
        id: id.into(),
        kind: kind.into(),
        name: name.into(),
        scenario: scenario.into(),
        tags: vec!["内置".into()],
        author: "Relay".into(),
        license: "CC-BY-4.0".into(),
        source: "builtin".into(),
        version: "1.0.0".into(),
        preview: format!("<section><h1>{name}</h1><p>{scenario}</p></section>"),
        structure: format!("# {name}\n\n## 背景\n{{{{background}}}}\n\n## 正文\n{{{{body}}}}\n\n## 结论\n{{{{conclusion}}}}\n"),
        slots: slots.iter().map(|s| s.to_string()).collect(),
        file_ext: match kind {
            "docx" => ".docx",
            "pptx" => ".pptx",
            "xlsx" => ".xlsx",
            _ => ".html",
        }
        .into(),
    }
    };
    vec![
        mk(
            "tpl-report",
            "docx",
            "工作报告",
            "周报 / 月报 / 季度总结",
            &["background", "body", "conclusion"],
        ),
        mk(
            "tpl-proposal",
            "docx",
            "项目方案",
            "立项与评审",
            &["background", "goal", "plan", "budget"],
        ),
        mk(
            "tpl-minutes",
            "docx",
            "会议纪要",
            "会议记录与行动项",
            &["attendees", "topics", "actions"],
        ),
        mk(
            "tpl-pitch",
            "pptx",
            "路演 Deck",
            "融资 / 对外介绍",
            &["problem", "solution", "market", "traction"],
        ),
        mk(
            "tpl-lecture",
            "pptx",
            "课程讲义",
            "教学与培训",
            &["objectives", "chapters", "exercises"],
        ),
        mk(
            "tpl-review",
            "pptx",
            "季度复盘",
            "业务复盘",
            &["results", "gaps", "next"],
        ),
        mk(
            "tpl-budget",
            "xlsx",
            "预算表",
            "部门预算与跟踪",
            &["items", "owners", "months"],
        ),
        mk(
            "tpl-tracker",
            "xlsx",
            "任务跟踪",
            "项目任务清单",
            &["tasks", "status", "due"],
        ),
        mk(
            "tpl-invoice",
            "xlsx",
            "报价单",
            "对外报价",
            &["client", "items", "terms"],
        ),
        mk(
            "tpl-landing",
            "html",
            "落地页",
            "产品介绍页",
            &["headline", "features", "cta"],
        ),
        mk(
            "tpl-portfolio",
            "html",
            "作品集",
            "个人 / 团队展示",
            &["intro", "works", "contact"],
        ),
        mk(
            "tpl-doc-site",
            "html",
            "文档站",
            "帮助中心",
            &["overview", "guides", "faq"],
        ),
    ]
}

pub fn find_template(id: &str) -> Option<Template> {
    builtin_templates().into_iter().find(|t| t.id == id)
}

/// 槽位渲染：替换 `{{slot}}`；未知值保留占位符，方便模型补齐。
pub fn render_template(
    template: &Template,
    values: &std::collections::HashMap<String, String>,
) -> String {
    let mut out = template.structure.clone();
    for slot in &template.slots {
        let key = format!("{{{{{slot}}}}}");
        if let Some(value) = values.get(slot) {
            out = out.replace(&key, value);
        }
    }
    out
}

/// 社区内容静态扫描：宏 / 脚本 / 自动外链直接拒绝。
pub fn scan_text(text: &str) -> Option<&'static str> {
    let checks: [(&str, &'static str); 5] = [
        (r"(?i)<script[\s>]", "包含 <script> 脚本"),
        (r"(?i)\beval\s*\(", "包含 eval 调用"),
        (
            r"(?i)\brequire\s*\(|child_process|process\.env",
            "包含 Node 运行时访问",
        ),
        (
            r#"(?i)https?://[^\s"']+\.(js|mjs)(\?|$)"#,
            "包含自动执行的外部脚本",
        ),
        (r"(?i)AutoOpen|AutoExec|Document_Open", "包含 Office 宏"),
    ];
    for (pattern, reason) in checks {
        if regex::Regex::new(pattern)
            .map(|re| re.is_match(text))
            .unwrap_or(false)
        {
            return Some(reason);
        }
    }
    None
}

/// 导入社区模板 JSON（`template.json` 的内容）。
pub fn import_template_json(raw: &str) -> Result<Template, String> {
    let template: Template =
        serde_json::from_str(raw).map_err(|e| format!("template.json 不是合法 JSON：{e}"))?;
    if template.id.is_empty() || template.name.is_empty() || template.kind.is_empty() {
        return Err("模板缺少 id / name / kind".into());
    }
    if let Some(reason) = scan_text(&format!("{}\n{}", template.preview, template.structure)) {
        return Err(format!("安全扫描拒绝：{reason}"));
    }
    Ok(template)
}
