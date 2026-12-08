//! 上下文来源：agent 循环每轮从 `context.compile` 取 system + messages，
//! 工具执行完再把结果 `context.record` 回去。三条链路都走 MCP，不读别的 crate 内部状态。

use crate::mcp_client::McpClient;
use crate::model::{ChatMessage, Role};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// `context.compile` 的结构化结果。容忍多余字段，缺字段按空处理。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CompiledContext {
    pub system: String,
    pub messages: Vec<ChatMessage>,
    pub stats: Value,
}

impl CompiledContext {
    pub fn from_value(value: &Value) -> Result<Self, String> {
        let system = match value.get("system") {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Null) | None => String::new(),
            Some(other) => other.to_string(),
        };
        let raw_messages = value
            .get("messages")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let messages: Vec<ChatMessage> = serde_json::from_value(raw_messages)
            .map_err(|err| format!("context.compile 的 messages 无法解析：{err}"))?;
        // 编译结果里如果混进了 system 消息，合并到 system 字段，避免模型收到两个 system。
        let mut system_parts = vec![system];
        let mut rest = Vec::with_capacity(messages.len());
        for message in messages {
            if message.role == Role::System && message.tool_calls.is_none() {
                if !message.content.trim().is_empty() {
                    system_parts.push(message.content);
                }
            } else {
                rest.push(message);
            }
        }
        Ok(Self {
            system: system_parts
                .into_iter()
                .filter(|part| !part.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n\n"),
            messages: rest,
            stats: value.get("stats").cloned().unwrap_or(Value::Null),
        })
    }
}

/// 一次工具执行记录（回灌给上下文引擎，形成可追溯的 ledger）。
#[derive(Clone, Debug, PartialEq)]
pub struct StepRecord {
    pub tool: String,
    pub ok: bool,
    pub outcome: String,
    pub rationale: Option<String>,
    pub args: Value,
}

impl StepRecord {
    pub fn new(tool: impl Into<String>, ok: bool, outcome: impl Into<String>) -> Self {
        Self {
            tool: tool.into(),
            ok,
            outcome: outcome.into(),
            rationale: None,
            args: Value::Null,
        }
    }

    pub fn with_args(mut self, args: Value) -> Self {
        self.args = args;
        self
    }

    pub fn with_rationale(mut self, rationale: impl Into<String>) -> Self {
        self.rationale = Some(rationale.into());
        self
    }

    pub fn to_args_value(&self) -> Value {
        let mut payload = json!({
            "tool": self.tool,
            "ok": self.ok,
            "outcome": self.outcome,
        });
        if let Some(rationale) = &self.rationale {
            payload["rationale"] = Value::String(rationale.clone());
        }
        if !self.args.is_null() {
            payload["args"] = self.args.clone();
        }
        payload
    }
}

pub trait ContextSource: Send + Sync {
    fn compile(&self) -> Result<CompiledContext, String>;

    fn record(&self, step: StepRecord) -> Result<(), String> {
        let _ = step;
        Ok(())
    }

    /// 用于 doctor / 日志的可读名字。
    fn name(&self) -> &str {
        "context"
    }
}

/// 无上下文：空 system + 空 messages，便于纯工具测试和离线场景。
#[derive(Debug, Default, Clone)]
pub struct NullContext;

impl ContextSource for NullContext {
    fn compile(&self) -> Result<CompiledContext, String> {
        Ok(CompiledContext {
            system: String::new(),
            messages: Vec::new(),
            stats: json!({ "source": "null" }),
        })
    }

    fn name(&self) -> &str {
        "null"
    }
}

/// 接 `context-server` 的真实链路。
pub struct McpContext {
    client: Arc<McpClient>,
}

impl McpContext {
    pub fn new(client: Arc<McpClient>) -> Self {
        Self { client }
    }

    pub fn client(&self) -> &Arc<McpClient> {
        &self.client
    }
}

impl ContextSource for McpContext {
    fn compile(&self) -> Result<CompiledContext, String> {
        let value = self
            .client
            .tools_call("context.compile", json!({}))
            .map_err(|err| err.to_string())?;
        CompiledContext::from_value(&value)
    }

    fn record(&self, step: StepRecord) -> Result<(), String> {
        self.client
            .tools_call("context.record", step.to_args_value())
            .map(|_| ())
            .map_err(|err| err.to_string())
    }

    fn name(&self) -> &str {
        "mcp:context"
    }
}

/// 测试/回放用：固定编译结果 + 记录回灌的步骤。
#[derive(Debug, Default)]
pub struct StaticContext {
    pub compiled: CompiledContext,
    records: Mutex<Vec<StepRecord>>,
}

impl StaticContext {
    pub fn new(system: impl Into<String>, messages: Vec<ChatMessage>) -> Self {
        Self {
            compiled: CompiledContext {
                system: system.into(),
                messages,
                stats: json!({ "source": "static" }),
            },
            records: Mutex::new(Vec::new()),
        }
    }

    pub fn records(&self) -> Vec<StepRecord> {
        self.records.lock().map(|r| r.clone()).unwrap_or_default()
    }
}

impl ContextSource for StaticContext {
    fn compile(&self) -> Result<CompiledContext, String> {
        Ok(self.compiled.clone())
    }

    fn record(&self, step: StepRecord) -> Result<(), String> {
        if let Ok(mut records) = self.records.lock() {
            records.push(step);
        }
        Ok(())
    }

    fn name(&self) -> &str {
        "static"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compile_merges_system_messages() {
        let value = json!({
            "system": "你是 Relay",
            "messages": [
                { "role": "system", "content": "附加约束" },
                { "role": "user", "content": "开始" }
            ],
            "stats": { "tokens": 12 }
        });
        let compiled = CompiledContext::from_value(&value).unwrap();
        assert_eq!(compiled.system, "你是 Relay\n\n附加约束");
        assert_eq!(compiled.messages.len(), 1);
        assert_eq!(compiled.messages[0].role, Role::User);
        assert_eq!(compiled.stats["tokens"], 12);
    }

    #[test]
    fn compile_tolerates_missing_fields() {
        let compiled = CompiledContext::from_value(&json!({})).unwrap();
        assert!(compiled.system.is_empty());
        assert!(compiled.messages.is_empty());
    }

    #[test]
    fn step_record_serializes_to_record_args() {
        let step = StepRecord::new("office.list", true, "11 files")
            .with_args(json!({}))
            .with_rationale("列文件");
        let value = step.to_args_value();
        assert_eq!(value["tool"], "office.list");
        assert_eq!(value["ok"], true);
        assert_eq!(value["rationale"], "列文件");
    }
}
