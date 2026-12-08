//! WebSocket 协议：`relay_shared::ClientMsg` → `ServerMsg`。
//!
//! hello/welcome、ping/pong、action→observation、error+ReasonCode 全部在这里；
//! 纯函数 `handle_client_msg` 让单元测试不必真的开 socket。

use crate::backend::ApiBackend;
use crate::AppState;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use relay_shared::{ClientMsg, ReasonCode, ServerMsg, PROTOCOL_VERSION};
use serde_json::json;

/// 额外放行的 Origin（逗号分隔，可用 `*` 关闭校验）；默认只放行本机与同源。
const WS_ORIGINS_ENV: &str = "RELAY_WS_ORIGINS";
/// 可选访问令牌：设置后 `?token=` 或 `x-relay-token` 必须匹配。
const WS_TOKEN_ENV: &str = "RELAY_WS_TOKEN";

/// 守卫参数必须排在 `WebSocketUpgrade` 之前：axum 按声明顺序跑提取器，
/// 这样跨源请求连 upgrade 提取都走不到，直接 403（不会先返回 101 再断）。
pub async fn ws_handler(
    headers: HeaderMap,
    uri: Uri,
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> Response {
    let allowlist = env_allowlist();
    let token = env_token();
    if let Err(message) =
        check_origin(&headers, &allowlist).and_then(|_| check_token(&headers, &uri, token.as_deref()))
    {
        tracing::warn!(%message, "拒绝 WebSocket 升级");
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "ok": false, "code": "FORBIDDEN", "message": message })),
        )
            .into_response();
    }
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

