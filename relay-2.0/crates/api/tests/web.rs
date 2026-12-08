//! 同源静态托管回归：`/` 出前端、未知路径回落 index、API 路由优先。

mod common;

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use common::MockBackend;
use relay_api::{router_with_web, AppState};
use std::sync::Arc;
use tower::ServiceExt;

async fn send(app: axum::Router, uri: &str) -> (StatusCode, String, String) {
    let response = app
        .oneshot(Request::builder().uri(uri).body(Body::empty()).expect("request"))
        .await
        .expect("router response");
    let status = response.status();
    let content_type = response
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.expect("body");
    (status, content_type, String::from_utf8_lossy(&bytes).into_owned())
}

fn fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(
        dir.path().join("index.html"),
        "<!doctype html><div id=\"root\">relay-web-index</div>",
    )
    .expect("index");
    std::fs::create_dir_all(dir.path().join("assets")).expect("assets dir");
    std::fs::write(dir.path().join("assets/app.js"), "console.log('relay-asset')\n").expect("asset");
    dir
}

#[tokio::test]
async fn serves_index_and_assets_on_same_origin() {
    let dir = fixture();
    let app = router_with_web(AppState::new(Arc::new(MockBackend::default())), dir.path());

    let (status, content_type, body) = send(app.clone(), "/").await;
    assert_eq!(status, StatusCode::OK);
    assert!(content_type.contains("text/html"), "{content_type}");
    assert!(body.contains("relay-web-index"), "{body}");

    let (status, content_type, body) = send(app, "/assets/app.js").await;
    assert_eq!(status, StatusCode::OK);
    assert!(content_type.contains("javascript"), "{content_type}");
    assert!(body.contains("relay-asset"), "{body}");
}

#[tokio::test]
async fn unknown_path_falls_back_to_index_for_spa() {
    let dir = fixture();
    let app = router_with_web(AppState::new(Arc::new(MockBackend::default())), dir.path());
    let (status, _, body) = send(app, "/workspace/session/42").await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("relay-web-index"), "{body}");
}

#[tokio::test]
async fn api_routes_win_over_static_fallback() {
    let dir = fixture();
    let app = router_with_web(AppState::new(Arc::new(MockBackend::default())), dir.path());
    let (status, content_type, body) = send(app.clone(), "/health").await;
    assert_eq!(status, StatusCode::OK);
    assert!(content_type.contains("application/json"), "{content_type}");
    assert!(body.contains("\"service\":\"relay-api\""), "{body}");

    let (status, _, body) = send(app, "/api/context/status").await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("\"chain\":\"mock\""), "{body}");
}
