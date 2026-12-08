//! 模型抽象：`ModelClient` 是唯一的模型入口，测试注入 `ScriptedModel`，线上用 `http::HttpModel`。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::future::Future;
use std::pin::Pin;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::System => "system",
            Role::User => "user",
            Role::Assistant => "assistant",
            Role::Tool => "tool",
        }
    }
}

impl fmt::Display for Role {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// 一轮消息。`tool_calls` 只出现在 assistant 上，`tool_call_id` 只出现在 tool 上。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: Role,
    #[serde(default)]
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl ChatMessage {
    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: content.into(),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        }
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: Role::Assistant,
            content: content.into(),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        }
    }

    pub fn assistant_with_calls(content: impl Into<String>, calls: Vec<ToolCall>) -> Self {
        Self {
            role: Role::Assistant,
            content: content.into(),
            tool_calls: if calls.is_empty() { None } else { Some(calls) },
            tool_call_id: None,
            name: None,
        }
    }

    pub fn tool_result(call_id: impl Into<String>, name: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            role: Role::Tool,
            content: text.into(),
            tool_calls: None,
            tool_call_id: Some(call_id.into()),
            name: Some(name.into()),
        }
    }
}

/// 模型请求的一次工具调用。`arguments` 已是 JSON 对象（解析失败时保留原始字符串）。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
}

impl ToolCall {
    pub fn new(id: impl Into<String>, name: impl Into<String>, arguments: Value) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            arguments,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ModelRequest {
    pub system: String,
    pub messages: Vec<ChatMessage>,
    /// 工具描述（`ToolSpec::descriptor()` 的形状）。
    pub tools: Vec<Value>,
}

impl ModelRequest {
    pub fn new(system: impl Into<String>, messages: Vec<ChatMessage>) -> Self {
        Self {
            system: system.into(),
            messages,
            tools: Vec::new(),
        }
    }

    pub fn with_tools(mut self, tools: Vec<Value>) -> Self {
        self.tools = tools;
        self
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ModelResponse {
    pub content: Option<String>,
    pub tool_calls: Vec<ToolCall>,
    pub finish_reason: Option<String>,
}

impl ModelResponse {
    pub fn text(content: impl Into<String>) -> Self {
        Self {
            content: Some(content.into()),
            ..Default::default()
        }
    }

    pub fn with_calls(content: impl Into<String>, tool_calls: Vec<ToolCall>) -> Self {
        Self {
            content: Some(content.into()),
            tool_calls,
            finish_reason: Some("tool_calls".into()),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ModelError {
    #[error("未配置模型 API key：请设置 RELAY_MODEL_API_KEY（或 OPENAI_API_KEY），或使用 ScriptedModel 离线测试")]
    NoApiKey,
    #[error("模型 HTTP 请求失败：{0}")]
    Http(String),
    #[error("模型响应无法解析：{0}")]
    Protocol(String),
    #[error("ScriptedModel 已无可返回的脚本（第 {0} 次请求）")]
    ScriptExhausted(usize),
    #[error("当前 relay-agent 未启用 http feature：请用 --features http 编译真实模型客户端")]
    HttpFeatureDisabled,
}

pub type ModelFuture<'a> = Pin<Box<dyn Future<Output = Result<ModelResponse, ModelError>> + Send + 'a>>;

/// 模型客户端。用 boxed future 保持 `Box<dyn ModelClient>` 可用（ScriptedModel 需要替换线上实现）。
pub trait ModelClient: Send + Sync {
    fn complete<'a>(&'a self, request: &'a ModelRequest) -> ModelFuture<'a>;

    fn name(&self) -> &str {
        "model"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_message_roundtrip_keeps_tool_fields() {
        let call = ToolCall::new("call_1", "office.list", serde_json::json!({}));
        let assistant = ChatMessage::assistant_with_calls("", vec![call.clone()]);
        let value = serde_json::to_value(&assistant).unwrap();
        assert_eq!(value["role"], "assistant");
        assert_eq!(value["tool_calls"].as_array().unwrap().len(), 1);
        let back: ChatMessage = serde_json::from_value(value).unwrap();
        assert_eq!(back.tool_calls.unwrap()[0], call);

        let tool = ChatMessage::tool_result("call_1", "office.list", "{\"files\":[]}");
        let value = serde_json::to_value(&tool).unwrap();
        assert_eq!(value["role"], "tool");
        assert_eq!(value["tool_call_id"], "call_1");
    }

    #[test]
    fn tool_call_arguments_accept_object_payload() {
        let call = ToolCall::new("c1", "context.observe", serde_json::json!({ "summary": "hi" }));
        let value = serde_json::to_value(&call).unwrap();
        assert_eq!(value["arguments"]["summary"], "hi");
        let back: ToolCall = serde_json::from_value(value).unwrap();
        assert_eq!(back, call);
    }
}
