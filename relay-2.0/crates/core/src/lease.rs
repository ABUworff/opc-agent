//! 资源级租约 + 纪元。
//!
//! 用户租约永不被抢占、永不自动过期；agent 租约在用户接管时被硬拒绝。
//! 纪元按「祖先链折叠」读取：资源自身与任一祖先上的 bump 都会改变本资源的纪元。

use crate::ledger::{Ledger, Result};
use relay_shared::{Lease, LeaseMode, LeaseReason, ReasonCode, ResourceRef};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

static LEASE_SEQ: AtomicU64 = AtomicU64::new(0);

fn next_lease_id() -> String {
    format!("ls_{}", LEASE_SEQ.fetch_add(1, Ordering::Relaxed) + 1)
}

#[derive(Debug, Clone)]
pub struct AcquireRequest {
    pub resource: ResourceRef,
    pub holder: String,
    pub mode: LeaseMode,
    pub reason: LeaseReason,
    pub task_id: Option<String>,
    pub at: Option<i64>,
}

#[derive(Debug, Clone)]
pub enum AcquireOutcome {
    Ok(Lease),
    Rejected { code: ReasonCode, hint: String },
}

#[derive(Default)]
pub struct LeaseManager {
    leases: HashMap<String, Lease>,
}

impl LeaseManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        self.leases.clear();
    }

    pub fn list(&self) -> Vec<Lease> {
        let mut out: Vec<Lease> = self.leases.values().cloned().collect();
        out.sort_by_key(|l| l.acquired_at);
        out
    }

    pub fn get(&self, lease_id: &str) -> Option<&Lease> {
        self.leases.get(lease_id)
    }

    /// 折叠纪元：对有序 (key, epoch) 做稳定哈希，而不是把祖先计数相加。
    ///
    /// 求和方案会碰撞：祖先链 [块=2, 子树=1, 整篇=1] 与 [块=1, 子树=2, 整篇=1] 都是 4；
    /// 更糟的是「子树折叠进整篇」时把子树计数并进父级（1+1=2）而键集合少一个，
    /// [块=2, 整篇=2] 仍是 4 —— 旧 agent op 用旧 epoch 盖章，折叠后照样通过闸门。
    /// 这里把「哪些祖先键 + 各自计数」都编码进读数：任一祖先 bump、或折叠改变键集合，
    /// 读数都会变（除 64 位哈希碰撞这种可忽略情况）。
    pub fn epoch_of(&self, ledger: &Ledger, resource: &ResourceRef) -> Result<u64> {
        let mut hasher = EpochHasher::new();
        for key in resource.ancestors() {
            let epoch = self.epoch_of_key(ledger, &key)?;
            hasher.write_str(&key);
            hasher.write_u64(epoch);
        }
        Ok(hasher.finish())
    }

    fn epoch_of_key(&self, ledger: &Ledger, key: &str) -> Result<u64> {
        let stored = ledger.epoch(key)?;
        if stored == 0 {
            ledger.set_epoch(key, 1)?;
            Ok(1)
        } else {
            Ok(stored)
        }
    }

    fn bump_epoch(&self, ledger: &Ledger, key: &str) -> Result<u64> {
        let next = self.epoch_of_key(ledger, key)? + 1;
        ledger.set_epoch(key, next)?;
        Ok(next)
    }

    /// bump 资源键后返回折叠纪元：租约盖章值与提交闸门读数必须同一口径。
    fn bump_and_fold(&self, ledger: &Ledger, resource: &ResourceRef) -> Result<u64> {
        self.bump_epoch(ledger, &resource.key())?;
        self.epoch_of(ledger, resource)
    }

    /// 任一祖先上的用户 exclusive 租约（整篇也会挡住某块）。
    pub fn user_hold_of(&self, resource: &ResourceRef) -> Option<&Lease> {
        let keys = resource.ancestors();
        self.leases.values().find(|l| {
            l.holder == "user" && l.mode == LeaseMode::Exclusive && keys.contains(&l.resource.key())
        })
    }

    /// 该资源及其祖先上的任意 exclusive 租约。
    pub fn holder_of(&self, resource: &ResourceRef) -> Option<&Lease> {
        let keys = resource.ancestors();
        self.leases
            .values()
            .find(|l| l.mode == LeaseMode::Exclusive && keys.contains(&l.resource.key()))
    }

    pub fn has_user_edit_lease(&self, doc_id: &str, block_id: &str) -> bool {
        self.leases.values().any(|l| {
            l.holder == "user"
                && l.reason == LeaseReason::UserAuthoring
                && l.resource.kind == relay_shared::ResourceKind::Doc
                && l.resource.id == doc_id
                && l.resource.block_id.as_deref() == Some(block_id)
        })
    }

    pub fn acquire(&mut self, ledger: &Ledger, req: AcquireRequest) -> Result<AcquireOutcome> {
        let key = req.resource.key();
        let at = req.at.unwrap_or_else(crate::ledger::now_ms);

        if req.mode == LeaseMode::SharedRead {
            let epoch = self.epoch_of(ledger, &req.resource)?;
            let lease = Lease {
                lease_id: next_lease_id(),
                resource: req.resource.clone(),
                holder: req.holder.clone(),
                epoch,
                mode: LeaseMode::SharedRead,
                reason: req.reason,
                task_id: req.task_id.clone(),
                acquired_at: at,
                expires_at: None,
                blocks_writes: false,
            };
            ledger.append_event(
                at,
                "lease.acquire",
                &req.holder,
                req.task_id.as_deref(),
                Some(&req.resource),
                None,
                &serde_json::json!({
                    "mode": "shared-read",
                    "reason": reason_str(lease.reason),
                    "epoch": epoch,
                    "blocksWrites": false
                }),
            )?;
            self.leases.insert(lease.lease_id.clone(), lease.clone());
            return Ok(AcquireOutcome::Ok(lease));
        }

        if req.holder != "user" {
            if let Some(user) = self.user_hold_of(&req.resource) {
                return Ok(AcquireOutcome::Rejected {
                    code: ReasonCode::LeaseHeldByUser,
                    hint: format!("{} 正由用户持有", user.resource.key()),
                });
            }
            if let Some(holder) = self.holder_of(&req.resource) {
                if holder.holder != req.holder {
                    return Ok(AcquireOutcome::Rejected {
                        code: ReasonCode::LeaseConflict,
                        hint: format!("{} 已被 {} 持有", holder.resource.key(), holder.holder),
                    });
                }
            }
        }

        if let Some(same) = self.leases.values().find(|l| {
            l.resource.key() == key && l.holder == req.holder && l.mode == LeaseMode::Exclusive
        }) {
            return Ok(AcquireOutcome::Ok(same.clone()));
        }

        if req.holder == "user" {
            // 用户接管：先丢弃该资源上的其它写者（在途 op 由提交闸门 epoch 兜底）。
            let prefix = format!("{key}.");
            let wildcard_prefix = key.strip_suffix("#*").map(|base| format!("{base}#"));
            self.leases.retain(|_, l| {
                let lk = l.resource.key();
                !(lk == key
                    || lk.starts_with(&prefix)
                    || wildcard_prefix
                        .as_deref()
                        .map(|p| lk.starts_with(p))
                        .unwrap_or(false))
            });
        }

        let epoch = self.bump_and_fold(ledger, &req.resource)?;
        let lease = Lease {
            lease_id: next_lease_id(),
            resource: req.resource.clone(),
            holder: req.holder.clone(),
            epoch,
            mode: LeaseMode::Exclusive,
            reason: req.reason,
            task_id: req.task_id.clone(),
            acquired_at: at,
            expires_at: None,
            blocks_writes: req.holder == "user",
        };
        ledger.append_event(
            at,
            "lease.acquire",
            &req.holder,
            req.task_id.as_deref(),
            Some(&req.resource),
            None,
            &serde_json::json!({
                "mode": "exclusive",
                "reason": reason_str(lease.reason),
                "epoch": epoch,
                "blocksWrites": lease.blocks_writes
            }),
        )?;
        self.leases.insert(lease.lease_id.clone(), lease.clone());
        Ok(AcquireOutcome::Ok(lease))
    }

    /// 接管：abort 由调用方负责；这里做 epoch++ 后授予用户 exclusive。
    pub fn takeover(
        &mut self,
        ledger: &Ledger,
        resource: &ResourceRef,
        at: Option<i64>,
    ) -> Result<Lease> {
        let ts = at.unwrap_or_else(crate::ledger::now_ms);
        let key = resource.key();
        self.leases.retain(|_, l| l.resource.key() != key);
        let epoch = self.bump_and_fold(ledger, resource)?;
        ledger.append_event(
            ts,
            "lease.bump",
            "user",
            None,
            Some(resource),
            None,
            &serde_json::json!({ "epoch": epoch, "reason": "user-takeover" }),
        )?;
        let lease = Lease {
            lease_id: next_lease_id(),
            resource: resource.clone(),
            holder: "user".into(),
            epoch,
            mode: LeaseMode::Exclusive,
            reason: LeaseReason::UserTakeover,
            task_id: None,
            acquired_at: ts,
            expires_at: None,
            blocks_writes: true,
        };
        ledger.append_event(
            ts,
            "lease.acquire",
            "user",
            None,
            Some(resource),
            None,
            &serde_json::json!({
                "mode": "exclusive",
                "reason": "user-takeover",
                "epoch": epoch,
                "blocksWrites": true
            }),
        )?;
        self.leases.insert(lease.lease_id.clone(), lease.clone());
        Ok(lease)
    }

    pub fn release(
        &mut self,
        ledger: &Ledger,
        lease_id: &str,
        at: Option<i64>,
    ) -> Result<Option<Lease>> {
        let Some(lease) = self.leases.remove(lease_id) else {
            return Ok(None);
        };
        let ts = at.unwrap_or_else(crate::ledger::now_ms);
        let epoch = self.bump_and_fold(ledger, &lease.resource)?;
        ledger.append_event(
            ts,
            "lease.release",
            &lease.holder,
            lease.task_id.as_deref(),
            Some(&lease.resource),
            None,
            &serde_json::json!({ "epoch": epoch }),
        )?;
        Ok(Some(lease))
    }

    pub fn release_by_holder(
        &mut self,
        ledger: &Ledger,
        resource: &ResourceRef,
        holder: &str,
        at: Option<i64>,
    ) -> Result<Option<Lease>> {
        let key = resource.key();
        let found = self
            .leases
            .values()
            .find(|l| l.resource.key() == key && l.holder == holder)
            .map(|l| l.lease_id.clone());
        match found {
            Some(id) => self.release(ledger, &id, at),
            None => Ok(None),
        }
    }

    pub fn release_all_by(
        &mut self,
        ledger: &Ledger,
        holder: &str,
        at: Option<i64>,
    ) -> Result<Vec<Lease>> {
        let ids: Vec<String> = self
            .leases
            .values()
            .filter(|l| l.holder == holder)
            .map(|l| l.lease_id.clone())
            .collect();
        let mut released = Vec::new();
        for id in ids {
            if let Some(l) = self.release(ledger, &id, at)? {
                released.push(l);
            }
        }
        Ok(released)
    }
}

