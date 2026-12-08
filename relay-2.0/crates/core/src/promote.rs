//! 交接物（Promote Packet）：不是文本，是契约。
//!
//! 模型读这些结构化字段决定下一步，因此字段语义与旧版 `promote.ts` 逐项对齐。

use crate::ledger::short_hash;
use relay_shared::{BlockSnapshot, ResourceRef};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UserAction {
    Navigate { url: String, via: String, at: i64 },
    Select { text: String, chars: usize, at: i64 },
    Click { target: String, at: i64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreserveRule {
    pub target: ResourceRef,
    pub strength: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromotePermissions {
    pub may_write: Vec<String>,
    pub may_navigate: bool,
    pub may_read: bool,
    pub may_delete_user_content: bool,
    pub max_units_per_apply: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteCursor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_rev: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteResume {
    pub task_id: String,
    pub from_step_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_step: Option<String>,
    pub cursor: PromoteCursor,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteIntent {
    pub label: String,
    pub confidence: f64,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteEvidence {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot_ref: Option<String>,
    pub text_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dom_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteEnd {
    pub rev: u64,
    pub hash: String,
    pub url: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteDiff {
    pub kind: String,
    pub navigations: Vec<NavStep>,
    pub interactions: Vec<Interaction>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NavStep {
    pub from: String,
    pub to: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Interaction {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteAuthority {
    pub rev: u64,
    pub hash: String,
    pub siblings_changed: Vec<BlockSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromotePacket {
    pub promote_id: String,
    pub resource: ResourceRef,
    pub promoted_by: String,
    pub at: i64,
    pub trigger: String,
    pub before: PromoteEnd,
    pub after: PromoteEnd,
    pub diff: PromoteDiff,
    pub actions: Vec<UserAction>,
    pub authority: PromoteAuthority,
    pub preserve: Vec<PreserveRule>,
    pub permissions: PromotePermissions,
    pub directive: String,
    pub resume: PromoteResume,
    pub intent: PromoteIntent,
    pub evidence: PromoteEvidence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas_snapshot: Option<serde_json::Value>,
}

pub struct BuildPacketInput {
    pub promote_id: String,
    pub at: i64,
    pub resource: ResourceRef,
    pub doc_id: String,
    pub before: (String, String, u64),
    pub after: (String, String, u64),
    pub actions: Vec<UserAction>,
    pub selection_text: String,
    pub screenshot_ref: Option<String>,
    pub intent_label: Option<String>,
    pub dom_digest: Option<String>,
    pub from_step_id: String,
    pub task: (String, String, String),
    pub blocks: Vec<BlockSnapshot>,
    pub reasoning_effort: Option<String>,
    pub canvas_snapshot: Option<serde_json::Value>,
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() > n {
        let mut out: String = s.chars().take(n).collect();
        out.push('…');
        out
    } else {
        s.to_string()
    }
}

fn round2(n: f64) -> f64 {
    (n * 100.0).round() / 100.0
}

/// 交接物不是文本，是契约：模型读这些结构化字段决定下一步。
pub fn build_promote_packet(input: BuildPacketInput) -> PromotePacket {
    let user_blocks: Vec<&BlockSnapshot> = input
        .blocks
        .iter()
        .filter(|b| b.has_user_content || b.author.as_deref() == Some("user"))
        .collect();

    // 导航序列：每条的 from 取上一跳地址，形成真实路径。
    let mut cursor_url = input.before.0.clone();
    let mut navigations = Vec::new();
    for a in &input.actions {
        if let UserAction::Navigate { url, at, .. } = a {
            navigations.push(NavStep {
                from: cursor_url.clone(),
                to: url.clone(),
                at: *at,
            });
            cursor_url = url.clone();
        }
    }

    let interactions: Vec<Interaction> = input
        .actions
        .iter()
        .filter_map(|a| match a {
            UserAction::Click { target, at } => Some(Interaction {
                kind: "click".into(),
                target: Some(target.clone()),
                text: None,
                at: *at,
            }),
            UserAction::Select { text, at, .. } => Some(Interaction {
                kind: "select".into(),
                target: None,
                text: Some(text.clone()),
                at: *at,
            }),
            _ => None,
        })
        .collect();

    let mut preserve: Vec<PreserveRule> = user_blocks
        .iter()
        .map(|b| PreserveRule {
            target: ResourceRef::doc_block(input.doc_id.clone(), b.block_id.clone()),
            strength: "pin".into(),
            note: Some(format!(
                "块 {}（{}，rev {}）里有你写的内容，不要覆盖",
                b.block_id, b.kind, b.rev
            )),
        })
        .collect();
    let page_pinned = !input.selection_text.is_empty() || !navigations.is_empty();
    if page_pinned {
        preserve.push(PreserveRule {
            target: input.resource.clone(),
            strength: "prefer".into(),
            note: Some(format!(
                "停在「{}」，交接后从当前地址继续",
                if input.after.1.is_empty() {
                    &input.after.0
                } else {
                    &input.after.1
                }
            )),
        });
    }

    let may_write = if user_blocks.is_empty() {
        vec!["append".to_string(), "rewrite-with-consent".to_string()]
    } else {
        vec!["append".to_string()]
    };

    let task_running = input.task.1 == "running" || input.task.1 == "paused";
    // 用户手改过内容 = 和 agent 的假设可能冲突，先停下来对齐，而不是直接 continue。
    let directive = if !task_running || !user_blocks.is_empty() {
        "wait"
    } else if !navigations.is_empty() && input.after.0 != input.before.0 {
        "replan"
    } else {
        "continue"
    };

    let picked = input
        .intent_label
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_string();
    let inferred_label = if !input.selection_text.is_empty() {
        "基于选中的内容继续"
    } else if !navigations.is_empty() {
        "从新打开的页面继续"
    } else if !interactions.is_empty() {
        "沿用页面上的操作继续"
    } else {
        "在当前页面继续"
    };
    // 置信度只由可观测证据决定：用户手选只是加权，不等于 100%。
    let evidence_score = ((if input.selection_text.is_empty() {
        0.0
    } else {
        0.45
    }) + (navigations.len() as f64 * 0.1).min(0.2)
        + (interactions.len() as f64 * 0.08).min(0.2)
        + (input.actions.len() as f64 * 0.02).min(0.1))
    .min(1.0);
    let confidence = if picked.is_empty() {
        (0.42 + evidence_score * 0.5).min(0.98)
    } else {
        (0.55 + evidence_score * 0.4).min(0.95)
    };

    let after_hash = short_hash(&format!(
        "{}\n{}\n{}",
        input.after.0, input.after.1, input.selection_text
    ));
    let before_hash = short_hash(&format!("{}\n{}", input.before.0, input.before.1));
    let action_trace: Vec<String> = input
        .actions
        .iter()
        .map(|a| match a {
            UserAction::Navigate { url, .. } => url.clone(),
            UserAction::Select { text, .. } => text.clone(),
            UserAction::Click { target, .. } => target.clone(),
        })
        .collect();
    let text_digest = if !input.selection_text.is_empty() {
        clip(&input.selection_text, 500)
    } else {
        let base = if input.after.1.is_empty() {
            &input.after.0
        } else {
            &input.after.1
        };
        let extra = if action_trace.is_empty() {
            String::new()
        } else {
            format!(
                " · 用户动作 {} 次：{}",
                action_trace.len(),
                action_trace.join(" → ")
            )
        };
        clip(&format!("{base}{extra}"), 500)
    };

    PromotePacket {
        promote_id: input.promote_id,
        resource: input.resource,
        promoted_by: "user".into(),
        at: input.at,
        trigger: "release".into(),
        before: PromoteEnd {
            rev: input.before.2,
            hash: before_hash,
            url: input.before.0,
            title: input.before.1,
        },
        after: PromoteEnd {
            rev: input.after.2,
            hash: after_hash.clone(),
            url: input.after.0.clone(),
            title: input.after.1.clone(),
        },
        diff: PromoteDiff {
            kind: "browser".into(),
            navigations,
            interactions,
        },
        actions: input.actions.clone(),
        authority: PromoteAuthority {
            rev: input.after.2,
            hash: after_hash,
            siblings_changed: user_blocks.iter().map(|b| (*b).clone()).collect(),
        },
        preserve,
        permissions: PromotePermissions {
            may_write,
            may_navigate: !page_pinned,
            may_read: true,
            may_delete_user_content: false,
            max_units_per_apply: (input.actions.len().clamp(1, 4)),
        },
        directive: directive.into(),
        resume: PromoteResume {
            task_id: input.task.0,
            from_step_id: input.from_step_id,
            next_step: None,
            cursor: PromoteCursor {
                url: Some(input.after.0),
                page_title: Some(input.after.1),
                selection_text: Some(input.selection_text),
                block_id: user_blocks.first().map(|b| b.block_id.clone()),
                block_rev: user_blocks.first().map(|b| b.rev),
            },
        },
        intent: PromoteIntent {
            label: if picked.is_empty() {
                inferred_label.into()
            } else {
                picked.clone()
            },
            confidence: round2(confidence),
            source: if picked.is_empty() {
                "inferred"
            } else {
                "user-picked"
            }
            .into(),
        },
        evidence: PromoteEvidence {
            screenshot_ref: input.screenshot_ref,
            text_digest,
            dom_digest: input.dom_digest,
        },
        reasoning_effort: input.reasoning_effort,
        canvas_snapshot: input.canvas_snapshot,
    }
}

pub fn packet_resource_key(p: &PromotePacket) -> String {
    p.resource.key()
}
