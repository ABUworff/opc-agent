//! 11 个 office MCP 工具的集成测试：真实 JSON-RPC 行协议 + tempfile 落盘。
//!
//! 不 mock 网关：工具直接操作 crates/office/src/engine.rs 的 Gateway，
//! 断言既看工具返回值，也看磁盘上的 .bin / .meta.json。

use base64::Engine as _;
use relay_mcp::McpServer;
use relay_office::mcp::register_tools;
use relay_office::{generate_docx, Gateway, GatewayConfig, ProofKey};
use serde_json::{json, Value};
use std::io::Read;
use std::sync::Arc;
use tempfile::TempDir;

struct Harness {
    server: McpServer,
    root: TempDir,
    _gw: Arc<Gateway>,
}

impl Harness {
    fn new() -> Self {
        let root = tempfile::tempdir().expect("创建临时目录");
        let proof = ProofKey::generate();
        let gw = Arc::new(
            Gateway::with_proof_key(
                GatewayConfig::new(root.path(), proof.to_base64()),
                proof,
            )
            .expect("初始化网关"),
        );
        let mut server = McpServer::new("relay-office-test", "2.0.0");
        register_tools(&mut server, Arc::clone(&gw));
        Self {
            server,
            root,
            _gw: gw,
        }
    }

    /// 走一遍真实 tools/call，返回解析后的业务 JSON。
    fn call(&self, name: &str, arguments: Value) -> Value {
        let line = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments }
        })
        .to_string();
        let response = self
            .server
            .handle_line(&line)
            .unwrap_or_else(|| panic!("{name} 没有响应"));
        let result = &response["result"];
        assert_eq!(
            result["isError"], false,
            "{name} 应成功：{}",
            result["content"][0]["text"]
        );
        serde_json::from_str(
            result["content"][0]["text"]
                .as_str()
                .expect("工具结果应是文本"),
        )
        .expect("工具结果应是 JSON")
    }

    fn call_err(&self, name: &str, arguments: Value) -> String {
        let line = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments }
        })
        .to_string();
        let response = self
            .server
            .handle_line(&line)
            .unwrap_or_else(|| panic!("{name} 没有响应"));
        let result = &response["result"];
        assert_eq!(result["isError"], true, "{name} 应该失败：{result}");
        result["content"][0]["text"]
            .as_str()
            .expect("错误应是文本")
            .to_string()
    }
}

