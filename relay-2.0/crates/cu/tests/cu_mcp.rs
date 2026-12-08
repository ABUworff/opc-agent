//! CU MCP 层测试：9 个工具全部通过 McpServer::handle_line 真实调用，
//! 覆盖 observe→click→快照变化→旧 ref StaleRef、截图 base64 PNG、wait 超时与上限。

use relay_cu::mcp::{build_server, MAX_SCREENSHOT_BASE64, MAX_WAIT_MS};
use relay_cu::{MemoryBackend, Session};
use relay_mcp::McpServer;
use serde_json::{json, Value};

fn fast_session() -> Session {
    Session::new(Box::new(MemoryBackend::new().with_screenshot())).with_timing(800, 5)
}

fn server() -> McpServer {
    build_server(fast_session())
}

/// 调一次 tools/call，返回 (isError, 文本结果)。
fn call_raw(server: &McpServer, tool: &str, args: Value) -> (bool, String) {
    let line = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": tool, "arguments": args }
    })
    .to_string();
    let response = server.handle_line(&line).expect("tools/call 必须有响应");
    let result = &response["result"];
    let is_error = result["isError"].as_bool().expect("result.isError");
    let text = result["content"][0]["text"]
        .as_str()
        .expect("result.content[0].text")
        .to_string();
    (is_error, text)
}

fn call_ok(server: &McpServer, tool: &str, args: Value) -> Value {
    let (is_error, text) = call_raw(server, tool, args);
    assert!(!is_error, "{tool} 失败：{text}");
    serde_json::from_str(&text).unwrap_or_else(|err| panic!("{tool} 结果不是 JSON：{err}\n{text}"))
}

fn decode_png(base64_text: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(base64_text)
        .expect("截图必须是合法 base64")
}

#[test]
fn tools_list_has_nine_cu_tools_with_ref_rules() {
    let server = server();
    let response = server
        .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
        .unwrap();
    let tools = response["result"]["tools"].as_array().unwrap();
    let mut names: Vec<&str> = tools
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    names.sort_unstable();
    assert_eq!(
        names,
        vec![
            "cu.click",
            "cu.drag",
            "cu.key",
            "cu.move",
            "cu.observe",
            "cu.screenshot",
            "cu.scroll",
            "cu.type",
            "cu.wait",
        ]
    );
    for tool in tools {
        let name = tool["name"].as_str().unwrap();
        let description = tool["description"].as_str().unwrap();
        assert!(
            description.contains("@s{n}:{index}"),
            "{name} 描述缺少元素 ref 规则：{description}"
        );
        assert!(
            description.contains("StaleRef"),
            "{name} 描述缺少旧 ref 失效说明：{description}"
        );
        assert!(
            tool["inputSchema"].is_object(),
            "{name} 缺少 inputSchema"
        );
    }
}

#[test]
fn observe_returns_snapshot_elements_and_png() {
    let server = server();
    let obs = call_ok(&server, "cu.observe", json!({}));
    assert_eq!(obs["snapshotId"], "s0");
    assert_eq!(obs["width"], 1280);
    assert_eq!(obs["height"], 800);
    assert_eq!(obs["stable"], true);
    assert_eq!(obs["elements"].as_array().unwrap().len(), 5);
    let button = &obs["elements"][1];
    assert_eq!(button["id"], "@s0:1");
    assert_eq!(button["role"], "button");
    assert_eq!(button["name"], "确定");
    assert_eq!(button["x"], 100);
    assert_eq!(button["y"], 120);
    let shot = obs["screenshot"].as_str().expect("observe 必须带截图");
    assert!(decode_png(shot).starts_with(b"\x89PNG"), "截图应是 PNG");
}

