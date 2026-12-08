//! Relay v2 协议层：全仓库唯一的类型来源。
//!
//! 所有跨进程（HTTP / WebSocket / MCP）与跨语言（Rust → TypeScript）的类型都定义在这里，
//! 通过 `ts-rs` 在 `cargo test -p shared` 时导出到 `web/src/bindings/`。
//!
//! 规则：
//! - 线上字段一律 camelCase；
//! - 枚举字符串一律与旧版 `shared/protocol.ts` / `shared/errors.ts` 保持一致；
//! - 这里不做业务校验，校验在 `core` / `workspace` 各自的策略层完成。

use serde::{Deserialize, Serialize};
use std::fmt;
use ts_rs::TS;

/// 协议版本。破坏性变更必须 +1，网关据此拒绝过旧客户端。
pub const PROTOCOL_VERSION: u32 = 2;

/// 写入者标识：`user` / `agent:<taskId>` / `tool:<name>`。
pub type ActorId = String;

/// 统一事件载荷。
pub type Payload = serde_json::Value;

// ---------------------------------------------------------------------------
// 拒绝原因（五道防线的唯一拒绝码表）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum ReasonCode {
    LeaseHeldByUser,
    LeaseConflict,
    StaleLeaseEpoch,
    BaseRevMismatch,
    BaseHashMismatch,
    PreserveViolation,
    PolicyDenied,
    DuplicateOp,
    TabEpochStale,
    ResourceNotFound,
    TaskCancelled,
    UnknownOp,
    OpRefMismatch,
    TargetNotWritable,
    Unsupported,
    RangeTooLarge,
    BudgetExceeded,
    StorageFull,
    PendingConfirm,
    NotAvailable,
    PrivacyAckRequired,
    MissingRenderAt,
    NonDeterministic,
    FrameTimeout,
    /// v2 新增：后端内部错误（不用于业务拒绝）
    Internal,
}

impl ReasonCode {
    pub fn message(self) -> &'static str {
        use ReasonCode::*;
        match self {
            LeaseHeldByUser => "目标资源正由用户持有",
            LeaseConflict => "与其它任务的写租约冲突",
            StaleLeaseEpoch => "租约纪元已变化，旧动作禁止落库",
            BaseRevMismatch => "baseRev 与库中当前版本不符",
            BaseHashMismatch => "版本相同但内容哈希不符",
            PreserveViolation => "命中必须保留的用户内容",
            PolicyDenied => "策略拒绝（工具/尺寸/能力/语义）",
            DuplicateOp => "opId 已应用过（幂等）",
            TabEpochStale => "页面纪元已过期",
            ResourceNotFound => "资源不存在",
            TaskCancelled => "任务已取消",
            UnknownOp => "不认识这个 op",
            OpRefMismatch => "ref 前缀与 op 不匹配",
            TargetNotWritable => "该目标不接受写入",
            Unsupported => "第一层未覆盖该能力",
            RangeTooLarge => "区域或批量超出上限",
            BudgetExceeded => "超出预算",
            StorageFull => "存储空间已满",
            PendingConfirm => "危险操作已挂起，等待用户确认",
            NotAvailable => "该能力本轮未实现",
            PrivacyAckRequired => "首次外发内容需要用户确认隐私说明",
            MissingRenderAt => "页面没有实现 window.renderAt(t)",
            NonDeterministic => "同一时刻两次渲染不一致",
            FrameTimeout => "单帧渲染超时",
            Internal => "后端内部错误",
        }
    }

    /// HTTP / WS 之外的程序化码（与 TS 端 `REASON_TEXT` 同源）。
    pub fn code(self) -> &'static str {
        use ReasonCode::*;
        match self {
            LeaseHeldByUser => "LEASE_HELD_BY_USER",
            LeaseConflict => "LEASE_CONFLICT",
            StaleLeaseEpoch => "STALE_LEASE_EPOCH",
            BaseRevMismatch => "BASE_REV_MISMATCH",
            BaseHashMismatch => "BASE_HASH_MISMATCH",
            PreserveViolation => "PRESERVE_VIOLATION",
            PolicyDenied => "POLICY_DENIED",
            DuplicateOp => "DUPLICATE_OP",
            TabEpochStale => "TAB_EPOCH_STALE",
            ResourceNotFound => "RESOURCE_NOT_FOUND",
            TaskCancelled => "TASK_CANCELLED",
            UnknownOp => "UNKNOWN_OP",
            OpRefMismatch => "OP_REF_MISMATCH",
            TargetNotWritable => "TARGET_NOT_WRITABLE",
            Unsupported => "UNSUPPORTED",
            RangeTooLarge => "RANGE_TOO_LARGE",
            BudgetExceeded => "BUDGET_EXCEEDED",
            StorageFull => "STORAGE_FULL",
            PendingConfirm => "PENDING_CONFIRM",
            NotAvailable => "NOT_AVAILABLE",
            PrivacyAckRequired => "PRIVACY_ACK_REQUIRED",
            MissingRenderAt => "MISSING_RENDER_AT",
            NonDeterministic => "NON_DETERMINISTIC",
            FrameTimeout => "FRAME_TIMEOUT",
            Internal => "INTERNAL",
        }
    }
}

