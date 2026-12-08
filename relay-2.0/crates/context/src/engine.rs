//! 持续写入式上下文引擎核心。
//!
//! 设计要点：
//! 1. **持续写入**：`observe()` 把观测结构化并入 L1，字段级 `hash` 去重，内容变了才升 `rev`。
//! 2. **完整注入**：`compile()` 直接把 L1 全文塞进 prompt，不再给「摘要 + 指针」诱导模型去 read。
//! 3. **稳定引用**：所有引用用全局自增 `Seq`，不是文件行号，永不漂移。
//! 4. **已读记忆**：`read(id)` / `read_seq(seq)` 记入 seen 集合，编译后不再输出对应提示。
//! 5. **Masking 优先**：旧事件折叠成一行摘要，失败项与最近 N 步保留全文。
//! 6. **可恢复**：`save()` / `load()` 把整个引擎状态序列化，durable notes 是 ground truth。

use crate::hash::{clip, estimate_tokens, hash_str};
use crate::ledger::{Ledger, LedgerAction};
use crate::model::{
    ArchiveRef, ArchivedContent, CompileStats, ContentPart, Decision, Fact, ImageDetail, Message,
    NewStep, NoteOp, Observation, ObservationDigest, Role, Seq, Status, StatusView, Step,
    WorkingSet,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::path::Path;

/// 引擎配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    /// L0 固定前缀：system prompt。必须逐字节稳定以命中 prompt cache。
    pub l0_system: String,
    /// L0 固定前缀：工具 schema / 设计规则。
    pub l0_tools: String,
    /// 单轮总 token 预算（不含图片）。
    pub token_budget: usize,
    /// L1 工作集 token 上限，超出时折叠「已完成」。
    pub l1_token_cap: usize,
    /// 最近 N 步保留全文，其余 masking。
    pub keep_recent_steps: usize,
    /// 归档目录（仅作为提示路径，实际文本存在引擎内并可 save）。
    pub archive_dir: String,
    /// 观测全文超过该字符数才归档到 L3。
    pub full_text_archive_threshold: usize,
    /// L3 归档预览字符数。
    pub preview_chars: usize,
    /// 单张观测截图（base64 文本）字节上限，默认 200_000。
    /// 超过上限时不注入并写入 LedgerAction::ScreenshotDropped，避免一张图挤爆上下文。
    #[serde(default = "default_screenshot_max_bytes")]
    pub screenshot_max_bytes: usize,
}

fn default_screenshot_max_bytes() -> usize {
    200_000
}

impl Default for Config {
    fn default() -> Self {
        Self {
            l0_system: String::new(),
            l0_tools: String::new(),
            token_budget: 8000,
            l1_token_cap: 2500,
            keep_recent_steps: 3,
            archive_dir: "context/archive".into(),
            full_text_archive_threshold: 1200,
            preview_chars: 200,
            screenshot_max_bytes: 200_000,
        }
    }
}

/// `observe()` 的返回：本轮变了什么，以及可引用的 seq / 归档 id。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObserveResult {
    pub rev: u64,
    pub changed_fields: Vec<String>,
    pub archived_id: Option<String>,
    pub event_seq: Seq,
}

/// 一轮编译结果，可直接映射 Anthropic / OpenAI 请求。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompiledContext {
    pub system: String,
    pub messages: Vec<Message>,
    pub stats: CompileStats,
}

/// 引擎错误。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineError {
    NotFound(String),
    Io(String),
    Json(String),
    InvalidNote(String),
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EngineError::NotFound(s) => write!(f, "未找到：{s}"),
            EngineError::Io(s) => write!(f, "IO 错误：{s}"),
            EngineError::Json(s) => write!(f, "序列化错误：{s}"),
            EngineError::InvalidNote(s) => write!(f, "笔记操作无效：{s}"),
        }
    }
}

impl std::error::Error for EngineError {}

/// 上下文引擎。可 `Arc<Mutex<Engine>>` 承载单会话多轮写入。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Engine {
    cfg: Config,
    working: WorkingSet,
    events: Vec<Step>,
    seen_fields: HashMap<String, u64>,
    seen_reads: HashSet<String>,
    seen_seqs: HashSet<Seq>,
    archives: BTreeMap<String, ArchiveRef>,
    archive_texts: BTreeMap<String, String>,
    seq_counter: Seq,
    archive_counter: u64,
    ledger: Ledger,
    round: u64,
    /// 写入侧（observe）产生的记账动作，等下一轮 compile 落账，避免静默丢弃。
    #[serde(default)]
    pending_actions: Vec<LedgerAction>,
}

