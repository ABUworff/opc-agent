//! 工作区能力：文件 / bash / 授权 / 项目 / 证据 / 会话存储 / 代码工具。
//!
//! 安全边界只有一处入口：`boundary::resolve_within`。任何模块都不得自己拼路径前缀。

pub mod bash;
pub mod boundary;
pub mod coding;
pub mod evidence;
pub mod files;
pub mod grants;
pub mod project;
pub mod store;

pub use bash::{bash_deny_reason, BashResult, BashTools};
pub use boundary::{
    assert_relative_safe, path_inside, realpath_deep, resolve_within, BoundaryError, BoundaryPaths,
    WorkspaceBoundary,
};
pub use coding::{CodingTools, GitStatus, SearchResult};
pub use evidence::{build_evidence_bundle, BundleEntry, EvidenceBundle};
pub use files::{FileImportLimits, FileTools, FileWriteResult};
pub use grants::{
    canonical_project_root, project_id_for_root, AuthCode, AuthFailure, Lifecycle, ProjectGrants,
    ProjectRecord, ProjectView,
};
pub use project::{ProjectAuth, ProjectWorkspace, WriteToken};
pub use store::{ContextLog, MemoryStore, WorkspaceStore};
