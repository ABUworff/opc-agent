//! 把常驻 CU 会话注册成 9 个 MCP 工具，全部走 `Session::step(&mut self, Action)`。
//!
//! 快照与引用约定（会原样进工具描述，模型必须看到）：
//! - 每次动作都产生的新快照 id 为 `s{n}`，n 从 0 起单调递增；
//! - 元素引用是 `@s{n}:{index}`，index 取自同一快照 `elements[].index`；
//! - 任何动作之后旧快照的 ref 立即失效，再用会得到 `StaleRef`（错误文本以 STALE_REF 开头）。

use crate::session::Session;
use relay_mcp::{get_bool, get_i64, get_str, McpServer, Tool};
use relay_shared::{Action, MouseButton, Observation, Target};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// 单次返回的截图 base64 上限（约 1.5MB PNG）；超过则丢弃并明确标注，避免把上下文打爆。
pub const MAX_SCREENSHOT_BASE64: usize = 2_000_000;

/// `cu.wait` 单次上限（毫秒），防止模型把会话挂死。
pub const MAX_WAIT_MS: u64 = 5_000;

/// 快照 / ref 规则的统一措辞，拼进每个工具描述。
const REF_RULE: &str = "快照 id 规则：每次动作返回新快照 s{n}（n 从 0 单调递增）。元素 ref 形如 @s{n}:{index}，index 来自同一快照的 elements[].index。任何动作之后旧快照的 ref 立即失效，再用会返回 StaleRef。";

struct CuMcp {
    session: Mutex<Session>,
}

impl CuMcp {
    fn new(session: Session) -> Self {
        Self {
            session: Mutex::new(session),
        }
    }

    /// 唯一执行入口：`Session::step`。
    ///
    /// 每个动作都在**独立线程**上新建一个 current_thread runtime 来跑：
    /// - stdio 服务端主线程没有 runtime，同样可用；
    /// - relay-agent 等调用方已经处在 tokio runtime 里时，既避免嵌套 block_on，
    ///   也避免在异步上下文里 drop runtime（tokio 会 panic）。
    fn step(&self, action: Action) -> Result<Observation, String> {
        let mut session = self
            .session
            .lock()
            .map_err(|_| "CU 会话锁中毒".to_string())?;
        let future = session.step(action);
        let joined = std::thread::scope(|scope| {
            scope
                .spawn(|| -> Result<Observation, String> {
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .map_err(|err| format!("创建 CU 运行时失败：{err}"))?;
                    runtime.block_on(future).map_err(|err| err.to_string())
                })
                .join()
        });
        match joined {
            Ok(result) => result,
            Err(_) => Err("CU 执行线程 panic".to_string()),
        }
    }
}

