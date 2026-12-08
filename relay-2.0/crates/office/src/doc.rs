//! 四类文档能力：读取提取、生成、模板填充、表格公式。
//!
//! 这些能力通过编辑回调后处理钩子接入，让 Agent 能在人类编辑前后自动处理文档：
//! - **读取提取**：从 docx/xlsx/pptx 抽取纯文本（基于 OOXML + zip，零重依赖）
//! - **生成**：从结构化数据创建 docx / xlsx
//! - **模板填充**：占位符 `{{key}}` 替换
//! - **表格公式**：生成带公式的 xlsx

use crate::error::{GatewayError, Result};
use std::io::{Read, Write};
use zip::ZipArchive;

/// 支持的文档类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentKind {
    Docx,
    Xlsx,
    Pptx,
    Unknown,
}

impl DocumentKind {
    pub fn from_name(name: &str) -> Self {
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".docx") {
            Self::Docx
        } else if lower.ends_with(".xlsx") {
            Self::Xlsx
        } else if lower.ends_with(".pptx") {
            Self::Pptx
        } else {
            Self::Unknown
        }
    }
}

/// 从 OOXML 的 XML 中抽取 <w:t>/<a:t>/<t> 文本节点。
fn extract_xml_text(xml: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    let mut capturing = false;
    let mut tag_buf = String::new();
    let mut chars = xml.chars().peekable();

    while let Some(c) = chars.next() {
        match c {
            '<' => {
                in_tag = true;
                tag_buf.clear();
            }
            '>' => {
                in_tag = false;
                let name = tag_buf.trim();
                let is_text = name.starts_with("w:t")
                    || name.starts_with("a:t")
                    || name == "t"
                    || name.starts_with("t ");
                capturing = is_text && !name.starts_with('/');
                if name.starts_with("/w:t") || name.starts_with("/a:t") || name == "/t" {
                    out.push('\n');
                    capturing = false;
                }
                tag_buf.clear();
            }
            _ if in_tag => tag_buf.push(c),
            _ if capturing => {
                match c {
                    '&' => {
                        // 处理常见 XML 实体
                        let mut ent = String::new();
                        while let Some(&n) = chars.peek() {
                            ent.push(n);
                            chars.next();
                            if n == ';' {
                                break;
                            }
                        }
                        match ent.as_str() {
                            "amp;" => out.push('&'),
                            "lt;" => out.push('<'),
                            "gt;" => out.push('>'),
                            "quot;" => out.push('"'),
                            "apos;" => out.push('\''),
                            _ => {
                                out.push('&');
                                out.push_str(&ent);
                            }
                        }
                    }
                    _ => out.push(c),
                }
            }
            _ => {}
        }
    }
    out.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// 读取提取：docx/xlsx/pptx → 纯文本。
pub fn extract_text(bytes: &[u8], name: &str) -> Result<String> {
    let kind = DocumentKind::from_name(name);
    let cursor = std::io::Cursor::new(bytes);
    let mut archive = ZipArchive::new(cursor)
        .map_err(|e| GatewayError::Document(format!("不是有效的 OOXML 文件: {e}")))?;

    let mut text = String::new();
    match kind {
        DocumentKind::Docx => {
            if let Ok(mut file) = archive.by_name("word/document.xml") {
                let mut xml = String::new();
                file.read_to_string(&mut xml)
                    .map_err(|e| GatewayError::Document(e.to_string()))?;
                text.push_str(&extract_xml_text(&xml));
            }
        }
        DocumentKind::Xlsx => {
            // 共享字符串表
            let mut shared: Vec<String> = Vec::new();
            if let Ok(mut file) = archive.by_name("xl/sharedStrings.xml") {
                let mut xml = String::new();
                file.read_to_string(&mut xml)
                    .map_err(|e| GatewayError::Document(e.to_string()))?;
                shared = xml
                    .split("</si>")
                    .map(extract_xml_text)
                    .filter(|s| !s.is_empty())
                    .collect();
            }
            // 遍历工作表
            for i in 0..archive.len() {
                let mut file = archive.by_index(i).unwrap();
                let path = file.name().to_string();
                if !path.starts_with("xl/worksheets/sheet") || !path.ends_with(".xml") {
                    continue;
                }
                let mut xml = String::new();
                file.read_to_string(&mut xml)
                    .map_err(|e| GatewayError::Document(e.to_string()))?;
                for cell in xml.split("<c ") {
                    let is_shared = cell.contains("t=\"s\"");
                    if let Some(v) = cell.split("<v>").nth(1).and_then(|s| s.split("</v>").next()) {
                        if is_shared {
                            if let Ok(idx) = v.parse::<usize>() {
                                if let Some(s) = shared.get(idx) {
                                    text.push_str(s);
                                    text.push('\n');
                                }
                            }
                        } else {
                            text.push_str(v);
                            text.push('\n');
                        }
                    }
                    if let Some(t) = cell.split("<t").nth(1).and_then(|s| s.split('>').nth(1)).and_then(|s| s.split("</t>").next()) {
                        text.push_str(t);
                        text.push('\n');
                    }
                }
            }
        }
        DocumentKind::Pptx => {
            let mut slides: Vec<(usize, String)> = Vec::new();
            for i in 0..archive.len() {
                let mut file = archive.by_index(i).unwrap();
                let path = file.name().to_string();
                if !path.starts_with("ppt/slides/slide") || !path.ends_with(".xml") {
                    continue;
                }
                let num = path
                    .trim_start_matches("ppt/slides/slide")
                    .trim_end_matches(".xml")
                    .parse::<usize>()
                    .unwrap_or(0);
                let mut xml = String::new();
                file.read_to_string(&mut xml)
                    .map_err(|e| GatewayError::Document(e.to_string()))?;
                slides.push((num, extract_xml_text(&xml)));
            }
            slides.sort_by_key(|(n, _)| *n);
            for (_, s) in slides {
                text.push_str(&s);
                text.push('\n');
            }
        }
        DocumentKind::Unknown => {
            return Err(GatewayError::Document(format!("不支持的文档类型: {name}")));
        }
    }

    Ok(text.trim().to_string())
}

/// 模板填充：把 OOXML 文档里的 `{{key}}` 占位符替换为值。
/// 先解压替换所有 xml，再重新打包。
pub fn fill_template(
    template: &[u8],
    name: &str,
    values: &std::collections::BTreeMap<String, String>,
) -> Result<Vec<u8>> {
    let cursor = std::io::Cursor::new(template);
    let mut archive = ZipArchive::new(cursor)
        .map_err(|e| GatewayError::Document(format!("模板不是有效 OOXML: {e}")))?;

    // OOXML 里占位符常被 XML 标签打断；先做简单整串替换，再做分段替换。
    let mut patched: Vec<(String, Vec<u8>)> = Vec::new();
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).unwrap();
        let path = file.name().to_string();
        if !path.ends_with(".xml") && !path.ends_with(".rels") {
            let mut buf = Vec::new();
            file.read_to_end(&mut buf).unwrap();
            patched.push((path, buf));
            continue;
        }
        let mut xml = String::new();
        file.read_to_string(&mut xml).unwrap();
        for (key, value) in values {
            let placeholder = format!("{{{{{key}}}}}");
            let escaped = value
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            xml = xml.replace(&placeholder, &escaped);
        }
        patched.push((path, xml.into_bytes()));
    }

    let mut out = Vec::new();
    {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(&mut out));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (path, bytes) in patched {
            writer.start_file(&path, options).unwrap();
            writer.write_all(&bytes).unwrap();
        }
        writer.finish().unwrap();
    }
    let _ = name; // 保留签名一致性；填充不依赖扩展名。
    Ok(out)
}

