//! 设计令牌与规则校验：颜色、字号、间距、标题层级、图片替代文本。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignTokens {
    pub colors: BTreeMap<String, String>,
    pub font_sizes: Vec<f64>,
    pub spacings: Vec<f64>,
    pub radii: Vec<f64>,
}

impl Default for DesignTokens {
    fn default() -> Self {
        let mut colors = BTreeMap::new();
        colors.insert("bg".into(), "#0f1115".into());
        colors.insert("surface".into(), "#171a21".into());
        colors.insert("text".into(), "#e6e9ef".into());
        colors.insert("muted".into(), "#8b93a5".into());
        colors.insert("accent".into(), "#6ee7b7".into());
        colors.insert("danger".into(), "#f87171".into());
        Self {
            colors,
            font_sizes: vec![12.0, 14.0, 16.0, 20.0, 24.0, 32.0, 40.0, 56.0],
            spacings: vec![0.0, 4.0, 8.0, 12.0, 16.0, 24.0, 32.0, 48.0, 64.0, 96.0],
            radii: vec![0.0, 4.0, 8.0, 12.0, 999.0],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Violation {
    pub rule: String,
    pub detail: String,
}

impl Violation {
    fn new(rule: &str, detail: impl Into<String>) -> Self {
        Self {
            rule: rule.into(),
            detail: detail.into(),
        }
    }
}

fn parse_hex(color: &str) -> Option<(f64, f64, f64)> {
    let hex = color.trim().trim_start_matches('#');
    if hex.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&hex[0..2], 16).ok()? as f64 / 255.0;
    let g = u8::from_str_radix(&hex[2..4], 16).ok()? as f64 / 255.0;
    let b = u8::from_str_radix(&hex[4..6], 16).ok()? as f64 / 255.0;
    Some((r, g, b))
}

fn luminance((r, g, b): (f64, f64, f64)) -> f64 {
    let lin = |c: f64| {
        if c <= 0.03928 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

/// WCAG 对比度；无法解析时返回 None。
pub fn contrast_ratio(fg: &str, bg: &str) -> Option<f64> {
    let fg = luminance(parse_hex(fg)?);
    let bg = luminance(parse_hex(bg)?);
    let (hi, lo) = if fg > bg { (fg, bg) } else { (bg, fg) };
    Some((hi + 0.05) / (lo + 0.05))
}

fn collect(html: &str, pattern: &str) -> Vec<String> {
    let Ok(re) = regex::Regex::new(pattern) else {
        return Vec::new();
    };
    re.captures_iter(html)
        .filter_map(|cap| cap.get(1).map(|m| m.as_str().to_string()))
        .collect()
}

/// 校验一段 HTML 是否遵守当前令牌与基础可访问性规则。
pub fn check_html(html: &str, tokens: &DesignTokens) -> Vec<Violation> {
    let mut violations = Vec::new();
    let palette: Vec<String> = tokens.colors.values().map(|c| c.to_lowercase()).collect();

    for color in collect(html, r"(?i)#([0-9a-f]{6})\b") {
        let needle = format!("#{}", color.to_lowercase());
        if !palette.contains(&needle) {
            violations.push(Violation::new(
                "color.off-palette",
                format!("颜色 {needle} 不在设计令牌中"),
            ));
        }
    }

    for size in collect(html, r"(?i)font-size\s*:\s*([0-9.]+)px") {
        if let Ok(value) = size.parse::<f64>() {
            if !tokens.font_sizes.iter().any(|s| (s - value).abs() < 0.01) {
                violations.push(Violation::new(
                    "type.off-scale",
                    format!("字号 {value}px 不在字阶中"),
                ));
            }
        }
    }

    for pair in regex_all_pairs(html, r"(?i)(?:padding|margin|gap)\s*:\s*([0-9.]+)px") {
        if let Ok(value) = pair.parse::<f64>() {
            if (value % 4.0 - 0.0).abs() > 0.01 {
                violations.push(Violation::new(
                    "spacing.off-grid",
                    format!("间距 {value}px 不是 4 的倍数"),
                ));
            }
        }
    }

    // 标题层级：h2 出现之前不能先出现 h3。
    let lower = html.to_lowercase();
    if let (Some(h2), Some(h3)) = (lower.find("<h2"), lower.find("<h3")) {
        if h3 < h2 {
            violations.push(Violation::new("heading.order", "h3 出现在 h2 之前"));
        }
    }

    // 图片替代文本。
    for img in collect(html, r"(?i)<img([^>]*)>") {
        if !img.to_lowercase().contains("alt=") {
            violations.push(Violation::new("a11y.image-alt", "<img> 缺少 alt 属性"));
        }
    }

    violations
}

fn regex_all_pairs(html: &str, pattern: &str) -> Vec<String> {
    collect(html, pattern)
}
