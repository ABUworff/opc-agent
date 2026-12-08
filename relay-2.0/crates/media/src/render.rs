//! 帧渲染计划：校验 renderAt 契约、生成确定性的帧时间表。
//!
//! 真正的截图需要 Chromium 渲染器（T5 之后接入）；无渲染器时如实返回 NOT_AVAILABLE，
//! 但计划校验与帧列表完全可以离线测试。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FrameErrorCode {
    MissingRenderAt,
    NonDeterministic,
    FrameTimeout,
    Internal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FramePlan {
    pub html: String,
    pub w: u32,
    pub h: u32,
    pub dpr: f64,
    pub duration: f64,
    pub fps: u32,
    pub parallel: usize,
    pub frame_dir: String,
    pub source_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FramesResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<FrameErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub total: usize,
    pub rendered: usize,
    pub skipped: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_frame: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_frame: Option<String>,
}

pub fn frame_count(duration: f64, fps: u32) -> usize {
    ((duration.max(0.0) * fps as f64).round() as usize).max(1)
}

/// 帧时间点：i / fps，严格小于 duration。
pub fn frame_times(duration: f64, fps: u32) -> Vec<f64> {
    let fps = fps.max(1);
    let total = frame_count(duration, fps);
    (0..total)
        .map(|i| (i as f64 / fps as f64 * 1000.0).round() / 1000.0)
        .filter(|t| *t < duration)
        .collect()
}

pub fn frame_name(index: usize) -> String {
    format!("frame-{:05}.png", index)
}

/// 校验页面是否实现 window.renderAt(t)。
pub fn validate_plan(plan: &FramePlan) -> Result<(), (FrameErrorCode, String)> {
    if plan.duration <= 0.0 {
        return Err((FrameErrorCode::Internal, "duration 必须大于 0".into()));
    }
    if plan.fps == 0 || plan.fps > 120 {
        return Err((FrameErrorCode::Internal, "fps 必须在 1..=120".into()));
    }
    if !plan.html.contains("window.renderAt") {
        return Err((
            FrameErrorCode::MissingRenderAt,
            "页面没有实现 window.renderAt(t)。最小示例：<script>window.renderAt=(t)=>{document.body.style.opacity=String(Math.min(1,t))}</script>".into(),
        ));
    }
    Ok(())
}

/// 没有 Chromium 渲染器时的诚实返回。
pub fn not_available(plan: &FramePlan) -> FramesResult {
    FramesResult {
        ok: false,
        code: Some(FrameErrorCode::Internal),
        detail: Some("NOT_AVAILABLE：未接入 Chromium 帧渲染器".into()),
        total: frame_count(plan.duration, plan.fps),
        rendered: 0,
        skipped: 0,
        failed_frame: None,
        first_frame: None,
    }
}
