//! Relay v2 HTTP / WebSocket 网关。
//!
//! 只依赖 `relay-shared`（协议）+ `relay-agent`（MCP 客户端），不直接依赖
//! context/office/cu 三个 crate：三条链路一律通过 stdio JSON-RPC 子进程访问，
//! 服务缺失时返回 503 + 可执行提示，而不是编译期耦合或 panic。

pub mod backend;
pub mod routes;
pub mod ws;

use axum::Router;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;

pub use backend::{
    action_request, observation_from_value, ApiBackend, BackendError, BackendFuture,
    ComponentStatus, McpBackend,
};
pub use routes::{router, router_with_web};

/// 兼容旧骨架的 crate 标识。
pub const CRATE: &str = "relay-api";

/// 毫秒时间戳（UTC）。
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct AppState {
    pub backend: Arc<dyn ApiBackend>,
    pub started_at: i64,
}

impl AppState {
    pub fn new(backend: Arc<dyn ApiBackend>) -> Self {
        Self {
            backend,
            started_at: now_ms(),
        }
    }

    pub fn with_backend(backend: Arc<dyn ApiBackend>) -> Self {
        Self::new(backend)
    }

    pub fn uptime_ms(&self) -> i64 {
        now_ms() - self.started_at
    }
}

/// 绑定监听地址，返回 `(listener, 实际地址)`（端口 0 时便于测试）。
pub async fn bind(addr: SocketAddr) -> std::io::Result<(TcpListener, SocketAddr)> {
    let listener = TcpListener::bind(addr).await?;
    let local = listener.local_addr()?;
    Ok((listener, local))
}

/// 在已绑定的 listener 上提供服务（不带前端托管）。
pub async fn serve_listener(listener: TcpListener, backend: Arc<dyn ApiBackend>) -> std::io::Result<()> {
    serve_listener_with_web(listener, backend, None).await
}

/// 在已绑定的 listener 上提供服务；`dist` 有值时同源托管前端产物。
pub async fn serve_listener_with_web(
    listener: TcpListener,
    backend: Arc<dyn ApiBackend>,
    dist: Option<PathBuf>,
) -> std::io::Result<()> {
    let app: Router = match dist {
        Some(dist) => router_with_web(AppState::new(backend), dist),
        None => router(AppState::new(backend)),
    };
    axum::serve(listener, app).await
}

/// 解析前端产物目录：`RELAY_WEB_DIST` → exe 同级/上级的 `web` → 开发态 `web/dist`。
///
/// 只有真的存在 `index.html` 才返回，避免把半成品目录当成可托管站点。
pub fn detect_web_dist() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(raw) = std::env::var("RELAY_WEB_DIST") {
        let raw = raw.trim();
        if !raw.is_empty() {
            candidates.push(PathBuf::from(raw));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // 打包态：resources/bin/relay.exe + resources/web/
            candidates.push(dir.join("../web"));
            candidates.push(dir.join("web"));
            // 开发态：target/debug/relay.exe + <repo>/web/dist/
            candidates.push(dir.join("../../web/dist"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("web/dist"));
        candidates.push(cwd.join("web"));
    }
    candidates
        .into_iter()
        .find(|dir| dir.join("index.html").is_file())
        .and_then(|dir| std::fs::canonicalize(dir).ok())
}

/// 生产入口：MCP 后端按环境变量解析三条链路。
pub async fn serve(addr: SocketAddr) -> std::io::Result<SocketAddr> {
    let (listener, local) = bind(addr).await?;
    let backend = Arc::new(McpBackend::from_env());
    let dist = detect_web_dist();
    tokio::spawn(async move {
        if let Err(err) = serve_listener_with_web(listener, backend, dist).await {
            tracing::error!(error = %err, "relay-api 停止");
        }
    });
    Ok(local)
}
