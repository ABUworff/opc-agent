//! 桌面抽象层：真桌面由 computer-use-rs 适配，测试用 MemoryBackend。
//!
//! 坐标一律为屏幕点、左上原点。

use crate::error::{CuError, CuResult};
use relay_shared::{MouseButton, Point};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq)]
pub struct NodeSnapshot {
    pub index: usize,
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub enabled: bool,
    pub focused: bool,
    pub depth: u32,
}

#[derive(Debug, Clone)]
pub struct Snapshot {
    pub width: i32,
    pub height: i32,
    pub nodes: Vec<NodeSnapshot>,
    pub screenshot: Option<Vec<u8>>,
    pub cursor: Point,
    pub stable: bool,
}

impl Snapshot {
    /// 稳定指纹：元素布局与值 + 截图内容。
    pub fn fingerprint(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        self.width.hash(&mut hasher);
        self.height.hash(&mut hasher);
        self.cursor.x.hash(&mut hasher);
        self.cursor.y.hash(&mut hasher);
        for node in &self.nodes {
            node.role.hash(&mut hasher);
            node.name.hash(&mut hasher);
            node.value.hash(&mut hasher);
            (node.x, node.y, node.w, node.h).hash(&mut hasher);
            node.enabled.hash(&mut hasher);
            node.focused.hash(&mut hasher);
        }
        if let Some(shot) = &self.screenshot {
            shot.len().hash(&mut hasher);
            shot.hash(&mut hasher);
        }
        hasher.finish()
    }
}

pub trait CuBackend: Send {
    fn screen_size(&self) -> (i32, i32);
    /// 抓一次快照；`include_screenshot` 为 false 时允许不返回像素。
    fn snapshot(&mut self, include_screenshot: bool) -> CuResult<Snapshot>;
    fn click(&mut self, x: i32, y: i32, button: MouseButton, count: u32) -> CuResult<()>;
    fn move_to(&mut self, x: i32, y: i32) -> CuResult<()>;
    fn drag(&mut self, from: Point, to: Point) -> CuResult<()>;
    fn scroll(&mut self, x: i32, y: i32, dx: i32, dy: i32) -> CuResult<()>;
    fn type_text(&mut self, text: &str) -> CuResult<()>;
    fn key(&mut self, keys: &str) -> CuResult<()>;
    fn wait(&mut self, ms: u64) {
        if ms > 0 {
            std::thread::sleep(Duration::from_millis(ms.min(5_000)));
        }
    }
}

/// 1×1 透明 PNG，用于无头假桌面的截图占位。
pub const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

#[derive(Debug, Clone)]
pub struct MemNode {
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub enabled: bool,
    pub focused: bool,
    pub depth: u32,
}

impl MemNode {
    pub fn new(role: &str, name: &str, x: i32, y: i32, w: i32, h: i32) -> Self {
        Self {
            role: role.into(),
            name: name.into(),
            value: None,
            x,
            y,
            w,
            h,
            enabled: true,
            focused: false,
            depth: 1,
        }
    }

    fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && x <= self.x + self.w && y >= self.y && y <= self.y + self.h
    }
}

/// 内存假桌面：可断言动作效果，可模拟前几帧不稳定。
pub struct MemoryBackend {
    pub width: i32,
    pub height: i32,
    pub nodes: Vec<MemNode>,
    pub clicks: usize,
    pub typed: String,
    pub keys: Vec<String>,
    pub snapshots: usize,
    /// 前 N 次快照返回 stable=false（测 waitStable）。
    pub unstable_ticks: u32,
    pub cursor: Point,
    pub screenshot: Option<Vec<u8>>,
    pub fail_snapshot: bool,
}

impl MemoryBackend {
    pub fn new() -> Self {
        Self {
            width: 1280,
            height: 800,
            nodes: vec![
                MemNode::new("window", "Relay 演示", 0, 0, 1280, 800),
                MemNode::new("button", "确定", 100, 120, 120, 40),
                MemNode::new("button", "取消", 240, 120, 120, 40),
                MemNode::new("text field", "输入内容", 100, 200, 400, 36),
                MemNode::new("list item", "第一项", 100, 280, 400, 32),
            ],
            clicks: 0,
            typed: String::new(),
            keys: Vec::new(),
            snapshots: 0,
            unstable_ticks: 0,
            cursor: Point::default(),
            screenshot: None,
            fail_snapshot: false,
        }
    }