#[test]
fn click_by_ref_produces_new_snapshot_then_old_ref_is_stale() {
    let server = server();
    let first = call_ok(&server, "cu.observe", json!({}));
    let button_ref = first["elements"][1]["id"].as_str().unwrap().to_string();
    assert_eq!(button_ref, "@s0:1");

    let second = call_ok(
        &server,
        "cu.click",
        json!({ "target": { "ref": button_ref.clone() }, "button": "left" }),
    );
    assert_eq!(second["snapshotId"], "s1", "点击后必须产生新快照");
    let focused = second["elements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|element| element["focused"] == true)
        .expect("点击后应有焦点元素");
    assert_eq!(focused["name"], "确定");
    // id 前缀随快照走：@s1:1
    assert_eq!(focused["id"], "@s1:1");

    // 旧 ref 指向 s0，已失效 → StaleRef。
    let (is_error, text) = call_raw(
        &server,
        "cu.click",
        json!({ "target": { "ref": "@s0:1" }, "button": "left" }),
    );
    assert!(is_error, "旧 ref 必须报错，实际：{text}");
    assert!(
        text.contains("STALE_REF") && text.contains("@s0:1") && text.contains("s1"),
        "错误应说明旧快照与当前快照：{text}"
    );
}

#[test]
fn click_then_type_lands_in_focused_field() {
    let server = server();
    let first = call_ok(&server, "cu.observe", json!({}));
    let field_index = first["elements"]
        .as_array()
        .unwrap()
        .iter()
        .position(|element| element["role"] == "text field")
        .expect("应有输入框");
    let field_id = first["elements"][field_index]["id"]
        .as_str()
        .unwrap()
        .to_string();

    call_ok(
        &server,
        "cu.click",
        json!({ "target": { "ref": field_id } }),
    );
    let typed = call_ok(&server, "cu.type", json!({ "text": "周报草稿" }));
    let field = typed["elements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|element| element["role"] == "text field")
        .unwrap();
    assert_eq!(field["value"], "周报草稿");
    assert_eq!(field["focused"], true);
    assert_eq!(typed["snapshotId"], "s2");
}

#[test]
fn key_scroll_drag_move_each_return_new_snapshot() {
    let server = server();
    call_ok(&server, "cu.observe", json!({}));

    let keyed = call_ok(&server, "cu.key", json!({ "keys": "Ctrl+A" }));
    assert_eq!(keyed["snapshotId"], "s1");

    let scrolled = call_ok(&server, "cu.scroll", json!({ "dx": 0, "dy": 120 }));
    assert_eq!(scrolled["snapshotId"], "s2");
    assert_eq!(scrolled["cursor"]["x"], 0);

    let dragged = call_ok(
        &server,
        "cu.drag",
        json!({
            "from": { "ref": "@s2:1" },
            "to": { "x": 600, "y": 400 }
        }),
    );
    assert_eq!(dragged["snapshotId"], "s3");
    assert_eq!(dragged["cursor"]["x"], 600);
    assert_eq!(dragged["cursor"]["y"], 400);

    let moved = call_ok(
        &server,
        "cu.move",
        json!({ "target": { "ref": "@s3:2" } }),
    );
    assert_eq!(moved["snapshotId"], "s4");
    // 「取消」按钮中心 = (240+60, 120+20)
    assert_eq!(moved["cursor"]["x"], 300);
    assert_eq!(moved["cursor"]["y"], 140);
}

#[test]
fn screenshot_tool_returns_base64_png_with_size() {
    let server = server();
    let obs = call_ok(&server, "cu.screenshot", json!({}));
    assert_eq!(obs["snapshotId"], "s0");
    assert_eq!(obs["width"], 1280);
    assert_eq!(obs["height"], 800);
    let shot = obs["screenshot"].as_str().expect("screenshot 必须返回像素");
    let bytes = decode_png(shot);
    assert!(bytes.starts_with(b"\x89PNG"));
    assert_eq!(obs["screenshotOmitted"], Value::Null);
}

#[test]
fn wait_tool_reports_ms_and_clamps_upper_bound() {
    let server = server();
    let short = call_ok(&server, "cu.wait", json!({ "ms": 25 }));
    assert_eq!(short["waitMs"], 25);
    assert_eq!(short["waitClamped"], false);
    assert_eq!(short["snapshotId"], "s0");

    let started = std::time::Instant::now();
    let long = call_ok(&server, "cu.wait", json!({ "ms": 999_999 }));
    assert_eq!(long["waitMs"], MAX_WAIT_MS);
    assert_eq!(long["waitClamped"], true);
    assert_eq!(long["snapshotId"], "s1");
    // 真的睡了上限，而不是 999_999ms。
    assert!(
        started.elapsed() >= std::time::Duration::from_millis(MAX_WAIT_MS),
        "wait 未按上限真实等待"
    );
}

#[test]
fn wait_times_out_when_screen_never_stabilizes() {
    // 每帧都在变：waitStable 到 120ms 上限后必须如实返回 stable=false。
    let session = Session::new(Box::new(MemoryBackend::new().jittery(10_000)))
        .with_timing(120, 5);
    let server = build_server(session);
    let started = std::time::Instant::now();
    let obs = call_ok(&server, "cu.observe", json!({}));
    let elapsed = started.elapsed();
    assert_eq!(obs["stable"], false, "持续抖动时不能谎报稳定");
    assert!(
        elapsed >= std::time::Duration::from_millis(100),
        "应至少等满配置窗口，实际 {elapsed:?}"
    );
    assert!(
        elapsed < std::time::Duration::from_secs(2),
        "应在窗口后及时返回，实际 {elapsed:?}"
    );
}

#[test]
fn oversized_screenshot_is_dropped_and_labeled() {
    let mut backend = MemoryBackend::new();
    backend.screenshot = Some(vec![0u8; MAX_SCREENSHOT_BASE64]);
    let server = build_server(Session::new(Box::new(backend)).with_timing(800, 5));
    let obs = call_ok(&server, "cu.observe", json!({}));
    assert!(obs["screenshot"].is_null(), "超限截图必须丢弃");
    let omitted = &obs["screenshotOmitted"];
    assert_eq!(omitted["limit"], MAX_SCREENSHOT_BASE64);
    assert!(omitted["bytes"].as_u64().unwrap() > MAX_SCREENSHOT_BASE64 as u64);
    assert!(omitted["reason"].as_str().unwrap().contains("超过上限"));
}

#[test]
fn invalid_arguments_are_rejected_with_actionable_errors() {
    let server = server();
    let (is_error, text) = call_raw(&server, "cu.click", json!({}));
    assert!(is_error);
    assert!(text.contains("target"), "缺少 target 的提示：{text}");

    let (is_error, text) = call_raw(&server, "cu.click", json!({ "target": { "ref": "" } }));
    assert!(is_error);
    assert!(text.contains("target.ref"));

    let (is_error, text) = call_raw(&server, "cu.type", json!({}));
    assert!(is_error);
    assert!(text.contains("text"));

    let (is_error, text) = call_raw(&server, "cu.key", json!({ "keys": "   " }));
    assert!(is_error);
    assert!(text.contains("keys"));

    let (is_error, text) = call_raw(
        &server,
        "cu.click",
        json!({ "target": { "ref": "@s0:999" } }),
    );
    assert!(is_error);
    assert!(
        text.contains("REF_NOT_FOUND"),
        "未 observe 时应提示先 observe：{text}"
    );
}

#[tokio::test]
async fn tools_work_when_embedded_in_an_existing_runtime() {
    // relay-agent 会在自己的 tokio 运行时里注册 CU 工具：
    // 这条路径走「独立线程 block_on」，不能嵌套 block_on panic。
    let server = build_server(fast_session());
    let obs = call_ok(&server, "cu.observe", json!({}));
    assert_eq!(obs["snapshotId"], "s0");
    assert_eq!(obs["elements"].as_array().unwrap().len(), 5);
    let clicked = call_ok(&server, "cu.click", json!({ "target": { "ref": "@s0:1" } }));
    assert_eq!(clicked["snapshotId"], "s1");
}

#[test]
fn cu_server_binary_speaks_stdio_mcp() {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut child = Command::new(env!("CARGO_BIN_EXE_cu-server"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("cu-server 应能启动");
    {
        let stdin = child.stdin.as_mut().expect("stdin");
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":1,"method":"initialize"}}"#).unwrap();
        writeln!(stdin, r#"{{"jsonrpc":"2.0","method":"notifications/initialized"}}"#).unwrap();
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":2,"method":"tools/list"}}"#).unwrap();
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{{"name":"cu.observe","arguments":{{}}}}}}"#).unwrap();
    }
    drop(child.stdin.take());
    let output = child.wait_with_output().expect("cu-server 应正常退出");
    assert!(output.status.success(), "退出码：{:?}", output.status);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = stdout.lines().filter(|line| !line.trim().is_empty()).collect();
    assert_eq!(lines.len(), 3, "通知不应回包，实际输出：{stdout}");
    let init: Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(init["result"]["serverInfo"]["name"], "relay-cu");
    let list: Value = serde_json::from_str(lines[1]).unwrap();
    assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 9);
    let call: Value = serde_json::from_str(lines[2]).unwrap();
    assert_eq!(call["result"]["isError"], false);
    let text = call["result"]["content"][0]["text"].as_str().unwrap();
    let obs: Value = serde_json::from_str(text).unwrap();
    assert_eq!(obs["snapshotId"], "s0");
    assert!(obs["screenshot"].as_str().unwrap().starts_with("iVBOR"));
}
