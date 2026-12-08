mod common;

use common::MockBackend;
use relay_api::{router, AppState};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::Arc;
use std::time::Duration;

/// 手写的最小 WebSocket 客户端（只支持小文本帧，masked 发送，不依赖额外 crate）。
struct RawWs {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
}

impl RawWs {
    fn connect(addr: SocketAddr, path: &str) -> RawWs {
        let stream = TcpStream::connect(addr).expect("tcp connect");
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .expect("read timeout");
        let writer = stream.try_clone().expect("clone stream");
        let mut reader = BufReader::new(stream);
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        writer.try_clone().unwrap().write_all(request.as_bytes()).unwrap();
        let mut status = String::new();
        reader.read_line(&mut status).expect("status line");
        assert!(status.contains("101"), "handshake failed: {status}");
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).expect("header line");
            if line == "\r\n" || line.is_empty() {
                break;
            }
        }
        RawWs { reader, writer }
    }

    fn send_text(&mut self, text: &str) {
        self.send_frame(0x1, text.as_bytes());
    }

    fn send_frame(&mut self, opcode: u8, payload: &[u8]) {
        let mask = [0x11u8, 0x22, 0x33, 0x44];
        let mut frame = Vec::new();
        frame.push(0x80 | opcode);
        let len = payload.len();
        if len < 126 {
            frame.push(0x80 | len as u8);
        } else if len <= u16::MAX as usize {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        frame.extend_from_slice(&mask);
        frame.extend(payload.iter().enumerate().map(|(index, byte)| byte ^ mask[index % 4]));
        self.writer.write_all(&frame).expect("write frame");
        self.writer.flush().expect("flush frame");
    }

    fn recv_json(&mut self) -> Value {
        let text = self.recv_text();
        serde_json::from_str(&text).unwrap_or_else(|err| panic!("bad json {text}: {err}"))
    }

    fn recv_text(&mut self) -> String {
        loop {
            let (opcode, payload) = self.recv_frame();
            match opcode {
                0x1 => return String::from_utf8(payload).expect("utf8"),
                0x8 => panic!("server closed: {payload:?}"),
                0x9 => self.send_frame(0xA, &payload),
                0xA => continue,
                _ => continue,
            }
        }
    }

    fn recv_frame(&mut self) -> (u8, Vec<u8>) {
        let mut head = [0u8; 2];
        self.reader.read_exact(&mut head).expect("frame head");
        let opcode = head[0] & 0x0f;
        let masked = head[1] & 0x80 != 0;
        let mut len = (head[1] & 0x7f) as usize;
        if len == 126 {
            let mut ext = [0u8; 2];
            self.reader.read_exact(&mut ext).expect("len16");
            len = u16::from_be_bytes(ext) as usize;
        } else if len == 127 {
            let mut ext = [0u8; 8];
            self.reader.read_exact(&mut ext).expect("len64");
            len = u64::from_be_bytes(ext) as usize;
        }
        let mut mask = [0u8; 4];
        if masked {
            self.reader.read_exact(&mut mask).expect("mask");
        }
        let mut payload = vec![0u8; len];
        self.reader.read_exact(&mut payload).expect("payload");
        if masked {
            for (index, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask[index % 4];
            }
        }
        (opcode, payload)
    }
}

