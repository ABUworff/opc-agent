//! 后端抽象：WS 的动作派发与两个只读 HTTP 端点都走这个 trait。
//!
//! 生产实现 `McpBackend` 通过 `relay_agent::McpClient` spawn 三个 stdio 服务；
//! 缺服务时给出 `ReasonCode::NotAvailable`（HTTP 503）。

use axum::http::StatusCode;
use relay_agent::{server_exe, McpClient, McpError};
use relay_shared::{Action, Element, Observation, Point, ReasonCode, Target};
use serde::Serialize;
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub type BackendFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, BackendError>> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackendError {
    pub code: ReasonCode,
    pub message: String,
}

impl BackendError {
    pub fn new(code: ReasonCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn not_available(chain: &str, detail: impl Into<String>) -> Self {
        Self {
            code: ReasonCode::NotAvailable,
            message: format!(
                "{chain} 链路不可用：{}。设置 {} 指向可执行文件，或先 cargo build 对应 MCP 服务",
                detail.into(),
                relay_agent::mcp_client::server_env_key(chain)
            ),
        }
    }

    /// HTTP 状态码：能力缺失/未配置 → 503，策略拒绝 → 403，不存在 → 404，其余 500。
    pub fn status_code(&self) -> StatusCode {
        match self.code {
            ReasonCode::NotAvailable | ReasonCode::Unsupported => StatusCode::SERVICE_UNAVAILABLE,
            ReasonCode::PolicyDenied | ReasonCode::TargetNotWritable | ReasonCode::PrivacyAckRequired => {
                StatusCode::FORBIDDEN
            }
            ReasonCode::ResourceNotFound => StatusCode::NOT_FOUND,
            ReasonCode::RangeTooLarge | ReasonCode::BudgetExceeded => StatusCode::PAYLOAD_TOO_LARGE,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

impl std::fmt::Display for BackendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code.code(), self.message)
    }
}

impl std::error::Error for BackendError {}

/// 一个链路的健康快照（只做配置/文件存在性判断，不 spawn）。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentStatus {
    pub name: String,
    pub server: Option<String>,
    pub available: bool,
    pub detail: String,
}

impl ComponentStatus {
    pub fn probe(chain: &str) -> Self {
        match server_exe(chain) {
            Some(path) => Self {
                name: chain.to_string(),
                server: Some(path.display().to_string()),
                available: true,
                detail: "resolved".into(),
            },
            None => Self {
                name: chain.to_string(),
                server: None,
                available: false,
                detail: format!(
                    "未找到 {}；设置 {} 或先构建该 MCP 服务",
                    chain,
                    relay_agent::mcp_client::server_env_key(chain)
                ),
            },
        }
    }
}

pub trait ApiBackend: Send + Sync + 'static {
    /// 执行一个 CU 动作并返回观测。
    fn dispatch(&self, action: &Action) -> BackendFuture<'_, Observation>;

    /// `context.status` 的原始结果（包一层 `{ok,chain,status}`）。
    fn context_status(&self) -> BackendFuture<'_, Value>;

    /// `office.list` 的原始结果（包一层 `{ok,chain,files}`）。
    fn office_files(&self) -> BackendFuture<'_, Value>;

    /// 健康检查用的组件快照（默认空）。
    fn components(&self) -> Vec<ComponentStatus> {
        Vec::new()
    }
}

/// 惰性 spawn 的一条 MCP 链路。
pub struct LazyServer {
    chain: &'static str,
    timeout: Duration,
    client: Mutex<Option<Arc<McpClient>>>,
}

impl LazyServer {
    pub fn new(chain: &'static str, timeout: Duration) -> Self {
        Self {
            chain,
            timeout,
            client: Mutex::new(None),
        }
    }

    pub fn chain(&self) -> &'static str {
        self.chain
    }

    pub fn resolved_server(&self) -> Option<std::path::PathBuf> {
        server_exe(self.chain)
    }

    fn client(&self) -> Result<Arc<McpClient>, BackendError> {
        let mut guard = self
            .client
            .lock()
            .map_err(|_| BackendError::new(ReasonCode::Internal, format!("{} 链路锁中毒", self.chain)))?;
        if let Some(client) = guard.as_ref() {
            return Ok(Arc::clone(client));
        }
        let program = server_exe(self.chain)
            .ok_or_else(|| BackendError::not_available(self.chain, format!("找不到 {} 可执行文件", self.chain)))?;
        let client = McpClient::spawn_full(program.as_os_str(), &[], &[], self.timeout).map_err(|err| {
            BackendError::not_available(
                self.chain,
                format!("spawn {} 失败：{err}", program.display()),
            )
        })?;
        client.initialize().map_err(|err| {
            BackendError::not_available(self.chain, format!("initialize 失败：{err}"))
        })?;
        let client = Arc::new(client);
        *guard = Some(Arc::clone(&client));
        Ok(client)
    }

    fn reset(&self) {
        if let Ok(mut guard) = self.client.lock() {
            // drop 老客户端会杀掉子进程；下次调用重新 spawn。
            guard.take();
        }
    }

    fn call(&self, tool: &str, args: Value) -> Result<Value, BackendError> {
        let mut last: Option<McpError> = None;
        for _ in 0..2 {
            let client = self.client()?;
            match client.tools_call(tool, args.clone()) {
                Ok(value) => return Ok(value),
                Err(err) => {
                    let retryable = matches!(err, McpError::Closed(_) | McpError::Timeout(_));
                    last = Some(err);
                    self.reset();
                    if !retryable {
                        break;
                    }
                }
            }
        }
        let err = last.expect("至少尝试过一次");
        Err(map_tool_error(self.chain, tool, err))
    }
}