impl fmt::Display for ReasonCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
#[error("{code}: {hint}")]
pub struct Rejection {
    pub code: ReasonCode,
    pub hint: String,
}

impl Rejection {
    pub fn new(code: ReasonCode, hint: impl Into<String>) -> Self {
        Self {
            code,
            hint: hint.into(),
        }
    }
}

// ---------------------------------------------------------------------------
// 资源 / 租约 / 文档
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum ResourceKind {
    Doc,
    Browser,
    Export,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum ResourceScope {
    Node,
    Subtree,
    Whole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub struct ResourceRef {
    pub kind: ResourceKind,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ResourceScope>,
}

impl ResourceRef {
    pub fn doc(id: impl Into<String>) -> Self {
        Self {
            kind: ResourceKind::Doc,
            id: id.into(),
            block_id: None,
            scope: None,
        }
    }

    pub fn doc_block(doc_id: impl Into<String>, block_id: impl Into<String>) -> Self {
        Self {
            kind: ResourceKind::Doc,
            id: doc_id.into(),
            block_id: Some(block_id.into()),
            scope: None,
        }
    }

    pub fn browser(id: impl Into<String>) -> Self {
        Self {
            kind: ResourceKind::Browser,
            id: id.into(),
            block_id: None,
            scope: None,
        }
    }

    pub fn export(id: impl Into<String>) -> Self {
        Self {
            kind: ResourceKind::Export,
            id: id.into(),
            block_id: None,
            scope: None,
        }
    }

    /// `doc:<id>#<blockId>` / `doc:<id>#*` / `browser:<id>` / `export:<id>`
    pub fn key(&self) -> String {
        match self.kind {
            ResourceKind::Doc => match &self.block_id {
                Some(b) => format!("doc:{}#{}", self.id, b),
                None => format!("doc:{}#*", self.id),
            },
            ResourceKind::Browser => format!("browser:{}", self.id),
            ResourceKind::Export => format!("export:{}", self.id),
        }
    }

    /// 祖先链：块 → 块子树 → 整篇文档。整篇租约因此也能阻断某个块。
    pub fn ancestors(&self) -> Vec<String> {
        let key = self.key();
        match (self.kind, &self.block_id) {
            (ResourceKind::Doc, Some(_)) => {
                vec![
                    key.clone(),
                    format!("{key}.subtree"),
                    format!("doc:{}#*", self.id),
                ]
            }
            _ => vec![key],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum LeaseReason {
    UserTakeover,
    UserAuthoring,
    TaskClaim,
    Export,
    Recovery,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum LeaseMode {
    Exclusive,
    SharedRead,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub struct Lease {
    pub lease_id: String,
    pub resource: ResourceRef,
    pub holder: ActorId,
    pub epoch: u64,
    pub mode: LeaseMode,
    pub reason: LeaseReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[ts(type = "number")]
    pub acquired_at: i64,
    #[ts(type = "number | null")]
    pub expires_at: Option<i64>,
    pub blocks_writes: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub struct BlockSnapshot {
    pub block_id: String,
    pub kind: String,
    #[ts(type = "number")]
    pub rev: i64,
    pub hash: String,
    pub html: String,
    pub author: Option<ActorId>,
    pub has_user_content: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub struct BlockRow {
    pub doc_id: String,
    pub block_id: String,
    pub kind: String,
    pub html: String,
    pub author: Option<ActorId>,
    #[ts(type = "number")]
    pub rev: i64,
    pub hash: String,
    pub has_user_content: bool,
    #[ts(type = "number")]
    pub position: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub struct EventRecord {
    #[ts(type = "number")]
    pub seq: i64,
    #[ts(type = "number")]
    pub at: i64,
    /// 事件类型保持字符串，避免协议扩展时破坏反序列化（与旧版 EventType 字符串一致）。
    #[serde(rename = "type")]
    pub event_type: String,
    pub actor: ActorId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<ResourceRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub op_id: Option<String>,
    #[ts(type = "unknown")]
    pub payload: Payload,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub struct SeedBlock {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub author: Option<ActorId>,
    #[ts(type = "number")]
    pub rev: i64,
    pub html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[ts(type = "number")]
    pub position: i64,
}

/// 新会话的空白骨架：只有标题与正文，不预填任何文案。
pub fn seed_blocks() -> Vec<SeedBlock> {
    vec![
        SeedBlock {
            id: "blk_01".into(),
            kind: "title".into(),
            label: "标题".into(),
            author: None,
            rev: 1,
            html: String::new(),
            placeholder: Some("文档标题".into()),
            position: 10,
        },
        SeedBlock {
            id: "blk_02".into(),
            kind: "p".into(),
            label: "正文".into(),
            author: None,
            rev: 1,
            html: String::new(),
            placeholder: Some("正文内容".into()),
            position: 20,
        },
    ]
}

// ---------------------------------------------------------------------------
// Computer Use：Action / Observation / Element
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum Target {
    /// `ref_id` 形如 `@s7:3`：快照 id + 元素序号。
    ElementRef {
        #[serde(rename = "refId")]
        #[ts(rename = "refId")]
        ref_id: String,
    },
    Point {
        x: i32,
        y: i32,
    },
}

impl Target {
    pub fn element(r: impl Into<String>) -> Self {
        Target::ElementRef { ref_id: r.into() }
    }
    pub fn point(x: i32, y: i32) -> Self {
        Target::Point { x, y }
    }
}

/// 一次 CU 动作。observe / 截图 / wait 都算动作，统一走 `cu.step`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum Action {
    Observe,
    Screenshot,
    Click {
        target: Target,
        #[serde(default)]
        button: MouseButton,
    },
    DoubleClick {
        target: Target,
    },
    Move {
        target: Target,
    },
    Drag {
        from: Target,
        to: Target,
    },
    Scroll {
        #[serde(default)]
        target: Option<Target>,
        dx: i32,
        dy: i32,
    },
    Type {
        text: String,
    },
    Key {
        keys: String,
    },
    Wait {
        #[ts(type = "number")]
        ms: u64,
    },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum MouseButton {
    #[default]
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub struct Element {
    /// 全限定引用：`@<snapshotId>:<index>`。旧快照的 ref 在下一步自动失效。
    pub id: String,
    pub index: u32,
    pub role: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub enabled: bool,
    pub focused: bool,
    pub depth: u32,
}

impl Element {
    /// 元素中心点：点击时使用，避免命中元素外边距。
    pub fn center(&self) -> (i32, i32) {
        (self.x + self.w / 2, self.y + self.h / 2)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub struct Observation {
    pub snapshot_id: String,
    #[ts(type = "number")]
    pub at: i64,
    pub elements: Vec<Element>,
    /// base64 PNG；无头假桌面可为 None。
    pub screenshot: Option<String>,
    pub width: i32,
    pub height: i32,
    pub cursor: Point,
    /// 画面在 waitStable 窗口内是否已稳定。
    pub stable: bool,
    #[ts(type = "number")]
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

/// 解析 `@snapshotId:index`，返回 (snapshot_id, index)。
pub fn parse_element_ref(ref_id: &str) -> Option<(&str, u32)> {
    let rest = ref_id.strip_prefix('@')?;
    let (snap, idx) = rest.rsplit_once(':')?;
    if snap.is_empty() {
        return None;
    }
    idx.parse::<u32>().ok().map(|i| (snap, i))
}

// ---------------------------------------------------------------------------
// WebSocket 消息
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum ClientMsg {
    Hello {
        client: String,
        protocol: u32,
    },
    Subscribe {
        topics: Vec<String>,
    },
    /// 执行一个 CU 动作；响应通过 `ServerMsg::Observation` 回传。
    Action {
        #[serde(rename = "requestId")]
        #[ts(rename = "requestId")]
        request_id: String,
        action: Action,
    },
    Cancel {
        #[serde(rename = "requestId")]
        #[ts(rename = "requestId")]
        request_id: String,
    },
    Ping {
        #[ts(type = "number")]
        at: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export, export_to = "../../../web/src/bindings/")]
pub enum ServerMsg {
    Welcome {
        #[serde(rename = "sessionId")]
        #[ts(rename = "sessionId")]
        session_id: String,
        protocol: u32,
        #[serde(rename = "serverTime")]
        #[ts(rename = "serverTime")]
        #[ts(type = "number")]
        server_time: i64,
    },
    Observation {
        #[serde(rename = "requestId")]
        #[ts(rename = "requestId")]
        request_id: String,
        observation: Observation,
    },
    Error {
        #[serde(default, rename = "requestId")]
        #[ts(rename = "requestId")]
        request_id: Option<String>,
        code: ReasonCode,
        message: String,
    },
    Event {
        topic: String,
        #[ts(type = "unknown")]
        payload: Payload,
    },
    Pong {
        #[ts(type = "number")]
        at: i64,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resource_key_and_ancestors_match_legacy() {
        let block = ResourceRef::doc_block("r1", "blk_03");
        assert_eq!(block.key(), "doc:r1#blk_03");
        assert_eq!(
            block.ancestors(),
            vec!["doc:r1#blk_03", "doc:r1#blk_03.subtree", "doc:r1#*"]
        );
        assert_eq!(ResourceRef::doc("r1").key(), "doc:r1#*");
        assert_eq!(ResourceRef::doc("r1").ancestors(), vec!["doc:r1#*"]);
        assert_eq!(ResourceRef::browser("tab_1").key(), "browser:tab_1");
        assert_eq!(ResourceRef::export("job_1").key(), "export:job_1");
    }

    #[test]
    fn reason_codes_keep_legacy_strings() {
        assert_eq!(ReasonCode::StaleLeaseEpoch.code(), "STALE_LEASE_EPOCH");
        assert_eq!(ReasonCode::NotAvailable.code(), "NOT_AVAILABLE");
        assert_eq!(
            ReasonCode::LeaseHeldByUser.message(),
            "目标资源正由用户持有"
        );
    }

    #[test]
    fn element_ref_roundtrip() {
        assert_eq!(parse_element_ref("@s7:3"), Some(("s7", 3)));
        assert_eq!(parse_element_ref("@s7:0"), Some(("s7", 0)));
        assert_eq!(parse_element_ref("s7:3"), None);
        assert_eq!(parse_element_ref("@:3"), None);
        assert_eq!(parse_element_ref("@s7:x"), None);
    }

    #[test]
    fn client_msg_serializes_camel_case() {
        let msg = ClientMsg::Action {
            request_id: "rq1".into(),
            action: Action::Click {
                target: Target::element("@s1:2"),
                button: MouseButton::Left,
            },
        };
        let v = serde_json::to_value(&msg).unwrap();
        assert_eq!(v["type"], "action");
        assert_eq!(v["requestId"], "rq1");
        assert_eq!(v["action"]["type"], "click");
        assert_eq!(v["action"]["target"]["kind"], "element_ref");
        assert_eq!(v["action"]["target"]["refId"], "@s1:2");

        let back: ClientMsg = serde_json::from_value(v).unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn observation_serializes() {
        let obs = Observation {
            snapshot_id: "s1".into(),
            at: 1,
            elements: vec![Element {
                id: "@s1:0".into(),
                index: 0,
                role: "button".into(),
                name: "确定".into(),
                value: None,
                x: 10,
                y: 20,
                w: 80,
                h: 30,
                enabled: true,
                focused: false,
                depth: 2,
            }],
            screenshot: None,
            width: 1280,
            height: 800,
            cursor: Point::default(),
            stable: true,
            elapsed_ms: 12,
        };
        let v = serde_json::to_value(&obs).unwrap();
        assert_eq!(v["snapshotId"], "s1");
        assert_eq!(v["elements"][0]["id"], "@s1:0");
        assert_eq!(v["cursor"]["x"], 0);
        assert_eq!(obs.elements[0].center(), (50, 35));
    }

    #[test]
    fn server_error_roundtrip() {
        let msg = ServerMsg::Error {
            request_id: Some("rq9".into()),
            code: ReasonCode::PolicyDenied,
            message: "no".into(),
        };
        let v = serde_json::to_value(&msg).unwrap();
        assert_eq!(v["type"], "error");
        assert_eq!(v["code"], "POLICY_DENIED");
        let back: ServerMsg = serde_json::from_value(v).unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn seed_document_is_empty() {
        let seed = seed_blocks();
        assert_eq!(seed.len(), 2);
        assert!(seed.iter().all(|b| b.html.is_empty()));
        assert_eq!(seed[0].position, 10);
        assert_eq!(seed[1].position, 20);
    }
}
