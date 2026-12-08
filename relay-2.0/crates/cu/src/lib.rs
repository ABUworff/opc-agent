//! Computer Use 常驻会话。
//!
//! - `Backend` 抽象：无头测试用 `MemoryBackend`；`native` feature 下接入 computer-use-rs；
//! - `Session::step(action)`：执行动作 → waitStable → 抓树 + 截图 + 坐标 → 返回 Observation；
//! - ref 格式 `@snapshot_id:index`，每步产生新快照，旧 ref 自动失效。

pub mod backend;
mod error;
pub mod mcp;
mod session;

#[cfg(feature = "native")]
pub mod native;

pub use backend::{wait_stable, CuBackend, MemoryBackend, NodeSnapshot, Snapshot, TINY_PNG};
pub use error::{CuError, CuResult};
pub use session::{Session, StepRecord};

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 便捷入口：用 computer-use-rs 打开一个应用（需 `--features native`）。
#[cfg(feature = "native")]
pub fn native_session(app: impl Into<String>) -> CuResult<Session> {
    let backend = native::NativeDesktop::new(app)?;
    Ok(Session::new(Box::new(backend)))
}
