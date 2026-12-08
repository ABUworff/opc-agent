use relay_media::audio::{
    clamp_words, encode_wav, estimate_mp3_seconds, parse_subtitle_cues, parse_word_boundary_lines,
    split_tts_text, synth_preset, Preset, SAMPLE_RATE,
};
use relay_media::ffmpeg::{
    args_concat, args_extract_frame, args_frames_to_video, args_mux_audio, args_scale,
    args_silent_audio, args_trim,
};
use relay_media::jobs::{JobStatus, MediaJobs};
use relay_media::privacy::PrivacyStore;
use relay_media::render::{
    frame_count, frame_name, frame_times, validate_plan, FrameErrorCode, FramePlan,
};
use relay_media::templates::{build_template, MediaTemplate};
use tempfile::tempdir;

#[test]
fn ffmpeg_command_assembly_is_golden() {
    assert_eq!(
        args_frames_to_video("/tmp/frames/frame-%05d.png", 30, "/tmp/out.mp4"),
        vec![
            "-y",
            "-framerate",
            "30",
            "-i",
            "/tmp/frames/frame-%05d.png",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            "/tmp/out.mp4"
        ]
    );
    assert_eq!(
        args_mux_audio("v.mp4", "a.mp3", "o.mp4"),
        vec![
            "-y",
            "-i",
            "v.mp4",
            "-i",
            "a.mp3",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-shortest",
            "o.mp4"
        ]
    );
    assert_eq!(
        args_scale("in.mp4", 1280, 720, "out.mp4"),
        vec![
            "-y",
            "-i",
            "in.mp4",
            "-vf",
            "scale=1280:720:flags=lanczos",
            "out.mp4"
        ]
    );
    assert_eq!(
        args_trim("in.mp4", 1.5, 2.25, "out.mp4"),
        vec!["-y", "-ss", "1.500", "-t", "2.250", "-i", "in.mp4", "-c", "copy", "out.mp4"]
    );
    assert_eq!(
        args_extract_frame("in.mp4", 3.0, "f.png"),
        vec![
            "-y",
            "-ss",
            "3.000",
            "-i",
            "in.mp4",
            "-frames:v",
            "1",
            "f.png"
        ]
    );
    assert_eq!(
        args_concat("list.txt", "out.mp4"),
        vec!["-y", "-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", "out.mp4"]
    );
    assert_eq!(
        args_silent_audio(4.5, "silent.m4a"),
        vec![
            "-y",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=mono",
            "-t",
            "4.500",
            "-c:a",
            "aac",
            "silent.m4a"
        ]
    );
}

#[test]
fn wav_encoding_has_valid_header() {
    let samples = vec![0.0f32, 0.5, -0.5, 1.0, -1.0];
    let wav = encode_wav(&samples, SAMPLE_RATE);
    assert_eq!(&wav[0..4], b"RIFF");
    assert_eq!(&wav[8..12], b"WAVE");
    assert_eq!(&wav[12..16], b"fmt ");
    assert_eq!(
        u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]),
        SAMPLE_RATE
    );
    assert_eq!(wav.len(), 44 + samples.len() * 2);
    assert!((estimate_mp3_seconds(48_000) - 8.0).abs() < 0.001);
}

#[test]
fn synth_presets_are_deterministic() {
    for preset in [Preset::Ding, Preset::Whoosh, Preset::Pad] {
        let (a, seconds) = synth_preset(preset, 0.2);
        let (b, _) = synth_preset(preset, 0.2);
        assert_eq!(a, b, "{preset:?} should be deterministic");
        assert!(a.len() > 44);
        assert!((seconds - 0.2).abs() < 0.001);
    }
}

#[test]
fn tts_text_split_prefers_punctuation() {
    let text = "第一句话。第二句话！第三句话？最后一段没有标点但是会继续写很长很长";
    let chunks = split_tts_text(text, 8);
    assert!(chunks.len() >= 2);
    assert!(chunks.iter().all(|c| c.chars().count() <= 9));
    assert!(chunks[0].ends_with('。'));
    assert_eq!(split_tts_text("短文本", 100), vec!["短文本".to_string()]);
}