/// 折叠纪元的稳定哈希（FNV-1a 64），用于把有序的 (key, epoch) 链压成一个 u64。
///
/// 结果裁到 63 位并做非零兜底：`epochs` 表按 i64 存计数，`Ledger::epoch` 用
/// `.max(0) as u64` 读回，超过 i64::MAX 的值会退化成 0 并被误当成「未初始化」。
struct EpochHasher(u64);

const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

impl EpochHasher {
    fn new() -> Self {
        Self(FNV_OFFSET_BASIS)
    }

    fn write_bytes(&mut self, bytes: &[u8]) {
        for b in bytes {
            self.0 ^= u64::from(*b);
            self.0 = self.0.wrapping_mul(FNV_PRIME);
        }
    }

    /// 长度前缀 + 字节，避免 "ab"|"c" 与 "a"|"bc" 这类拼接歧义。
    fn write_str(&mut self, s: &str) {
        self.write_u64(s.len() as u64);
        self.write_bytes(s.as_bytes());
    }

    fn write_u64(&mut self, v: u64) {
        self.write_bytes(&v.to_le_bytes());
    }

    fn finish(&self) -> u64 {
        let masked = self.0 & 0x7fff_ffff_ffff_ffff;
        if masked == 0 {
            1
        } else {
            masked
        }
    }
}

fn reason_str(reason: LeaseReason) -> &'static str {
    match reason {
        LeaseReason::UserTakeover => "user-takeover",
        LeaseReason::UserAuthoring => "user-authoring",
        LeaseReason::TaskClaim => "task-claim",
        LeaseReason::Export => "export",
        LeaseReason::Recovery => "recovery",
    }
}