#[tokio::test]
async fn ws_roundtrip_hello_observe_ping_and_rejection() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let backend = Arc::new(MockBackend::default());
    let app = router(AppState::new(backend.clone()));
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    tokio::task::spawn_blocking(move || {
        let mut ws = RawWs::connect(addr, "/ws");

        // 1) hello → welcome
        ws.send_text(r#"{"type":"hello","client":"api-test","protocol":2}"#);
        let welcome = ws.recv_json();
        assert_eq!(welcome["type"], "welcome");
        assert_eq!(welcome["protocol"], 2);
        assert!(welcome["sessionId"].as_str().unwrap().starts_with("ws-"));
        assert!(welcome["serverTime"].as_i64().unwrap() > 0);

        // 2) action observe → observation
        ws.send_text(r#"{"type":"action","requestId":"rq1","action":{"type":"observe"}}"#);
        let observation = ws.recv_json();
        assert_eq!(observation["type"], "observation");
        assert_eq!(observation["requestId"], "rq1");
        assert_eq!(observation["observation"]["snapshotId"], "s1");
        assert_eq!(observation["observation"]["elements"][0]["name"], "保存");
        assert_eq!(observation["observation"]["width"], 1280);

        // 3) ping → pong（原样回传 at）
        ws.send_text(r#"{"type":"ping","at":123456}"#);
        let pong = ws.recv_json();
        assert_eq!(pong["type"], "pong");
        assert_eq!(pong["at"], 123456);

        // 4) 被策略拒绝的 action → error + ReasonCode
        ws.send_text(
            r#"{"type":"action","requestId":"rq2","action":{"type":"click","target":{"kind":"element_ref","refId":"@s1:1"},"button":"left"}}"#,
        );
        let error = ws.recv_json();
        assert_eq!(error["type"], "error");
        assert_eq!(error["requestId"], "rq2");
        assert_eq!(error["code"], "POLICY_DENIED");
        assert!(error["message"].as_str().unwrap().contains("点击"));

        // 5) 协议版本不匹配 → Unsupported
        ws.send_text(r#"{"type":"hello","client":"api-test","protocol":99}"#);
        let mismatch = ws.recv_json();
        assert_eq!(mismatch["type"], "error");
        assert_eq!(mismatch["code"], "UNSUPPORTED");
        assert!(mismatch["requestId"].is_null());

        // 6) 坏 JSON → UnknownOp（而不是断连接）
        ws.send_text("not-a-json");
        let bad = ws.recv_json();
        assert_eq!(bad["type"], "error");
        assert_eq!(bad["code"], "UNKNOWN_OP");

        // 7) subscribe → event 回执
        ws.send_text(r#"{"type":"subscribe","topics":["cu"]}"#);
        let event = ws.recv_json();
        assert_eq!(event["type"], "event");
        assert_eq!(event["topic"], "subscribed");
        assert_eq!(event["payload"]["topics"][0], "cu");

        assert_eq!(backend.dispatches.load(std::sync::atomic::Ordering::SeqCst), 2);
        let _ = json!({});
    })
    .await
    .expect("blocking ws client");
}
/// 只发握手请求读状态行，用来验证「升级前就被拒」。
fn handshake_status(addr: SocketAddr, path: &str, extra_headers: &str) -> String {
    let stream = TcpStream::connect(addr).expect("tcp connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("read timeout");
    let mut writer = stream.try_clone().expect("clone");
    let mut reader = BufReader::new(stream);
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n{extra_headers}\r\n"
    );
    writer.write_all(request.as_bytes()).expect("write handshake");
    writer.flush().expect("flush handshake");
    let mut status = String::new();
    reader.read_line(&mut status).expect("status line");
    status
}

#[tokio::test]
async fn ws_cross_origin_rejected_but_loopback_allowed() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let backend = Arc::new(MockBackend::default());
    let app = router(AppState::new(backend));
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    tokio::task::spawn_blocking(move || {
        let forbidden = handshake_status(addr, "/ws", "Origin: https://untrusted.example\r\n");
        assert!(forbidden.contains("403"), "跨源必须 403：{forbidden}");

        let allowed = handshake_status(addr, "/ws", "Origin: http://localhost:5173\r\n");
        assert!(allowed.contains("101"), "本机端口必须能升级：{allowed}");

        let file_page = handshake_status(addr, "/ws", "Origin: file://\r\n");
        assert!(file_page.contains("101"), "打包后 file:// 页面必须能升级：{file_page}");

        let no_origin = handshake_status(addr, "/ws", "");
        assert!(no_origin.contains("101"), "CLI 无 Origin 必须能升级：{no_origin}");
    })
    .await
    .expect("blocking handshake client");
}