/// 把 MCP 工具错误映射成协议拒绝码。
///
/// cu/office 的错误文本目前还不是统一码表（各自 crate 负责），这里按关键字做
/// 保守映射，并把原文放进 message，客户端总能拿到可读物。
pub fn map_tool_error(chain: &str, tool: &str, err: McpError) -> BackendError {
    let text = err.to_string();
    let lower = text.to_lowercase();
    let code = if lower.contains("stale_ref") || lower.contains("stale ref") || lower.contains("stale") {
        ReasonCode::ResourceNotFound
    } else if lower.contains("policy_denied") || lower.contains("policy denied") {
        ReasonCode::PolicyDenied
    } else if lower.contains("not_available") {
        ReasonCode::NotAvailable
    } else {
        ReasonCode::Internal
    };
    BackendError::new(code, format!("{chain}:{tool} 失败：{text}"))
}

/// WS `Action` → cu MCP 工具名 + 参数。
///
/// 参数同时带 `target`（完整 Target JSON）与展开字段（refId / x,y），
/// 让 cu-server 无论读哪一种形状都能工作。
pub fn action_request(action: &Action) -> (&'static str, Value) {
    match action {
        Action::Observe => ("cu.observe", json!({})),
        Action::Screenshot => ("cu.screenshot", json!({})),
        Action::Click { target, button } => {
            let mut args = target_args(target);
            args["button"] = json!(button);
            ("cu.click", args)
        }
        Action::DoubleClick { target } => {
            let mut args = target_args(target);
            args["double"] = json!(true);
            ("cu.click", args)
        }
        Action::Move { target } => ("cu.move", target_args(target)),
        Action::Drag { from, to } => {
            let mut args = target_args(from);
            args["to"] = serde_json::to_value(to).unwrap_or(Value::Null);
            if let Target::ElementRef { ref_id } = to {
                args["toRefId"] = json!(ref_id);
            }
            ("cu.drag", args)
        }
        Action::Scroll { target, dx, dy } => {
            let mut args = json!({ "dx": dx, "dy": dy });
            if let Some(target) = target {
                let extra = target_args(target);
                for (key, value) in extra.as_object().into_iter().flatten() {
                    args[key] = value.clone();
                }
            }
            ("cu.scroll", args)
        }
        Action::Type { text } => ("cu.type", json!({ "text": text })),
        Action::Key { keys } => ("cu.key", json!({ "keys": keys })),
        Action::Wait { ms } => ("cu.wait", json!({ "ms": ms })),
    }
}

fn target_args(target: &Target) -> Value {
    match target {
        Target::ElementRef { ref_id } => json!({
            "target": serde_json::to_value(target).unwrap_or(Value::Null),
            "ref": ref_id,
            "refId": ref_id,
        }),
        Target::Point { x, y } => json!({
            "target": serde_json::to_value(target).unwrap_or(Value::Null),
            "x": x,
            "y": y,
        }),
    }
}

/// 把 cu 返回的 JSON 解析成 `Observation`；兼容三种形状：
/// 1. 完整 Observation；2. `{observation: {...}}`；3. 只有截图/快照字段的宽松对象。
pub fn observation_from_value(value: &Value) -> Result<Observation, BackendError> {
    if let Ok(observation) = serde_json::from_value::<Observation>(value.clone()) {
        return Ok(observation);
    }
    if let Some(inner) = value.get("observation") {
        if let Ok(observation) = serde_json::from_value::<Observation>(inner.clone()) {
            return Ok(observation);
        }
    }
    // 宽松兜底：外层没有字段时下沉到 observation 里找（cu 可能少给可选字段）。
    let source = value.get("observation").unwrap_or(value);
    let snapshot_id = source
        .get("snapshotId")
        .or_else(|| source.get("snapshot_id"))
        .and_then(Value::as_str);
    let has_payload = snapshot_id.is_some() || source.get("screenshot").is_some();
    if !has_payload {
        return Err(BackendError::new(
            ReasonCode::Internal,
            format!(
                "cu 返回无法解析为 Observation：{}",
                truncate_text(&value.to_string(), 300)
            ),
        ));
    }
    let elements: Vec<Element> = source
        .get("elements")
        .and_then(|elements| serde_json::from_value(elements.clone()).ok())
        .unwrap_or_default();
    let cursor = source
        .get("cursor")
        .and_then(|cursor| serde_json::from_value(cursor.clone()).ok())
        .unwrap_or(Point { x: 0, y: 0 });
    Ok(Observation {
        snapshot_id: snapshot_id.unwrap_or("s0").to_string(),
        at: crate::now_ms(),
        elements,
        screenshot: source
            .get("screenshot")
            .and_then(Value::as_str)
            .map(|text| text.to_string()),
        width: source.get("width").and_then(Value::as_i64).unwrap_or(0) as i32,
        height: source.get("height").and_then(Value::as_i64).unwrap_or(0) as i32,
        cursor,
        stable: source.get("stable").and_then(Value::as_bool).unwrap_or(true),
        elapsed_ms: source.get("elapsedMs").and_then(Value::as_u64).unwrap_or(0),
    })
}