    /// 首帧不稳定两次，之后稳定：验证 waitStable 不是「抓一次就算」。
    pub fn jittery(mut self, ticks: u32) -> Self {
        self.unstable_ticks = ticks;
        self
    }

    pub fn with_screenshot(mut self) -> Self {
        self.screenshot = Some(TINY_PNG.to_vec());
        self
    }

    pub fn focused_index(&self) -> Option<usize> {
        self.nodes.iter().position(|n| n.focused)
    }
}

impl Default for MemoryBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl CuBackend for MemoryBackend {
    fn screen_size(&self) -> (i32, i32) {
        (self.width, self.height)
    }

    fn snapshot(&mut self, include_screenshot: bool) -> CuResult<Snapshot> {
        if self.fail_snapshot {
            return Err(CuError::Backend("假桌面被设置为抓取失败".into()));
        }
        self.snapshots += 1;
        let stable = if self.unstable_ticks > 0 {
            self.unstable_ticks -= 1;
            false
        } else {
            true
        };
        let mut nodes = Vec::with_capacity(self.nodes.len());
        for (index, node) in self.nodes.iter().enumerate() {
            let mut value = node.value.clone();
            if node.role == "text field" && node.focused {
                value = Some(self.typed.clone());
            }
            nodes.push(NodeSnapshot {
                index,
                role: node.role.clone(),
                name: node.name.clone(),
                value,
                x: node.x,
                y: node.y,
                w: node.w,
                h: node.h,
                enabled: node.enabled,
                focused: node.focused,
                depth: node.depth,
            });
        }
        let cursor = if stable {
            self.cursor
        } else {
            Point {
                x: self.cursor.x + self.unstable_ticks as i32,
                y: self.cursor.y,
            }
        };
        Ok(Snapshot {
            width: self.width,
            height: self.height,
            nodes,
            screenshot: if include_screenshot {
                self.screenshot.clone()
            } else {
                None
            },
            cursor,
            stable,
        })
    }

    fn click(&mut self, x: i32, y: i32, _button: MouseButton, _count: u32) -> CuResult<()> {
        self.clicks += 1;
        self.cursor = Point { x, y };
        let hit = self
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.role != "window" && n.contains(x, y))
            .map(|(i, _)| i)
            .next_back();
        for (index, node) in self.nodes.iter_mut().enumerate() {
            node.focused = hit == Some(index);
        }
        Ok(())
    }

    fn move_to(&mut self, x: i32, y: i32) -> CuResult<()> {
        self.cursor = Point { x, y };
        Ok(())
    }

    fn drag(&mut self, from: Point, to: Point) -> CuResult<()> {
        self.cursor = to;
        let _ = from;
        Ok(())
    }

    fn scroll(&mut self, x: i32, y: i32, _dx: i32, _dy: i32) -> CuResult<()> {
        self.cursor = Point { x, y };
        Ok(())
    }

    fn type_text(&mut self, text: &str) -> CuResult<()> {
        self.typed.push_str(text);
        if let Some(node) = self
            .nodes
            .iter_mut()
            .find(|n| n.role == "text field" && n.focused)
        {
            node.value = Some(self.typed.clone());
        }
        Ok(())
    }

    fn key(&mut self, keys: &str) -> CuResult<()> {
        self.keys.push(keys.to_string());
        if keys.contains("Return") || keys == "Enter" {
            self.typed.push('\n');
        }
        Ok(())
    }
}

/// 以固定间隔采样，直到连续两次指纹相同（或超时）。
pub async fn wait_stable<B: CuBackend + ?Sized>(
    backend: &mut B,
    include_screenshot: bool,
    max_ms: u64,
    interval_ms: u64,
) -> CuResult<(Snapshot, bool)> {
    let start = Instant::now();
    let mut last = backend.snapshot(include_screenshot)?;
    let _ = last.stable;
    let mut previous = last.fingerprint();
    while start.elapsed().as_millis() < max_ms as u128 {
        tokio::time::sleep(Duration::from_millis(interval_ms)).await;
        let next = backend.snapshot(include_screenshot)?;
        let fingerprint = next.fingerprint();
        if fingerprint == previous {
            return Ok((next, true));
        }
        previous = fingerprint;
        last = next;
    }
    Ok((last, false))
}
