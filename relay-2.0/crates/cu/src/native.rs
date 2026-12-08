//! computer-use-rs 真桌面适配（`--features native`）。
//!
//! Linux/X11 下需要 AT-SPI2 与可用的显示；无头测试请使用 MemoryBackend。

use crate::backend::{CuBackend, NodeSnapshot, Snapshot};
use crate::error::{CuError, CuResult};
use computer_use::{
    CaptureOptions, ClickOptions, ClickTarget, Computer, ElementStates,
    MouseButton as CuMouseButton, NativeBackend, ScrollDirection,
};
use relay_shared::{MouseButton, Point};

pub struct NativeDesktop {
    computer: Computer<NativeBackend>,
    app: String,
    width: i32,
    height: i32,
    cursor: Point,
}

impl NativeDesktop {
    pub fn new(app: impl Into<String>) -> CuResult<Self> {
        let computer =
            Computer::new().map_err(|e| CuError::Backend(format!("创建 Computer 失败：{e}")))?;
        Ok(Self {
            computer,
            app: app.into(),
            width: 0,
            height: 0,
            cursor: Point::default(),
        })
    }

    fn computer_button(button: MouseButton) -> CuMouseButton {
        match button {
            MouseButton::Left => CuMouseButton::Left,
            MouseButton::Right => CuMouseButton::Right,
            MouseButton::Middle => CuMouseButton::Middle,
        }
    }
}

impl CuBackend for NativeDesktop {
    fn screen_size(&self) -> (i32, i32) {
        (self.width, self.height)
    }

    fn snapshot(&mut self, include_screenshot: bool) -> CuResult<Snapshot> {
        let options = CaptureOptions::default()
            .include_screenshot(include_screenshot)
            .max_nodes(2000)
            .max_screenshot_dimension(Some(1920));
        let state = self
            .computer
            .get_app_state(&self.app, &options)
            .map_err(|e| CuError::Backend(e.to_string()))?;
        self.width = state.window.frame.size.width as i32;
        self.height = state.window.frame.size.height as i32;
        let nodes = state
            .elements
            .iter()
            .map(|element| {
                let frame = element.frame;
                NodeSnapshot {
                    index: element.index,
                    role: element.role.clone(),
                    name: element.label().unwrap_or("").to_string(),
                    value: element.value.clone(),
                    x: frame.map(|f| f.origin.x as i32).unwrap_or(0),
                    y: frame.map(|f| f.origin.y as i32).unwrap_or(0),
                    w: frame.map(|f| f.size.width as i32).unwrap_or(0),
                    h: frame.map(|f| f.size.height as i32).unwrap_or(0),
                    enabled: !element.states.contains(ElementStates::DISABLED),
                    focused: element.states.contains(ElementStates::FOCUSED),
                    depth: element.depth as u32,
                }
            })
            .collect();
        let screenshot = if include_screenshot {
            state.screenshot.as_ref().map(|s| s.png().to_vec())
        } else {
            None
        };
        Ok(Snapshot {
            width: self.width,
            height: self.height,
            nodes,
            screenshot,
            cursor: self.cursor,
            stable: true,
        })
    }

    fn click(&mut self, x: i32, y: i32, button: MouseButton, count: u32) -> CuResult<()> {
        self.cursor = Point { x, y };
        let options = ClickOptions::default()
            .button(Self::computer_button(button))
            .count(count);
        self.computer
            .click(
                &self.app,
                ClickTarget::Screen {
                    x: x as f64,
                    y: y as f64,
                },
                options,
            )
            .map(|_| ())
            .map_err(|e| CuError::Backend(e.to_string()))
    }

    fn move_to(&mut self, x: i32, y: i32) -> CuResult<()> {
        // computer-use-rs 没有单独的移动原语；记录光标位置，不产生点击。
        self.cursor = Point { x, y };
        Ok(())
    }

    fn drag(&mut self, from: Point, to: Point) -> CuResult<()> {
        self.computer
            .drag_screen(
                &self.app,
                computer_use::Point::new(from.x as f64, from.y as f64),
                computer_use::Point::new(to.x as f64, to.y as f64),
            )
            .map_err(|e| CuError::Backend(e.to_string()))?;
        self.cursor = to;
        Ok(())
    }

    fn scroll(&mut self, x: i32, y: i32, dx: i32, dy: i32) -> CuResult<()> {
        let (direction, distance) = if dy.abs() >= dx.abs() {
            (
                if dy >= 0 {
                    ScrollDirection::Down
                } else {
                    ScrollDirection::Up
                },
                dy.abs(),
            )
        } else {
            (
                if dx >= 0 {
                    ScrollDirection::Right
                } else {
                    ScrollDirection::Left
                },
                dx.abs(),
            )
        };
        let pages = (distance as f64 / 600.0).max(0.25);
        self.computer
            .scroll_at(
                &self.app,
                ClickTarget::Screen {
                    x: x as f64,
                    y: y as f64,
                },
                direction,
                pages,
            )
            .map_err(|e| CuError::Backend(e.to_string()))
    }

    fn type_text(&mut self, text: &str) -> CuResult<()> {
        self.computer
            .type_text(&self.app, text)
            .map_err(|e| CuError::Backend(e.to_string()))
    }

    fn key(&mut self, keys: &str) -> CuResult<()> {
        self.computer
            .press_key(&self.app, keys)
            .map_err(|e| CuError::Backend(e.to_string()))
    }
}
