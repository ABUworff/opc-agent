//! Compaction Ledger：记录每轮编译「注入了什么、遮蔽了什么、丢了什么」。
//!
//! 借鉴 Anthropic compaction ledger 与 Google ADK 的显式转换原则：出问题能定位到
//! 是哪一次编译丢的信息，而不是玄学调 prompt。

use crate::model::{Hash, Seq};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

/// 一次编译中的单个记账动作。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LedgerAction {
    /// 字段被注入（带内容哈希，用于核对版本）。
    Injected { key: String, hash: Hash },
    /// 事件被遮蔽为一行摘要（保留 seq 可展开）。
    Masked { seq: Seq },
    /// 因预算被丢弃。
    Dropped { key: String, reason: String },
    /// 该归档已读过，本轮不再输出 read 提示。
    ReadHintSkipped { id: String },
    /// 观测截图超过体积上限，本轮未注入（保留字节数与上限，避免静默丢弃）。
    ScreenshotDropped { bytes: usize, limit: usize },
}

/// 一轮编译的记账记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionRecord {
    pub round: u64,
    pub at_ms: u128,
    pub actions: Vec<LedgerAction>,
    pub estimated_tokens: usize,
}

/// 账本本身。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ledger {
    pub records: Vec<CompactionRecord>,
}

impl Ledger {
    pub fn record(&mut self, round: u64, actions: Vec<LedgerAction>, estimated_tokens: usize) {
        let at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        self.records.push(CompactionRecord {
            round,
            at_ms,
            actions,
            estimated_tokens,
        });
    }

    pub fn last(&self) -> Option<&CompactionRecord> {
        self.records.last()
    }

    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    /// 定位某个 key 在哪些轮被丢弃，便于排障。
    pub fn dropped_at(&self, key: &str) -> Vec<u64> {
        self.records
            .iter()
            .filter(|r| {
                r.actions.iter().any(|a| {
                    matches!(a, LedgerAction::Dropped { key: k, .. } if k == key)
                })
            })
            .map(|r| r.round)
            .collect()
    }

    /// 人类可读摘要，供前端 `context.ledger` 展示。
    pub fn summary(&self) -> String {
        self.records
            .iter()
            .map(|r| {
                let injected = r
                    .actions
                    .iter()
                    .filter(|a| matches!(a, LedgerAction::Injected { .. }))
                    .count();
                let masked = r
                    .actions
                    .iter()
                    .filter(|a| matches!(a, LedgerAction::Masked { .. }))
                    .count();
                let skipped = r
                    .actions
                    .iter()
                    .filter(|a| matches!(a, LedgerAction::ReadHintSkipped { .. }))
                    .count();
                let screenshots = r
                    .actions
                    .iter()
                    .filter(|a| matches!(a, LedgerAction::ScreenshotDropped { .. }))
                    .count();
                let mut line = format!(
                    "round {} | ~{} tok | 注入 {} | 遮蔽 {} | 跳过read提示 {}",
                    r.round, r.estimated_tokens, injected, masked, skipped
                );
                if screenshots > 0 {
                    line.push_str(&format!(" | 截图丢弃 {screenshots}"));
                }
                line
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ledger_records_and_queries() {
        let mut ledger = Ledger::default();
        ledger.record(
            1,
            vec![
                LedgerAction::Injected {
                    key: "obs.页面".into(),
                    hash: 42,
                },
                LedgerAction::Dropped {
                    key: "done".into(),
                    reason: "budget".into(),
                },
            ],
            500,
        );
        assert_eq!(ledger.len(), 1);
        assert_eq!(ledger.dropped_at("done"), vec![1]);
        assert!(ledger.summary().contains("round 1"));
    }
}
