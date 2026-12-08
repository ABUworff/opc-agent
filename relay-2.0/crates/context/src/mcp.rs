//! 把上下文引擎注册成 MCP 工具；`context-server` 与 `relay-agent` 共用同一份定义。

use crate::engine::Engine;
use crate::model::{NewStep, NoteOp, Observation, Status};
use relay_mcp::{get_i64, get_str, McpServer, Tool};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

pub fn register_tools(server: &mut McpServer, engine: Arc<Mutex<Engine>>) {
    // 注意：macro_rules 里的自由标识符在定义处解析（hygiene），所以必须把
    // 各闭包里 clone 出来的 Arc 显式传进来，否则会移动外层参数导致 E0382。
    macro_rules! state {
        ($e:expr) => {
            $e.lock().map_err(|_| "上下文引擎锁中毒".to_string())?
        };
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.observe",
            "持续写入一次观测：字段级去重；返回 rev、变化字段、可引用 seq 与归档 id。截图 base64 会直接进下一轮模型。",
            json!({
                "type": "object",
                "properties": {
                    "summary": { "type": "string" },
                    "fields": { "type": "object", "additionalProperties": { "type": "string" } },
                    "cursor": { "type": "object", "properties": { "x": { "type": "integer" }, "y": { "type": "integer" } } },
                    "screenshot": { "type": "string" },
                    "full_text": { "type": "string" }
                },
                "required": ["summary"]
            }),
            move |args| {
                let mut obs = Observation::new(get_str(args, "summary", ""));
                if let Some(fields) = args.get("fields").and_then(Value::as_object) {
                    for (key, value) in fields {
                        if let Some(text) = value.as_str() {
                            obs = obs.field(key.clone(), text);
                        }
                    }
                }
                if let Some(cursor) = args.get("cursor") {
                    let x = cursor.get("x").and_then(Value::as_i64).unwrap_or(0) as i32;
                    let y = cursor.get("y").and_then(Value::as_i64).unwrap_or(0) as i32;
                    obs = obs.cursor(x, y);
                }
                if let Some(s) = args.get("screenshot").and_then(Value::as_str) {
                    obs = obs.screenshot(s);
                }
                if let Some(s) = args.get("full_text").and_then(Value::as_str) {
                    obs = obs.full_text(s);
                }
                let mut eng = state!(engine);
                serde_json::to_value(eng.observe(obs)).map_err(|e| e.to_string())
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.record",
            "追加一步工具执行结果，返回稳定 seq。",
            json!({
                "type": "object",
                "properties": {
                    "tool": { "type": "string" }, "ok": { "type": "boolean" },
                    "outcome": { "type": "string" }, "rationale": { "type": "string" }, "args": {}
                },
                "required": ["tool", "ok", "outcome"]
            }),
            move |args| {
                let mut step = NewStep::new(
                    get_str(args, "tool", ""),
                    args.get("ok").and_then(Value::as_bool).unwrap_or(true),
                    get_str(args, "outcome", ""),
                );
                if let Some(r) = args.get("rationale").and_then(Value::as_str) {
                    step = step.rationale(r);
                }
                if let Some(v) = args.get("args") {
                    step = step.args(v.clone());
                }
                let mut eng = state!(engine);
                Ok(json!({ "seq": eng.record(step) }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.compile",
            "编译本轮上下文，返回 system + messages（含截图）+ 注入统计。Agent 每轮调用它，无需读文件。",
            json!({ "type": "object", "properties": {} }),
            move |_| {
                let mut eng = state!(engine);
                serde_json::to_value(eng.compile()).map_err(|e| e.to_string())
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.read",
            "读 L3 归档全文（仅在预览不足时用）。读过之后不再生成该 id 的提示。",
            json!({ "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] }),
            move |args| {
                let mut eng = state!(engine);
                let content = eng.read(get_str(args, "id", "")).map_err(|e| e.to_string())?;
                serde_json::to_value(content).map_err(|e| e.to_string())
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.read_seq",
            "按稳定 seq 展开被遮蔽的事件或归档全文。",
            json!({ "type": "object", "properties": { "seq": { "type": "integer" } }, "required": ["seq"] }),
            move |args| {
                let mut eng = state!(engine);
                let text = eng
                    .read_seq(get_i64(args, "seq", 0) as u64)
                    .map_err(|e| e.to_string())?;
                Ok(json!({ "text": text }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.status",
            "返回当前工作集摘要，供前端可视化。",
            json!({ "type": "object", "properties": {} }),
            move |_| {
                let eng = state!(engine);
                serde_json::to_value(eng.status()).map_err(|e| e.to_string())
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.notes.patch",
            "编辑 durable notes（replace / append / delete_line），notes 永不压缩、始终注入。",
            json!({
                "type": "object",
                "properties": { "ops": { "type": "array", "items": { "type": "object" } } },
                "required": ["ops"]
            }),
            move |args| {
                let raw = args.get("ops").cloned().unwrap_or_else(|| json!([]));
                let ops: Vec<NoteOp> = serde_json::from_value(raw)
                    .map_err(|e| format!("notes ops 解析失败：{e}"))?;
                let mut eng = state!(engine);
                eng.patch_notes(&ops).map_err(|e| e.to_string())?;
                Ok(json!({ "ok": true }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.add_open",
            "登记一个待解决项，最高优先级注入。",
            json!({ "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }),
            move |args| {
                let mut eng = state!(engine);
                Ok(json!({ "seq": eng.add_open(get_str(args, "text", "")) }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.add_done",
            "登记一个已完成项。",
            json!({ "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }),
            move |args| {
                let mut eng = state!(engine);
                Ok(json!({ "seq": eng.add_done(get_str(args, "text", "")) }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.resolve_open",
            "按 seq 把待解决项标记为已完成，保留原引用。",
            json!({ "type": "object", "properties": { "seq": { "type": "integer" } }, "required": ["seq"] }),
            move |args| {
                let mut eng = state!(engine);
                Ok(json!({ "ok": eng.resolve_open(get_i64(args, "seq", 0) as u64) }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.add_decision",
            "登记关键决策与理由，防止模型重复试错。",
            json!({
                "type": "object",
                "properties": { "choice": { "type": "string" }, "rationale": { "type": "string" } },
                "required": ["choice", "rationale"]
            }),
            move |args| {
                let mut eng = state!(engine);
                Ok(json!({
                    "seq": eng.add_decision(get_str(args, "choice", ""), get_str(args, "rationale", ""))
                }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.set_goal",
            "设置任务目标。",
            json!({ "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }),
            move |args| {
                let mut eng = state!(engine);
                eng.set_goal(get_str(args, "text", ""));
                Ok(json!({ "ok": true }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.set_status",
            "设置任务状态：running / paused / done / failed。",
            json!({ "type": "object", "properties": { "status": { "type": "string" } }, "required": ["status"] }),
            move |args| {
                let status = match get_str(args, "status", "running") {
                    "running" => Status::Running,
                    "paused" => Status::Paused,
                    "done" => Status::Done,
                    "failed" => Status::Failed,
                    other => return Err(format!("未知状态：{other}")),
                };
                let mut eng = state!(engine);
                eng.set_status(status);
                Ok(json!({ "ok": true }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.archive",
            "手动归档大 payload，返回稳定 id 与预览。",
            json!({
                "type": "object",
                "properties": { "text": { "type": "string" }, "mime": { "type": "string" } },
                "required": ["text"]
            }),
            move |args| {
                let mut eng = state!(engine);
                Ok(json!({
                    "id": eng.archive(get_str(args, "text", ""), get_str(args, "mime", "text/plain"))
                }))
            },
        ));
    }

    {
        let engine = Arc::clone(&engine);
        server.register(Tool::new(
            "context.ledger",
            "查看 compaction ledger：每轮注入/遮蔽/丢弃了什么。",
            json!({ "type": "object", "properties": {} }),
            move |_| {
                let eng = state!(engine);
                Ok(json!({
                    "summary": eng.ledger().summary(),
                    "records": eng.ledger().records
                }))
            },
        ));
    }
}
