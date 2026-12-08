//! Relay Agent：工具注册表 + 模型客户端 + 一轮可运行的 agent 循环 + MCP 子进程客户端。
//!
//! 设计约束（施工队边界）：
//! - 本 crate 不依赖 `relay-context` / `relay-office` / `relay-cu` 的内部实现，
//!   三条业务链路一律通过 `McpClient` 走 stdio JSON-RPC，避免和并行角色的编译互相耦合。
//! - 模型侧只暴露 `ModelClient` 抽象；测试用 `ScriptedModel`，真实 HTTP 在 `http` feature 里。
//! - 没有模型 key / 没有子进程时返回明确错误，绝不 panic。

pub mod agent_loop;
pub mod builtin;
pub mod context_source;
pub mod mcp_client;
pub mod model;
pub mod scripted;
pub mod tools;

#[cfg(feature = "http")]
pub mod http;

pub use agent_loop::{Agent, AgentConfig, AgentError, AgentOutcome, ToolCallRecord};
pub use context_source::{CompiledContext, ContextSource, McpContext, NullContext, StaticContext, StepRecord};
pub use mcp_client::{server_exe, McpClient, McpError, DEFAULT_SERVERS};
pub use model::{ChatMessage, ModelClient, ModelError, ModelFuture, ModelRequest, ModelResponse, Role, ToolCall};
pub use scripted::ScriptedModel;
pub use tools::{ToolError, ToolRegistry, ToolSource, ToolSpec};

/// 兼容旧骨架的 crate 标识。
pub const CRATE: &str = "relay-agent";