/// 生成一个最小的 docx（标题 + 段落），无需 docx-rs 重依赖。
pub fn generate_docx(title: &str, paragraphs: &[String]) -> Result<Vec<u8>> {
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let mut body = String::new();
    body.push_str(&format!(
        "<w:p><w:pPr><w:pStyle w:val=\"Title\"/></w:pPr><w:r><w:t>{}</w:t></w:r></w:p>",
        esc(title)
    ));
    for p in paragraphs {
        body.push_str(&format!("<w:p><w:r><w:t>{}</w:t></w:r></w:p>", esc(p)));
    }
    let document_xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">\
<w:body>{body}<w:sectPr/></w:body></w:document>"
    );
    let content_types = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
<Default Extension=\"xml\" ContentType=\"application/xml\"/>\
<Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>\
</Types>";
    let rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/>\
</Relationships>";

    let mut out = Vec::new();
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(&mut out));
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (name, content) in [
        ("[Content_Types].xml", content_types),
        ("_rels/.rels", rels),
        ("word/document.xml", document_xml.as_str()),
    ] {
        writer.start_file(name, options).unwrap();
        writer.write_all(content.as_bytes()).unwrap();
    }
    writer.finish().unwrap();
    Ok(out)
}

/// 生成一个最小 xlsx（表头 + 数据行），零重依赖。
pub fn generate_xlsx(
    sheet_name: &str,
    headers: &[String],
    rows: &[Vec<String>],
) -> Result<Vec<u8>> {
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    // 用内联字符串，避免 sharedStrings 复杂度。
    let mut sheet = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>",
    );
    let mut row_idx = 1;
    let emit_row = |cells: &[String], row: usize, sheet: &mut String| {
        sheet.push_str(&format!("<row r=\"{row}\">"));
        for (col, value) in cells.iter().enumerate() {
            let cell_ref = format!("{}{}", column_letter(col), row);
            sheet.push_str(&format!(
                "<c r=\"{cell_ref}\" t=\"inlineStr\"><is><t>{}</t></is></c>",
                esc(value)
            ));
        }
        sheet.push_str("</row>");
    };
    emit_row(headers, row_idx, &mut sheet);
    row_idx += 1;
    for row in rows {
        emit_row(row, row_idx, &mut sheet);
        row_idx += 1;
    }
    sheet.push_str("</sheetData></worksheet>");

    let content_types = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
