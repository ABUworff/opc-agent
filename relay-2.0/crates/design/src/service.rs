//! 设计服务：把设计令牌与模板组合成确定性页面。

use crate::rules::DesignTokens;

#[derive(Default)]
pub struct DesignService {
    pub tokens: DesignTokens,
}

impl DesignService {
    pub fn new(tokens: DesignTokens) -> Self {
        Self { tokens }
    }

    /// 确定性页面骨架：同一输入逐字节一致，方便 golden test 与缓存。
    pub fn landing_page(
        &self,
        title: &str,
        subtitle: &str,
        sections: &[(String, String)],
    ) -> String {
        let mut css = String::new();
        css.push_str(":root{");
        for (name, value) in &self.tokens.colors {
            css.push_str(&format!("--{name}:{value};"));
        }
        css.push_str("font-size:16px;}\n");
        css.push_str("body{background:var(--bg);color:var(--text);margin:0;font-family:system-ui,sans-serif;}\n");
        css.push_str(".wrap{max-width:960px;margin:0 auto;padding:48px 24px;}\n");
        css.push_str("h1{font-size:56px;line-height:1.05;margin:0 0 16px;}\n");
        css.push_str("h2{font-size:32px;margin:48px 0 8px;}\n");
        css.push_str("p{font-size:16px;color:var(--muted);margin:8px 0;}\n");
        let body = sections
            .iter()
            .map(|(heading, text)| {
                format!(
                    "<section><h2>{}</h2><p>{}</p></section>",
                    escape(heading),
                    escape(text)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!(
            "<!doctype html>\n<html lang=\"zh-CN\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{}</title>\n<style>\n{}</style></head>\n<body><main class=\"wrap\"><h1>{}</h1><p>{}</p>\n{}</main></body></html>\n",
            escape(title),
            css,
            escape(title),
            escape(subtitle),
            body
        )
    }
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
