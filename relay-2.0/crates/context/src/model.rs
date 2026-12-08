//! 数据模型：四层上下文结构 + 可直接映射 Anthropic / OpenAI 的消息格式。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// 稳定引用序号：Fact / Decision / Step / Archive 全局自增，永不复用、永不漂移。
pub type Seq = u64;
/// 字段版本号：内容变化才 +1。
pub type Rev = u64;
/// 内容哈希（Sha256 低 64 位）。
pub type Hash = u64;

/// 任务状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    #[default]
    Running,
    Paused,
    Done,
    Failed,
}

impl Status {
    pub fn as_str(&self) -> &'static str {
        match self {
            Status::Running => "running",
            Status::Paused => "paused",
            Status::Done => "done",
            Status::Failed => "failed",
        }
    }
}

/// L1 事实条目（已完成 / 待办）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fact {
    pub seq: Seq,
    pub text: String,
    pub rev: Rev,
}

/// L1 关键决策（附理由，防止模型重复试错）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    pub seq: Seq,
    pub choice: String,
    pub rationale: String,
    pub rev: Rev,
}

/// 屏幕坐标（CU 三件套之一）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cursor {
    pub x: i32,
    pub y: i32,
}

/// 一次观测输入。字段用 BTreeMap 保证顺序确定 → prompt 前缀逐字节稳定。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Observation {
    /// 结构化核心字段，例如 `页面` / `文档` / `画布` / `权限` / `接管`。
    pub fields: BTreeMap<String, String>,
    /// 一句话摘要。
    pub summary: String,
    /// 刚操作过的坐标（点击/输入中心）。
    pub cursor: Option<Cursor>,
    /// 低细节截图 base64（PNG），直接进模型。
    pub screenshot: Option<String>,
    /// 大全文；超过阈值时自动归档到 L3。
    pub full_text: Option<String>,
}

impl Observation {
    pub fn new(summary: impl Into<String>) -> Self {
        Self {
            summary: summary.into(),
            ..Default::default()
        }
    }

    pub fn field(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.fields.insert(key.into(), value.into());
        self
    }

    pub fn cursor(mut self, x: i32, y: i32) -> Self {
        self.cursor = Some(Cursor { x, y });
        self
    }

    pub fn screenshot(mut self, base64: impl Into<String>) -> Self {
        self.screenshot = Some(base64.into());
        self
    }

    pub fn full_text(mut self, text: impl Into<String>) -> Self {
        self.full_text = Some(text.into());
        self
    }
}

/// L1 观测摘要（核心字段，不是全文）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObservationDigest {
    pub summary: String,
    pub fields: BTreeMap<String, String>,
    pub cursor: Option<Cursor>,
    pub screenshot: Option<String>,
    /// 未达归档阈值的观测全文；达到阈值时归档到 L3，这里为 None。
    pub full_text: Option<String>,
    pub rev: Rev,
}

/// 写入一步工具执行结果（不含 seq，由引擎分配）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewStep {
    pub tool: String,
    pub rationale: String,
    pub args: serde_json::Value,
    pub ok: bool,
    pub outcome: String,
}

impl NewStep {
    pub fn new(tool: impl Into<String>, ok: bool, outcome: impl Into<String>) -> Self {
        Self {
            tool: tool.into(),
            rationale: String::new(),
            args: serde_json::Value::Null,
            ok,
            outcome: outcome.into(),
        }
    }

    pub fn rationale(mut self, text: impl Into<String>) -> Self {
        self.rationale = text.into();
        self
    }

    pub fn args(mut self, args: serde_json::Value) -> Self {
        self.args = args;
        self
    }
}

/// L2 事件条目（append-only，稳定 seq）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Step {
    pub seq: Seq,
    pub tool: String,
    pub rationale: String,
    pub args: serde_json::Value,
    pub ok: bool,
    pub outcome: String,
}

/// L3 归档引用：带内容摘要，不是裸指针。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveRef {
    pub id: String,
    pub seq: Seq,
    pub mime: String,
    pub path: String,
    pub bytes: usize,
    /// 前 N 字预览，让模型多数情况无需 read。
    pub preview: String,
}

/// `context.read(id)` 的返回。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchivedContent {
    pub id: String,
    pub seq: Seq,
    pub text: String,
}

/// L1 工作集：ground truth，持续写入、原地更新、永不整体压缩。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkingSet {
    pub goal: String,
    pub status: Status,
    pub done: Vec<Fact>,
    pub open: Vec<Fact>,
    pub decisions: Vec<Decision>,
    pub observation: ObservationDigest,
    /// durable notes：模型可编辑、永不压缩、始终注入。
    pub notes: String,
    pub rev: Rev,
}

/// 模型对 notes 的白名单编辑操作。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum NoteOp {
    Replace { text: String },
    Append { text: String },
    /// 1-based 行号，删除一行。
    DeleteLine { line: usize },
}

/// 消息角色。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
}

/// 图片细节级别。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ImageDetail {
    #[default]
    Low,
    High,
}

/// 消息内容块，可直接序列化成 Anthropic / OpenAI 的 content parts。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentPart {
    Text { text: String },
    Image { data: String, detail: ImageDetail },
}

impl ContentPart {
    /// 取纯文本（图片块返回 None），便于断言与统计。
    pub fn text(&self) -> Option<&str> {
        match self {
            ContentPart::Text { text } => Some(text),
            ContentPart::Image { .. } => None,
        }
    }
}

/// 一条发给模型的消息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    pub content: Vec<ContentPart>,
}

impl Message {
    pub fn user(content: Vec<ContentPart>) -> Self {
        Self {
            role: Role::User,
            content,
        }
    }

    /// 拼接所有文本块，方便读取与测试。
    pub fn plain_text(&self) -> String {
        self.content
            .iter()
            .filter_map(ContentPart::text)
            .collect::<Vec<_>>()
            .join("\n")
    }
}

/// 编译统计（验收用：注入了多少、遮蔽了多少、跳过了多少 read 提示）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompileStats {
    pub injected_fields: usize,
    pub masked_events: usize,
    pub dropped_items: usize,
    pub read_hints_skipped: usize,
    pub estimated_tokens: usize,
}

/// `context.status()` 的可视化视图。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusView {
    pub rev: Rev,
    pub round: u64,
    pub status: Status,
    pub goal: String,
    pub done_count: usize,
    pub open_count: usize,
    pub decision_count: usize,
    pub event_count: usize,
    pub archive_count: usize,
    pub read_ids: Vec<String>,
}
