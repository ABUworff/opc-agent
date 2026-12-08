//! 测试共用的后端替身：不 spawn 真服务，但走完整的 trait 路径。

use relay_api::{ApiBackend, BackendError, BackendFuture, ComponentStatus};
use relay_shared::{Action, Observation, ReasonCode};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Default)]
pub struct MockBackend {
    pub dispatches: AtomicUsize,
}

impl ApiBackend for MockBackend {
    fn dispatch(&self, action: &Action) -> BackendFuture<'_, Observation> {
        let action = action.clone();
        Box::pin(async move {
            self.dispatches.fetch_add(1, Ordering::SeqCst);
            match &action {
                Action::Observe => Ok(serde_json::from_value(json!({
                    "snapshotId": "s1",
                    "at": 1,
                    "elements": [
                        {
                            "id": "s1:1", "index": 1, "role": "button", "name": "保存",
                            "x": 10, "y": 20, "w": 80, "h": 24,
                            "enabled": true, "focused": false, "depth": 2
                        }
                    ],
                    "screenshot": null,
                    "width": 1280,
                    "height": 800,
                    "cursor": { "x": 0, "y": 0 },
                    "stable": true,
                    "elapsedMs": 5
                }))
                .expect("mock observation")),
                Action::Click { .. } => Err(BackendError::new(
                    ReasonCode::PolicyDenied,
                    "mock：点击被策略拒绝",
                )),
                other => Err(BackendError::new(
                    ReasonCode::Unsupported,
                    format!("mock：不支持 {other:?}"),
                )),
            }
        })
    }

    fn context_status(&self) -> BackendFuture<'_, Value> {
        Box::pin(async move {
            Ok(json!({
                "ok": true,
                "chain": "mock",
                "status": { "goal": "验收三链路", "open": 1 }
            }))
        })
    }

    fn office_files(&self) -> BackendFuture<'_, Value> {
        Box::pin(async move {
            Ok(json!({
                "ok": true,
                "chain": "mock",
                "files": [{ "name": "a.docx", "size": 12 }]
            }))
        })
    }

    fn components(&self) -> Vec<ComponentStatus> {
        vec![ComponentStatus {
            name: "context".into(),
            server: Some("mock-context-server".into()),
            available: true,
            detail: "mock".into(),
        }]
    }
}

/// 所有链路都缺服务：验证 503 + 明确 body。
#[derive(Default)]
#[allow(dead_code)]
pub struct MissingBackend;

impl ApiBackend for MissingBackend {
    fn dispatch(&self, action: &Action) -> BackendFuture<'_, Observation> {
        let message = format!("cu 链路不可用（mock 缺失）：{action:?}");
        Box::pin(async move { Err(BackendError::not_available("cu", message)) })
    }

    fn context_status(&self) -> BackendFuture<'_, Value> {
        Box::pin(async move { Err(BackendError::not_available("context", "找不到 context-server")) })
    }

    fn office_files(&self) -> BackendFuture<'_, Value> {
        Box::pin(async move { Err(BackendError::not_available("office", "找不到 office-server")) })
    }

    fn components(&self) -> Vec<ComponentStatus> {
        vec![ComponentStatus {
            name: "context".into(),
            server: None,
            available: false,
            detail: "未找到 context".into(),
        }]
    }
}
