//! 块级文档存储 + 五道防线里的第 2/3/4/5 道。
//!
//! 顺序不可调换：幂等 → 纪元 → 用户租约 → CAS → 策略。

use crate::lease::LeaseManager;
use crate::ledger::{block_hash, block_hash as hash_html, now_ms, Ledger, Result};
use relay_shared::{BlockRow, BlockSnapshot, ReasonCode, ResourceRef, SeedBlock};
use rusqlite::Connection;

const MAX_BLOCK_HTML: usize = 12_000;

#[derive(Debug, Clone, PartialEq)]
pub enum PatchMode {
    Append,
    Prepend,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DocWrite {
    ReplaceNode { html: String },
    Patch { mode: PatchMode, html: String },
}

#[derive(Debug, Clone)]
pub struct CommitRequest {
    pub actor: String,
    pub task_id: Option<String>,
    pub block_id: String,
    pub write: DocWrite,
    pub base_rev: Option<i64>,
    pub base_hash: Option<String>,
    /// 必填：第 2 道闸门（旧纪元晚到即拒）不允许省略。
    pub lease_epoch: u64,
    pub op_id: Option<String>,
    pub at: Option<i64>,
    pub note: Option<String>,
    pub gate: Option<String>,
    pub op_name: Option<String>,
    pub must_preserve: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct InsertRequest {
    pub actor: String,
    pub task_id: Option<String>,
    pub after_block_id: String,
    pub new_block_id: String,
    pub kind: String,
    pub html: String,
    /// 必填，理由同 CommitRequest::lease_epoch。
    pub lease_epoch: u64,
    pub op_id: Option<String>,
    pub at: Option<i64>,
}

#[derive(Debug, Clone)]
pub enum CommitOutcome {
    Ok {
        block: BlockRow,
        rev: i64,
        hash: String,
    },
    Rejected {
        code: ReasonCode,
        hint: String,
    },
}

impl CommitOutcome {
    pub fn ok(&self) -> bool {
        matches!(self, CommitOutcome::Ok { .. })
    }
    pub fn code(&self) -> Option<ReasonCode> {
        match self {
            CommitOutcome::Rejected { code, .. } => Some(*code),
            _ => None,
        }
    }
}

/// 块级文档存储。`ledger` 是唯一写入者，`leases` 是内存租约表。
pub struct DocStore {
    pub ledger: Ledger,
    pub leases: LeaseManager,
    doc_id: String,
}

impl DocStore {
    pub fn open(path: impl AsRef<std::path::Path>, doc_id: impl Into<String>) -> Result<Self> {
        Ok(Self {
            ledger: Ledger::open(path)?,
            leases: LeaseManager::new(),
            doc_id: doc_id.into(),
        })
    }

    pub fn in_memory(doc_id: impl Into<String>) -> Result<Self> {
        Ok(Self {
            ledger: Ledger::open_in_memory()?,
            leases: LeaseManager::new(),
            doc_id: doc_id.into(),
        })
    }

    pub fn doc_id(&self) -> &str {
        &self.doc_id
    }

    /// 多 Word 文档：切换当前文档而不重建 loop / 工具闭包。
    pub fn bind_doc(&mut self, doc_id: impl Into<String>) {
        self.doc_id = doc_id.into();
    }

    pub fn reset(&mut self, seed: &[SeedBlock]) -> Result<()> {
        let doc_id = self.doc_id.clone();
        self.ledger.reset(seed, &doc_id)?;
        self.leases.reset();
        Ok(())
    }

    pub fn blocks(&self) -> Result<Vec<BlockRow>> {
        self.ledger.blocks(&self.doc_id)
    }

    pub fn block(&self, block_id: &str) -> Result<Option<BlockRow>> {
        self.ledger.block(&self.doc_id, block_id)
    }

    pub fn snapshot(&self, block_id: &str) -> Result<Option<BlockSnapshot>> {
        Ok(self.block(block_id)?.map(|row| self.to_snapshot(&row)))
    }

    pub fn to_snapshot(&self, row: &BlockRow) -> BlockSnapshot {
        BlockSnapshot {
            block_id: row.block_id.clone(),
            kind: row.kind.clone(),
            rev: row.rev,
            hash: row.hash.clone(),
            html: row.html.clone(),
            author: row.author.clone(),
            has_user_content: row.has_user_content,
        }
    }

    /// 目标块资源（用于闸门与拒绝码）。
    pub fn block_ref(&self, block_id: &str) -> ResourceRef {
        ResourceRef::doc_block(self.doc_id.clone(), block_id)
    }

    pub fn doc_ref(&self) -> ResourceRef {
        ResourceRef::doc(self.doc_id.clone())
    }

