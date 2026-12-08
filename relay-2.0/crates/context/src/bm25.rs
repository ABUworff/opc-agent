//! BM25 检索：工具目录的轻量检索。
//!
//! 中文没有空格，整句会被切成一个长 token；对连续 CJK 段额外产出二元组，
//! 索引侧与查询侧用同一套切分。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

const K1: f64 = 1.2;
const B: f64 = 0.75;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bm25Doc {
    pub name: String,
    pub desc: String,
    pub args: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bm25Hit {
    pub name: String,
    pub desc: String,
    pub score: f64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub fallback: bool,
}

struct IndexedDoc {
    name: String,
    desc: String,
    tokens: Vec<String>,
}

pub struct Bm25Index {
    docs: Vec<IndexedDoc>,
    idf: HashMap<String, f64>,
    avg_len: f64,
}

fn is_cjk(c: char) -> bool {
    ('\u{4e00}'..='\u{9fa5}').contains(&c)
}

fn cjk_bigrams(seg: &[char]) -> Vec<String> {
    if seg.len() < 2 {
        return vec![seg.iter().collect()];
    }
    (0..seg.len() - 1)
        .map(|i| seg[i..i + 2].iter().collect())
        .collect()
}

/// 小写、按非 `[a-z0-9_ 中文]` 切分，纯中文 token 追加二元组。
pub fn tokenize(input: &str) -> Vec<String> {
    let lowered = input.to_lowercase();
    let mut raw: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in lowered.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || is_cjk(ch) {
            current.push(ch);
        } else if !current.is_empty() {
            raw.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        raw.push(current);
    }

    let mut out = Vec::new();
    for tok in raw {
        let chars: Vec<char> = tok.chars().collect();
        let all_cjk = !chars.is_empty() && chars.iter().all(|c| is_cjk(*c));
        out.push(tok);
        if all_cjk {
            out.extend(cjk_bigrams(&chars));
        }
    }
    out
}

impl Bm25Index {
    pub fn new(docs: Vec<Bm25Doc>) -> Self {
        let docs: Vec<IndexedDoc> = docs
            .into_iter()
            .map(|d| {
                let tokens = tokenize(&format!("{} {} {}", d.name, d.desc, d.args));
                IndexedDoc {
                    name: d.name,
                    desc: d.desc,
                    tokens,
                }
            })
            .collect();
        let total: usize = docs.iter().map(|d| d.tokens.len()).sum();
        let avg_len = total as f64 / docs.len().max(1) as f64;

        let mut df: HashMap<String, usize> = HashMap::new();
        for doc in &docs {
            let unique: HashSet<&String> = doc.tokens.iter().collect();
            for token in unique {
                *df.entry(token.clone()).or_insert(0) += 1;
            }
        }
        let n = docs.len() as f64;
        let idf = df
            .into_iter()
            .map(|(token, df)| {
                let value = (1.0 + (n - df as f64 + 0.5) / (df as f64 + 0.5)).ln();
                (token, value)
            })
            .collect();

        Self { docs, idf, avg_len }
    }

    /// 零命中退回子串匹配，再没有就返回空。
    pub fn search(&self, query: &str, limit: usize) -> Vec<Bm25Hit> {
        let q = tokenize(query);
        if q.is_empty() {
            return Vec::new();
        }
        let mut scored: Vec<(usize, Bm25Hit)> = self
            .docs
            .iter()
            .enumerate()
            .filter_map(|(i, doc)| {
                let mut score = 0.0;
                let len = doc.tokens.len() as f64;
                for token in &q {
                    let tf = doc
                        .tokens
                        .iter()
                        .filter(|x| *x == token || x.starts_with(token.as_str()))
                        .count() as f64;
                    if tf == 0.0 {
                        continue;
                    }
                    let idf = self.idf.get(token).copied().unwrap_or(0.0);
                    score += idf
                        * ((tf * (K1 + 1.0)) / (tf + K1 * (1.0 - B + (B * len) / self.avg_len)));
                }
                if score > 0.0 {
                    Some((
                        i,
                        Bm25Hit {
                            name: doc.name.clone(),
                            desc: doc.desc.clone(),
                            score,
                            fallback: false,
                        },
                    ))
                } else {
                    None
                }
            })
            .collect();
        // 稳定排序：分数相同保持目录顺序（与旧版 Array.prototype.sort 一致）。
        scored.sort_by(|a, b| {
            b.1.score
                .partial_cmp(&a.1.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        if !scored.is_empty() {
            return scored.into_iter().take(limit).map(|(_, h)| h).collect();
        }

        let lower = query.to_lowercase();
        self.docs
            .iter()
            .filter(|d| {
                d.name.to_lowercase().contains(&lower) || d.desc.to_lowercase().contains(&lower)
            })
            .take(limit)
            .map(|d| Bm25Hit {
                name: d.name.clone(),
                desc: d.desc.clone(),
                score: 0.0,
                fallback: true,
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn docs() -> Vec<Bm25Doc> {
        vec![
            Bm25Doc {
                name: "canvas.addNode".into(),
                desc: "在画布上新增一张卡片".into(),
                args: "kind, x, y, w, h".into(),
            },
            Bm25Doc {
                name: "canvas.connect".into(),
                desc: "连接画布上的两张卡片".into(),
                args: "from, to".into(),
            },
            Bm25Doc {
                name: "doc.replaceBlock".into(),
                desc: "改写文档中的某个块".into(),
                args: "blockId, html".into(),
            },
            Bm25Doc {
                name: "browser.snapshot".into(),
                desc: "读取当前页面结构".into(),
                args: "tabId".into(),
            },
        ]
    }

    #[test]
    fn ranks_relevant_tool_first() {
        let index = Bm25Index::new(docs());
        let hits = index.search("画布 卡片", 3);
        assert!(!hits.is_empty());
        // 旧版公式对较长文档做长度惩罚：connect 的 args 更短，因此排第一。
        assert_eq!(hits[0].name, "canvas.connect");
        assert_eq!(hits[1].name, "canvas.addNode");
        assert!(hits[0].score > 0.0);
    }

    #[test]
    fn prefix_and_cjk_bigram_work() {
        let index = Bm25Index::new(docs());
        let hits = index.search("文档", 3);
        assert_eq!(hits[0].name, "doc.replaceBlock");
        let prefix = index.search("canvas.add", 3);
        // 前缀 tf 命中，但 idf 只统计文档中真实出现的 token，因此 add 不贡献分数。
        assert!(prefix.iter().any(|h| h.name == "canvas.addNode"));
        assert_eq!(prefix[0].name, "canvas.connect");
    }

    #[test]
    fn fallback_substring_is_marked() {
        let index = Bm25Index::new(docs());
        let hits = index.search("Node", 3);
        // "node" 不是任何文档 token 的前缀（addnode 不以前缀 node 开头），走子串回退。
        assert!(!hits.is_empty());
        assert!(hits.iter().all(|h| h.fallback));
        assert_eq!(hits[0].name, "canvas.addNode");
    }

    #[test]
    fn empty_query_returns_empty() {
        let index = Bm25Index::new(docs());
        assert!(index.search("  ", 3).is_empty());
    }
}
