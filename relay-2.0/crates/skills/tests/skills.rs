use relay_skills::service::zip_entries;
use relay_skills::{read_zip, safe_zip_name, PluginService, SkillManifest, SkillRegistry};
use std::io::Write;
use tempfile::tempdir;

fn manifest_json(skills: &str) -> String {
    format!(
        r#"{{"id":"relay.demo","version":"0.1.0","name":"演示插件","description":"测试用","author":"you","license":"MIT","relayVersion":">=1.0.0","tools":[{{"name":"hello.echo","desc":"回显","args":"text"}}],"skills":{skills},"resources":[]}}"#
    )
}

fn plugin_zip(extra: &[(&str, &[u8])]) -> Vec<u8> {
    let skill = r#"[{"id":"relay.hello","version":"0.1.0","name":"Hello","description":"写一句话","author":"you","license":"MIT","prompt":"写「{{input.text}}」","steps":[{"tool":"canvas.addNode","args":{"label":"{{input.text}}"},"note":"建卡"}],"source":"community"}]"#;
    let mut entries: Vec<(&str, Vec<u8>)> =
        vec![("plugin.json", manifest_json(skill).into_bytes())];
    for (name, data) in extra {
        entries.push((name, data.to_vec()));
    }
    zip_entries(&entries).unwrap()
}

#[test]
fn installs_declarative_plugin_and_lists_it() {
    let dir = tempdir().unwrap();
    let mut service = PluginService::new(dir.path());
    let buf = plugin_zip(&[("skills/hello.md", b"# Hello\n")]);
    let result = service.install_zip(&buf);
    assert!(result.ok, "{:?}", result.detail);
    assert_eq!(result.id.as_deref(), Some("relay.demo"));

    let list = service.list();
    assert_eq!(list.len(), 1);
    assert!(list[0].enabled);
    assert_eq!(list[0].tools, 1);
    assert_eq!(list[0].skills, 1);

    let skills = service.skills_of(true);
    assert_eq!(skills.len(), 1);
    assert_eq!(skills[0].id, "relay.hello");
    assert_eq!(skills[0].source, "community");

    assert!(service.enable("relay.demo", false));
    assert!(!service.list()[0].enabled);
    assert!(service.skills_of(true).is_empty());

    assert!(service.uninstall("relay.demo"));
    assert!(service.list().is_empty());
    assert!(service
        .events()
        .iter()
        .any(|e| e.kind == "plugin.uninstalled"));
}

#[test]
fn rejects_plugin_with_script_or_entry() {
    let dir = tempdir().unwrap();
    let mut service = PluginService::new(dir.path());
    let bad = plugin_zip(&[("skills/evil.md", b"<script>alert(1)</script>")]);
    let result = service.install_zip(&bad);
    assert!(!result.ok);
    assert!(result.detail.unwrap().contains("script"));

    let with_entry = r#"{"id":"relay.entry","version":"1.0.0","name":"入口插件","description":"x","author":"u","license":"MIT","relayVersion":">=1","entry":"index.js"}"#;
    let buf = zip_entries(&[("plugin.json", with_entry.as_bytes().to_vec())]).unwrap();
    let result = service.install_zip(&buf);
    assert!(!result.ok);
    assert!(result.detail.unwrap().contains("不执行插件代码"));
}

#[test]
fn zip_slip_and_invalid_zip_rejected() {
    assert!(safe_zip_name("../evil.sh").is_err());
    assert!(safe_zip_name("/etc/passwd").is_err());
    assert!(safe_zip_name("plugin/skills/a.md").is_ok());
    assert!(read_zip(b"not a zip").is_err());

    // 手工构造一个带 ../ 条目的 zip。
    let mut buffer = Vec::new();
    {
        let cursor = std::io::Cursor::new(&mut buffer);
        let mut writer = zip::ZipWriter::new(cursor);
        writer
            .start_file("../evil.txt", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"bad").unwrap();
        writer.finish().unwrap();
    }
    assert!(read_zip(&buffer).is_err());
}

#[test]
fn skill_registry_renders_prompt_and_steps() {
    let mut registry = SkillRegistry::new();
    registry.register(SkillManifest {
        id: "relay.hello".into(),
        prompt: "写「{{input.text}}」".into(),
        steps: vec![relay_skills::SkillStep {
            tool: "canvas.addNode".into(),
            args: serde_json::json!({ "label": "{{input.text}}", "kind": "mind" }),
            note: "for {{input.text}}".into(),
        }],
        ..Default::default()
    });
    let input = serde_json::json!({ "text": "周报" });
    assert_eq!(
        registry.render_prompt("relay.hello", &input).as_deref(),
        Some("写「周报」")
    );
    let steps = registry.steps_for("relay.hello", &input).unwrap();
    assert_eq!(steps[0].args["label"], "周报");
    assert_eq!(steps[0].args["kind"], "mind");
    assert_eq!(steps[0].note, "for 周报");
}

#[test]
fn export_dev_template_is_installable() {
    let dir = tempdir().unwrap();
    let mut service = PluginService::new(dir.path());
    let zip = service.export_dev_template().unwrap();
    let entries = read_zip(&zip).unwrap();
    assert!(entries.iter().any(|e| e.name == "plugin.json"));
    let result = service.install_zip(&zip);
    assert!(result.ok, "{:?}", result.detail);
    assert_eq!(result.id.as_deref(), Some("relay.hello-world"));
}