    pub fn commit(&self, req: CommitRequest) -> Result<CommitOutcome> {
        let at = req.at.unwrap_or_else(now_ms);
        let block_ref = self.block_ref(&req.block_id);
        let tx = self.ledger.connection().unchecked_transaction()?;

        let outcome = self.commit_inner(&req, at, &block_ref)?;
        match &outcome {
            CommitOutcome::Ok { .. } => tx.commit()?,
            CommitOutcome::Rejected { .. } => drop(tx),
        }
        Ok(outcome)
    }

    fn commit_inner(
        &self,
        req: &CommitRequest,
        at: i64,
        block_ref: &ResourceRef,
    ) -> Result<CommitOutcome> {
        let Some(current) = self.ledger.block(&self.doc_id, &req.block_id)? else {
            return Ok(reject(
                ReasonCode::ResourceNotFound,
                format!("{} 不存在", req.block_id),
            ));
        };

        // 1. 幂等：同一个 opId 只落库一次。
        if let Some(op_id) = &req.op_id {
            if self.ledger.op_applied(op_id)? {
                return Ok(reject(
                    ReasonCode::DuplicateOp,
                    format!("opId {op_id} 已应用"),
                ));
            }
        }

        // 2. 纪元闸门：接管前发出的旧动作，即使晚到也拒绝。无条件执行，不可省略。
        let epoch = self.leases.epoch_of(&self.ledger, block_ref)?;
        if req.lease_epoch != epoch {
            return Ok(reject(
                ReasonCode::StaleLeaseEpoch,
                format!("op 纪元 {} ≠ 当前纪元 {}", req.lease_epoch, epoch),
            ));
        }

        // 3. 用户租约硬拒绝。
        if req.actor != "user" {
            if let Some(user_lease) = self.leases.user_hold_of(block_ref) {
                return Ok(reject(
                    ReasonCode::LeaseHeldByUser,
                    format!("{} 归用户所有", user_lease.resource.key()),
                ));
            }
        }

        // 4. 块级 CAS（只认 blockRev / baseHash，不拿 docRev 近似）。
        if let Some(base_rev) = req.base_rev {
            if base_rev != current.rev {
                return Ok(reject(
                    ReasonCode::BaseRevMismatch,
                    format!("baseRev {base_rev} ≠ 当前 rev {}", current.rev),
                ));
            }
        }
        if let Some(base_hash) = &req.base_hash {
            if base_hash != &current.hash {
                return Ok(reject(
                    ReasonCode::BaseHashMismatch,
                    format!("baseHash {base_hash} ≠ 当前 {}", current.hash),
                ));
            }
        }

        // 5. 策略：不得覆盖用户内容、不得超尺寸、保留规则。
        let next_html = match &req.write {
            DocWrite::Patch { mode, html } => append_html(&current.html, html, mode.clone()),
            DocWrite::ReplaceNode { html } => html.clone(),
        };

        if current.has_user_content && req.actor != "user" {
            return Ok(reject(
                ReasonCode::PreserveViolation,
                format!("{} 含用户内容，Agent 不得改写", req.block_id),
            ));
        }
        if next_html.len() > MAX_BLOCK_HTML {
            return Ok(reject(
                ReasonCode::PolicyDenied,
                format!("块内容超过 {MAX_BLOCK_HTML} 字符上限"),
            ));
        }
        for needle in &req.must_preserve {
            if !needle.is_empty() && !next_html.contains(needle) {
                return Ok(reject(
                    ReasonCode::PreserveViolation,
                    format!("必须保留「{needle}」"),
                ));
            }
        }

        let next_rev = current.rev + 1;
        let next_hash = hash_html(&next_html);
        let next = BlockRow {
            html: next_html,
            rev: next_rev,
            hash: next_hash.clone(),
            author: Some(req.actor.clone()),
            has_user_content: current.has_user_content || req.actor == "user",
            updated_at: at,
            ..current
        };
        self.ledger.upsert_block(&next)?;
        if let Some(op_id) = &req.op_id {
            self.ledger.mark_op(op_id, at)?;
        }
        self.ledger.bump_doc_rev()?;

        self.ledger.append_event(
            at,
            "block.commit",
            &req.actor,
            req.task_id.as_deref(),
            Some(block_ref),
            req.op_id.as_deref(),
            &serde_json::json!({
                "rev": next_rev,
                "baseRev": next.rev - 1,
                "hash": next_hash,
                "chars": text_length(&next.html),
                "note": req.note,
                "gate": req.gate
            }),
        )?;
        if let Some(op_id) = &req.op_id {
            self.ledger.append_event(
                at,
                "op.applied",
                &req.actor,
                req.task_id.as_deref(),
                Some(block_ref),
                Some(op_id),
                &serde_json::json!({
                    "op": req.op_name.clone().unwrap_or_else(|| "doc.replaceBlock".into()),
                    "baseRev": next.rev - 1,
                    "rev": next_rev,
                    "hash": next_hash
                }),
            )?;
        }

        Ok(CommitOutcome::Ok {
            block: next,
            rev: next_rev,
            hash: next_hash,
        })
    }

