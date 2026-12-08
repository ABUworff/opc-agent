//! 测试夹具：一个最小的 MCP stdio 服务端（复用 relay-mcp 的正式协议层）。
//!
//! 由 `tests/mcp_client.rs` 通过 `CARGO_BIN_EXE_relay-agent-mcp-echo` spawn，
//! 用来验证 McpClient 的 spawn / initialize / tools/list / tools/call 真实链路。

use relay_mcp::{McpServer, Tool};
use serde_json::{json, Value};

fn main() {
    let mut server = McpServer::new("relay-agent-mcp-echo", env!("CARGO_PKG_VERSION"));
    server.register(Tool::new(
        "echo",
        "回显 text",
        json!({
            "type": "object",
            "properties": { "text": { "type": "string" } },
            "required": ["text"]
        }),
        |args| Ok(json!({ "echo": args.get("text").cloned().unwrap_or(Value::Null) })),
    ));
    server.register(Tool::new(
        "add",
        "整数相加",
        json!({
            "type": "object",
            "properties": { "a": { "type": "integer" }, "b": { "type": "integer" } },
            "required": ["a", "b"]
        }),
        |args| {
            let a = args.get("a").and_then(Value::as_i64).unwrap_or(0);
            let b = args.get("b").and_then(Value::as_i64).unwrap_or(0);
            Ok(json!({ "sum": a + b }))
        },
    ));
    server.register(Tool::new(
        "structured",
        "返回一个结构化对象（验证文本 JSON 会被解析）",
        json!({ "type": "object" }),
        |_| Ok(json!({ "ok": true, "files": ["a.docx", "b.xlsx"] })),
    ));
    server.register(Tool::new("boom", "总是失败", json!({}), |_| {
        Err("boom 是有意失败".to_string())
    }));
    server.register(Tool::new(
        "slow",
        "延迟返回，验证超时",
        json!({ "type": "object", "properties": { "ms": { "type": "integer" } } }),
        |args| {
            let ms = args.get("ms").and_then(Value::as_u64).unwrap_or(100);
            std::thread::sleep(std::time::Duration::from_millis(ms));
            Ok(json!({ "slept_ms": ms }))
        },
    ));

    if let Err(err) = server.serve_stdio() {
        eprintln!("[mcp-echo] stdio 错误：{err}");
    }
}