#[test]
fn parses_word_boundaries_and_drops_overlaps() {
    let stdout = r#"
{"w":"你","o":0,"d":2000000}
{"w":"好","o":2000000,"d":3000000}
{"w":"乱序","o":1000000,"d":1000000}
{"done":true}
not json
"#;
    let words = parse_word_boundary_lines(stdout);
    assert_eq!(words.len(), 2);
    assert_eq!(words[0].w, "你");
    assert_eq!(words[0].e, 0.2);
    assert_eq!(words[1].s, 0.2);
    assert_eq!(words[1].e, 0.5);

    let clamped = clamp_words(&words, 0.3);
    assert_eq!(clamped.len(), 2);
    assert_eq!(clamped[1].e, 0.3);
}

#[test]
fn parses_srt_cues() {
    let srt = "1\n00:00:01,500 --> 00:00:03,000\n你好 <b>世界</b>\n\n2\n00:00:04.000 --> 00:00:05.000\n第二句\n";
    let cues = parse_subtitle_cues(srt);
    assert_eq!(cues.len(), 2);
    assert_eq!(cues[0].w, "你好 世界");
    assert!((cues[0].s - 1.5).abs() < 0.001);
    assert!((cues[0].e - 3.0).abs() < 0.001);
    assert_eq!(cues[1].w, "第二句");
}

#[test]
fn media_templates_use_numbers_for_bar_heights() {
    let chart = build_template(
        MediaTemplate::Chart,
        "增长",
        &["A 10".into(), "B 20".into(), "C 无数字".into()],
    );
    // max=20 → 10 对应 22+35=57，20 对应 22+70=92，无数字 55
    assert!(chart.contains("(p*57)"));
    assert!(chart.contains("(p*92)"));
    assert!(chart.contains("(p*55)"));
    assert!(chart.contains("window.renderAt"));

    let whiteboard = build_template(MediaTemplate::Whiteboard, "要点", &["结论".into()]);
    assert!(whiteboard.contains("<li id=\"l0\">结论</li>"));
    assert!(whiteboard.contains("window.renderAt"));

    let intro = build_template(MediaTemplate::Intro, "Relay", &[]);
    assert!(intro.contains("Relay · 代码即媒体"));
    assert!(intro.contains("window.renderAt"));

    // 注入内容被转义
    let escaped = build_template(MediaTemplate::Whiteboard, "<script>", &["a&b".into()]);
    assert!(escaped.contains("&lt;script&gt;"));
    assert!(escaped.contains("a&amp;b"));
}

#[test]
fn media_jobs_track_progress() {
    let mut jobs = MediaJobs::new();
    let job = jobs.create("video", 10);
    jobs.update(&job.id, Some(4), None, None);
    let public = jobs.public(&job.id).unwrap();
    assert_eq!(public.percent, 40.0);
    assert_eq!(public.job.status, JobStatus::Running);
    jobs.update(&job.id, Some(10), Some(JobStatus::Done), None);
    assert_eq!(jobs.public(&job.id).unwrap().percent, 100.0);
    assert!(jobs.get(&job.id).is_some());
}

#[test]
fn privacy_ack_is_versioned() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("privacy.json");
    let mut store = PrivacyStore::new(&file);
    assert!(store.requires("tts", "v1"));
    store.set("tts", "v1");
    assert!(!store.requires("tts", "v1"));
    assert!(store.requires("tts", "v2"));
    let reloaded = PrivacyStore::new(&file);
    assert!(!reloaded.requires("tts", "v1"));
}

#[test]
fn frame_plan_validation_and_times() {
    let mut plan = FramePlan {
        html: "<script>window.renderAt=(t)=>document.body.style.opacity=String(t)</script>".into(),
        w: 1280,
        h: 720,
        dpr: 1.0,
        duration: 2.0,
        fps: 30,
        parallel: 4,
        frame_dir: "/tmp/frames".into(),
        source_hash: "abc".into(),
    };
    assert!(validate_plan(&plan).is_ok());
    assert_eq!(frame_count(2.0, 30), 60);
    let times = frame_times(2.0, 30);
    assert_eq!(times.len(), 60);
    assert_eq!(times[0], 0.0);
    assert!(times.iter().all(|t| *t < 2.0));
    assert_eq!(frame_name(7), "frame-00007.png");

    plan.html = "<p>no renderAt</p>".into();
    let err = validate_plan(&plan).unwrap_err();
    assert_eq!(err.0, FrameErrorCode::MissingRenderAt);
}
