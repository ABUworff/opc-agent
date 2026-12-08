mod common;

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use common::{MissingBackend, MockBackend};
use relay_api::{router, AppState};
use serde_json::Value;
use std::sync::Arc;
use tower::ServiceExt;

async fn get(app: axum::Router, uri: &str) -> (StatusCode, Value) {
    let response = app
        .oneshot(
            Request::builder()
                .uri(uri)
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("router response");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.expect("body");
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

#[tokio::test]
async fn health_reports_protocol_and_components() {
    let app = router(AppState::new(Arc::new(MockBackend::default())));
    let (status, body) = get(app, "/health").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["service"], "relay-api");
    assert_eq!(body["protocol"], 2);
    assert!(body["serverTime"].as_i64().unwrap() > 0);
    assert_eq!(body["components"][0]["name"], "context");
    assert_eq!(body["components"][0]["available"], true);
}

#[tokio::test]
async fn context_status_returns_backend_payload() {
    let app = router(AppState::new(Arc::new(MockBackend::default())));
    let (status, body) = get(app, "/api/context/status").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert_eq!(body["chain"], "mock");
    assert_eq!(body["status"]["goal"], "验收三链路");
}

#[tokio::test]
async fn office_files_returns_backend_payload() {
    let app = router(AppState::new(Arc::new(MockBackend::default())));
    let (status, body) = get(app, "/api/office/files").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["files"][0]["name"], "a.docx");
}

#[tokio::test]
async fn missing_services_are_503_with_actionable_body() {
    let app = router(AppState::new(Arc::new(MissingBackend)));
    for uri in ["/api/context/status", "/api/office/files"] {
        let (status, body) = get(app.clone(), uri).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{uri}: {body}");
        assert_eq!(body["ok"], false);
        assert_eq!(body["code"], "NOT_AVAILABLE");
        let message = body["message"].as_str().unwrap();
        assert!(message.contains("RELAY_"), "{message}");
    }
}

#[tokio::test]
async fn root_lists_routes_and_unknown_path_is_404() {
    let app = router(AppState::new(Arc::new(MockBackend::default())));
    let (status, body) = get(app.clone(), "/").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["routes"].as_array().unwrap().len(), 4);

    let (status, _) = get(app, "/nope").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
