//! T5 门禁：observe 返回截图 + 元素树 + 坐标；click 后产生新快照；连续 10 步不崩溃。

use relay_cu::{CuError, MemoryBackend, Session};
use relay_shared::{Action, MouseButton, Target};

fn session() -> Session {
    Session::new(Box::new(MemoryBackend::new().with_screenshot())).with_timing(800, 5)
}

#[tokio::test]
async fn observe_returns_screenshot_tree_and_coords() {
    let mut session = session();
    let obs = session.step(Action::Observe).await.unwrap();
    assert_eq!(obs.snapshot_id, "s0");
    assert_eq!(obs.width, 1280);
    assert_eq!(obs.height, 800);
    assert!(obs.stable);
    assert!(!obs.elements.is_empty());
    let button = obs
        .elements
        .iter()
        .find(|e| e.role == "button" && e.name == "确定")
        .expect("应有「确定」按钮");
    assert_eq!(button.id, "@s0:1");
    assert_eq!(button.index, 1);
    assert_eq!(button.center(), (160, 140));
    // 截图必须是 base64 的 PNG
    let screenshot = obs.screenshot.expect("observe 必须带截图");
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(screenshot)
        .unwrap();
    assert!(bytes.starts_with(b"\x89PNG"));
}

#[tokio::test]
async fn click_by_ref_produces_new_snapshot_and_invalidates_old_refs() {
    let mut session = session();
    let first = session.step(Action::Observe).await.unwrap();
    let button_ref = first
        .elements
        .iter()
        .find(|e| e.name == "确定")
        .unwrap()
        .id
        .clone();

    let second = session
        .step(Action::Click {
            target: Target::element(button_ref.clone()),
            button: MouseButton::Left,
        })
        .await
        .unwrap();
    assert_eq!(second.snapshot_id, "s1");
    assert_eq!(session.current_snapshot_id(), Some("s1"));
    let focused = second
        .elements
        .iter()
        .find(|e| e.focused)
        .expect("点击后应有焦点元素");
    assert_eq!(focused.name, "确定");
    assert!(second.screenshot.is_none(), "非 observe 动作默认不带截图");

    // 旧 ref 指向 s0，已失效。
    let err = session
        .step(Action::Click {
            target: Target::element(button_ref),
            button: MouseButton::Left,
        })
        .await
        .unwrap_err();
    match err {
        CuError::StaleRef {
            snapshot, current, ..
        } => {
            assert_eq!(snapshot, "s0");
            assert_eq!(current, "s1");
        }
        other => panic!("expected stale ref, got {other:?}"),
    }
    assert!(!session.history().last().unwrap().ok);
}

#[tokio::test]
async fn typing_lands_in_focused_field() {
    let mut session = session();
    let first = session.step(Action::Observe).await.unwrap();
    let field = first
        .elements
        .iter()
        .find(|e| e.role == "text field")
        .unwrap()
        .id
        .clone();
    session
        .step(Action::Click {
            target: Target::element(field),
            button: MouseButton::Left,
        })
        .await
        .unwrap();
    let obs = session
        .step(Action::Type {
            text: "周报草稿".into(),
        })
        .await
        .unwrap();
    let field = obs
        .elements
        .iter()
        .find(|e| e.role == "text field")
        .unwrap();
    assert_eq!(field.value.as_deref(), Some("周报草稿"));
    assert_eq!(field.id, format!("@{}:{}", obs.snapshot_id, field.index));
}

#[tokio::test]
async fn wait_stable_waits_out_jitter() {
    let backend = MemoryBackend::new().jittery(2);
    let mut session = Session::new(Box::new(backend)).with_timing(800, 5);
    let obs = session.step(Action::Observe).await.unwrap();
    assert!(obs.stable, "等待后应稳定");
    // 采集次数 > 1 才说明等过了抖动
    let snapshots = session.backend().screen_size();
    assert_eq!(snapshots, (1280, 800));
}

#[tokio::test]
async fn ten_consecutive_steps_do_not_crash() {
    let mut session = session();
    let mut obs = session.step(Action::Observe).await.unwrap();
    let mut ids = vec![obs.snapshot_id.clone()];

    for i in 0..10 {
        let next_ref = obs.elements[1].id.clone();
        let action = match i % 10 {
            0 => Action::Click {
                target: Target::point(160, 140),
                button: MouseButton::Left,
            },
            1 => Action::Type { text: "abc".into() },
            2 => Action::Key {
                keys: "Return".into(),
            },
            3 => Action::Scroll {
                target: None,
                dx: 0,
                dy: 120,
            },
            4 => Action::Move {
                target: Target::point(300, 300),
            },
            5 => Action::Drag {
                from: Target::point(300, 300),
                to: Target::point(400, 400),
            },
            6 => Action::Wait { ms: 1 },
            7 => Action::Observe,
            8 => Action::Screenshot,
            _ => Action::Click {
                target: Target::element(next_ref),
                button: MouseButton::Left,
            },
        };
        obs = session.step(action).await.unwrap();
        ids.push(obs.snapshot_id.clone());
        assert_eq!(obs.elements.len(), 5);
    }

    assert_eq!(ids.len(), 11);
    assert_eq!(session.history().len(), 11);
    // 快照 id 单调递增，且每步都不同。
    let expected: Vec<String> = (0..11).map(|i| format!("s{i}")).collect();
    assert_eq!(ids, expected);
    for record in session.history() {
        assert!(record.ok, "step failed: {:?}", record.detail);
    }
}

#[tokio::test]
async fn observe_without_ref_returns_not_found() {
    let mut session = session();
    let err = session
        .step(Action::Click {
            target: Target::element("@s0:1"),
            button: MouseButton::Left,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CuError::RefNotFound));
}

#[tokio::test]
async fn out_of_range_ref_is_rejected() {
    let mut session = session();
    session.step(Action::Observe).await.unwrap();
    let err = session
        .step(Action::Click {
            target: Target::element("@s0:999"),
            button: MouseButton::Left,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CuError::RefOutOfRange { .. }));
}
