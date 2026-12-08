//! 设计：规则 / 模板 / 布局 / 页面服务。

pub mod layout;
pub mod rules;
pub mod service;
pub mod templates;

pub use layout::{auto_layout, CanvasEdge, CanvasNode, LayoutResult};
pub use rules::{check_html, contrast_ratio, DesignTokens, Violation};
pub use service::DesignService;
pub use templates::{
    builtin_templates, find_template, import_template_json, render_template, scan_text, Template,
};
