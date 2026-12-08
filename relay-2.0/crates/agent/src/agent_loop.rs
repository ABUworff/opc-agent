//! 一轮真实 agent 循环：
//! `context.compile` → 模型 → tool_call → 工具执行 → 结果回灌 → 直到模型不再调用工具。
//!
//! 结束条件：模型返回零个 tool_call（正常结束）、或超过 `max_turns`（明确报错）。
//! 工具执行失败/未知工具不会中断循环，而是把错误文本回灌给模型，让模型自己纠正。

use crate::context_source::ContextSource;
use crate::model::{ChatMessage, ModelClient, ModelError, ModelRequest, ToolCall};
use crate::tools::ToolRegistry;
use serde_json::{json, Value};

#[derive(Clone, Debug)]
pub struct AgentConfig {
    /// 最多几轮「模型调用」。默认 8。
    pub max_turns: usize,
    /// 单个工具结果回灌给模型的最大字节数（默认 64 KiB），超出标注截断。
    pub max_tool_output_bytes: usize,
    /// 是否把注册表工具描述带给模型。默认 true。
    pub include_tools: bool,
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            max_turns: 8,
            max_tool_output_bytes: 64 * 1024,
            include_tools: true,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ToolCallRecord {
    pub call: ToolCall,
    pub ok: bool,
    pub result: Value,
}

#[derive(Clone, Debug)]
pub struct AgentOutcome {
    pub final_message: String,
    pub turns: usize,
    pub tool_calls: Vec<ToolCallRecord>,
    /// 本轮完整对话（含 compile 注入的历史），便于上层落盘或展示。
    pub transcript: Vec<ChatMessage>,
}

#[derive(Debug, thiserror::Error)]
pub enum AgentError {
    #[error("上下文编译失败：{0}")]
    Context(String),
    #[error(transparent)]
    Model(#[from] ModelError),
    #[error("超过最大轮数 {limit}，模型仍在请求工具")]
    MaxTurns { limit: usize },
}

/// 把一段 JSON 文本按字节预算截断，保证不切坏 UTF-8。
pub fn truncate_utf8(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut truncated = text[..end].to_string();
    truncated.push_str("\n…（已截断）");
    (truncated, true)
}

pub struct Agent<'a> {
    pub model: &'a dyn ModelClient,
    pub registry: &'a ToolRegistry,
    pub context: &'a dyn ContextSource,
    pub config: AgentConfig,
}

impl<'a> Agent<'a> {
    pub fn new(
        model: &'a dyn ModelClient,
        registry: &'a ToolRegistry,
        context: &'a dyn ContextSource,
    ) -> Self {
        Self {
            model,
            registry,
            context,
            config: AgentConfig::default(),
        }
    }

    pub fn with_config(mut self, config: AgentConfig) -> Self {
        self.config = config;
        self
    }

    pub async fn run(&self) -> Result<AgentOutcome, AgentError> {
        let compiled = self.context.compile().map_err(AgentError::Context)?;
        let mut transcript = compiled.messages.clone();
        let tools = if self.config.include_tools {
            self.registry.descriptors()
        } else {
            Vec::new()
        };
        let mut records = Vec::new();

        for turn in 1..=self.config.max_turns {
            let request = ModelRequest {
                system: compiled.system.clone(),
                messages: transcript.clone(),
                tools: tools.clone(),
            };
            let response = self.model.complete(&request).await?;
            let content = response.content.clone().unwrap_or_default();
            transcript.push(ChatMessage::assistant_with_calls(
                content.clone(),
                response.tool_calls.clone(),
            ));

            if response.tool_calls.is_empty() {
                return Ok(AgentOutcome {
                    final_message: content,
                    turns: turn,
                    tool_calls: records,
                    transcript,
                });
            }

            for call in &response.tool_calls {
                let (result, ok) = match self.registry.call(&call.name, &call.arguments) {
                    Ok(value) => (value, true),
                    Err(err) => (json!({ "error": err.to_string() }), false),
                };
                let (text, truncated) = truncate_utf8(
                    &serde_json::to_string(&result).unwrap_or_else(|_| "null".into()),
                    self.config.max_tool_output_bytes,
                );
                transcript.push(ChatMessage::tool_result(&call.id, &call.name, text));
                let step = crate::context_source::StepRecord::new(
                    call.name.clone(),
                    ok,
                    summarise_result(&result),
                )
                .with_args(call.arguments.clone())
                .with_rationale(format!(
                    "agent turn {turn}{}",
                    if truncated { "（结果已截断）" } else { "" }
                ));
                if let Err(err) = self.context.record(step) {
                    tracing::warn!(tool = %call.name, error = %err, "context.record 失败（不中断循环）");
                }
                records.push(ToolCallRecord {
                    call: call.clone(),
                    ok,
                    result,
                });
            }
        }

        Err(AgentError::MaxTurns {
            limit: self.config.max_turns,
        })
    }
}

/// 给 ledger 的一句话结果摘要：错误取 error 字段，其余取紧凑 JSON 前 200 字节。
fn summarise_result(result: &Value) -> String {
    if let Some(error) = result.get("error").and_then(Value::as_str) {
        return format!("error: {error}");
    }
    let raw = result.to_string();
    let (text, _) = truncate_utf8(&raw, 200);
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_respects_utf8_boundaries() {
        let text = "中文中文中文";
        let (cut, truncated) = truncate_utf8(text, 7);
        assert!(truncated);
        assert!(cut.starts_with("中文"));
        assert!(cut.contains("已截断"));
        let (whole, truncated) = truncate_utf8("abc", 10);
        assert_eq!(whole, "abc");
        assert!(!truncated);
    }

    #[test]
    fn summarise_prefers_error_field() {
        assert_eq!(
            summarise_result(&json!({ "error": "炸了" })),
            "error: 炸了"
        );
    }
}
