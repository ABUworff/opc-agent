use relay_design::layout::{auto_layout, CanvasEdge, CanvasNode};
use relay_design::rules::{check_html, contrast_ratio, DesignTokens};
use relay_design::service::DesignService;
use relay_design::templates::{find_template, import_template_json, render_template, scan_text};
use std::collections::HashMap;

fn node(id: &str, kind: &str, x: f64, y: f64) -> CanvasNode {
    CanvasNode {
        id: id.into(),
        kind: kind.into(),
        x,
        y,
        w: 300.0,
        h: 200.0,
    }
}

#[test]
fn layout_is_deterministic_and_clustered() {
    let nodes = vec![node("a", "design", 0.0, 0.0), node("b", "html", 9.0, 9.0)];
    let edges = vec![CanvasEdge {
        from: "a".into(),
        to: "b".into(),
    }];
    let first = auto_layout(&nodes, &edges, "semantic");
    let second = auto_layout(&nodes, &edges, "semantic");
    let a = first.moves.iter().find(|m| m.node_id == "a").unwrap();
    let b = first.moves.iter().find(|m| m.node_id == "b").unwrap();
    assert_eq!((a.to.x, a.to.y), (40.0, 40.0));
    assert_eq!((b.to.x, b.to.y), (372.0, 40.0));
    assert_eq!(first.partitions.len(), 1);
    assert_eq!(first.partitions[0].node_ids, vec!["a", "b"]);
    assert_eq!(format!("{:?}", first.moves), format!("{:?}", second.moves));
}

#[test]
fn layout_splits_disconnected_components() {
    let nodes = vec![node("a", "design", 0.0, 0.0), node("b", "html", 0.0, 0.0)];
    let result = auto_layout(&nodes, &[], "semantic");
    assert_eq!(result.partitions.len(), 2);
    // 两个簇按 sqrt(2) 向上取整 = 2 列排布
    assert_eq!(result.partitions[0].bounds.x, 20.0);
    assert_eq!(result.partitions[1].bounds.x, 740.0);
}

#[test]
fn template_renders_slots_golden() {
    let tpl = find_template("tpl-report").unwrap();
    let mut values = HashMap::new();
    values.insert("background".to_string(), "本季度增长".to_string());
    values.insert("body".to_string(), "三条主线".to_string());
    values.insert("conclusion".to_string(), "继续投入".to_string());
    let rendered = render_template(&tpl, &values);
    let expected = "# 工作报告\n\n## 背景\n本季度增长\n\n## 正文\n三条主线\n\n## 结论\n继续投入\n";
    assert_eq!(rendered, expected);
    // 缺少槽位时保留占位符
    let partial = render_template(&tpl, &HashMap::new());
    assert!(partial.contains("{{background}}"));
}

#[test]
fn template_import_rejects_scripts() {
    let good = r##"{"id":"c1","kind":"html","name":"社区模板","scenario":"测试","tags":[],"author":"u","license":"CC","source":"community","version":"1.0.0","preview":"<h1>ok</h1>","structure":"# ok","slots":[]}"##;
    assert!(import_template_json(good).is_ok());
    let bad = r##"{"id":"c2","kind":"html","name":"坏模板","scenario":"x","tags":[],"author":"u","license":"CC","source":"community","version":"1.0.0","preview":"<script>alert(1)</script>","structure":"x","slots":[]}"##;
    assert!(import_template_json(bad)
        .unwrap_err()
        .contains("安全扫描拒绝"));
    assert!(scan_text("eval(1)").is_some());
    assert!(scan_text("AutoOpen").is_some());
    assert!(scan_text("<p>safe</p>").is_none());
}

#[test]
fn design_tokens_validate_page() {
    let tokens = DesignTokens::default();
    let good = r##"<h2>标题</h2><p style="font-size:16px;padding:24px;color:#e6e9ef">正文</p><img src="a.png" alt="图">"##;
    assert!(
        check_html(good, &tokens).is_empty(),
        "{:?}",
        check_html(good, &tokens)
    );

    let bad = r##"<h3>跳级</h3><p style="font-size:13px;margin:7px;color:#123456">x</p><img src="b.png">"##;
    let violations = check_html(bad, &tokens);
    let rules: Vec<&str> = violations.iter().map(|v| v.rule.as_str()).collect();
    assert!(rules.contains(&"color.off-palette"));
    assert!(rules.contains(&"type.off-scale"));
    assert!(rules.contains(&"spacing.off-grid"));
    assert!(rules.contains(&"a11y.image-alt"));

    let ratio = contrast_ratio("#000000", "#ffffff").unwrap();
    assert!((ratio - 21.0).abs() < 0.01);
}

#[test]
fn landing_page_is_deterministic() {
    let service = DesignService::default();
    let sections = vec![
        ("能力".to_string(), "跨设备接力".to_string()),
        ("安全".to_string(), "用户租约优先".to_string()),
    ];
    let a = service.landing_page("Relay", "人机共享工作台", &sections);
    let b = service.landing_page("Relay", "人机共享工作台", &sections);
    assert_eq!(a, b);
    assert!(a.contains("--accent:#6ee7b7"));
    assert!(a.contains("<h2>能力</h2>"));
}
