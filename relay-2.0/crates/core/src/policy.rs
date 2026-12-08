//! 工具准入 + payload 形状 + 目标类型一致性。核心层不解释内容。

use relay_shared::{ReasonCode, ResourceKind, ResourceRef};
use serde::{Deserialize, Serialize};

/// 编译期写死的注册表：v2 第一层仍然只允许 doc / browser / export 三类工具。
pub const REGISTERED_TOOLS: [&str; 3] = ["doc", "browser", "export"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub op_id: String,
    pub task_id: String,
    pub step_id: String,
    pub rationale: String,
    pub tool: String,
    pub primitive: String,
    pub target: ResourceRef,
    pub lease_epoch: u64,
    #[serde(default)]
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyVerdict {
    Ok,
    Denied { code: ReasonCode, hint: String },
}

impl PolicyVerdict {
    pub fn is_ok(&self) -> bool {
        matches!(self, PolicyVerdict::Ok)
    }
    pub fn code(&self) -> Option<ReasonCode> {
        match self {
            PolicyVerdict::Denied { code, .. } => Some(*code),
            _ => None,
        }
    }
}

pub struct PolicyEngine;

impl Default for PolicyEngine {
    fn default() -> Self {
        Self
    }
}

impl PolicyEngine {
    pub fn new() -> Self {
        Self
    }

    /// 工具准入 + payload 形状 + 目标类型一致性。
    pub fn check_operation(&self, op: &Operation) -> PolicyVerdict {
        if !REGISTERED_TOOLS.contains(&op.tool.as_str()) {
            return denied(format!("工具 {} 未注册", op.tool));
        }
        if op.op_id.trim().is_empty() {
            return denied("op 信封缺少 opId");
        }
        if op.task_id.trim().is_empty() {
            return denied("op 信封缺少 taskId");
        }
        match op.primitive.as_str() {
            "observe" | "apply" | "act" => {}
            other => return denied(format!("未知 primitive {other}")),
        }
        if !op.payload.is_object() {
            return denied("payload 必须是对象");
        }
        let expected = match op.tool.as_str() {
            "doc" => ResourceKind::Doc,
            "browser" => ResourceKind::Browser,
            "export" => ResourceKind::Export,
            _ => unreachable!(),
        };
        if op.target.kind != expected {
            return denied(format!("{} 工具的 target 类型不匹配", op.tool));
        }
        PolicyVerdict::Ok
    }
}

fn denied(hint: impl Into<String>) -> PolicyVerdict {
    PolicyVerdict::Denied {
        code: ReasonCode::PolicyDenied,
        hint: hint.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn op(tool: &str, kind: ResourceKind) -> Operation {
        Operation {
            op_id: "op1".into(),
            task_id: "T1".into(),
            step_id: "s1".into(),
            rationale: "test".into(),
            tool: tool.into(),
            primitive: "act".into(),
            target: ResourceRef {
                kind,
                id: "r1".into(),
                block_id: None,
                scope: None,
            },
            lease_epoch: 1,
            payload: serde_json::json!({}),
        }
    }

    #[test]
    fn rejects_unregistered_tool() {
        let engine = PolicyEngine::new();
        let verdict = engine.check_operation(&op("shell", ResourceKind::Doc));
        assert!(!verdict.is_ok());
        assert_eq!(verdict.code(), Some(ReasonCode::PolicyDenied));
    }

    #[test]
    fn enforces_target_kind() {
        let engine = PolicyEngine::new();
        assert!(engine
            .check_operation(&op("doc", ResourceKind::Doc))
            .is_ok());
        assert!(!engine
            .check_operation(&op("doc", ResourceKind::Browser))
            .is_ok());
        assert!(engine
            .check_operation(&op("browser", ResourceKind::Browser))
            .is_ok());
        assert!(engine
            .check_operation(&op("export", ResourceKind::Export))
            .is_ok());
    }
}
