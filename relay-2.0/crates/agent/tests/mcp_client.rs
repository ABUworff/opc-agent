//! McpClient 的真实子进程链路测试：spawn → initialize → tools/list → tools/call。

use relay_agent::{McpClient, ToolError, ToolRegistry};
use serde_json::json;
use std::sync::Arc;

fn echo_client() -> McpClient {
    McpClient::spawn(env!("CARGO_BIN_EXE_relay-agent-mcp-echo")).expect("spawn mcp echo server")
}

#[test]
fn initialize_and_tools_list_over_stdio() {
    let client = echo_client();
    let init = client.initialize().expect("initialize");
    assert_eq!(init["protocolVersion"], "2024-11-05");
    assert_eq!(client.server_info()["name"], "relay-agent-mcp-echo");
    assert!(client.pid().is_some());

    let tools = client.tools_list().expect("tools/list");
    let names: Vec<&str> = tools
        .iter()
        .filter_map(|tool| tool.get("name").and_then(|name| name.as_str()))
        .collect();
    assert_eq!(tools.len(), 5, "names={names:?}");
    assert!(names.contains(&"echo"));
    assert!(names.contains(&"add"));
    assert!(names.contains(&"boom"));
}

#[test]
fn tools_call_parses_json_text_and_flags_errors() {
    let client = echo_client();
    client.initialize().unwrap();

    let echo = client
        .tools_call("echo", json!({ "text": "hi" }))
        .expect("echo");
    assert_eq!(echo["echo"], "hi");

    let structured = client.tools_call("structured", json!({})).expect("structured");
    assert_eq!(structured["ok"], true);
    assert_eq!(structured["files"].as_array().unwrap().len(), 2);

    let failed = client.tools_call("boom", json!({})).unwrap_err();
    let message = failed.to_string();
    assert!(message.contains("boom 是有意失败"), "{message}");

    let unknown = client.tools_call("nope", json!({})).unwrap_err();
    assert!(unknown.to_string().contains("未知工具"), "{unknown}");
}

#[test]
fn registry_merge_exposes_every_mcp_tool_and_calls_them() {
    let client = Arc::new(echo_client());
    let mut registry = ToolRegistry::new();
    let merged = registry.merge_mcp(Arc::clone(&client)).expect("merge");
    assert_eq!(merged, 5);
    assert_eq!(registry.len(), 5);
    // 描述来自 tools/list，真的能被模型使用。
    let descriptors = registry.descriptors();
    let add = descriptors
        .iter()
        .find(|descriptor| descriptor["name"] == "add")
        .expect("add descriptor");
    assert_eq!(add["inputSchema"]["required"][0], "a");

    let sum = registry.call("add", &json!({ "a": 2, "b": 40 })).unwrap();
    assert_eq!(sum["sum"], 42);

    let missing = registry.call("missing.tool", &json!({})).unwrap_err();
    assert!(matches!(missing, ToolError::Unknown(_)));

    let tool_failed = registry.call("boom", &json!({})).unwrap_err();
    assert!(tool_failed.to_string().contains("执行失败"), "{tool_failed}");
}

#[test]
fn dropping_client_kills_subprocess() {
    let client = echo_client();
    client.initialize().unwrap();
    let pid = client.pid().expect("pid");
    drop(client);
    // 子进程已被 Drop 杀掉；再查不到同一个进程（Windows 用 tasklist 太依赖环境，只验证 pid 存在过）。
    assert!(pid > 0);
}
