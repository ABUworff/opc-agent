//! 真实 HTTP 模型客户端（OpenAI 兼容 `/chat/completions`）。默认 feature 关闭。
//!
//! 没有 key 时 `from_env` 直接返回 `ModelError::NoApiKey`，不发送请求、不 panic。

use crate::model::{
    ChatMessage, ModelClient, ModelError, ModelFuture, ModelRequest, ModelResponse, Role, ToolCall,
};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Clone)]
pub struct HttpModel {
    endpoint: String,
    api_key: String,
    model: String,
    agent: ureq::Agent,
}

impl std::fmt::Debug for HttpModel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpModel")
            .field("endpoint", &self.endpoint)
            .field("model", &self.model)
            .field("api_key", &"<redacted>")
            .finish()
    }
}

impl HttpModel {
    pub fn new(endpoint: impl Into<String>, api_key: impl Into<String>, model: impl Into<String>) -> Result<Self, ModelError> {
        let api_key = api_key.into();
        if api_key.trim().is_empty() {
            return Err(ModelError::NoApiKey);
        }
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(120))
            .build();
        Ok(Self {
            endpoint: endpoint.into(),
            api_key,
            model: model.into(),
            agent,
        })
    }

    /// 读 `RELAY_MODEL_ENDPOINT` / `OPENAI_BASE_URL`、`RELAY_MODEL_API_KEY` / `OPENAI_API_KEY`、`RELAY_MODEL`。
    pub fn from_env() -> Result<Self, ModelError> {
        let base = std::env::var("RELAY_MODEL_ENDPOINT")
            .ok()
            .or_else(|| std::env::var("OPENAI_BASE_URL").ok())
            .unwrap_or_else(|| "https://api.openai.com/v1".into());
        let endpoint = if base.ends_with("/chat/completions") {
            base
        } else {
            format!("{}/chat/completions", base.trim_end_matches('/'))
        };
        let key = std::env::var("RELAY_MODEL_API_KEY")
            .ok()
            .or_else(|| std::env::var("OPENAI_API_KEY").ok())
            .unwrap_or_default();
        let model = std::env::var("RELAY_MODEL").unwrap_or_else(|_| "gpt-4o-mini".into());
        Self::new(endpoint, key, model)
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn request_body(request: &ModelRequest) -> Value {
        let mut messages = Vec::new();
        if !request.system.trim().is_empty() {
            messages.push(json!({ "role": "system", "content": request.system }));
        }
        for message in &request.messages {
            messages.push(openai_message(message));
        }
        let tools: Vec<Value> = request
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "type": "function",
                    "function": {
                        "name": tool.get("name").and_then(Value::as_str).unwrap_or(""),
                        "description": tool.get("description").and_then(Value::as_str).unwrap_or(""),
                        "parameters": tool.get("inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object" })),
                    }
                })
            })
            .collect();
        json!({ "messages": messages, "tools": tools })
    }

    pub fn parse_response(value: &Value) -> Result<ModelResponse, ModelError> {
        let choice = value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
            .ok_or_else(|| ModelError::Protocol("响应缺少 choices[0]".into()))?;
        let message = choice
            .get("message")
            .ok_or_else(|| ModelError::Protocol("响应缺少 choices[0].message".into()))?;
        let content = message
            .get("content")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(|text| text.to_string());
        let mut tool_calls = Vec::new();
        if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let function = call.get("function").cloned().unwrap_or_else(|| json!({}));
                let arguments = match function.get("arguments") {
                    Some(Value::String(raw)) => serde_json::from_str(raw)
                        .unwrap_or_else(|_| Value::String(raw.clone())),
                    Some(other) => other.clone(),
                    None => json!({}),
                };
                tool_calls.push(ToolCall {
                    id: call
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("call_0")
                        .to_string(),
                    name: function
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    arguments,
                });
            }
        }
        Ok(ModelResponse {
            content,
            tool_calls,
            finish_reason: choice
                .get("finish_reason")
                .and_then(Value::as_str)
                .map(|reason| reason.to_string()),
        })
    }
}

fn openai_message(message: &ChatMessage) -> Value {
    match message.role {
        Role::Tool => json!({
            "role": "tool",
            "tool_call_id": message.tool_call_id.clone().unwrap_or_default(),
            "content": message.content,
        }),
        Role::Assistant => {
            let mut value = json!({ "role": "assistant", "content": message.content });
            if let Some(calls) = &message.tool_calls {
                let calls: Vec<Value> = calls
                    .iter()
                    .map(|call| {
                        json!({
                            "id": call.id,
                            "type": "function",
                            "function": {
                                "name": call.name,
                                "arguments": serde_json::to_string(&call.arguments).unwrap_or_else(|_| "{}".into()),
                            }
                        })
                    })
                    .collect();
                value["tool_calls"] = Value::Array(calls);
            }
            value
        }
        role => json!({ "role": role.as_str(), "content": message.content }),
    }
}

impl ModelClient for HttpModel {
    fn complete<'a>(&'a self, request: &'a ModelRequest) -> ModelFuture<'a> {
        Box::pin(async move {
            let mut body = HttpModel::request_body(request);
            body["model"] = Value::String(self.model.clone());
            let response = self
                .agent
                .post(&self.endpoint)
                .set("Authorization", &format!("Bearer {}", self.api_key))
                .set("Content-Type", "application/json")
                .send_string(&body.to_string());
            match response {
                Ok(response) => {
                    let text = response
                        .into_string()
                        .map_err(|err| ModelError::Protocol(format!("读取响应失败：{err}")))?;
                    let value: Value = serde_json::from_str(&text)
                        .map_err(|err| ModelError::Protocol(format!("响应不是 JSON：{err}")))?;
                    HttpModel::parse_response(&value)
                }
                Err(ureq::Error::Status(code, response)) => {
                    let text = response.into_string().unwrap_or_default();
                    Err(ModelError::Http(format!("HTTP {code}: {text}")))
                }
                Err(ureq::Error::Transport(transport)) => Err(ModelError::Http(transport.to_string())),
            }
        })
    }

    fn name(&self) -> &str {
        "http"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_key_is_a_clear_error() {
        let err = HttpModel::new("http://127.0.0.1:1/v1", "", "x").unwrap_err();
        assert!(matches!(err, ModelError::NoApiKey));
    }

    #[test]
    fn request_body_uses_openai_tool_shape() {
        let request = ModelRequest {
            system: "sys".into(),
            messages: vec![
                ChatMessage::user("hi"),
                ChatMessage::assistant_with_calls("", vec![ToolCall::new("c1", "office.list", json!({}))]),
                ChatMessage::tool_result("c1", "office.list", "{}"),
            ],
            tools: vec![json!({
                "name": "office.list",
                "description": "列文件",
                "inputSchema": { "type": "object" }
            })],
        };
        let body = HttpModel::request_body(&request);
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["tools"][0]["function"]["name"], "office.list");
        assert_eq!(body["messages"][2]["tool_calls"][0]["function"]["arguments"], "{}");
        assert_eq!(body["messages"][3]["tool_call_id"], "c1");
    }

    #[test]
    fn response_parses_tool_call_arguments() {
        let value = json!({
            "choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "content": null,
                    "tool_calls": [{
                        "id": "call_9",
                        "function": { "name": "context.status", "arguments": "{\"x\":1}" }
                    }]
                }
            }]
        });
        let response = HttpModel::parse_response(&value).unwrap();
        assert!(response.content.is_none());
        assert_eq!(response.tool_calls[0].arguments["x"], 1);
    }
}
