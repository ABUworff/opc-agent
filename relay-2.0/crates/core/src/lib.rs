//! Relay v2 内核：文档块存储、租约纪元、事件账本、策略与交接物。
//!
//! 设计约束（与旧版一致，不可放松）：
//! - 唯一写入者：所有事实都落 SQLite，同一 op 的「写入 + journal + event」在同一事务里；
//! - 提交顺序：幂等 → 纪元 → 用户租约 → CAS → 策略；
//! - 旧库兼容：`meta/events/ops/blobs` 表原样复用。

pub mod docstore;
pub mod lease;
pub mod ledger;
pub mod policy;
pub mod promote;

pub use docstore::{CommitOutcome, CommitRequest, DocStore, DocWrite, InsertRequest, PatchMode};
pub use lease::{AcquireOutcome, AcquireRequest, LeaseManager};
pub use ledger::{block_hash, sha256_hex, short_hash, CoreError, Ledger};
pub use policy::{Operation, PolicyEngine, PolicyVerdict};
pub use promote::{build_promote_packet, BuildPacketInput, PromotePacket};