impl Engine {
    pub fn new(cfg: Config) -> Self {
        Self {
            cfg,
            working: WorkingSet::default(),
            events: Vec::new(),
            seen_fields: HashMap::new(),
            seen_reads: HashSet::new(),
            seen_seqs: HashSet::new(),
            archives: BTreeMap::new(),
            archive_texts: BTreeMap::new(),
            seq_counter: 0,
            archive_counter: 0,
            ledger: Ledger::default(),
            round: 0,
            pending_actions: Vec::new(),
        }
    }

    // ------------------------------------------------------------------
    // 写入侧：持续写入
    // ------------------------------------------------------------------

    fn next_seq(&mut self) -> Seq {
        self.seq_counter += 1;
        self.seq_counter
    }

    fn bump_rev(&mut self) {
        self.working.rev += 1;
    }

    pub fn set_goal(&mut self, goal: impl Into<String>) {
        let goal = goal.into();
        if self.working.goal != goal {
            self.working.goal = goal;
            self.bump_rev();
        }
    }

    pub fn set_status(&mut self, status: Status) {
        if self.working.status != status {
            self.working.status = status;
            self.bump_rev();
        }
    }

    /// 持续写入观测。字段内容未变则不升 rev、`changed_fields` 为空，但仍保留在 L1。
    pub fn observe(&mut self, obs: Observation) -> ObserveResult {
        let mut obs = obs;
        // 截图体积上限：超限不注入，并记 LedgerAction 说明原因（不静默丢弃）。
        if let Some(data) = obs.screenshot.as_ref() {
            if data.len() > self.cfg.screenshot_max_bytes {
                self.pending_actions.push(LedgerAction::ScreenshotDropped {
                    bytes: data.len(),
                    limit: self.cfg.screenshot_max_bytes,
                });
                obs.screenshot = None;
            }
        }
        let mut changed = Vec::new();
        for (key, value) in &obs.fields {
            let hash = hash_str(value);
            if self.seen_fields.get(key).copied() != Some(hash) {
                self.seen_fields.insert(key.clone(), hash);
                changed.push(key.clone());
            }
        }

        let old_summary = self.working.observation.summary.clone();
        let old_cursor = self.working.observation.cursor.clone();
        let old_screenshot = self.working.observation.screenshot.clone();
        let old_full_text = self.working.observation.full_text.clone();
        let summary_changed = old_summary != obs.summary;
        let cursor_changed = old_cursor != obs.cursor;
        let screenshot_changed = old_screenshot != obs.screenshot;

        let mut archived_id = None;
        let mut inline_full_text = None;
        if let Some(full) = obs.full_text.as_deref() {
            if full.chars().count() > self.cfg.full_text_archive_threshold {
                archived_id = Some(self.archive(full, "text/plain"));
            } else {
                // 未达阈值也必须进 L1：旧实现直接丢弃，模型永远看不到这段全文。
                inline_full_text = Some(full.to_string());
            }
        }
        let full_text_changed = old_full_text != inline_full_text;

        let obs_digest = &mut self.working.observation;
        obs_digest.summary = obs.summary.clone();
        obs_digest.fields = obs.fields.clone();
        obs_digest.cursor = obs.cursor.clone();
        obs_digest.screenshot = obs.screenshot.clone();
        obs_digest.full_text = inline_full_text;
        if !changed.is_empty()
            || summary_changed
            || cursor_changed
            || screenshot_changed
            || full_text_changed
        {
            obs_digest.rev += 1;
            self.bump_rev();
        }

        let event_seq = self.append_event(NewStep::new("context.observe", true, &obs.summary));
        ObserveResult {
            rev: self.working.rev,
            changed_fields: changed,
            archived_id,
            event_seq,
        }
    }

    /// 追加一步工具执行结果，返回稳定 seq。
    pub fn record(&mut self, step: NewStep) -> Seq {
        self.append_event(step)
    }

    fn append_event(&mut self, step: NewStep) -> Seq {
        let seq = self.next_seq();
        self.events.push(Step {
            seq,
            tool: step.tool,
            rationale: step.rationale,
            args: step.args,
            ok: step.ok,
            outcome: step.outcome,
        });
        seq
    }

    pub fn add_done(&mut self, text: impl Into<String>) -> Seq {
        let seq = self.next_seq();
        let rev = self.working.rev + 1;
        self.working.done.push(Fact {
            seq,
            text: text.into(),
            rev,
        });
        self.working.rev = rev;
        seq
    }

