//! 错误类型。

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GatewayError {
    /// WOPI 401：token/proof 无效
    Unauthorized(String),
    /// WOPI 404
    NotFound(String),
    /// WOPI 409：锁冲突，附带当前锁值
    LockConflict(String),
    /// WOPI 400
    BadRequest(String),
    /// 文件/IO 错误
    Io(String),
    /// 文档处理错误
    Document(String),
}

impl fmt::Display for GatewayError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GatewayError::Unauthorized(s) => write!(f, "未授权：{s}"),
            GatewayError::NotFound(s) => write!(f, "未找到：{s}"),
            GatewayError::LockConflict(s) => write!(f, "锁冲突：{s}"),
            GatewayError::BadRequest(s) => write!(f, "请求错误：{s}"),
            GatewayError::Io(s) => write!(f, "IO 错误：{s}"),
            GatewayError::Document(s) => write!(f, "文档错误：{s}"),
        }
    }
}

impl std::error::Error for GatewayError {}

pub type Result<T> = std::result::Result<T, GatewayError>;

impl GatewayError {
    /// 映射到 WOPI HTTP 状态码。
    pub fn http_status(&self) -> u16 {
        match self {
            GatewayError::Unauthorized(_) => 401,
            GatewayError::NotFound(_) => 404,
            GatewayError::LockConflict(_) => 409,
            GatewayError::BadRequest(_) => 400,
            GatewayError::Io(_) | GatewayError::Document(_) => 500,
        }
    }
}
