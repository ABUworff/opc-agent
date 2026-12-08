//! relay-office：ONLYOFFICE 在线编辑器 WOPI host 网关。
//!
//! 让人类在浏览器里像用 Google Docs 一样编辑 Word/Excel/PPT，文件落在被控电脑上。
//! 本 crate 提供 WOPI host 侧的最小可用实现：
//! - CheckFileInfo / GetFile / PutFile / Lock / Unlock / RefreshLock
//! - Proof key (JWT HS256) 校验，防止伪造请求
//! - 文件锁 + 版本管理 + 编辑回调（callback status）
//! - 四类文档能力的后处理钩子：读取提取、生成、模板填充、表格公式
//!
//! 架构：React 前端 → 本网关(WOPI host) ⇄ ONLYOFFICE Document Server(WOPI client)

pub mod doc;
pub mod engine;
pub mod mcp;
pub mod error;
pub mod http_get;
pub mod proof;
pub mod wopi;

pub use doc::{
    extract_text, fill_template, generate_docx, generate_xlsx, write_formula, DocumentKind,
};
pub use engine::{Gateway, GatewayConfig, StoredFile};
pub use error::{GatewayError, Result};
pub use proof::ProofKey;
pub use wopi::{CallbackAck, CallbackStatus, CheckFileInfo, EditCallback};
