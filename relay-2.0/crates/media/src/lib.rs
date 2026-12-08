//! 媒体：ffmpeg、音频、模板、任务状态、隐私确认、帧计划。

pub mod audio;
pub mod ffmpeg;
pub mod jobs;
pub mod privacy;
pub mod render;
pub mod templates;

pub use audio::{
    clamp_words, detect_tts, encode_wav, estimate_mp3_seconds, parse_subtitle_cues,
    parse_word_boundary_lines, split_tts_text, synth_preset, Preset, TtsWord,
};
pub use ffmpeg::{
    args_concat, args_extract_frame, args_frames_to_video, args_mux_audio, args_scale,
    args_silent_audio, args_trim, bundled_ffmpeg_path, FfmpegInfo, FfmpegRunner,
};
pub use jobs::{JobStatus, MediaJob, MediaJobs, PublicJob};
pub use privacy::{PrivacyAck, PrivacyStore};
pub use render::{frame_count, frame_name, frame_times, validate_plan, FrameErrorCode, FramePlan};
pub use templates::{build_template, MediaTemplate};