fn env_allowlist() -> Vec<String> {
    std::env::var(WS_ORIGINS_ENV)
        .ok()
        .map(|raw| {
            raw.split(',')
                .map(|item| item.trim().to_ascii_lowercase())
                .filter(|item| !item.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn env_token() -> Option<String> {
    std::env::var(WS_TOKEN_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn host_only(hostport: &str) -> String {
    let host = hostport.trim().to_ascii_lowercase();
    if host.starts_with('[') {
        return host.trim_start_matches('[').split(']').next().unwrap_or("").to_string();
    }
    host.split(':').next().unwrap_or("").to_string()
}

fn origin_host(origin: &str) -> Option<String> {
    let rest = origin.split_once("://")?.1;
    let hostport = rest.split('/').next()?;
    Some(hostport.trim().to_ascii_lowercase())
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1")
}

/// 同源策略：没带 Origin（CLI / 测试）放行；`null`、`file://`（打包后的 file 页面）放行；
/// 本机各端口放行；Origin 与 Host 完全一致放行；其余一律 403。
pub fn check_origin(headers: &HeaderMap, allowlist: &[String]) -> Result<(), String> {
    let Some(raw) = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        return Ok(());
    };
    let origin = raw.trim();
    if origin.is_empty() {
        return Ok(());
    }
    let lower = origin.to_ascii_lowercase();
    if lower == "null" || lower == "file://" {
        return Ok(());
    }
    if allowlist
        .iter()
        .any(|allowed| allowed == "*" || allowed == &lower)
    {
        return Ok(());
    }
    let Some(host) = origin_host(&lower) else {
        return Err(format!("拒绝无法解析的 Origin：{origin}"));
    };
    if is_loopback(&host_only(&host)) {
        return Ok(());
    }
    if let Some(host_header) = headers
        .get(axum::http::header::HOST)
        .and_then(|value| value.to_str().ok())
    {
        if host.trim().eq_ignore_ascii_case(host_header.trim()) {
            return Ok(());
        }
    }
    Err(format!("拒绝跨源 WebSocket：Origin {origin}"))
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    let (a, b) = (left.as_bytes(), right.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 令牌校验：未配置时放行；配置后必须与 `?token=` 或 `x-relay-token` 一致。
pub fn check_token(headers: &HeaderMap, uri: &Uri, expected: Option<&str>) -> Result<(), String> {
    let Some(expected) = expected.map(|value| value.trim()).filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    let from_header = headers
        .get("x-relay-token")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim())
        .filter(|value| !value.is_empty());
    let from_query = uri.query().and_then(|query| {
        query.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=')?;
            if key == "token" {
                Some(value)
            } else {
                None
            }
        })
    });
    match from_header.or(from_query) {
        Some(got) if constant_time_eq(got, expected) => Ok(()),
        _ => Err("缺少或错误的 RELAY_WS_TOKEN".into()),
    }
}
pub async fn handle_socket(mut socket: WebSocket, state: AppState) {
    let session_id = format!("ws-{}", crate::now_ms());
    while let Some(frame) = socket.recv().await {
        let message = match frame {
            Ok(message) => message,
            Err(err) => {
                tracing::debug!(error = %err, "ws 接收失败，关闭连接");
                break;
            }
        };
        match message {
            Message::Text(text) => {
                let reply = match serde_json::from_str::<ClientMsg>(text.as_str()) {
                    Ok(client_msg) => {
                        handle_client_msg(&session_id, state.backend.as_ref(), &client_msg).await
                    }
                    Err(err) => Some(ServerMsg::Error {
                        request_id: None,
                        code: ReasonCode::UnknownOp,
                        message: format!("无法解析客户端消息：{err}"),
                    }),
                };
                if let Some(reply) = reply {
                    if send_server_msg(&mut socket, &reply).await.is_err() {
                        break;
                    }
                }
            }
            Message::Ping(payload) => {
                if socket.send(Message::Pong(payload)).await.is_err() {
                    break;
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
}

async fn send_server_msg(socket: &mut WebSocket, message: &ServerMsg) -> Result<(), ()> {
    let text = match serde_json::to_string(message) {
        Ok(text) => text,
        Err(err) => {
            tracing::error!(error = %err, "ServerMsg 序列化失败");
            return Err(());
        }
    };
    socket.send(Message::Text(text.into())).await.map_err(|_| ())
}

/// 一条客户端消息 → 至多一条服务端消息。通知语义的消息（subscribe）用 Event 回执。
pub async fn handle_client_msg(
    session_id: &str,
    backend: &dyn ApiBackend,
    message: &ClientMsg,
) -> Option<ServerMsg> {
    match message {
        ClientMsg::Hello { client, protocol } => {
            tracing::info!(client, protocol, "ws hello");
            if *protocol != PROTOCOL_VERSION {
                return Some(ServerMsg::Error {
                    request_id: None,
                    code: ReasonCode::Unsupported,
                    message: format!(
                        "协议版本不匹配：客户端 {protocol}，服务端 {PROTOCOL_VERSION}"
                    ),
                });
            }
            Some(ServerMsg::Welcome {
                session_id: session_id.to_string(),
                protocol: PROTOCOL_VERSION,
                server_time: crate::now_ms(),
            })
        }
        ClientMsg::Ping { at } => Some(ServerMsg::Pong { at: *at }),
        ClientMsg::Subscribe { topics } => Some(ServerMsg::Event {
            topic: "subscribed".into(),
            payload: json!({ "topics": topics }),
        }),
        ClientMsg::Cancel { request_id } => Some(ServerMsg::Error {
            request_id: Some(request_id.clone()),
            code: ReasonCode::NotAvailable,
            message: "CU 动作同步执行，当前没有可取消的在途动作".into(),
        }),
        ClientMsg::Action { request_id, action } => match backend.dispatch(action).await {
            Ok(observation) => Some(ServerMsg::Observation {
                request_id: request_id.clone(),
                observation,
            }),
            Err(err) => Some(ServerMsg::Error {
                request_id: Some(request_id.clone()),
                code: err.code,
                message: err.message,
            }),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.insert(*name, HeaderValue::from_str(value).expect("header value"));
        }
        map
    }

    fn uri(raw: &str) -> Uri {
        raw.parse().expect("uri")
    }

    #[test]
    fn origin_absent_is_allowed() {
        assert!(check_origin(&headers(&[]), &[]).is_ok());
    }

    #[test]
    fn cross_origin_is_rejected() {
        let map = headers(&[("origin", "https://untrusted.example"), ("host", "127.0.0.1:8080")]);
        let err = check_origin(&map, &[]).expect_err("must reject");
        assert!(err.contains("untrusted.example"), "{err}");
    }

    #[test]
    fn loopback_origins_are_allowed() {
        for origin in ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:8080"] {
            let map = headers(&[("origin", origin), ("host", "localhost:8787")]);
            assert!(check_origin(&map, &[]).is_ok(), "{origin}");
        }
    }

    #[test]
    fn same_host_is_allowed() {
        let map = headers(&[("origin", "https://relay.example:443"), ("host", "relay.example:443")]);
        assert!(check_origin(&map, &[]).is_ok());
    }

    #[test]
    fn null_and_file_origins_are_allowed() {
        for origin in ["null", "file://"] {
            let map = headers(&[("origin", origin)]);
            assert!(check_origin(&map, &[]).is_ok(), "{origin}");
        }
    }

    #[test]
    fn allowlist_can_open_or_close_origin() {
        let map = headers(&[("origin", "https://app.example")]);
        assert!(check_origin(&map, &[]).is_err());
        assert!(check_origin(&map, &["https://app.example".to_string()]).is_ok());
        assert!(check_origin(&map, &["*".to_string()]).is_ok());
    }

    #[test]
    fn token_is_optional_until_configured() {
        let map = headers(&[]);
        assert!(check_token(&map, &uri("/ws"), None).is_ok());
        assert!(check_token(&map, &uri("/ws"), Some("  ")).is_ok());
        assert!(check_token(&map, &uri("/ws"), Some("s3cret")).is_err());
    }

    #[test]
    fn token_accepts_query_and_header() {
        assert!(check_token(&headers(&[]), &uri("/ws?token=s3cret"), Some("s3cret")).is_ok());
        assert!(check_token(&headers(&[("x-relay-token", "s3cret")]), &uri("/ws"), Some("s3cret"))
            .is_ok());
        assert!(check_token(&headers(&[("x-relay-token", "wrong")]), &uri("/ws"), Some("s3cret"))
            .is_err());
    }
}
