//! 把 WOPI 文档网关注册成 MCP 工具，供 Agent 创建/读取/编辑 Office 文件。

use crate::doc::{self, DocumentKind};
use crate::engine::Gateway;
use base64::Engine as _;
use relay_mcp::{get_i64, get_str, McpServer, Tool};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;

fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(s.trim())
        .map_err(|e| format!("base64 解码失败：{e}"))
}

pub fn register_tools(server: &mut McpServer, gateway: Arc<Gateway>) {
    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.list",
            "列出网关里已登记的文件（id/名称/大小/版本/是否加锁）。",
            json!({ "type": "object", "properties": {} }),
            move |_| Ok(json!({ "files": gw.list_files() })),
        ));
    }

    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.info",
            "读取 WOPI CheckFileInfo：名称、大小、版本、可编辑性、最后修改时间。",
            json!({ "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] }),
            move |args| {
                let info = gw.check_file_info(get_str(args, "id", "")).map_err(|e| e.to_string())?;
                serde_json::to_value(info).map_err(|e| e.to_string())
            },
        ));
    }

    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.read",
            "提取 Word/Excel/PPT 的纯文本（docx/xlsx/pptx）。",
            json!({
                "type": "object",
                "properties": { "id": { "type": "string" }, "max_chars": { "type": "integer" } },
                "required": ["id"]
            }),
            move |args| {
                let text = gw
                    .capability_extract(get_str(args, "id", ""))
                    .map_err(|e| e.to_string())?;
                let max = get_i64(args, "max_chars", 20000).max(0) as usize;
                let clipped: String = text.chars().take(max).collect();
                Ok(json!({ "text": clipped, "chars": text.chars().count() }))
            },
        ));
    }

    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.create_docx",
            "生成一个 docx（标题 + 段落）并登记到网关。",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" }, "name": { "type": "string" },
                    "title": { "type": "string" },
                    "paragraphs": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["id", "title"]
            }),
            move |args| {
                let title = get_str(args, "title", "");
                let paragraphs: Vec<String> = args
                    .get("paragraphs")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                    .unwrap_or_default();
                let bytes = doc::generate_docx(title, &paragraphs).map_err(|e| e.to_string())?;
                let name = args
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("{title}.docx"));
                let id = get_str(args, "id", "doc1");
                let file = gw.create_file(id, &name, &bytes).map_err(|e| e.to_string())?;
                Ok(json!({ "file": file, "bytes": bytes.len() }))
            },
        ));
    }

    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.create_xlsx",
            "生成一个 xlsx（表名 + 表头 + 数据行）并登记到网关。",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" }, "name": { "type": "string" },
                    "sheet": { "type": "string" },
                    "headers": { "type": "array", "items": { "type": "string" } },
                    "rows": { "type": "array", "items": { "type": "array", "items": { "type": "string" } } }
                },
                "required": ["id"]
            }),
            move |args| {
                let sheet = args.get("sheet").and_then(Value::as_str).unwrap_or("Sheet1");
                let headers: Vec<String> = args
                    .get("headers")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                    .unwrap_or_default();
                let rows: Vec<Vec<String>> = args
                    .get("rows")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_array)
                            .map(|row| {
                                row.iter()
                                    .map(|v| match v {
                                        Value::String(s) => s.clone(),
                                        other => other.to_string(),
                                    })
                                    .collect()
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let bytes = doc::generate_xlsx(sheet, &headers, &rows).map_err(|e| e.to_string())?;
                let name = args
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("{sheet}.xlsx"));
                let id = get_str(args, "id", "sheet1");
                let file = gw.create_file(id, &name, &bytes).map_err(|e| e.to_string())?;
                Ok(json!({ "file": file, "bytes": bytes.len() }))
            },
        ));
    }

    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.put",
            "覆盖写入文件内容。传 base64 或纯文本；已加锁时需 lock_id。",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" }, "base64": { "type": "string" },
                    "text": { "type": "string" }, "lock_id": { "type": "string" },
                    "name": { "type": "string" }
                },
                "required": ["id"]
            }),
            move |args| {
                let id = get_str(args, "id", "");
                let bytes = if let Some(b) = args.get("base64").and_then(Value::as_str) {
                    b64_decode(b)?
                } else if let Some(t) = args.get("text").and_then(Value::as_str) {
                    t.as_bytes().to_vec()
                } else {
                    return Err("需要 base64 或 text 之一".into());
                };
                // 只在文件不存在时创建：旧实现只要传 name 就重建文件（顺带清掉锁），
                // 等于用 name 绕过 X-WOPI-Lock。已存在的文件必须走 put_file 的锁校验。
                if gw.check_file_info(id).is_err() {
                    let name = args
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("untitled.bin");
                    gw.create_file(id, name, &bytes).map_err(|e| e.to_string())?;
                }
                let lock = args.get("lock_id").and_then(Value::as_str);
                let file = gw.put_file(id, &bytes, lock).map_err(|e| e.to_string())?;
                Ok(json!({ "file": file, "bytes": bytes.len() }))
            },
        ));
    }

    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.fill_template",
            "把 docx/xlsx/pptx 里的 {{key}} 占位符替换为 values。",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" }, "template_base64": { "type": "string" },
                    "name": { "type": "string" }, "values": { "type": "object", "additionalProperties": { "type": "string" } }
                },
                "required": ["id", "values"]
            }),
            move |args| {
                let id = get_str(args, "id", "");
                let template = if let Some(b) = args.get("template_base64").and_then(Value::as_str) {
                    b64_decode(b)?
                } else {
                    gw.get_bytes(id).map_err(|e| e.to_string())?
                };
                let mut values = BTreeMap::new();
                if let Some(map) = args.get("values").and_then(Value::as_object) {
                    for (k, v) in map {
                        values.insert(k.clone(), v.as_str().unwrap_or_default().to_string());
                    }
                }
                let name = args.get("name").and_then(Value::as_str).unwrap_or("template.docx");
                let bytes = doc::fill_template(&template, name, &values).map_err(|e| e.to_string())?;
                // 已存在则按普通写入（尊重锁），不存在才新建，避免重建时清锁。
                let file = if gw.check_file_info(id).is_ok() {
                    gw.put_file(id, &bytes, None).map_err(|e| e.to_string())?
                } else {
                    gw.create_file(id, name, &bytes).map_err(|e| e.to_string())?
                };
                Ok(json!({ "file": file, "bytes": bytes.len() }))
            },
        ));
    }

    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.formula",
            "给 xlsx 的某个单元格写公式（如 SUM(A1:A9)）。",
            json!({
                "type": "object",
                "properties": { "id": { "type": "string" }, "cell": { "type": "string" }, "formula": { "type": "string" } },
                "required": ["id", "cell", "formula"]
            }),
            move |args| {
                let id = get_str(args, "id", "");
                let xlsx = gw.get_bytes(id).map_err(|e| e.to_string())?;
                let bytes = doc::write_formula(&xlsx, get_str(args, "cell", "A1"), get_str(args, "formula", ""))
                    .map_err(|e| e.to_string())?;
                let file = gw.put_file(id, &bytes, None).map_err(|e| e.to_string())?;
                Ok(json!({ "file": file, "bytes": bytes.len() }))
            },
        ));
    }

    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.lock",
            "给文件加锁，返回 lock_id（后续写入需携带）。",
            json!({ "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] }),
            move |args| {
                let id = get_str(args, "id", "");
                let lock = format!("relay-{}", crate::engine::Gateway::now_secs_public());
                gw.lock(id, &lock).map_err(|e| e.to_string())?;
                Ok(json!({ "lock_id": lock }))
            },
        ));
    }

    {
        let gw = Arc::clone(&gateway);
        server.register(Tool::new(
            "office.unlock",
            "解除文件锁。",
            json!({
                "type": "object",
                "properties": { "id": { "type": "string" }, "lock_id": { "type": "string" } },
                "required": ["id", "lock_id"]
            }),
            move |args| {
                gw.unlock(get_str(args, "id", ""), get_str(args, "lock_id", ""))
                    .map_err(|e| e.to_string())?;
                Ok(json!({ "ok": true }))
            },
        ));
    }

    {
        server.register(Tool::new(
            "office.kind",
            "按文件名判断文档类型（docx/xlsx/pptx）。",
            json!({ "type": "object", "properties": { "name": { "type": "string" } }, "required": ["name"] }),
            move |args| {
                let kind: DocumentKind = DocumentKind::from_name(get_str(args, "name", ""));
                Ok(json!({ "kind": format!("{kind:?}") }))
            },
        ));
    }
}