    pub fn add_open(&mut self, text: impl Into<String>) -> Seq {
        let seq = self.next_seq();
        let rev = self.working.rev + 1;
        self.working.open.push(Fact {
            seq,
            text: text.into(),
            rev,
        });
        self.working.rev = rev;
        seq
    }

    /// 把待办标记为已完成，保留原 seq（引用不失效）。
    pub fn resolve_open(&mut self, seq: Seq) -> bool {
        if let Some(pos) = self.working.open.iter().position(|f| f.seq == seq) {
            let mut fact = self.working.open.remove(pos);
            fact.rev = self.working.rev + 1;
            self.working.rev += 1;
            self.working.done.push(fact);
            true
        } else {
            false
        }
    }

    pub fn add_decision(&mut self, choice: impl Into<String>, rationale: impl Into<String>) -> Seq {
        let seq = self.next_seq();
        let rev = self.working.rev + 1;
        self.working.decisions.push(Decision {
            seq,
            choice: choice.into(),
            rationale: rationale.into(),
            rev,
        });
        self.working.rev = rev;
        seq
    }

    /// 模型对 notes 的白名单编辑，notes 始终注入且永不压缩。
    pub fn patch_notes(&mut self, ops: &[NoteOp]) -> Result<(), EngineError> {
        // 先在一份副本上应用全部操作：任一 op 非法时不得留下半截修改。
        let mut notes = self.working.notes.clone();
        for op in ops {
            match op {
                NoteOp::Replace { text } => notes = text.clone(),
                NoteOp::Append { text } => {
                    if !notes.is_empty() && !notes.ends_with('\n') {
                        notes.push('\n');
                    }
                    notes.push_str(text);
                }
                NoteOp::DeleteLine { line } => {
                    let mut lines: Vec<String> = notes.lines().map(str::to_string).collect();
                    if *line == 0 || *line > lines.len() {
                        return Err(EngineError::InvalidNote(format!(
                            "行号 {} 超出 1..={}",
                            line,
                            lines.len()
                        )));
                    }
                    lines.remove(*line - 1);
                    notes = lines.join("\n");
                }
            }
        }
        self.working.notes = notes;
        self.bump_rev();
        Ok(())
    }

    /// 大 payload 归档到 L3，返回稳定 id。
    pub fn archive(&mut self, text: &str, mime: &str) -> String {
        self.archive_counter += 1;
        let id = format!("a{}", self.archive_counter);
        let seq = self.next_seq();
        let total = text.chars().count();
        let take = self.cfg.preview_chars.min(total);
        let mut preview: String = text.chars().take(take).collect();
        if take < total {
            preview.push('…');
        }
        let aref = ArchiveRef {
            id: id.clone(),
            seq,
            mime: mime.to_string(),
            path: format!("{}/{}.txt", self.cfg.archive_dir, id),
            bytes: text.len(),
            preview,
        };
        self.archives.insert(id.clone(), aref);
        self.archive_texts.insert(id.clone(), text.to_string());
        id
    }

    // ------------------------------------------------------------------
    // 读取侧：只在预览不足时兜底，且记住已读
    // ------------------------------------------------------------------

    /// 读归档全文；读过之后 compile 不再为该 id 输出提示 → 根治重复 read。
    pub fn read(&mut self, id: &str) -> Result<ArchivedContent, EngineError> {
        let aref = self
            .archives
            .get(id)
            .cloned()
            .ok_or_else(|| EngineError::NotFound(id.to_string()))?;
        let text = self
            .archive_texts
            .get(id)
            .cloned()
            .ok_or_else(|| EngineError::NotFound(id.to_string()))?;
        self.seen_reads.insert(id.to_string());
        self.seen_seqs.insert(aref.seq);
        Ok(ArchivedContent {
            id: aref.id,
            seq: aref.seq,
            text,
        })
    }

    /// 按稳定 seq 展开被遮蔽的事件全文或归档全文。
    pub fn read_seq(&mut self, seq: Seq) -> Result<String, EngineError> {
        if let Some(step) = self.events.iter().find(|s| s.seq == seq) {
            self.seen_seqs.insert(seq);
            return Ok(format!(
                "@{} {} | 参数:{} | 结果:{}",
                seq,
                step.tool,
                serde_json::to_string(&step.args).unwrap_or_default(),
                step.outcome
            ));
        }
        if let Some(aref) = self.archives.values().find(|a| a.seq == seq) {
            let id = aref.id.clone();
            self.seen_seqs.insert(seq);
            self.seen_reads.insert(id.clone());
            return self
                .archive_texts
                .get(&id)
                .cloned()
                .ok_or_else(|| EngineError::NotFound(seq.to_string()));
        }
        Err(EngineError::NotFound(seq.to_string()))
    }

