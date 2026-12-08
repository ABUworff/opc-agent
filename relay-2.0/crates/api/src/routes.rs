//! HTTP 路由：`/health` + 两个只读数据端点 + WebSocket 升级。

use crate::backend::BackendError;
use crate::ws;
use crate::{now_ms, AppState};
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use relay_shared::PROTOCOL_VERSION;
use serde_json::{json, Value};
use std::path::Path;
use tower_http::services::{ServeDir, ServeFile};

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/", get(root))
        .route("/health", get(health))
        .route("/api/context/status", get(context_status))
        .route("/api/office/files", get(office_files))
        .route("/ws", get(ws::ws_handler))
        .with_state(state)
}

/// 同源托管前端产物：`/` 出 `index.html`，静态资源直出，未知路径回落 `index.html`。
///
/// `/health`、`/api/**`、`/ws` 仍由 API 路由优先接管，只有没命中的请求才落到静态目录。
/// 桌面壳靠这一层做到「窗口 origin 就是后端 origin」，WebSocket 无需跨端口。
pub fn router_with_web(state: AppState, dist: impl AsRef<Path>) -> Router {
    let dist = dist.as_ref();
    let index = dist.join("index.html");
    Router::new()
        .route("/health", get(health))
        .route("/api/context/status", get(context_status))
        .route("/api/office/files", get(office_files))
        .route("/ws", get(ws::ws_handler))
        .fallback_service(ServeDir::new(dist).fallback(ServeFile::new(index)))
        .with_state(state)
}

/// 把后端错误变成 `{ok:false, code, message}` + 合适状态码。
pub struct ApiError(pub BackendError);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = self.0.status_code();
        let body = Json(json!({
            "ok": false,
            "code": self.0.code.code(),
            "message": self.0.message,
        }));
        (status, body).into_response()
    }
}

async fn root(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "service": "relay-api",
        "version": env!("CARGO_PKG_VERSION"),
        "protocol": PROTOCOL_VERSION,
        "uptimeMs": state.uptime_ms(),
        "routes": ["/health", "/api/context/status", "/api/office/files", "/ws"],
    }))
}

async fn health(State(state): State<AppState>) -> Json<Value> {
    let components: Vec<Value> = state
        .backend
        .components()
        .into_iter()
        .map(|component| {
            json!({
                "name": component.name,
                "server": component.server,
                "available": component.available,
                "detail": component.detail,
            })
        })
        .collect();
    Json(json!({
        "status": "ok",
        "service": "relay-api",
        "version": env!("CARGO_PKG_VERSION"),
        "protocol": PROTOCOL_VERSION,
        "serverTime": now_ms(),
        "uptimeMs": state.uptime_ms(),
        "components": components,
    }))
}

async fn context_status(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    state
        .backend
        .context_status()
        .await
        .map(Json)
        .map_err(ApiError)
}

async fn office_files(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    state.backend.office_files().await.map(Json).map_err(ApiError)
}
