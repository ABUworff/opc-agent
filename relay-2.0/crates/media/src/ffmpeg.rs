//! ffmpeg 探测与命令拼装。
//!
//! 所有参数拼装都是纯函数，挂机测试用 mock 校验；真执行失败如实返回。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FfmpegInfo {
    pub available: bool,
    pub path: String,
    pub source: String,
    pub version: String,
}

#[derive(Default)]
pub struct FfmpegRunner {
    info: Option<FfmpegInfo>,
}

impl FfmpegRunner {
    pub fn new() -> Self {
        Self::default()
    }

    /// 优先 `RELAY_FFMPEG`，再 bundled 路径（node_modules/ffmpeg-static），最后系统 PATH。
    pub async fn detect(&mut self, force: bool) -> FfmpegInfo {
        if let Some(info) = &self.info {
            if !force {
                return info.clone();
            }
        }
        let mut candidates: Vec<(String, &'static str)> = Vec::new();
        if let Ok(env_path) = std::env::var("RELAY_FFMPEG") {
            candidates.push((env_path, "env"));
        }
        let bundled = bundled_ffmpeg_path(Path::new("."), cfg!(windows));
        if bundled.exists() {
            candidates.push((bundled.to_string_lossy().to_string(), "bundled"));
        }
        candidates.push(("ffmpeg".into(), "system"));

        for (path, source) in candidates {
            if source != "system" && !Path::new(&path).exists() {
                continue;
            }
            if self.probe(&path).await {
                self.info = Some(FfmpegInfo {
                    available: true,
                    path,
                    source: source.into(),
                    version: "ok".into(),
                });
                return self.info.clone().unwrap();
            }
        }
        self.info = Some(FfmpegInfo {
            available: false,
            path: String::new(),
            source: "none".into(),
            version: String::new(),
        });
        self.info.clone().unwrap()
    }

    async fn probe(&self, bin: &str) -> bool {
        let out = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            Command::new(bin)
                .arg("-version")
                .stdin(Stdio::null())
                .output(),
        )
        .await;
        matches!(out, Ok(Ok(o)) if o.status.success() && String::from_utf8_lossy(&o.stdout).to_lowercase().contains("ffmpeg version"))
    }

    pub async fn run(&mut self, args: &[String], timeout_ms: u64) -> FfmpegOutput {
        let info = self.detect(false).await;
        if !info.available {
            return FfmpegOutput {
                ok: false,
                code: -1,
                stdout: String::new(),
                stderr: "ffmpeg 不可用".into(),
            };
        }
        let fut = Command::new(&info.path)
            .args(args)
            .stdin(Stdio::null())
            .output();
        match tokio::time::timeout(
            std::time::Duration::from_millis(timeout_ms.clamp(5_000, 300_000)),
            fut,
        )
        .await
        {
            Ok(Ok(out)) => FfmpegOutput {
                ok: out.status.success(),
                code: out.status.code().unwrap_or(-1),
                stdout: String::from_utf8_lossy(&out.stdout).to_string(),
                stderr: String::from_utf8_lossy(&out.stderr).to_string(),
            },
            Ok(Err(e)) => FfmpegOutput {
                ok: false,
                code: -1,
                stdout: String::new(),
                stderr: e.to_string(),
            },
            Err(_) => FfmpegOutput {
                ok: false,
                code: -1,
                stdout: String::new(),
                stderr: "ffmpeg 超时".into(),
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FfmpegOutput {
    pub ok: bool,
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub fn bundled_ffmpeg_path(root: &Path, windows: bool) -> PathBuf {
    root.join("node_modules")
        .join("ffmpeg-static")
        .join(if windows { "ffmpeg.exe" } else { "ffmpeg" })
}

/// 图片序列 → H.264 视频。
pub fn args_frames_to_video(frame_pattern: &str, fps: u32, out: &str) -> Vec<String> {
    vec![
        "-y".into(),
        "-framerate".into(),
        fps.to_string(),
        "-i".into(),
        frame_pattern.into(),
        "-c:v".into(),
        "libx264".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-movflags".into(),
        "+faststart".into(),
        out.into(),
    ]
}

/// 视频 + 音频合并（以较短者为准）。
pub fn args_mux_audio(video: &str, audio: &str, out: &str) -> Vec<String> {
    vec![
        "-y".into(),
        "-i".into(),
        video.into(),
        "-i".into(),
        audio.into(),
        "-c:v".into(),
        "copy".into(),
        "-c:a".into(),
        "aac".into(),
        "-shortest".into(),
        out.into(),
    ]
}

pub fn args_scale(input: &str, w: u32, h: u32, out: &str) -> Vec<String> {
    vec![
        "-y".into(),
        "-i".into(),
        input.into(),
        "-vf".into(),
        format!("scale={w}:{h}:flags=lanczos"),
        out.into(),
    ]
}

pub fn args_trim(input: &str, start_sec: f64, duration_sec: f64, out: &str) -> Vec<String> {
    vec![
        "-y".into(),
        "-ss".into(),
        format!("{start_sec:.3}"),
        "-t".into(),
        format!("{duration_sec:.3}"),
        "-i".into(),
        input.into(),
        "-c".into(),
        "copy".into(),
        out.into(),
    ]
}

pub fn args_extract_frame(input: &str, at_sec: f64, out: &str) -> Vec<String> {
    vec![
        "-y".into(),
        "-ss".into(),
        format!("{at_sec:.3}"),
        "-i".into(),
        input.into(),
        "-frames:v".into(),
        "1".into(),
        out.into(),
    ]
}

pub fn args_concat(list_file: &str, out: &str) -> Vec<String> {
    vec![
        "-y".into(),
        "-f".into(),
        "concat".into(),
        "-safe".into(),
        "0".into(),
        "-i".into(),
        list_file.into(),
        "-c".into(),
        "copy".into(),
        out.into(),
    ]
}

pub fn args_silent_audio(duration_sec: f64, out: &str) -> Vec<String> {
    vec![
        "-y".into(),
        "-f".into(),
        "lavfi".into(),
        "-i".into(),
        "anullsrc=r=48000:cl=mono".into(),
        "-t".into(),
        format!("{duration_sec:.3}"),
        "-c:a".into(),
        "aac".into(),
        out.into(),
    ]
}