    /// 前端可视化的当前上下文摘要。
    pub fn status(&self) -> StatusView {
        let mut read_ids: Vec<String> = self.seen_reads.iter().cloned().collect();
        read_ids.sort();
        StatusView {
            rev: self.working.rev,
            round: self.round,
            status: self.working.status,
            goal: self.working.goal.clone(),
            done_count: self.working.done.len(),
            open_count: self.working.open.len(),
            decision_count: self.working.decisions.len(),
            event_count: self.events.len(),
            archive_count: self.archives.len(),
            read_ids,
        }
    }

    pub fn working(&self) -> &WorkingSet {
        &self.working
    }

    pub fn ledger(&self) -> &Ledger {
        &self.ledger
    }

    // ------------------------------------------------------------------
    // 编译侧：每轮直接注入完整上下文
    // ------------------------------------------------------------------

    fn format_step(step: &Step) -> String {
        let rationale = if step.rationale.is_empty() {
            "-"
        } else {
            &step.rationale
        };
        format!(
            "- @{} {} | 理由:{} | {} | 结果:{}",
            step.seq,
            step.tool,
            rationale,
            if step.ok { "成功" } else { "失败" },
            clip(&step.outcome, 400)
        )
    }

    /// 编译本轮上下文。调用方把 `system` 和 `messages` 原样发给模型即可。
    pub fn compile(&mut self) -> CompiledContext {
        self.round += 1;
        // 写入侧（observe）排队的记账先落账，保证「截图被丢弃」这类事实可解释。
        let mut actions = std::mem::take(&mut self.pending_actions);
        let mut stats = CompileStats::default();

        // L0：固定前缀，逐字节稳定。
        let system = format!(
            "{}\n\n{}",
            self.cfg.l0_system.trim_end(),
            self.cfg.l0_tools.trim_end()
        );

        // L1：工作集全文注入。
        let mut l1 = String::new();
        l1.push_str("# 当前任务状态（持续写入，ground truth；无需读取外部文件）\n");
        l1.push_str(&format!(
            "目标：{}\n状态：{}\n",
            self.working.goal,
            self.working.status.as_str()
        ));

        if !self.working.notes.is_empty() {
            l1.push_str("## 关键笔记（durable，永不压缩）\n");
            l1.push_str(&self.working.notes);
            l1.push('\n');
        }

        if !self.working.open.is_empty() {
            l1.push_str("## 待解决（最高优先级）\n");
            for fact in &self.working.open {
                l1.push_str(&format!("- @{} {}\n", fact.seq, fact.text));
            }
        }

        if !self.working.done.is_empty() {
            l1.push_str("## 已完成\n");
            let done_tokens: usize = self
                .working
                .done
                .iter()
                .map(|f| estimate_tokens(&f.text) + 12)
                .sum();
            if estimate_tokens(&l1) + done_tokens > self.cfg.l1_token_cap {
                let refs: Vec<String> = self
                    .working
                    .done
                    .iter()
                    .map(|f| format!("@{}", f.seq))
                    .collect();
                l1.push_str(&format!(
                    "- {} 等 {} 项已完成（详情已折叠，勿重复做）\n",
                    refs.join(" "),
                    self.working.done.len()
                ));
                stats.dropped_items += self.working.done.len();
                actions.push(LedgerAction::Dropped {
                    key: "done".into(),
                    reason: "l1_budget".into(),
                });
            } else {
                for fact in &self.working.done {
                    l1.push_str(&format!("- @{} {}\n", fact.seq, fact.text));
                }
            }
        }

        if !self.working.decisions.is_empty() {
            l1.push_str("## 关键决策（勿重复试错）\n");
            for decision in &self.working.decisions {
                l1.push_str(&format!(
                    "- @{} {}（理由：{}）\n",
                    decision.seq, decision.choice, decision.rationale
                ));
            }
        }

        l1.push_str("## 当前观测（已完整注入，无需 context.read 当前观测）\n");
        l1.push_str(&format!("摘要：{}\n", self.working.observation.summary));
        for (key, value) in &self.working.observation.fields {
            l1.push_str(&format!("【{}】{}\n", key, value));
            actions.push(LedgerAction::Injected {
                key: format!("obs.{key}"),
                hash: hash_str(value),
            });
            stats.injected_fields += 1;
        }
        if let Some(full) = &self.working.observation.full_text {
            l1.push_str("## 当前观测全文（已完整注入）\n");
            l1.push_str(full);
            l1.push('\n');
            actions.push(LedgerAction::Injected {
                key: "obs.full_text".into(),
                hash: hash_str(full),
            });
            stats.injected_fields += 1;
        }
        if let Some(cursor) = &self.working.observation.cursor {
            l1.push_str(&format!("刚操作坐标：({},{})\n", cursor.x, cursor.y));
        }

        if !self.archives.is_empty() {
            l1.push_str("## 归档（仅当预览不足时用 context.read(id)，id 稳定）\n");
            for (id, aref) in &self.archives {
                if self.seen_reads.contains(id) {
                    stats.read_hints_skipped += 1;
                    actions.push(LedgerAction::ReadHintSkipped { id: id.clone() });
                    continue;
                }
                l1.push_str(&format!(
                    "- id={} seq=@{} {} {} bytes 预览：{}\n",
                    id, aref.seq, aref.mime, aref.bytes, aref.preview
                ));
            }
        }

        // L2：最近 N 步 + 失败项 + 已显式展开项保留全文，其余 masking。
        let total = self.events.len();
        let recent_from = total.saturating_sub(self.cfg.keep_recent_steps);
        let mut step_lines = Vec::new();
        for (index, step) in self.events.iter().enumerate() {
            let keep_full = index >= recent_from || !step.ok || self.seen_seqs.contains(&step.seq);
            if keep_full {
                step_lines.push(Self::format_step(step));
            } else {
                step_lines.push(format!(
                    "- @{} {} → {}（已遮蔽；需全文用 context.read_seq({})）",
                    step.seq,
                    step.tool,
                    clip(&step.outcome, 60),
                    step.seq
                ));
                stats.masked_events += 1;
                actions.push(LedgerAction::Masked { seq: step.seq });
            }
        }

        // 预算裁剪：从最近的记录往回保留，保证关键步骤优先。
        let base_tokens = estimate_tokens(&system) + estimate_tokens(&l1);
        let mut remaining = self.cfg.token_budget.saturating_sub(base_tokens);
        let mut kept = Vec::new();
        for line in step_lines.into_iter().rev() {
            let cost = estimate_tokens(&line);
            if cost <= remaining {
                remaining -= cost;
                kept.push(line);
            } else {
                stats.dropped_items += 1;
                actions.push(LedgerAction::Dropped {
                    key: "event".into(),
                    reason: "budget".into(),
                });
            }
        }
        kept.reverse();

        // 组装消息：文本块在前（保 cache），图片块在最后。
        let events_text = if kept.is_empty() {
            String::new()
        } else {
            format!("\n## 执行记录（@seq 为稳定引用）\n{}", kept.join("\n"))
        };
        let mut content = vec![ContentPart::Text { text: l1 }];
        if !events_text.is_empty() {
            content.push(ContentPart::Text {
                text: events_text.clone(),
            });
        }
        if let Some(base64) = &self.working.observation.screenshot {
            content.push(ContentPart::Image {
                data: base64.clone(),
                detail: ImageDetail::Low,
            });
        }
        let messages = vec![Message {
            role: Role::User,
            content,
        }];

        // base_tokens 已含 system + l1；这里只补执行记录，避免把 l1 统计两次。
        stats.estimated_tokens = base_tokens + estimate_tokens(&events_text);
        self.ledger
            .record(self.round, actions, stats.estimated_tokens);

        CompiledContext { system, messages, stats }
    }

    // ------------------------------------------------------------------
    // 持久化
    // ------------------------------------------------------------------

    pub fn save(&self, path: &Path) -> Result<(), EngineError> {
        let json = serde_json::to_string_pretty(self).map_err(|e| EngineError::Json(e.to_string()))?;
        std::fs::write(path, json).map_err(|e| EngineError::Io(e.to_string()))
    }

    pub fn load(path: &Path) -> Result<Self, EngineError> {
        let raw = std::fs::read_to_string(path).map_err(|e| EngineError::Io(e.to_string()))?;
        serde_json::from_str(&raw).map_err(|e| EngineError::Json(e.to_string()))
    }

    /// 供外部读取观测摘要（测试与前端用）。
    pub fn observation(&self) -> &ObservationDigest {
        &self.working.observation
    }
}
