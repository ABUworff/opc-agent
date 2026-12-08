//! 会话工作区目录、上下文日志与长期记忆。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMeta {
    pub id: String,
    pub goal: String,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub trashed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    #[serde(flatten)]
    pub meta: WorkspaceMeta,
    pub dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    #[serde(flatten)]
    pub meta: WorkspaceMeta,
    pub current: bool,
}

pub struct WorkspaceStore {
    base: PathBuf,
    seq: u64,
}

impl WorkspaceStore {
    pub fn new(base: impl Into<PathBuf>) -> Self {
        let base = base.into();
        let _ = fs::create_dir_all(&base);
        let seq = fs::read_dir(&base)
            .ok()
            .map(|items| items.flatten().count() as u64)
            .unwrap_or(0);
        Self { base, seq }
    }

    pub fn base(&self) -> &Path {
        &self.base
    }

    fn current_marker(&self) -> PathBuf {
        self.base.join("current")
    }

    fn session_dir(&self, id: &str) -> Option<PathBuf> {
        // 中危#6：id 直接拼路径会让 ../x 逃出会话目录，先做字符集校验。
        if !is_valid_session_id(id) {
            return None;
        }
        Some(self.base.join(id))
    }

    pub fn create(&mut self, goal: &str) -> Workspace {
        self.seq += 1;
        let ts = now_ms();
        let id = format!("s{}-{}", ts, self.seq);
        let dir = self
            .session_dir(&id)
            .unwrap_or_else(|| self.base.join(&id));
        let _ = fs::create_dir_all(dir.join("files"));
        let meta = WorkspaceMeta {
            id: id.clone(),
            goal: goal.to_string(),
            created_at: ts,
            updated_at: ts,
            trashed: false,
        };
        let ws = Workspace {
            meta,
            dir: dir.to_string_lossy().to_string(),
        };
        self.save(&ws);
        self.set_current(&ws);
        ws
    }

    pub fn set_current(&self, ws: &Workspace) {
        let _ = fs::write(self.current_marker(), &ws.meta.id);
    }

    pub fn current(&mut self) -> Option<Workspace> {
        let id = fs::read_to_string(self.current_marker())
            .ok()?
            .trim()
            .to_string();
        if id.is_empty() {
            return None;
        }
        self.open(&id)
    }

    pub fn open(&mut self, session_id: &str) -> Option<Workspace> {
        let dir = self.session_dir(session_id)?;
        let text = fs::read_to_string(dir.join("meta.json")).ok()?;
        let meta: WorkspaceMeta = serde_json::from_str(&text).ok()?;
        Some(Workspace {
            meta,
            dir: dir.to_string_lossy().to_string(),
        })
    }