/// 把 CU 的 9 个工具注册进任意 McpServer（stdio 服务端与 relay-agent 共用）。
pub fn register_tools(server: &mut McpServer, session: Session) {
    let cu = Arc::new(CuMcp::new(session));

    // 1. cu.observe --------------------------------------------------------
    {
        let cu = Arc::clone(&cu);
        server.register(Tool::new(
            "cu.observe",
            format!(
                "抓取当前桌面：返回元素树 + 截图(base64 PNG) + 屏幕尺寸 + 光标。{REF_RULE} 元素带 id/role/name/value/坐标/是否可用/是否焦点。截图 base64 超过 {MAX_SCREENSHOT_BASE64} 字节会被丢弃并在 screenshotOmitted 说明。"
            ),
            json!({ "type": "object", "properties": {} }),
            move |_args| {
                let obs = cu.step(Action::Observe)?;
                Ok(result_json(&obs))
            },
        ));
    }

    // 2. cu.screenshot -----------------------------------------------------
    {
        let cu = Arc::clone(&cu);
        server.register(Tool::new(
            "cu.screenshot",
            format!(
                "只取一帧截图：返回 screenshot(base64 PNG)、width、height 与新快照 id。{REF_RULE} 截图 base64 超过 {MAX_SCREENSHOT_BASE64} 字节会被丢弃并在 screenshotOmitted 说明。"
            ),
            json!({ "type": "object", "properties": {} }),
            move |_args| {
                let obs = cu.step(Action::Screenshot)?;
                Ok(result_json(&obs))
            },
        ));
    }

    // 3. cu.click ----------------------------------------------------------
    {
        let cu = Arc::clone(&cu);
        server.register(Tool::new(
            "cu.click",
            format!(
                "单击（double=true 为双击）一个元素或坐标。target 二选一：{{\"ref\":\"@s0:1\"}} 或 {{\"x\":160,\"y\":140}}；button=left/right/middle，默认 left。返回点击后的新快照与新 ref。{REF_RULE} 点击旧 ref 会得到 StaleRef。"
            ),
            json!({
                "type": "object",
                "properties": {
                    "target": {
                        "type": "object",
                        "properties": {
                            "ref": { "type": "string", "description": "元素引用 @s{n}:{index}" },
                            "x": { "type": "integer" }, "y": { "type": "integer" }
                        }
                    },
                    "button": { "type": "string", "enum": ["left", "right", "middle"] },
                    "double": { "type": "boolean", "description": "true 时发双击" }
                },
                "required": ["target"]
            }),
            move |args| {
                let target = parse_target("cu.click", args.get("target"))?;
                let button = parse_button(args.get("button"))?;
                let action = if get_bool(args, "double", false) {
                    Action::DoubleClick { target }
                } else {
                    Action::Click { target, button }
                };
                Ok(result_json(&cu.step(action)?))
            },
        ));
    }

    // 4. cu.type -----------------------------------------------------------
    {
        let cu = Arc::clone(&cu);
        server.register(Tool::new(
            "cu.type",
            format!(
                "向当前焦点控件输入文本（先 cu.click 聚焦目标输入框）。text 原样输入，不做转义。返回输入后的新快照。{REF_RULE}"
            ),
            json!({
                "type": "object",
                "properties": { "text": { "type": "string" } },
                "required": ["text"]
            }),
            move |args| {
                let text = get_str(args, "text", "");
                if !args.get("text").map(Value::is_string).unwrap_or(false) {
                    return Err("cu.type 需要字符串字段 text".to_string());
                }
                Ok(result_json(&cu.step(Action::Type { text: text.into() })?))
            },
        ));
    }

    // 5. cu.key ------------------------------------------------------------
    {
        let cu = Arc::clone(&cu);
        server.register(Tool::new(
            "cu.key",
            format!(
                "按键或组合键，如 \"Return\"、\"Escape\"、\"Ctrl+A\"、\"Alt+F4\"。返回按键后的新快照。{REF_RULE}"
            ),
            json!({
                "type": "object",
                "properties": { "keys": { "type": "string" } },
                "required": ["keys"]
            }),
            move |args| {
                let keys = get_str(args, "keys", "");
                if keys.trim().is_empty() {
                    return Err("cu.key 需要非空的 keys，例如 \"Return\" 或 \"Ctrl+A\"".to_string());
                }
                Ok(result_json(&cu.step(Action::Key { keys: keys.into() })?))
            },
        ));
    }

    // 6. cu.scroll ---------------------------------------------------------
    {
        let cu = Arc::clone(&cu);
        server.register(Tool::new(
            "cu.scroll",
            format!(
                "在目标元素（或当前光标处）滚动：dx 正数向右、dy 正数向下。target 可省略，省略时用当前光标位置。返回滚动后的新快照。{REF_RULE}"
            ),
            json!({
                "type": "object",
                "properties": {
                    "target": {
                        "type": "object",
                        "properties": {
                            "ref": { "type": "string" }, "x": { "type": "integer" }, "y": { "type": "integer" }
                        }
                    },
                    "dx": { "type": "integer" },
                    "dy": { "type": "integer" }
                },
                "required": ["dx", "dy"]
            }),
            move |args| {
                let target = match args.get("target") {
                    Some(Value::Null) | None => None,
                    Some(value) => Some(parse_target("cu.scroll", Some(value))?),
                };
                let dx = get_i64(args, "dx", 0) as i32;
                let dy = get_i64(args, "dy", 0) as i32;
                Ok(result_json(&cu.step(Action::Scroll { target, dx, dy })?))
            },
        ));
    }

    // 7. cu.drag -----------------------------------------------------------
    {
        let cu = Arc::clone(&cu);
        server.register(Tool::new(
            "cu.drag",
            format!(
                "从 from 拖到 to（元素 ref 或坐标），用于拖拽列表项/滑块/选中文本。返回拖拽后的新快照。{REF_RULE} 与其它工具一样只发一次按下-移动-抬起，不做连续拖拽。"
            ),
            json!({
                "type": "object",
                "properties": {
                    "from": {
                        "type": "object",
                        "properties": {
                            "ref": { "type": "string" }, "x": { "type": "integer" }, "y": { "type": "integer" }
                        }
                    },
                    "to": {
                        "type": "object",
                        "properties": {
                            "ref": { "type": "string" }, "x": { "type": "integer" }, "y": { "type": "integer" }
                        }
                    }
                },
                "required": ["from", "to"]
            }),
            move |args| {
                let from = parse_target("cu.drag.from", args.get("from"))?;
                let to = parse_target("cu.drag.to", args.get("to"))?;
                Ok(result_json(&cu.step(Action::Drag { from, to })?))
            },
        ));
    }

    // 8. cu.move -----------------------------------------------------------
    {
        let cu = Arc::clone(&cu);
        server.register(Tool::new(
            "cu.move",
            format!(
                "把鼠标移动到元素中心或坐标（只移动，不点击）。返回移动后的新快照与 cursor。{REF_RULE}"
            ),
            json!({
                "type": "object",
                "properties": {
                    "target": {
                        "type": "object",
                        "properties": {
                            "ref": { "type": "string" }, "x": { "type": "integer" }, "y": { "type": "integer" }
                        }
                    }
                },
                "required": ["target"]
            }),
            move |args| {
                let target = parse_target("cu.move", args.get("target"))?;
                Ok(result_json(&cu.step(Action::Move { target })?))
            },
        ));
    }

    // 9. cu.wait -----------------------------------------------------------
    {
        let cu = Arc::clone(&cu);
        server.register(Tool::new(
            "cu.wait",
            format!(
                "等待固定毫秒数（上限 {MAX_WAIT_MS}ms，超过按上限执行并标记 waitClamped）后再抓快照，用于等动画/弹窗。返回等待后的新快照。{REF_RULE}"
            ),
            json!({
                "type": "object",
                "properties": { "ms": { "type": "integer" } },
                "required": ["ms"]
            }),
            move |args| {
                let requested = get_i64(args, "ms", 0).max(0) as u64;
                let actual = requested.min(MAX_WAIT_MS);
                let obs = cu.step(Action::Wait { ms: actual })?;
                let mut value = result_json(&obs);
                value["waitMs"] = json!(actual);
                value["waitClamped"] = json!(requested > MAX_WAIT_MS);
                Ok(value)
            },
        ));
    }
}

