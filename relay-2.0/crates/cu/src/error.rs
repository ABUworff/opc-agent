//! CU 错误与协议拒绝码映射。

use relay_shared::ReasonCode;

#[derive(Debug, Clone, thiserror::Error)]
pub enum CuError {
    #[error("STALE_REF：{ref_id} 属于过期快照 {snapshot}，当前 {current}")]
    StaleRef {
        ref_id: String,
        snapshot: String,
        current: String,
    },
    #[error("REF_NOT_FOUND：还没有可用的快照，请先 observe")]
    RefNotFound,
    #[error("REF_OUT_OF_RANGE：{ref_id} 超出元素范围")]
    RefOutOfRange { ref_id: String },
    #[error("BACKEND：{0}")]
    Backend(String),
    #[error("NOT_AVAILABLE：{0}")]
    NotAvailable(String),
}

impl CuError {
    pub fn code(&self) -> ReasonCode {
        match self {
            CuError::StaleRef { .. } => ReasonCode::OpRefMismatch,
            CuError::RefNotFound => ReasonCode::ResourceNotFound,
            CuError::RefOutOfRange { .. } => ReasonCode::ResourceNotFound,
            CuError::Backend(_) => ReasonCode::Internal,
            CuError::NotAvailable(_) => ReasonCode::NotAvailable,
        }
    }
}

pub type CuResult<T> = Result<T, CuError>;
