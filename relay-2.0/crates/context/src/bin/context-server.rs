//! Context MCP stdio 服务端。状态可通过 `RELAY_CONTEXT_STATE` 指向的 JSON 持久化。

use relay_context::{mcp, Config, Engine};
use relay_mcp::McpServer;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

fn main() {
    let state_path = std::env::var("RELAY_CONTEXT_STATE").ok().map(PathBuf::from);
    let engine = match &state_path {
        Some(path) if path.exists() => Engine::load(path).unwrap_or_else(|err| {
            eprintln!("[context] 加载状态失败，使用空引擎：{err}");
            Engine::new(Config::default())
        }),
        _ => Engine::new(Config::default()),
    };
    let engine = Arc::new(Mutex::new(engine));
    let mut server = McpServer::new("relay-context", env!("CARGO_PKG_VERSION"));
    mcp::register_tools(&mut server, Arc::clone(&engine));

    if let Err(err) = server.serve_stdio() {
        eprintln!("[context] stdio 错误：{err}");
    }
    if let Some(path) = state_path {
        if let Ok(engine) = engine.lock() {
            if let Err(err) = engine.save(&path) {
                eprintln!("[context] 保存状态失败：{err}");
            }
        }
    }
}