fn truncate_text(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

/// 生产后端：三条链路各自惰性 spawn，互不影响。
pub struct McpBackend {
    context: LazyServer,
    office: LazyServer,
    cu: LazyServer,
}

impl McpBackend {
    pub fn new(timeout: Duration) -> Self {
        Self {
            context: LazyServer::new("context", timeout),
            office: LazyServer::new("office", timeout),
            cu: LazyServer::new("cu", timeout),
        }
    }

    pub fn from_env() -> Self {
        let timeout = std::env::var("RELAY_MCP_TIMEOUT_MS")
            .ok()
            .and_then(|raw| raw.parse::<u64>().ok())
            .map(Duration::from_millis)
            .unwrap_or_else(|| Duration::from_secs(15));
        Self::new(timeout)
    }
}

impl Default for McpBackend {
    fn default() -> Self {
        Self::from_env()
    }
}

impl ApiBackend for McpBackend {
    fn dispatch(&self, action: &Action) -> BackendFuture<'_, Observation> {
        let (tool, args) = action_request(action);
        Box::pin(async move {
            let value = self.cu.call(tool, args)?;
            observation_from_value(&value)
        })
    }

    fn context_status(&self) -> BackendFuture<'_, Value> {
        Box::pin(async move {
            let status = self.context.call("context.status", json!({}))?;
            Ok(json!({
                "ok": true,
                "chain": "context",
                "server": self.context.resolved_server().map(|path| path.display().to_string()),
                "status": status,
            }))
        })
    }

    fn office_files(&self) -> BackendFuture<'_, Value> {
        Box::pin(async move {
            let files = self.office.call("office.list", json!({}))?;
            Ok(json!({
                "ok": true,
                "chain": "office",
                "server": self.office.resolved_server().map(|path| path.display().to_string()),
                "files": files,
            }))
        })
    }

    fn components(&self) -> Vec<ComponentStatus> {
        vec![
            ComponentStatus::probe(self.context.chain()),
            ComponentStatus::probe(self.office.chain()),
            ComponentStatus::probe(self.cu.chain()),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use relay_shared::{MouseButton, Target};

    #[test]
    fn action_mapping_covers_every_variant() {
        let click = action_request(&Action::Click {
            target: Target::element("@s3:1"),
            button: MouseButton::Right,
        });
        assert_eq!(click.0, "cu.click");
        assert_eq!(click.1["refId"], "@s3:1");
        assert_eq!(click.1["button"], "right");

        let point = action_request(&Action::Move {
            target: Target::point(10, 20),
        });
        assert_eq!(point.0, "cu.move");
        assert_eq!(point.1["x"], 10);

        assert_eq!(action_request(&Action::Observe).0, "cu.observe");
        assert_eq!(action_request(&Action::Wait { ms: 5 }).1["ms"], 5);
        assert_eq!(action_request(&Action::Type { text: "hi".into() }).1["text"], "hi");
        assert_eq!(action_request(&Action::Key { keys: "ctrl+c".into() }).1["keys"], "ctrl+c");
    }

    #[test]
    fn observation_accepts_loose_shapes() {
        let full = json!({
            "snapshotId": "s2",
            "at": 1,
            "elements": [],
            "screenshot": null,
            "width": 100,
            "height": 50,
            "cursor": { "x": 0, "y": 0 },
            "stable": true,
            "elapsedMs": 3
        });
        assert_eq!(observation_from_value(&full).unwrap().snapshot_id, "s2");

        let loose = json!({ "observation": { "snapshotId": "s9", "elements": [] } });
        let observation = observation_from_value(&loose).unwrap();
        assert_eq!(observation.snapshot_id, "s9");

        let min = json!({ "screenshot": "iVBORw0KGgo=", "width": 640 });
        let observation = observation_from_value(&min).unwrap();
        assert_eq!(observation.screenshot.as_deref(), Some("iVBORw0KGgo="));
        assert!(observation.elements.is_empty());

        let err = observation_from_value(&json!({ "nope": 1 })).unwrap_err();
        assert_eq!(err.code, ReasonCode::Internal);
    }

    #[test]
    fn not_available_maps_to_503() {
        let err = BackendError::not_available("context", "找不到 exe");
        assert_eq!(err.status_code(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(err.message.contains("RELAY_CONTEXT_SERVER"));
        assert!(err.message.contains("context"));
    }
}