    pub fn list(&mut self) -> Vec<SessionSummary> {
        let current = fs::read_to_string(self.current_marker()).unwrap_or_default();
        let mut out = Vec::new();
        let Ok(items) = fs::read_dir(&self.base) else {
            return out;
        };
        for item in items.flatten() {
            let path = item.path().join("meta.json");
            let Ok(text) = fs::read_to_string(path) else {
                continue;
            };
            let Ok(meta) = serde_json::from_str::<WorkspaceMeta>(&text) else {
                continue;
            };
            if meta.trashed {
                continue;
            }
            out.push(SessionSummary {
                current: current.trim() == meta.id,
                meta,
            });
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.meta.updated_at));
        out
    }

    pub fn update(&mut self, ws: &Workspace, goal: &str) -> Workspace {
        let mut next = ws.clone();
        next.meta.goal = goal.to_string();
        next.meta.updated_at = now_ms();
        self.save(&next);
        next
    }

    pub fn trash(&mut self, session_id: &str) -> bool {
        let Some(mut ws) = self.open(session_id) else {
            return false;
        };
        ws.meta.trashed = true;
        ws.meta.updated_at = now_ms();
        self.save(&ws);
        true
    }

    fn save(&self, ws: &Workspace) {
        let _ = fs::create_dir_all(&ws.dir);
        let _ = fs::write(
            Path::new(&ws.dir).join("meta.json"),
            serde_json::to_string_pretty(&ws.meta).unwrap_or_default(),
        );
    }

    pub fn read_context(&self, session_id: &str, from_seq: i64, to_seq: i64) -> Vec<ContextEntry> {
        let Some(dir) = self.session_dir(session_id) else {
            return Vec::new();
        };
        let file = dir.join("context.jsonl");
        let Ok(text) = fs::read_to_string(file) else {
            return Vec::new();
        };
        text.lines()
            .filter_map(|line| serde_json::from_str::<ContextEntry>(line).ok())
            .filter(|e| e.seq >= from_seq && e.seq <= to_seq)
            .collect()
    }

    pub fn search(&self, query: &str, limit: usize) -> Vec<ContextHit> {
        let needle = query.to_lowercase();
        let mut hits = Vec::new();
        let Ok(sessions) = fs::read_dir(&self.base) else {
            return hits;
        };
        for session in sessions.flatten() {
            let id = session.file_name().to_string_lossy().to_string();
            let Ok(text) = fs::read_to_string(session.path().join("context.jsonl")) else {
                continue;
            };
            for line in text.lines() {
                let Ok(entry) = serde_json::from_str::<ContextEntry>(line) else {
                    continue;
                };
                if entry.content.to_lowercase().contains(&needle) {
                    let snippet: String = entry.content.chars().take(160).collect();
                    hits.push(ContextHit {
                        session_id: id.clone(),
                        seq: entry.seq,
                        kind: entry.kind,
                        snippet,
                    });
                    if hits.len() >= limit {
                        return hits;
                    }
                }
            }
        }
        hits
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextEntry {
    pub seq: i64,
    #[serde(rename = "type")]
    pub kind: String,
    pub content: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextHit {
    pub session_id: String,
    pub seq: i64,
    pub kind: String,
    pub snippet: String,
}

pub struct ContextLog {
    file: PathBuf,
    seq: i64,
}

impl ContextLog {
    pub fn new(file: impl Into<PathBuf>) -> Self {
        let file = file.into();
        let seq = fs::read_to_string(&file)
            .map(|t| t.lines().count() as i64)
            .unwrap_or(0);
        Self { file, seq }
    }

    pub fn retarget(&mut self, file: impl Into<PathBuf>) {
        self.file = file.into();
        self.seq = 0;
    }

    pub fn append(&mut self, kind: &str, content: &str) -> ContextEntry {
        self.seq += 1;
        let entry = ContextEntry {
            seq: self.seq,
            kind: kind.into(),
            content: content.into(),
            at: now_ms(),
        };
        if let Some(dir) = self.file.parent() {
            let _ = fs::create_dir_all(dir);
        }
        if let Ok(mut f) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file)
        {
            use std::io::Write;
            let _ = writeln!(f, "{}", serde_json::to_string(&entry).unwrap_or_default());
        }
        entry
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fact {
    pub id: String,
    pub content: String,
    pub source: String,
    pub tags: Vec<String>,
    pub confidence: f64,
    pub created_at: i64,
}

pub struct MemoryStore {
    file: PathBuf,
    facts: Vec<Fact>,
}

impl MemoryStore {
    pub fn new(file: impl Into<PathBuf>) -> Self {
        let file = file.into();
        let facts = fs::read_to_string(&file)
            .ok()
            .and_then(|t| serde_json::from_str::<Vec<Fact>>(&t).ok())
            .unwrap_or_default();
        Self { file, facts }
    }

    pub fn all(&self) -> &[Fact] {
        &self.facts
    }

    pub fn remember(
        &mut self,
        content: &str,
        source: &str,
        tags: Vec<String>,
        confidence: f64,
    ) -> Fact {
        let fact = Fact {
            id: format!("f{}-{}", now_ms(), self.facts.len() + 1),
            content: content.to_string(),
            source: source.to_string(),
            tags,
            confidence,
            created_at: now_ms(),
        };
        self.facts.push(fact.clone());
        self.persist();
        fact
    }

    /// 关键字加权检索（无 BM25 依赖；BM25 在 context crate 中实现）。
    pub fn query(&self, text: &str, limit: usize) -> Vec<Fact> {
        let needle = text.to_lowercase();
        let mut scored: Vec<(f64, Fact)> = self
            .facts
            .iter()
            .filter_map(|f| {
                let hay = format!("{} {}", f.content, f.tags.join(" ")).to_lowercase();
                if !hay.contains(&needle) {
                    return None;
                }
                let score = f.confidence
                    + if f.content.to_lowercase().contains(&needle) {
                        0.5
                    } else {
                        0.0
                    };
                Some((score, f.clone()))
            })
            .collect();
        scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        scored.into_iter().take(limit).map(|(_, f)| f).collect()
    }

    fn persist(&self) {
        if let Some(dir) = self.file.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(
            &self.file,
            serde_json::to_string_pretty(&self.facts).unwrap_or_default(),
        );
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 会话 id 只允许 [A-Za-z0-9_-]：它是目录名，出现 .、/、反斜杠、空白都可能是
/// 目录穿越或跨平台非法名（中危#6）。
pub fn is_valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_id_charset_is_restricted() {
        for ok in ["s123-1", "abc_DEF-09", "a"] {
            assert!(is_valid_session_id(ok), "should accept: {ok}");
        }
        for bad in [
            "",
            "../x",
            "..",
            "a/b",
            r"a\b",
            "a b",
            "a:b",
            "a.b",
            "..",
            "a\0b",
        ] {
            assert!(!is_valid_session_id(bad), "should reject: {bad:?}");
        }
    }

    /// 回归（中危#6）：旧实现 session_dir 直接拼 id，open("../escape") 能读外部目录。
    #[test]
    fn regression_store_rejects_traversal() {
        let root = tempfile::tempdir().unwrap();
        let mut store = WorkspaceStore::new(root.path().join("sessions"));
        let ws = store.create("目标会话");

        // 会话目录外放一份合法 meta.json，旧实现会通过 ../../../ 读到它。
        let outside = root.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        let meta = WorkspaceMeta {
            id: "outside".into(),
            goal: "越界".into(),
            created_at: 0,
            updated_at: 0,
            trashed: false,
        };
        fs::write(
            outside.join("meta.json"),
            serde_json::to_string(&meta).unwrap(),
        )
        .unwrap();

        for bad in [
            "../outside",
            "..",
            "../..",
            "a/b",
            r"..\outside",
            "",
        ] {
            assert!(store.open(bad).is_none(), "open should reject: {bad:?}");
            assert!(
                store.read_context(bad, 0, i64::MAX).is_empty(),
                "read_context should reject: {bad:?}"
            );
            assert!(!store.trash(bad), "trash should reject: {bad:?}");
        }
        // 合法 id 仍然可用。
        assert!(store.open(&ws.meta.id).is_some());
    }
}