#[test]
fn mcp_exposes_eleven_office_tools() {
    let h = Harness::new();
    assert_eq!(h.server.tool_count(), 11, "office MCP 应有 11 个工具");

    let response = h
        .server
        .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
        .expect("tools/list 应有响应");
    let mut got: Vec<String> = response["result"]["tools"]
        .as_array()
        .expect("tools 应是数组")
        .iter()
        .map(|tool| tool["name"].as_str().expect("name").to_string())
        .collect();
    got.sort();

    let mut want: Vec<String> = [
        "office.list",
        "office.info",
        "office.read",
        "office.create_docx",
        "office.create_xlsx",
        "office.put",
        "office.fill_template",
        "office.formula",
        "office.lock",
        "office.unlock",
        "office.kind",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    want.sort();
    assert_eq!(got, want);
}

#[test]
fn mcp_create_read_put_lock_unlock_chain() {
    let h = Harness::new();

    // create_docx → 返回元数据 + 真实落盘
    let created = h.call(
        "office.create_docx",
        json!({
            "id": "doc1",
            "name": "周报.docx",
            "title": "周报",
            "paragraphs": ["本周完成 office 测试", "下周继续"]
        }),
    );
    assert_eq!(created["file"]["name"], "周报.docx");
    assert!(created["bytes"].as_u64().unwrap() > 0);
    assert!(h.root.path().join("doc1.bin").exists(), "内容文件必须落盘");
    let meta: Value = serde_json::from_str(
        &std::fs::read_to_string(h.root.path().join("doc1.meta.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(meta["name"], "周报.docx");

    // read
    let read = h.call("office.read", json!({ "id": "doc1" }));
    assert!(
        read["text"].as_str().unwrap().contains("本周完成 office 测试"),
        "{read}"
    );
    assert!(read["chars"].as_u64().unwrap() > 0, "chars 应是完整字符数");

    // info
    let info = h.call("office.info", json!({ "id": "doc1" }));
    assert_eq!(info["base_file_name"], "周报.docx");
    assert_eq!(info["can_write"], true);

    // put（用 base64 写入新的 docx，内容可被 read 读回）
    let docx2 = generate_docx("第二版", &["更新后的内容".to_string()]).unwrap();
    let b64 = base64::engine::general_purpose::STANDARD.encode(&docx2);
    let put = h.call("office.put", json!({ "id": "doc1", "base64": b64 }));
    assert_eq!(put["bytes"].as_u64().unwrap(), docx2.len() as u64);
    assert!(h.call("office.read", json!({ "id": "doc1" }))["text"]
        .as_str()
        .unwrap()
        .contains("更新后的内容"));

    // lock → 返回 relay-<ts>
    let lock = h.call("office.lock", json!({ "id": "doc1" }));
    let lock_id = lock["lock_id"].as_str().expect("lock_id").to_string();
    assert!(lock_id.starts_with("relay-"), "{lock_id}");
    let meta: Value = serde_json::from_str(
        &std::fs::read_to_string(h.root.path().join("doc1.meta.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(meta["lock_id"], lock_id.as_str(), "锁必须落盘");

    // 锁下写入必须失败；带 name 也不能绕过（旧实现会重建文件清锁）
    let err = h.call_err("office.put", json!({ "id": "doc1", "base64": b64 }));
    assert!(err.contains("锁冲突"), "锁下写入应报锁冲突：{err}");
    let err = h.call_err(
        "office.put",
        json!({ "id": "doc1", "text": "绕过", "name": "改名.docx" }),
    );
    assert!(err.contains("锁冲突"), "带 name 也不能绕过锁：{err}");

    // 带正确 lock_id 写入成功，unlock 后普通写入恢复
    h.call(
        "office.put",
        json!({ "id": "doc1", "base64": b64, "lock_id": lock_id }),
    );
    let unlocked = h.call("office.unlock", json!({ "id": "doc1", "lock_id": lock_id }));
    assert_eq!(unlocked["ok"], true);
    h.call("office.put", json!({ "id": "doc1", "base64": b64 }));

    // 不存在的文件：info/read 都应是业务错误（不是 panic）
    assert!(h
        .call_err("office.info", json!({ "id": "nope" }))
        .contains("未找到"));
}

#[test]
fn mcp_xlsx_formula_template_kind_and_sorted_list() {
    let h = Harness::new();

    // create_xlsx（id 故意用 z 开头，方便验证 list 排序）
    let created = h.call(
        "office.create_xlsx",
        json!({
            "id": "zzz",
            "name": "数据.xlsx",
            "sheet": "数据",
            "headers": ["姓名", "分数"],
            "rows": [["张三", "95"]]
        }),
    );
    assert_eq!(created["file"]["name"], "数据.xlsx");

    // formula 写进 sheet1.xml
    h.call(
        "office.formula",
        json!({ "id": "zzz", "cell": "B5", "formula": "SUM(B2:B2)" }),
    );
    let bytes = std::fs::read(h.root.path().join("zzz.bin")).unwrap();
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
    let mut xml = String::new();
    archive
        .by_name("xl/worksheets/sheet1.xml")
        .expect("公式表应存在")
        .read_to_string(&mut xml)
        .unwrap();
    assert!(xml.contains("<f>SUM(B2:B2)</f>"), "{xml}");

    // fill_template（template_base64 走新建分支）
    let tpl = generate_docx("合同", &["甲方：{{party}}".to_string()]).unwrap();
    let tpl_b64 = base64::engine::general_purpose::STANDARD.encode(&tpl);
    let filled = h.call(
        "office.fill_template",
        json!({
            "id": "tpl1",
            "template_base64": tpl_b64,
            "name": "合同.docx",
            "values": { "party": "腾讯科技" }
        }),
    );
    assert!(filled["bytes"].as_u64().unwrap() > 0);
    let text = h.call("office.read", json!({ "id": "tpl1" }))["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(text.contains("腾讯科技"), "{text}");
    assert!(!text.contains("{{party}}"), "{text}");

    // kind
    for (name, kind) in [
        ("a.docx", "Docx"),
        ("a.xlsx", "Xlsx"),
        ("a.pptx", "Pptx"),
        ("a.txt", "Unknown"),
    ] {
        assert_eq!(
            h.call("office.kind", json!({ "name": name }))["kind"],
            kind,
            "{name}"
        );
    }

    // list：按 id 升序（tpl1 < zzz，尽管 zzz 创建更早）
    let list = h.call("office.list", json!({}));
    let ids: Vec<&str> = list["files"]
        .as_array()
        .expect("files")
        .iter()
        .map(|f| f["id"].as_str().expect("id"))
        .collect();
    assert_eq!(ids, vec!["tpl1", "zzz"], "office.list 应按 id 排序");
}
