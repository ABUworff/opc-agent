//! 常驻 CU 会话：`step(action) -> Observation`，每步生成新快照并让旧 ref 失效。

use crate::backend::{wait_stable, CuBackend};
use crate::error::{CuError, CuResult};
use base64::Engine;
use relay_shared::{parse_element_ref, Action, Element, MouseButton, Observation, Point, Target};
use std::time::Instant;

struct CurrentSnapshot {
    snapshot_id: String,
    elements: Vec<Element>,
    cursor: Point,
}

#[derive(Debug, Clone)]
pub struct StepRecord {
    pub action: Action,
    pub snapshot_id: String,
    pub elapsed_ms: u64,
    pub ok: bool,
    pub detail: Option<String>,
}

/// 单例会话：持有唯一 Computer 抽象，串行执行动作。
pub struct Session {
    backend: Box<dyn CuBackend>,
    seq: u64,
    current: Option<CurrentSnapshot>,
    max_wait_ms: u64,
    interval_ms: u64,
    history: Vec<StepRecord>,
}

impl Session {
    pub fn new(backend: Box<dyn CuBackend>) -> Self {
        Self {
            backend,
            seq: 0,
            current: None,
            max_wait_ms: 1_500,
            interval_ms: 20,
            history: Vec::new(),
        }
    }

    pub fn memory() -> Self {
        Self::new(Box::new(crate::backend::MemoryBackend::new()))
    }

    pub fn with_timing(mut self, max_wait_ms: u64, interval_ms: u64) -> Self {
        self.max_wait_ms = max_wait_ms.max(interval_ms);
        self.interval_ms = interval_ms.max(1);
        self
    }

    pub fn backend(&self) -> &dyn CuBackend {
        self.backend.as_ref()
    }

    pub fn backend_mut(&mut self) -> &mut dyn CuBackend {
        self.backend.as_mut()
    }

    pub fn history(&self) -> &[StepRecord] {
        &self.history
    }

    pub fn current_snapshot_id(&self) -> Option<&str> {
        self.current.as_ref().map(|c| c.snapshot_id.as_str())
    }

    /// 解析目标：元素引用必须属于「当前」快照，点坐标直接透传。
    fn resolve_target(&self, target: &Target) -> CuResult<(i32, i32)> {
        match target {
            Target::Point { x, y } => Ok((*x, *y)),
            Target::ElementRef { ref_id } => {
                let Some((snapshot, index)) = parse_element_ref(ref_id) else {
                    return Err(CuError::RefOutOfRange {
                        ref_id: ref_id.clone(),
                    });
                };
                let current = self.current.as_ref().ok_or(CuError::RefNotFound)?;
                if current.snapshot_id != snapshot {
                    return Err(CuError::StaleRef {
                        ref_id: ref_id.clone(),
                        snapshot: snapshot.to_string(),
                        current: current.snapshot_id.clone(),
                    });
                }
                let element =
                    current
                        .elements
                        .get(index as usize)
                        .ok_or_else(|| CuError::RefOutOfRange {
                            ref_id: ref_id.clone(),
                        })?;
                Ok(element.center())
            }
        }
    }

    /// 执行一步动作并返回新观测。任何动作之后旧 ref 自动失效。
    pub async fn step(&mut self, action: Action) -> CuResult<Observation> {
        let started = Instant::now();
        let include_screenshot = matches!(action, Action::Observe | Action::Screenshot);

        let applied = self.apply(&action);
        if let Err(err) = applied {
            self.history.push(StepRecord {
                action: action.clone(),
                snapshot_id: self
                    .current
                    .as_ref()
                    .map(|c| c.snapshot_id.clone())
                    .unwrap_or_default(),
                elapsed_ms: started.elapsed().as_millis() as u64,
                ok: false,
                detail: Some(err.to_string()),
            });
            return Err(err);
        }

        let (snapshot, stable) = wait_stable(
            self.backend.as_mut(),
            include_screenshot,
            self.max_wait_ms,
            self.interval_ms,
        )
        .await?;

        let snapshot_id = format!("s{}", self.seq);
        self.seq += 1;

        let mut elements = Vec::with_capacity(snapshot.nodes.len());
        for node in &snapshot.nodes {
            elements.push(Element {
                id: format!("@{snapshot_id}:{}", node.index),
                index: node.index as u32,
                role: node.role.clone(),
                name: node.name.clone(),
                value: node.value.clone(),
                x: node.x,
                y: node.y,
                w: node.w,
                h: node.h,
                enabled: node.enabled,
                focused: node.focused,
                depth: node.depth,
            });
        }

        let screenshot = if include_screenshot {
            snapshot
                .screenshot
                .as_ref()
                .map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes))
        } else {
            None
        };

        let cursor = snapshot.cursor;
        self.current = Some(CurrentSnapshot {
            snapshot_id: snapshot_id.clone(),
            elements: elements.clone(),
            cursor,
        });

        let observation = Observation {
            snapshot_id: snapshot_id.clone(),
            at: crate::now_ms(),
            elements,
            screenshot,
            width: snapshot.width,
            height: snapshot.height,
            cursor,
            stable,
            elapsed_ms: started.elapsed().as_millis() as u64,
        };
        self.history.push(StepRecord {
            action,
            snapshot_id,
            elapsed_ms: observation.elapsed_ms,
            ok: true,
            detail: if stable {
                None
            } else {
                Some("waitStable 超时，返回最后一帧".into())
            },
        });
        Ok(observation)
    }

    fn apply(&mut self, action: &Action) -> CuResult<()> {
        match action {
            Action::Observe | Action::Screenshot => Ok(()),
            Action::Wait { ms } => {
                self.backend.wait(*ms);
                Ok(())
            }
            Action::Click { target, button } => {
                let (x, y) = self.resolve_target(target)?;
                self.backend.click(x, y, *button, 1)
            }
            Action::DoubleClick { target } => {
                let (x, y) = self.resolve_target(target)?;
                self.backend.click(x, y, MouseButton::Left, 2)
            }
            Action::Move { target } => {
                let (x, y) = self.resolve_target(target)?;
                self.backend.move_to(x, y)
            }
            Action::Drag { from, to } => {
                let (fx, fy) = self.resolve_target(from)?;
                let (tx, ty) = self.resolve_target(to)?;
                self.backend
                    .drag(Point { x: fx, y: fy }, Point { x: tx, y: ty })
            }
            Action::Scroll { target, dx, dy } => {
                let (x, y) = match target {
                    Some(t) => self.resolve_target(t)?,
                    None => {
                        let current = self.current.as_ref();
                        let point = current.map(|c| c.cursor).unwrap_or_default();
                        (point.x, point.y)
                    }
                };
                self.backend.scroll(x, y, *dx, *dy)
            }
            Action::Type { text } => self.backend.type_text(text),
            Action::Key { keys } => self.backend.key(keys),
        }
    }
}
