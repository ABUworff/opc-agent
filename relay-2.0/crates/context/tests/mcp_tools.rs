//! 15 个 context MCP 工具的逐条验证 + context-server 进程冒烟。
//!
//! 全部经 McpServer::handle_line（与真实 stdio 同一份协议处理），
//! 4 个已修 bug 的回归测试也走真实 MCP 工具调用路径。

use relay_context::{hash::estimate_tokens, mcp, Config, Engine};
use relay_mcp::McpServer;
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

fn server() -> McpServer {
    server_with(Config::default())
}

fn server_with(cfg: Config) -> McpServer {
    let engine = Arc::new(Mutex::new(Engine::new(cfg)));
    let mut server = McpServer::new("relay-context", env!("CARGO_PKG_VERSION"));
    mcp::register_tools(&mut server, engine);
    server
}

fn line(s: &McpServer, request: Value) -> Value {
    s.handle_line(&serde_json::to_string(&request).unwrap())
        .expect("请求必须有响应")
}

fn call(s: &McpServer, name: &str, args: Value) -> Value {
    let resp = line(
        s,
        json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": name, "arguments": args }
        }),
    );
    assert_eq!(
        resp["result"]["isError"], false,
        "{name} 应成功，实际：{resp}"
    );
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("{name} 结果缺 text：{resp}"));
    serde_json::from_str(text).unwrap_or_else(|e| panic!("{name} 返回非 JSON：{e} / {text}"))
}

fn call_err(s: &McpServer, name: &str, args: Value) -> String {
    let resp = line(
        s,
        json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": { "name": name, "arguments": args }
        }),
    );
    assert_eq!(resp["result"]["isError"], true, "{name} 应失败：{resp}");
    resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

