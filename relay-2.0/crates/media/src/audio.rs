//! 音频：确定性 PCM 合成、WAV 编码、TTS 文本切分与逐词字幕解析。

use serde::{Deserialize, Serialize};

pub const SAMPLE_RATE: u32 = 44_100;
pub const TTS_TICKS_PER_SECOND: f64 = 10_000_000.0;
pub const TTS_MP3_BITS_PER_SECOND: f64 = 48_000.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Preset {
    Ding,
    Whoosh,
    Pad,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TtsWord {
    pub w: String,
    pub s: f64,
    pub e: f64,
}

fn round3(n: f64) -> f64 {
    (n * 1000.0).round() / 1000.0
}

/// 48kbps CBR：用字节数估算真实音频时长（分段拼接 offset 用）。
pub fn estimate_mp3_seconds(bytes: u64) -> f64 {
    bytes as f64 * 8.0 / TTS_MP3_BITS_PER_SECOND
}

/// Float32 [-1,1] → 16-bit PCM WAV。
pub fn encode_wav(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let data_bytes = samples.len() * 2;
    let mut out = Vec::with_capacity(44 + data_bytes);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data_bytes) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());
    for sample in samples {
        let v = sample.clamp(-1.0, 1.0);
        out.extend_from_slice(&((v * 32767.0).round() as i16).to_le_bytes());
    }
    out
}

/// 三个预设：ding（提示音）/ whoosh（转场）/ pad（氛围垫），全部确定性。
pub fn synth_preset(preset: Preset, seconds: f64) -> (Vec<u8>, f64) {
    let n = ((seconds * SAMPLE_RATE as f64).round() as usize).max(1);
    let mut samples = vec![0.0f32; n];
    let sr = SAMPLE_RATE as f64;
    match preset {
        Preset::Ding => {
            for (i, sample) in samples.iter_mut().enumerate() {
                let t = i as f64 / sr;
                let decay = (-(i as f64) / (0.35 * sr)).exp();
                *sample = (0.5
                    * decay
                    * ((2.0 * std::f64::consts::PI * 880.0 * t).sin()
                        + 0.42 * (2.0 * std::f64::consts::PI * 1760.0 * t).sin()))
                    as f32;
            }
        }
        Preset::Whoosh => {
            let mut lp = 0.0;
            for (i, sample) in samples.iter_mut().enumerate() {
                let t = i as f64 / sr;
                let env = ((std::f64::consts::PI * (t / seconds).min(1.0)).powf(1.4)).sin();
                // 确定性伪噪声：不依赖随机数。
                let noise = ((i as f64 * 12.9898) + ((i as f64 * 0.017).sin() * 43758.5453)).sin();
                lp = lp * 0.92 + noise * 0.08;
                *sample = (0.35
                    * env
                    * (lp
                        + 0.2
                            * (2.0 * std::f64::consts::PI * (180.0 + 900.0 * (t / seconds)) * t)
                                .sin())) as f32;
            }
        }
        Preset::Pad => {
            let chord = [220.0, 277.18, 329.63];
            for (i, sample) in samples.iter_mut().enumerate() {
                let t = i as f64 / sr;
                let attack = (t / 0.25).min(1.0);
                let release = ((seconds - t) / 0.4).min(1.0);
                let env = attack.min(release).max(0.0) * 0.22;
                let sum: f64 = chord
                    .iter()
                    .map(|f| (2.0 * std::f64::consts::PI * f * t).sin())
                    .sum();
                *sample = (env * sum) as f32;
            }
        }
    }
    (encode_wav(&samples, SAMPLE_RATE), seconds)
}

/// TTS 文本切分：优先句末标点，其次空格，最后硬切。
pub fn split_tts_text(text: &str, max_chars: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest: Vec<char> = text.trim().chars().collect();
    while rest.len() > max_chars {
        let head = &rest[..(max_chars + 1).min(rest.len())];
        let floor = (max_chars as f64 * 0.6) as usize;
        let mut cut = None;
        for (i, ch) in head.iter().enumerate().rev() {
            if matches!(ch, '。' | '！' | '？' | '\n') && i >= floor {
                cut = Some(i + 1);
                break;
            }
        }
        if cut.is_none() {
            for (i, ch) in head.iter().enumerate().rev() {
                if *ch == ' ' && i >= floor {
                    cut = Some(i);
                    break;
                }
            }
        }
        let cut = cut.unwrap_or(max_chars);
        let piece: String = rest[..cut].iter().collect::<String>().trim().to_string();
        if !piece.is_empty() {
            out.push(piece);
        }
        let remainder: String = rest[cut..].iter().collect();
        rest = remainder.trim().chars().collect();
    }
    if !rest.is_empty() {
        out.push(rest.iter().collect::<String>().trim().to_string());
    }
    out
}

/// Python helper：直接请求 WordBoundary，音频写文件、词边界逐行 JSON 到 stdout。
pub const WORD_BOUNDARY_HELPER: &str = r#"import asyncio, json, sys
import edge_tts

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")

