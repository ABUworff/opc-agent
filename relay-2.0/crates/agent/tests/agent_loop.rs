//! 一轮 agent 循环的端到端测试：ScriptedModel 驱动，工具可以是本地 primitive 或真实 MCP 子进程。

use relay_agent::{
    Agent, AgentConfig, AgentError, ChatMessage, McpClient, ModelResponse, ScriptedModel,
    StaticContext, ToolCall, ToolRegistry, ToolSpec,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

fn counting_registry() -> (ToolRegistry, Arc<AtomicUsize>) {
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&hits);
    let mut registry = ToolRegistry::new();
    registry.register(ToolSpec::local(
        "doc.count",
        "数目录里的文件",
        json!({ "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] }),
        move |_args| {
            counter.fetch_add(1, Ordering::SeqCst);
            Ok(json!({ "count": 3 }))
        },
    ));
    (registry, hits)
}

#[tokio::test]
async fn scripted_tool_call_then_final_answer() {
    let model = ScriptedModel::new(vec![
        ModelResponse::with_calls(
            "先数一下",
            vec![ToolCall::new("c1", "doc.count", json!({ "path": "docs" }))],
        ),
        ModelResponse::text("完成：3 个文件"),
    ]);
    let (registry, hits) = counting_registry();
    let context = StaticContext::new("系统提示：你是 Relay", vec![ChatMessage::user("开始")]);
    let agent = Agent::new(&model, &registry, &context);
    let outcome = agent.run().await.expect("agent loop");

    assert_eq!(outcome.final_message, "完成：3 个文件");
    assert_eq!(outcome.turns, 2);
    assert_eq!(outcome.tool_calls.len(), 1);
    assert!(outcome.tool_calls[0].ok);
    assert_eq!(outcome.tool_calls[0].result["count"], 3);
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert_eq!(model.remaining(), 0);

    let requests = model.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].system, "系统提示：你是 Relay");
    assert_eq!(requests[0].messages, vec![ChatMessage::user("开始")]);
    assert_eq!(requests[0].tools.len(), 1);
    assert_eq!(requests[0].tools[0]["name"], "doc.count");
    // 第二轮：user + assistant(tool_call) + tool(result)
    assert_eq!(requests[1].messages.len(), 3);
    assert_eq!(requests[1].messages[1].tool_calls.as_ref().unwrap()[0].name, "doc.count");
    assert_eq!(requests[1].messages[2].role, relay_agent::Role::Tool);
    assert_eq!(requests[1].messages[2].tool_call_id.as_deref(), Some("c1"));

    // 工具执行结果回灌给上下文引擎（ledger）。
    let records = context.records();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].tool, "doc.count");
    assert!(records[0].ok);
    assert_eq!(records[0].args["path"], "docs");
}

#[tokio::test]
async fn unknown_tool_error_is_fed_back_and_model_recovers() {
    let model = ScriptedModel::new(vec![
        ModelResponse::with_calls("", vec![ToolCall::new("c1", "missing.tool", json!({}))]),
        ModelResponse::text("改用其它办法"),
    ]);
    let registry = ToolRegistry::new();
    let context = StaticContext::new("sys", vec![ChatMessage::user("go")]);
    let agent = Agent::new(&model, &registry, &context);
    let outcome = agent.run().await.expect("loop continues after tool error");

    assert_eq!(outcome.final_message, "改用其它办法");
    assert!(!outcome.tool_calls[0].ok);
    assert!(outcome.tool_calls[0].result["error"]
        .as_str()
        .unwrap()
        .contains("未知工具"));
    let tool_message = model.requests()[1]
        .messages
        .last()
        .cloned()
        .unwrap();
    assert_eq!(tool_message.role, relay_agent::Role::Tool);
    assert!(tool_message.content.contains("未知工具"));
    assert!(!context.records()[0].ok);
}

#[tokio::test]
async fn max_turns_is_enforced() {
    let responses = (0..5)
        .map(|index| {
            ModelResponse::with_calls(
                "",
                vec![ToolCall::new(format!("c{index}"), "doc.count", json!({ "path": "." }))],
            )
        })
        .collect();
    let model = ScriptedModel::new(responses);
    let (registry, hits) = counting_registry();
    let context = StaticContext::default();
    let agent = Agent::new(&model, &registry, &context)
        .with_config(AgentConfig { max_turns: 2, ..Default::default() });
    let err = agent.run().await.unwrap_err();
    assert!(matches!(err, AgentError::MaxTurns { limit: 2 }), "{err}");
    assert_eq!(hits.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn exhausted_script_surfaces_model_error() {
    let model = ScriptedModel::new(vec![ModelResponse::with_calls(
        "",
        vec![ToolCall::new("c1", "doc.count", json!({ "path": "." }))],
    )]);
    let (registry, _hits) = counting_registry();
    let context = StaticContext::default();
    let agent = Agent::new(&model, &registry, &context);
    let err = agent.run().await.unwrap_err();
    assert!(matches!(err, AgentError::Model(_)), "{err}");
}

#[tokio::test]
async fn mcp_tool_executes_through_registry_from_real_subprocess() {
    let client = Arc::new(
        McpClient::spawn(env!("CARGO_BIN_EXE_relay-agent-mcp-echo")).expect("spawn echo"),
    );
    let mut registry = ToolRegistry::new();
    let merged = registry.merge_mcp(Arc::clone(&client)).expect("merge tools");
    assert_eq!(merged, 5);

    let model = ScriptedModel::new(vec![
        ModelResponse::with_calls("调用 MCP 加法", vec![ToolCall::new("c1", "add", json!({ "a": 2, "b": 40 }))]),
        ModelResponse::text("结果是 42"),
    ]);
    let context = StaticContext::new("sys", vec![ChatMessage::user("算 2+40")]);
    let agent = Agent::new(&model, &registry, &context);
    let outcome = agent.run().await.expect("agent loop over MCP");

    assert_eq!(outcome.final_message, "结果是 42");
    assert!(outcome.tool_calls[0].ok);
    assert_eq!(outcome.tool_calls[0].result["sum"], 42);
    let tool_message = &model.requests()[1].messages[2];
    assert_eq!(tool_message.name.as_deref(), Some("add"));
    assert!(tool_message.content.contains("42"), "{}", tool_message.content);
}

#[tokio::test]
async fn truncation_keeps_tool_result_within_budget() {
    struct BigTool;
    let mut registry = ToolRegistry::new();
    registry.register(ToolSpec::local("big", "返回大结果", json!({}), |_| {
        Ok(json!({ "text": "x".repeat(4096) }))
    }));
    let model = ScriptedModel::new(vec![
        ModelResponse::with_calls("", vec![ToolCall::new("c1", "big", json!({}))]),
        ModelResponse::text("done"),
    ]);
    let context = StaticContext::default();
    let agent = Agent::new(&model, &registry, &context).with_config(AgentConfig {
        max_tool_output_bytes: 64,
        ..Default::default()
    });
    let outcome = agent.run().await.unwrap();
    assert_eq!(outcome.final_message, "done");
    let requests = model.requests();
    let tool_message: &ChatMessage = requests[1].messages.last().expect("tool message");
    assert_eq!(tool_message.role, relay_agent::Role::Tool);
    assert!(tool_message.content.contains("已截断"));
    assert!(tool_message.content.len() < 200);
    let _ = BigTool;
    let _: Value = json!({});
}