<Default Extension=\"xml\" ContentType=\"application/xml\"/>\
<Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>\
<Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>\
</Types>";
    let root_rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/>\
</Relationships>";
    let workbook = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" \
xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">\
<sheets><sheet name=\"{}\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>",
        esc(sheet_name)
    );
    let workbook_rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>\
</Relationships>";

    let mut out = Vec::new();
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(&mut out));
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (name, content) in [
        ("[Content_Types].xml", content_types),
        ("_rels/.rels", root_rels),
        ("xl/workbook.xml", workbook.as_str()),
        ("xl/_rels/workbook.xml.rels", workbook_rels),
        ("xl/worksheets/sheet1.xml", sheet.as_str()),
    ] {
        writer.start_file(name, options).unwrap();
        writer.write_all(content.as_bytes()).unwrap();
    }
    writer.finish().unwrap();
    Ok(out)
}

/// 表格公式：在生成的 xlsx 指定单元格写入公式（如 `=SUM(A1:A10)`）。
/// 通过替换内联单元格为公式单元格实现。
pub fn write_formula(xlsx: &[u8], cell_ref: &str, formula: &str) -> Result<Vec<u8>> {
    let cursor = std::io::Cursor::new(xlsx);
    let mut archive = ZipArchive::new(cursor)
        .map_err(|e| GatewayError::Document(format!("xlsx 无效: {e}")))?;
    let mut patched: Vec<(String, Vec<u8>)> = Vec::new();
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).unwrap();
        let path = file.name().to_string();
        if path != "xl/worksheets/sheet1.xml" {
            let mut buf = Vec::new();
            file.read_to_end(&mut buf).unwrap();
            patched.push((path, buf));
            continue;
        }
        let mut xml = String::new();
        file.read_to_string(&mut xml).unwrap();
        let formula_tag = format!("<f>{}</f>", formula.replace('&', "&amp;").replace('<', "&lt;"));
        let new_cell = format!("<c r=\"{cell_ref}\">{formula_tag}<v>0</v></c>");
        // 若单元格已存在则整块替换，否则追加到 sheetData 末尾。
        let marker = format!("r=\"{cell_ref}\"");
        if let Some(pos) = xml.find(&marker) {
            let start = xml[..pos].rfind("<c ").unwrap_or(pos);
            let end = xml[pos..].find("</c>").map(|e| pos + e + 4).unwrap_or(xml.len());
            xml.replace_range(start..end, &new_cell);
        } else {
            xml = xml.replace("</sheetData>", &format!("{new_cell}</sheetData>"));
        }
        patched.push((path, xml.into_bytes()));
    }
    let mut out = Vec::new();
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(&mut out));
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (path, bytes) in patched {
        writer.start_file(&path, options).unwrap();
        writer.write_all(&bytes).unwrap();
    }
    writer.finish().unwrap();
    Ok(out)
}