/// 便捷构造：stdio 服务端与测试共用同一份 9 工具定义。
pub fn build_server(session: Session) -> McpServer {
    let mut server = McpServer::new("relay-cu", env!("CARGO_PKG_VERSION"));
    register_tools(&mut server, session);
    server
}

/// 观测转 JSON，并对过大的截图做「丢弃 + 明示」处理。
fn result_json(obs: &Observation) -> Value {
    let mut value = serde_json::to_value(obs).unwrap_or(Value::Null);
    if let Some(shot) = value.get("screenshot").and_then(Value::as_str) {
        if shot.len() > MAX_SCREENSHOT_BASE64 {
            let bytes = shot.len();
            value["screenshot"] = Value::Null;
            value["screenshotOmitted"] = json!({
                "reason": format!("截图 base64 {bytes} 字节超过上限 {MAX_SCREENSHOT_BASE64}，已丢弃"),
                "bytes": bytes,
                "limit": MAX_SCREENSHOT_BASE64,
            });
        }
    }
    value
}

fn parse_target(tool: &str, value: Option<&Value>) -> Result<Target, String> {
    let Some(value) = value else {
        return Err(format!(
            "{tool} 缺少 target：需要 {{\"ref\":\"@s0:1\"}} 或 {{\"x\":120,\"y\":240}}"
        ));
    };
    if let Some(ref_id) = value.get("ref").and_then(Value::as_str) {
        if ref_id.trim().is_empty() {
            return Err(format!("{tool} 的 target.ref 不能为空"));
        }
        return Ok(Target::element(ref_id));
    }
    let x = value.get("x").and_then(Value::as_i64);
    let y = value.get("y").and_then(Value::as_i64);
    if let (Some(x), Some(y)) = (x, y) {
        return Ok(Target::point(x as i32, y as i32));
    }
    Err(format!(
        "{tool} 的 target 需要 {{\"ref\":\"@s{{n}}:{{index}}\"}}，或同时给 x 与 y"
    ))
}

fn parse_button(value: Option<&Value>) -> Result<MouseButton, String> {
    match value.and_then(Value::as_str).unwrap_or("left") {
        "" | "left" => Ok(MouseButton::Left),
        "right" => Ok(MouseButton::Right),
        "middle" => Ok(MouseButton::Middle),
        other => Err(format!("button 只支持 left/right/middle，收到 {other}")),
    }
}