async def main():
    text_path, media_path, voice, rate = sys.argv[1:5]
    with open(text_path, "r", encoding="utf-8") as fh:
        text = fh.read()
    communicate = edge_tts.Communicate(text, voice, rate=rate, boundary="WordBoundary")
    with open(media_path, "wb") as audio:
        async for chunk in communicate.stream():
            kind = chunk.get("type")
            if kind == "audio":
                audio.write(chunk["data"])
            elif kind == "WordBoundary":
                print(json.dumps({"w": chunk["text"], "o": chunk["offset"], "d": chunk["duration"]}), flush=True)
    print(json.dumps({"done": True}), flush=True)

try:
    asyncio.run(main())
except Exception as exc:
    print("EDGE_TTS_ERROR: %s" % (exc,), file=sys.stderr, flush=True)
    sys.exit(1)
"#;

/// 逐行解析 WordBoundary；乱序/重叠的行丢弃而不是“修正”。
pub fn parse_word_boundary_lines(stdout: &str) -> Vec<TtsWord> {
    let mut out: Vec<TtsWord> = Vec::new();
    let mut prev_end = 0.0f64;
    let mut prev_start = -1.0f64;
    for line in stdout.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(rec) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        if rec.get("done").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        let w = rec
            .get("w")
            .and_then(|v| v.as_str())
            .map(|s| {
                s.chars()
                    .filter(|c| !c.is_control())
                    .collect::<String>()
                    .trim()
                    .to_string()
            })
            .unwrap_or_default();
        let o = rec.get("o").and_then(|v| v.as_f64());
        let d = rec.get("d").and_then(|v| v.as_f64());
        let (Some(o), Some(d)) = (o, d) else { continue };
        if w.is_empty() || o < 0.0 || d <= 0.0 {
            continue;
        }
        let s = o / TTS_TICKS_PER_SECOND;
        let e = (o + d) / TTS_TICKS_PER_SECOND;
        if e <= s {
            continue;
        }
        if s + 1e-6 < prev_end || s <= prev_start {
            continue;
        }
        out.push(TtsWord {
            w,
            s: round3(s),
            e: round3(e),
        });
        prev_end = e;
        prev_start = s;
    }
    out
}

/// 解析 SRT/VTT 句级字幕（CLI 降级路径）。
pub fn parse_subtitle_cues(text: &str) -> Vec<TtsWord> {
    let re = regex::Regex::new(
        r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)\s*\n([\s\S]+)",
    )
    .expect("srt regex");
    let tag_re = regex::Regex::new(r"<[^>]+>").expect("tag regex");
    let mut out = Vec::new();
    for block in text.split("\n\n").flat_map(|b| b.split("\r\n\r\n")) {
        let Some(caps) = re.captures(block) else {
            continue;
        };
        let to_sec = |h: &str, m: &str, s: &str, ms: &str| -> f64 {
            let h: f64 = h.parse().unwrap_or(0.0);
            let m: f64 = m.parse().unwrap_or(0.0);
            let s: f64 = s.parse().unwrap_or(0.0);
            let ms: f64 = format!("{ms:0<3}")
                .chars()
                .take(3)
                .collect::<String>()
                .parse()
                .unwrap_or(0.0);
            h * 3600.0 + m * 60.0 + s + ms / 1000.0
        };
        let start = to_sec(&caps[1], &caps[2], &caps[3], &caps[4]);
        let end = to_sec(&caps[5], &caps[6], &caps[7], &caps[8]);
        let w = tag_re
            .replace_all(&caps[9], "")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if w.trim().is_empty() || end <= start {
            continue;
        }
        out.push(TtsWord {
            w,
            s: round3(start),
            e: round3(end),
        });
    }
    out
}

/// 把词边界裁剪进该段真实时长，保证不越界。
pub fn clamp_words(words: &[TtsWord], max_seconds: f64) -> Vec<TtsWord> {
    words
        .iter()
        .filter(|w| w.s < max_seconds)
        .map(|w| TtsWord {
            w: w.w.clone(),
            s: w.s,
            e: round3(w.e.min(max_seconds)),
        })
        .filter(|w| w.e > w.s)
        .collect()
}

pub fn detect_tts() -> TtsProbe {
    // 真探测在部署环境执行；这里如实报告 Python/edge-tts 的可用性。
    let python = ["python3", "python"]
        .iter()
        .find(|bin| which(bin).is_some());
    match python {
        Some(bin) => TtsProbe {
            available: true,
            detail: format!("使用 {bin} + edge-tts helper"),
            runner: Some(TtsRunner {
                cmd: bin.to_string(),
                helper: true,
            }),
        },
        None => TtsProbe {
            available: false,
            detail: "未找到 Python，TTS 不可用".into(),
            runner: None,
        },
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TtsRunner {
    pub cmd: String,
    pub helper: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TtsProbe {
    pub available: bool,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runner: Option<TtsRunner>,
}

fn which(program: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(program))
        .find(|candidate| candidate.is_file())
}