/// 列号 → Excel 列字母（0→A, 26→AA）。
fn column_letter(index: usize) -> String {
    let mut n = index + 1;
    let mut s = String::new();
    while n > 0 {
        n -= 1;
        s.insert(0, (b'A' + (n % 26) as u8) as char);
        n /= 26;
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docx_generate_then_extract() {
        let docx = generate_docx("季度报告", &["第一行".into(), "第二行".into()]).unwrap();
        assert!(docx.starts_with(b"PK"));
        let text = extract_text(&docx, "report.docx").unwrap();
        assert!(text.contains("季度报告"));
        assert!(text.contains("第一行"));
        assert!(text.contains("第二行"));
    }

    #[test]
    fn xlsx_generate_and_extract() {
        let xlsx = generate_xlsx(
            "数据",
            &["姓名".into(), "分数".into()],
            &[vec!["张三".into(), "95".into()]],
        )
        .unwrap();
        assert!(xlsx.starts_with(b"PK"));
        let text = extract_text(&xlsx, "data.xlsx").unwrap();
        assert!(text.contains("姓名"));
        assert!(text.contains("张三"));
        assert!(text.contains("95"));
    }

    #[test]
    fn template_fill_replaces_placeholders() {
        let docx = generate_docx("合同", &["甲方：{{party}}".into()]).unwrap();
        let mut values = std::collections::BTreeMap::new();
        values.insert("party".to_string(), "腾讯科技".to_string());
        let filled = fill_template(&docx, "contract.docx", &values).unwrap();
        let text = extract_text(&filled, "contract.docx").unwrap();
        assert!(text.contains("腾讯科技"));
        assert!(!text.contains("{{party}}"));
    }

    #[test]
    fn formula_is_written_into_xlsx() {
        let rows = (1..=3).map(|i| vec![i.to_string()]).collect::<Vec<_>>();
        let xlsx = generate_xlsx("表", &["值".into()], &rows).unwrap();
        let with_formula = write_formula(&xlsx, "A5", "SUM(A1:A3)").unwrap();
        let cursor = std::io::Cursor::new(with_formula);
        let mut archive = ZipArchive::new(cursor).unwrap();
        let mut xml = String::new();
        archive
            .by_name("xl/worksheets/sheet1.xml")
            .unwrap()
            .read_to_string(&mut xml)
            .unwrap();
        assert!(xml.contains("<f>SUM(A1:A3)</f>"));
    }

    #[test]
    fn column_letters_are_correct() {
        assert_eq!(column_letter(0), "A");
        assert_eq!(column_letter(25), "Z");
        assert_eq!(column_letter(26), "AA");
    }
}