fn l1_text(compiled: &Value) -> String {
    compiled["messages"][0]["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

// ---------------------------------------------------------------------------
// 协议层：initialize / tools/list / notifications
// ---------------------------------------------------------------------------

#[test]
fn initialize_and_tools_list_expose_15_tools() {
    let s = server();
    let init = line(&s, json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    assert_eq!(init["result"]["serverInfo"]["name"], "relay-context");
    assert_eq!(init["result"]["serverInfo"]["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(init["result"]["protocolVersion"], "2024-11-05");

    let list = line(&s, json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}));
    let mut names: Vec<&str> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    names.sort_unstable();
    let mut expected = vec![
        "context.observe",
        "context.record",
        "context.compile",
        "context.read",
        "context.read_seq",
        "context.status",
        "context.notes.patch",
        "context.add_open",
        "context.add_done",
        "context.resolve_open",
        "context.add_decision",
        "context.set_goal",
        "context.set_status",
        "context.archive",
        "context.ledger",
    ];
    expected.sort_unstable();
    assert_eq!(names, expected);
    assert_eq!(s.tool_count(), 15);
}

#[test]
fn notifications_and_ping_behave() {
    let s = server();
    assert!(s
        .handle_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
        .is_none());
    assert!(s
        .handle_line(r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{}}"#)
        .is_none());
    let pong = line(&s, json!({"jsonrpc":"2.0","id":9,"method":"ping"}));
    assert_eq!(pong["result"], json!({}));
}

// ---------------------------------------------------------------------------
// 15 个工具
// ---------------------------------------------------------------------------

#[test]
fn tool_observe_dedupes_fields_and_bumps_rev() {
    let s = server();
    let first = call(
        &s,
        "context.observe",
        json!({"summary":"页面 A","fields":{"页面":"A"},"cursor":{"x":10,"y":20}}),
    );
    assert_eq!(first["rev"], 1);
    assert_eq!(first["changed_fields"], json!(["页面"]));
    assert_eq!(first["event_seq"], 1);

    let same = call(
        &s,
        "context.observe",
        json!({"summary":"页面 A","fields":{"页面":"A"},"cursor":{"x":10,"y":20}}),
    );
    assert_eq!(same["changed_fields"], json!([]), "字段未变不得重复计入");
    assert_eq!(same["rev"], 1, "内容未变不得升 rev");
    assert_eq!(same["event_seq"], 2, "每轮观测仍占一个稳定 seq");
}

#[test]
fn tool_record_returns_stable_seq() {
    let s = server();
    let a = call(
        &s,
        "context.record",
        json!({"tool":"doc.replaceBlock","ok":true,"outcome":"ok","rationale":"改标题"}),
    );
    assert_eq!(a["seq"], 1);
    let b = call(&s, "context.record", json!({"tool":"doc.save","ok":false,"outcome":"io"}));
    assert_eq!(b["seq"], 2);
    let status = call(&s, "context.status", json!({}));
    assert_eq!(status["event_count"], 2);
}

#[test]
fn tool_compile_emits_system_and_messages() {
    let s = server();
    call(&s, "context.set_goal", json!({"text":"发布 2.0"}));
    let compiled = call(&s, "context.compile", json!({}));
    assert!(compiled["system"].is_string());
    assert_eq!(compiled["messages"][0]["role"], "user");
    assert!(l1_text(&compiled).contains("目标：发布 2.0"));
    assert!(compiled["stats"]["estimated_tokens"].as_u64().unwrap() > 0);
}

#[test]
fn tool_read_returns_archive_text_and_errors_unknown_id() {
    let s = server();
    let archived = call(&s, "context.archive", json!({"text":"归档正文","mime":"text/markdown"}));
    let id = archived["id"].as_str().unwrap();
    let read = call(&s, "context.read", json!({"id": id}));
    assert_eq!(read["text"], "归档正文");
    assert_eq!(read["id"], id);
    let err = call_err(&s, "context.read", json!({"id":"a9999"}));
    assert!(err.contains("未找到"), "{err}");
}

#[test]
fn tool_read_seq_expands_masked_event() {
    let s = server();
    call(&s, "context.record", json!({"tool":"doc.open","ok":true,"outcome":"打开成功"}));
    let expanded = call(&s, "context.read_seq", json!({"seq":1}));
    assert!(expanded["text"].as_str().unwrap().contains("doc.open"));
    assert!(call_err(&s, "context.read_seq", json!({"seq":999})).contains("未找到"));
}

#[test]
fn tool_status_reflects_working_set() {
    let s = server();
    call(&s, "context.set_goal", json!({"text":"接 office"}));
    call(&s, "context.add_open", json!({"text":"待办 1"}));
    call(&s, "context.add_done", json!({"text":"已完成 1"}));
    call(&s, "context.add_decision", json!({"choice":"用 MCP","rationale":"复用协议"}));
    let status = call(&s, "context.status", json!({}));
    assert_eq!(status["goal"], "接 office");
    assert_eq!(status["open_count"], 1);
    assert_eq!(status["done_count"], 1);
    assert_eq!(status["decision_count"], 1);
    assert_eq!(status["status"], "running");
}

#[test]
fn tool_notes_patch_supports_all_ops() {
    let s = server();
    call(&s, "context.notes.patch", json!({"ops":[{"op":"append","text":"第一行"}]}));
    call(&s, "context.notes.patch", json!({"ops":[{"op":"append","text":"第二行"}]}));
    let compiled = call(&s, "context.compile", json!({}));
    assert!(l1_text(&compiled).contains("第一行\n第二行"));
    call(&s, "context.notes.patch", json!({"ops":[{"op":"replace","text":"A\nB"}]}));
    call(&s, "context.notes.patch", json!({"ops":[{"op":"delete_line","line":1}]}));
    let compiled = call(&s, "context.compile", json!({}));
    assert!(l1_text(&compiled).contains("关键笔记"));
    assert!(l1_text(&compiled).contains("B"));
}

#[test]
fn tool_add_open_and_resolve_open() {
    let s = server();
    let added = call(&s, "context.add_open", json!({"text":"修 bug"}));
    let seq = added["seq"].as_u64().unwrap();
    assert_eq!(call(&s, "context.status", json!({}))["open_count"], 1);
    let resolved = call(&s, "context.resolve_open", json!({"seq": seq}));
    assert_eq!(resolved["ok"], true);
    let status = call(&s, "context.status", json!({}));
    assert_eq!(status["open_count"], 0);
    assert_eq!(status["done_count"], 1);
    assert_eq!(call(&s, "context.resolve_open", json!({"seq": 999}))["ok"], false);
}

#[test]
fn tool_add_done_and_add_decision_reach_compile() {
    let s = server();
    call(&s, "context.add_done", json!({"text":"编译清零"}));
    call(&s, "context.add_decision", json!({"choice":"截图超限则丢弃","rationale":"避免爆上下文"}));
    let compiled = call(&s, "context.compile", json!({}));
    let text = l1_text(&compiled);
    assert!(text.contains("编译清零"));
    assert!(text.contains("截图超限则丢弃"));
    assert!(text.contains("避免爆上下文"));
}

#[test]
fn tool_set_goal_and_set_status() {
    let s = server();
    call(&s, "context.set_goal", json!({"text":"目标 X"}));
    call(&s, "context.set_status", json!({"status":"paused"}));
    let status = call(&s, "context.status", json!({}));
    assert_eq!(status["goal"], "目标 X");
    assert_eq!(status["status"], "paused");
    call(&s, "context.set_status", json!({"status":"done"}));
    assert_eq!(call(&s, "context.status", json!({}))["status"], "done");
    let err = call_err(&s, "context.set_status", json!({"status":"nope"}));
    assert!(err.contains("未知状态"), "{err}");
}

#[test]
fn tool_archive_and_ledger_are_linked() {
    let s = server();
    let archived = call(&s, "context.archive", json!({"text":"abcdefg","mime":"text/plain"}));
    let id = archived["id"].as_str().unwrap().to_string();
    assert_eq!(id, "a1");
    let before = call(&s, "context.compile", json!({}));
    assert!(l1_text(&before).contains("id=a1"));
    call(&s, "context.read", json!({"id": id}));
    let after = call(&s, "context.compile", json!({}));
    assert_eq!(after["stats"]["read_hints_skipped"], 1);
    assert!(!l1_text(&after).contains("id=a1"), "已读归档不再提示");

    let ledger = call(&s, "context.ledger", json!({}));
    assert_eq!(ledger["records"].as_array().unwrap().len(), 2);
    assert!(ledger["summary"].as_str().unwrap().contains("round 1"));
    assert!(ledger["summary"].as_str().unwrap().contains("跳过read提示 1"));
}

// ---------------------------------------------------------------------------
// 回归：4 个已修 bug（全部经 MCP 调用路径）
// ---------------------------------------------------------------------------

#[test]
fn regression_rev_updates_on_every_observation_field() {
    let s = server();
    // summary
    let a = call(&s, "context.observe", json!({"summary":"A"}));
    assert_eq!(a["rev"], 1);
    // cursor
    let b = call(&s, "context.observe", json!({"summary":"A","cursor":{"x":1,"y":2}}));
    assert_eq!(b["rev"], 2, "cursor 变化必须升 rev");
    // screenshot
    let c = call(&s, "context.observe", json!({"summary":"A","cursor":{"x":1,"y":2},"screenshot":"QUJD"}));
    assert_eq!(c["rev"], 3, "screenshot 变化必须升 rev");
    // full_text
    let d = call(
        &s,
        "context.observe",
        json!({"summary":"A","cursor":{"x":1,"y":2},"screenshot":"QUJD","full_text":"短文"}),
    );
    assert_eq!(d["rev"], 4, "full_text 变化必须升 rev");
    // 完全不变
    let e = call(
        &s,
        "context.observe",
        json!({"summary":"A","cursor":{"x":1,"y":2},"screenshot":"QUJD","full_text":"短文"}),
    );
    assert_eq!(e["rev"], 4, "内容未变不得升 rev");
}

#[test]
fn regression_short_full_text_is_inlined_not_lost() {
    let s = server();
    let short = "正文第一段\n正文第二段";
    call(&s, "context.observe", json!({"summary":"文档","full_text": short}));
    assert_eq!(call(&s, "context.status", json!({}))["archive_count"], 0, "短文不应归档");
    let compiled = call(&s, "context.compile", json!({}));
    let text = l1_text(&compiled);
    assert!(text.contains("当前观测全文"), "{text}");
    assert!(text.contains(short), "短 full_text 必须完整进 L1");

    // 超阈值才归档，且返回归档 id
    let long = "长".repeat(1300);
    let observed = call(&s, "context.observe", json!({"summary":"长文","full_text": long}));
    let id = observed["archived_id"].as_str().expect("超阈值必须归档");
    assert_eq!(id, "a1");
    let read = call(&s, "context.read", json!({"id": id}));
    assert_eq!(read["text"].as_str().unwrap().chars().count(), 1300);
}

#[test]
fn regression_patch_notes_is_atomic_on_invalid_op() {
    let s = server();
    call(&s, "context.notes.patch", json!({"ops":[{"op":"append","text":"保留我"}]}));
    let err = call_err(
        &s,
        "context.notes.patch",
        json!({"ops":[{"op":"append","text":"不该出现"},{"op":"delete_line","line":99}]}),
    );
    assert!(err.contains("行号"), "{err}");
    let compiled = call(&s, "context.compile", json!({}));
    let text = l1_text(&compiled);
    assert!(text.contains("保留我"));
    assert!(!text.contains("不该出现"), "非法 op 不得留下半截修改");
}

#[test]
fn regression_compile_tokens_are_not_double_counted() {
    let s = server();
    call(&s, "context.add_done", json!({"text":"第一条已完成事项"}));
    call(&s, "context.record", json!({"tool":"doc.open","ok":true,"outcome":"ok"}));
    let compiled = call(&s, "context.compile", json!({}));
    let system = compiled["system"].as_str().unwrap();
    let l1 = l1_text(&compiled);
    let events = compiled["messages"][0]["content"]
        .as_array()
        .unwrap()
        .get(1)
        .and_then(|p| p["text"].as_str())
        .unwrap_or_default()
        .to_string();
    let expected = estimate_tokens(system) + estimate_tokens(&l1) + estimate_tokens(&events);
    assert_eq!(
        compiled["stats"]["estimated_tokens"].as_u64().unwrap() as usize,
        expected,
        "estimated_tokens 只能 = system + L1 + 执行记录，不得重复统计 L1"
    );
}

// ---------------------------------------------------------------------------
// bug #10：screenshot 体积上限
// ---------------------------------------------------------------------------

#[test]
fn regression_oversized_screenshot_is_dropped_and_ledgered() {
    let s = server();
    let limit = Config::default().screenshot_max_bytes;
    assert_eq!(limit, 200_000, "默认上限必须是 200_000 字节");

    // 恰好等于上限：保留
    let exact = "A".repeat(limit);
    call(&s, "context.observe", json!({"summary":"刚好","screenshot": exact}));
    let compiled = call(&s, "context.compile", json!({}));
    let parts = compiled["messages"][0]["content"].as_array().unwrap();
    assert!(
        parts.iter().any(|p| p["type"] == "image"),
        "等于上限的截图必须注入"
    );

    // 超 1 字节：丢弃 + 记账
    let over = "B".repeat(limit + 1);
    let observed = call(&s, "context.observe", json!({"summary":"超大","screenshot": over}));
    assert!(observed["rev"].as_u64().unwrap() > 0);
    let compiled = call(&s, "context.compile", json!({}));
    let parts = compiled["messages"][0]["content"].as_array().unwrap();
    assert!(
        !parts.iter().any(|p| p["type"] == "image"),
        "超限截图不得进入 messages"
    );
    let ledger = call(&s, "context.ledger", json!({}));
    let last = ledger["records"].as_array().unwrap().last().unwrap();
    let dropped = last["actions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["kind"] == "screenshot_dropped")
        .expect("必须写 screenshot_dropped 记账");
    assert_eq!(dropped["bytes"].as_u64().unwrap(), (limit + 1) as u64);
    assert_eq!(dropped["limit"].as_u64().unwrap(), limit as u64);
    assert!(ledger["summary"].as_str().unwrap().contains("截图丢弃 1"));
}

// ---------------------------------------------------------------------------
// context-server 二进制：真实进程冒烟
// ---------------------------------------------------------------------------

fn run_server(lines: &[Value], state: Option<&std::path::Path>) -> (Vec<Value>, String) {
    let bin = env!("CARGO_BIN_EXE_context-server");
    let mut cmd = Command::new(bin);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(path) = state {
        cmd.env("RELAY_CONTEXT_STATE", path);
    }
    let mut child = cmd.spawn().expect("启动 context-server 失败");
    {
        let mut stdin = child.stdin.take().unwrap();
        for l in lines {
            writeln!(stdin, "{l}").unwrap();
        }
    }
    let out = child.wait_with_output().expect("等待 context-server 失败");
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let responses = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap_or_else(|e| panic!("stdout 非 JSON[{l}]: {e}")))
        .collect();
    (responses, stderr)
}

fn rpc(id: i64, method: &str, params: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
}

#[test]
fn context_server_process_speaks_mcp_and_stays_silent_on_notifications() {
    let (responses, stderr) = run_server(
        &[
            rpc(1, "initialize", json!({})),
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            rpc(2, "tools/list", json!({})),
            json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{}}),
        ],
        None,
    );
    assert_eq!(responses.len(), 2, "通知不得回包，实际：{responses:?} / stderr={stderr}");
    assert_eq!(responses[0]["id"], 1);
    assert_eq!(responses[0]["result"]["serverInfo"]["name"], "relay-context");
    assert_eq!(responses[0]["result"]["protocolVersion"], "2024-11-05");
    let tools = responses[1]["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 15);
    assert!(tools.iter().any(|t| t["name"] == "context.observe"));
}

#[test]
fn context_server_persists_state_through_relay_context_state() {
    let dir = tempfile::tempdir().unwrap();
    let state = dir.path().join("state.json");
    let (first, stderr) = run_server(
        &[
            rpc(1, "initialize", json!({})),
            rpc(
                2,
                "tools/call",
                json!({"name":"context.set_goal","arguments":{"text":"跨进程保存"}}),
            ),
        ],
        Some(&state),
    );
    assert_eq!(first.len(), 2, "{stderr}");
    assert!(state.exists(), "退出时必须保存状态文件");

    let (second, _) = run_server(
        &[
            rpc(1, "initialize", json!({})),
            rpc(2, "tools/call", json!({"name":"context.status","arguments":{}})),
        ],
        Some(&state),
    );
    let status_text = second[1]["result"]["content"][0]["text"].as_str().unwrap();
    let status: Value = serde_json::from_str(status_text).unwrap();
    assert_eq!(status["goal"], "跨进程保存");
}