    pub fn insert(&self, req: InsertRequest) -> Result<CommitOutcome> {
        let at = req.at.unwrap_or_else(now_ms);
        let tx = self.ledger.connection().unchecked_transaction()?;
        let outcome = self.insert_inner(&req, at)?;
        match &outcome {
            CommitOutcome::Ok { .. } => tx.commit()?,
            CommitOutcome::Rejected { .. } => drop(tx),
        }
        Ok(outcome)
    }

    fn insert_inner(&self, req: &InsertRequest, at: i64) -> Result<CommitOutcome> {
        if let Some(op_id) = &req.op_id {
            if self.ledger.op_applied(op_id)? {
                return Ok(reject(
                    ReasonCode::DuplicateOp,
                    format!("opId {op_id} 已应用"),
                ));
            }
        }
        let doc_ref = self.doc_ref();
        if req.lease_epoch != self.leases.epoch_of(&self.ledger, &doc_ref)? {
            return Ok(reject(ReasonCode::StaleLeaseEpoch, "文档纪元已变化"));
        }
        if req.actor != "user" {
            if let Some(user_lease) = self.leases.user_hold_of(&doc_ref) {
                return Ok(reject(
                    ReasonCode::LeaseHeldByUser,
                    format!("{} 由用户持有", user_lease.resource.key()),
                ));
            }
        }
        if self
            .ledger
            .block(&self.doc_id, &req.new_block_id)?
            .is_some()
        {
            return Ok(reject(
                ReasonCode::PolicyDenied,
                format!("{} 已存在", req.new_block_id),
            ));
        }
        if self
            .ledger
            .block(&self.doc_id, &req.after_block_id)?
            .is_none()
        {
            return Ok(reject(
                ReasonCode::ResourceNotFound,
                format!("{} 不存在", req.after_block_id),
            ));
        }
        if req.html.len() > MAX_BLOCK_HTML {
            return Ok(reject(ReasonCode::PolicyDenied, "块内容超限"));
        }

        let row = self.ledger.insert_block_after(
            &self.doc_id,
            &req.after_block_id,
            BlockRow {
                doc_id: self.doc_id.clone(),
                block_id: req.new_block_id.clone(),
                kind: req.kind.clone(),
                html: req.html.clone(),
                author: Some(req.actor.clone()),
                rev: 1,
                hash: block_hash(&req.html),
                has_user_content: req.actor == "user",
                position: 0,
                updated_at: at,
            },
        )?;
        if let Some(op_id) = &req.op_id {
            self.ledger.mark_op(op_id, at)?;
        }
        self.ledger.bump_doc_rev()?;

        let new_ref = self.block_ref(&req.new_block_id);
        self.ledger.append_event(
            at,
            "block.commit",
            &req.actor,
            req.task_id.as_deref(),
            Some(&new_ref),
            req.op_id.as_deref(),
            &serde_json::json!({
                "rev": 1,
                "baseRev": 0,
                "hash": row.hash,
                "chars": text_length(&row.html),
                "inserted": true,
                "after": req.after_block_id
            }),
        )?;
        if let Some(op_id) = &req.op_id {
            self.ledger.append_event(
                at,
                "op.applied",
                &req.actor,
                req.task_id.as_deref(),
                Some(&new_ref),
                Some(op_id),
                &serde_json::json!({ "op": "doc.insertBlock", "after": req.after_block_id }),
            )?;
        }
        Ok(CommitOutcome::Ok {
            block: row,
            rev: 1,
            hash: block_hash(&req.html),
        })
    }

    /// 只读底层连接（测试 / 诊断用）。
    pub fn connection(&self) -> &Connection {
        self.ledger.connection()
    }
}

fn reject(code: ReasonCode, hint: impl Into<String>) -> CommitOutcome {
    CommitOutcome::Rejected {
        code,
        hint: hint.into(),
    }
}

fn text_length(html: &str) -> usize {
    // 等价于 TS 的 html.replace(/<[^>]*>/g, '').length；用状态机避免引入额外正则。
    let mut n = 0;
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => n += ch.len_utf8(),
            _ => {}
        }
    }
    n
}

fn append_html(current: &str, addition: &str, mode: PatchMode) -> String {
    if mode == PatchMode::Prepend {
        return format!("{addition}{current}");
    }
    let lower = current.to_ascii_lowercase();
    let mut best: Option<usize> = None;
    for tag in ["</ol>", "</ul>", "</div>", "</blockquote>", "</p>"] {
        if let Some(i) = lower.find(tag) {
            best = Some(best.map_or(i, |b| b.min(i)));
        }
    }
    match best {
        Some(i) => format!("{}{}{}", &current[..i], addition, &current[i..]),
        None => format!("{current}{addition}"),
    }
}
