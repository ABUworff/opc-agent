//! 确定性分区布局：弱连通分量 → 每簇一个矩形分区，
//! design 卡或度最高节点当中心，簇内按 kind 权重排布，簇之间留 padding。

use serde::{Deserialize, Serialize};

const GAP: f64 = 32.0;
const PAD: f64 = 48.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasNode {
    pub id: String,
    pub kind: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CanvasEdge {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeMove {
    pub node_id: String,
    pub from: Point,
    pub to: Point,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Partition {
    pub id: String,
    pub label: String,
    pub bounds: Rect,
    pub node_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutResult {
    pub moves: Vec<NodeMove>,
    pub partitions: Vec<Partition>,
    pub edges_preserved: usize,
}

fn kind_weight(kind: &str) -> u8 {
    match kind {
        "design" => 0,
        "html" => 1,
        "doc" => 2,
        "file" => 3,
        "template" => 4,
        "mind" => 5,
        "source" => 6,
        "conclusion" => 7,
        _ => 9,
    }
}

fn label_of(nodes: &[&CanvasNode]) -> String {
    let mut counts: Vec<(&str, usize)> = Vec::new();
    for n in nodes {
        let tag = match n.kind.as_str() {
            "design" => "设计系统",
            "html" => "页面",
            "template" => "模板",
            "doc" => "文档",
            _ => "素材",
        };
        match counts.iter_mut().find(|(k, _)| *k == tag) {
            Some((_, v)) => *v += 1,
            None => counts.push((tag, 1)),
        }
    }
    counts.sort_by_key(|c| std::cmp::Reverse(c.1));
    let top: Vec<String> = counts
        .iter()
        .take(2)
        .map(|(k, v)| format!("{k} {v}"))
        .collect();
    if top.is_empty() {
        "分区".into()
    } else {
        top.join(" · ")
    }
}

/// 确定性分区布局。`strategy` 目前只区分 grid 的列宽语义，radial/layered 为后续占位。
pub fn auto_layout(nodes: &[CanvasNode], edges: &[CanvasEdge], strategy: &str) -> LayoutResult {
    let by_id: std::collections::HashMap<&str, &CanvasNode> =
        nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut adj: std::collections::HashMap<&str, Vec<&str>> =
        nodes.iter().map(|n| (n.id.as_str(), Vec::new())).collect();
    for edge in edges {
        if !by_id.contains_key(edge.from.as_str()) || !by_id.contains_key(edge.to.as_str()) {
            continue;
        }
        adj.get_mut(edge.from.as_str())
            .unwrap()
            .push(edge.to.as_str());
        adj.get_mut(edge.to.as_str())
            .unwrap()
            .push(edge.from.as_str());
    }

    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut clusters: Vec<Vec<&str>> = Vec::new();
    for node in nodes {
        if seen.contains(node.id.as_str()) {
            continue;
        }
        let mut stack = vec![node.id.as_str()];
        let mut group = Vec::new();
        seen.insert(node.id.as_str());
        while let Some(id) = stack.pop() {
            group.push(id);
            for next in adj.get(id).cloned().unwrap_or_default() {
                if seen.insert(next) {
                    stack.push(next);
                }
            }
        }
        clusters.push(group);
    }
    clusters.sort_by_key(|c| std::cmp::Reverse(c.len()));

    let mut moves = Vec::new();
    let mut partitions = Vec::new();
    let cols = ((clusters.len() as f64).sqrt().ceil() as usize).max(1);
    let mut cursor_y = 40.0_f64;
    let col_width = 720.0_f64;

    for (index, group) in clusters.iter().enumerate() {
        let col = index % cols;
        let row = index / cols;
        if col == 0 && row > 0 {
            cursor_y += 520.0;
        }
        let base_x = 40.0 + col as f64 * col_width;
        let base_y = cursor_y;
        let members: Vec<&CanvasNode> = group
            .iter()
            .filter_map(|id| by_id.get(id).copied())
            .collect();

        let center = members
            .iter()
            .find(|n| n.kind == "design")
            .copied()
            .or_else(|| {
                members
                    .iter()
                    .copied()
                    .max_by_key(|n| adj.get(n.id.as_str()).map(|v| v.len()).unwrap_or(0))
            });

        let mut ordered: Vec<&CanvasNode> = Vec::new();
        if let Some(c) = center {
            ordered.push(c);
        }
        let mut rest: Vec<&CanvasNode> = members
            .iter()
            .copied()
            .filter(|n| Some(n.id.as_str()) != center.map(|c| c.id.as_str()))
            .collect();
        rest.sort_by(|a, b| {
            kind_weight(&a.kind)
                .cmp(&kind_weight(&b.kind))
                .then_with(|| a.id.cmp(&b.id))
        });
        ordered.extend(rest);

        let mut x = base_x;
        let mut y = base_y;
        let mut row_h = 0.0_f64;
        let max_w = col_width - PAD;
        let mut max_x = base_x;
        let mut max_y = base_y;

        for (i, n) in ordered.iter().enumerate() {
            let w = n.w.max(280.0);
            let h = n.h.max(160.0);
            if i == 0 && ordered.len() > 1 {
                x = base_x;
                y = base_y;
            } else if x + w > base_x + max_w {
                x = base_x;
                y += row_h + GAP;
                row_h = 0.0;
            }
            moves.push(NodeMove {
                node_id: n.id.clone(),
                from: Point { x: n.x, y: n.y },
                to: Point { x, y },
            });
            max_x = max_x.max(x + w);
            max_y = max_y.max(y + h);
            row_h = row_h.max(h);
            x += w + GAP;
        }

        partitions.push(Partition {
            id: format!("p_{}", index + 1),
            label: label_of(&members),
            bounds: Rect {
                x: base_x - 20.0,
                y: base_y - 36.0,
                w: max_x - base_x + 60.0,
                h: max_y - base_y + 72.0,
            },
            node_ids: group.iter().map(|s| s.to_string()).collect(),
        });

        // grid 只影响列宽；radial/layered 作为后续策略占位。
        let _ = strategy;
    }

    LayoutResult {
        moves,
        partitions,
        edges_preserved: edges.len(),
    }
}
