//! 上下文：BM25 检索 + 三层上下文外置层 + 持续写入式 WorkingSet 引擎。
//!
//! - `bm25` / `layer`：旧版三层上下文（检索、latest.md、read-log）；
//! - `engine` / `model`：Relay 2.0 的持续写入式上下文（L0/L1/L2/L3、稳定 seq、归档去重）。

pub mod bm25;
pub mod engine;
pub mod hash;
pub mod layer;
pub mod ledger;
pub mod mcp;
pub mod model;

pub use bm25::{tokenize, Bm25Doc, Bm25Hit, Bm25Index};
pub use engine::{CompiledContext, Config, Engine, EngineError, ObserveResult};
pub use layer::{ContextLayer, ObservationPointer, ReadResult, SkillLine, ToolLine};
pub use ledger::{CompactionRecord, Ledger, LedgerAction};
pub use model::{
    ArchiveRef, ArchivedContent, CompileStats, ContentPart, Cursor, Decision, Fact, ImageDetail,
    Message, NewStep, NoteOp, Observation, ObservationDigest, Role, Status, StatusView, Step,
    WorkingSet,
};

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn path_inside(parent: &std::path::Path, child: &std::path::Path) -> bool {
    let norm = |p: &std::path::Path| {
        let mut out = std::path::PathBuf::new();
        for c in p.components() {
            if c != std::path::Component::CurDir {
                out.push(c.as_os_str());
            }
        }
        out
    };
    let p = norm(parent);
    let c = norm(child);
    c == p || c.starts_with(&p)
}
