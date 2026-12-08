//! 端到端测试：真实 wopi-gateway 进程 + 127.0.0.1 高位端口 + 内置最小 HTTP 客户端。
//!
//! 不依赖 /tmp、curl、固定端口：Windows 上不借助任何外部命令也能真跑。
//! 覆盖 CheckFileInfo / GetFile / PutFile / Lock / 编辑回调 全链路，
//! 以及 access_token 绑定文件、proof 默认开启等认证行为。

use relay_office::{extract_text, generate_docx, Gateway, GatewayConfig, ProofKey};
use serde_json::Value;
use std::io::{BufRead, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tempfile::TempDir;

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 最小 HTTP/1.1 客户端（只走明文 127.0.0.1，够 WOPI 测试用）
// ---------------------------------------------------------------------------

struct HttpResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl HttpResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body)
            .unwrap_or_else(|e| panic!("响应不是 JSON（{e}）：{}", self.text()))
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

fn http(
    addr: SocketAddr,
    method: &str,
    target: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> HttpResponse {
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
        .unwrap_or_else(|e| panic!("连接 {addr} 失败：{e}"));
    stream.set_nodelay(true).ok();
    stream.set_read_timeout(Some(Duration::from_secs(15))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(15))).ok();

    let mut request = format!(
        "{method} {target} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes()).expect("写请求头失败");
    stream.write_all(body).expect("写请求体失败");
    stream.flush().ok();

    parse(&read_response(&mut stream))
}

fn read_response(stream: &mut TcpStream) -> Vec<u8> {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&chunk[..n]);
                if response_complete(&raw) {
                    break;
                }
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                break
            }
            Err(e) => panic!("读响应失败：{e}"),
        }
    }
    raw
}

fn response_complete(raw: &[u8]) -> bool {
    let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return false;
    };
    let head = String::from_utf8_lossy(&raw[..end]);
    let mut len = None;
    for line in head.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("content-length:") {
            len = v.trim().parse::<usize>().ok();
        }
    }
    // Content-Length 缺失（chunked 等）时只能读到连接关闭。
    matches!(len, Some(len) if raw.len() >= end + 4 + len)
}

fn parse(raw: &[u8]) -> HttpResponse {
    let end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or_else(|| panic!("响应缺少头部结束标记：{}", String::from_utf8_lossy(raw)));
    let head = String::from_utf8_lossy(&raw[..end]).into_owned();
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .unwrap_or_else(|| panic!("状态行非法：{status_line}"))
        .parse()
        .expect("状态码非法");
    let mut headers = Vec::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
        }
    }
    let rest = &raw[end + 4..];
    let len = headers
        .iter()
        .find(|(k, _)| k == "content-length")
        .and_then(|(_, v)| v.parse::<usize>().ok());
    let body = match len {
        Some(len) => rest[..len.min(rest.len())].to_vec(),
        None => rest.to_vec(),
    };
    HttpResponse {
        status,
        headers,
        body,
    }
}

// ---------------------------------------------------------------------------
// 一次性 HTTP 服务：给编辑回调提供待下载的文件
// ---------------------------------------------------------------------------

fn serve_bytes_once(body: Vec<u8>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").expect("绑定回调服务端口");
    let addr = listener.local_addr().expect("读取回调服务地址");
    thread::spawn(move || {
        if let Ok((mut sock, _)) = listener.accept() {
            let mut buf = [0u8; 8192];
            let _ = sock.read(&mut buf);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = sock.write_all(head.as_bytes());
            let _ = sock.write_all(&body);
            let _ = sock.flush();
        }
    });
    addr
}

// ---------------------------------------------------------------------------
// 被测网关进程
// ---------------------------------------------------------------------------

struct TestGateway {
    child: Child,
    addr: SocketAddr,
    root: TempDir,
    proof: ProofKey,
    gw: Gateway,
    lines: Vec<String>,
    rx: Receiver<String>,
}

impl TestGateway {
    /// \`setup\` 在子进程启动前用同一目录/密钥登记文件（网关没有 HTTP 创建端点）。
    fn start_with<F: FnOnce(&Gateway)>(extra_env: &[(&str, &str)], setup: F) -> Self {
        let root = tempfile::tempdir().expect("创建临时目录");
        let proof = ProofKey::generate();
        let proof_b64 = proof.to_base64();
        let gw = Gateway::with_proof_key(
            GatewayConfig::new(root.path(), proof_b64.clone()),
            proof.clone(),
        )
        .expect("初始化进程内网关");
        setup(&gw);

        let mut cmd = Command::new(env!("CARGO_BIN_EXE_wopi-gateway"));
        cmd.env("WOPI_BIND", "127.0.0.1")
            .env("WOPI_PORT", "0")
            .env("WOPI_ROOT", root.path())
            .env("WOPI_PROOF_KEY", &proof_b64)
            .env("WOPI_PUBLIC_URL", "http://127.0.0.1:1")
            .env_remove("WOPI_ALLOW_INSECURE")
            .env_remove("WOPI_REQUIRE_PROOF")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        for (key, value) in extra_env {
            cmd.env(key, value);
        }

        let mut child = cmd.spawn().expect("启动 wopi-gateway 失败");
        let stderr = child.stderr.take().expect("stderr 管道");
        let (tx, rx) = mpsc::channel::<String>();
        thread::spawn(move || {
            for line in std::io::BufReader::new(stderr).lines() {
                match line {
                    Ok(line) => {
                        if tx.send(line).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let mut lines = Vec::new();
        let mut addr = None;
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(200)) {
                Ok(line) => {
                    if let Some(rest) = line.split("listening on ").nth(1) {
                        addr = Some(Self::parse_addr(rest.trim()));
                    }
                    lines.push(line);
                    if addr.is_some() {
                        break;
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if let Some(status) = child.try_wait().expect("查询子进程") {
                        panic!("wopi-gateway 提前退出（{status}）：{lines:?}");
                    }
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        let addr = addr.unwrap_or_else(|| panic!("20s 内没等到监听地址：{lines:?}"));

        let mut gateway = Self {
            child,
            addr,
            root,
            proof,
            gw,
            lines,
            rx,
        };
        gateway.wait_health();
        gateway
    }

    fn parse_addr(text: &str) -> SocketAddr {
        let text = text.trim();
        let text = text.strip_prefix("http://").unwrap_or(text);
        let text = text.split('/').next().unwrap_or(text);
        text.parse()
            .unwrap_or_else(|e| panic!("解析监听地址失败（{text}）：{e}"))
    }

    fn wait_health(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if self.health() {
                return;
            }
            if Instant::now() > deadline {
                panic!("网关 15s 内没通过 /health：{:?}", self.lines);
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    fn health(&self) -> bool {
        let Ok(mut stream) = TcpStream::connect_timeout(&self.addr, Duration::from_millis(500))
        else {
            return false;
        };
        stream.set_read_timeout(Some(Duration::from_secs(2))).ok();
        let request = format!(
            "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            self.addr
        );
        if stream.write_all(request.as_bytes()).is_err() {
            return false;
        }
        let raw = read_response(&mut stream);
        raw.starts_with(b"HTTP/1.1 200")
    }

    fn token(&self, id: &str) -> String {
        self.gw.issue_token(id, now_secs())
    }

    fn proof_headers(&self, token: &str) -> Vec<(String, String)> {
        let ts = format!("{}000000", now_secs());
        vec![
            ("X-WOPI-Proof".to_string(), self.proof.sign(token, &ts)),
            ("X-WOPI-TimeStamp".to_string(), ts),
        ]
    }

    /// 发一个带合法 token + proof 的 WOPI 请求。
    fn call(
        &self,
        method: &str,
        id: &str,
        sub: &str,
        extra: &[(&str, &str)],
        body: &[u8],
    ) -> HttpResponse {
        let token = self.token(id);
        let mut headers = self.proof_headers(&token);
        for (name, value) in extra {
            headers.push((name.to_string(), value.to_string()));
        }
        let target = if sub.is_empty() {
            format!("/wopi/files/{id}?access_token={token}")
        } else {
            format!("/wopi/files/{id}/{sub}?access_token={token}")
        };
        http(self.addr, method, &target, &headers, body)
    }

    fn drain_stderr(&mut self) {
        while let Ok(line) = self.rx.try_recv() {
            self.lines.push(line);
        }
    }

    fn wait_stderr(&mut self, needle: &str) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            self.drain_stderr();
            if self.lines.iter().any(|line| line.contains(needle)) {
                return;
            }
            if Instant::now() > deadline {
                panic!("stderr 未出现 {needle:?}：{:?}", self.lines);
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for TestGateway {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

#[test]
fn e2e_full_wopi_flow() {
    let tg = TestGateway::start_with(&[], |gw| {
        let docx =
            generate_docx("季度报告", &["第一段".to_string(), "第二段".to_string()]).unwrap();
        gw.create_file("doc1", "报告.docx", &docx).unwrap();
        gw.create_file("doc2", "另一个.docx", &generate_docx("另一个", &[]).unwrap())
            .unwrap();
    });

    // 1. CheckFileInfo
    let info = tg.call("GET", "doc1", "", &[], b"");
    assert_eq!(info.status, 200, "CheckFileInfo 失败：{}", info.text());
    let json = info.json();
    assert_eq!(json["base_file_name"], "报告.docx");
    assert_eq!(json["can_write"], true);
    assert!(
        json["last_modified_time"].is_string(),
        "应返回真实修改时间：{json}"
    );

    // 2. GetFile
    let got = tg.call("GET", "doc1", "contents", &[], b"");
    assert_eq!(got.status, 200);
    assert!(got.body.starts_with(b"PK"), "GetFile 应返回 docx 字节");
    let text = extract_text(&got.body, "报告.docx").unwrap();
    assert!(text.contains("季度报告"), "{text}");

    // 3. PutFile
    let edited = generate_docx("已编辑", &["新内容".to_string()]).unwrap();
    let put = tg.call("POST", "doc1", "contents", &[], &edited);
    assert_eq!(put.status, 200, "PutFile 失败：{}", put.text());
    assert_eq!(tg.call("GET", "doc1", "contents", &[], b"").body, edited);

    // 4. Lock
    let lock = tg.call(
        "POST",
        "doc1",
        "",
        &[("X-WOPI-Override", "LOCK"), ("X-WOPI-Lock", "lock-A")],
        b"",
    );
    assert_eq!(lock.status, 200, "LOCK 失败：{}", lock.text());
    assert_eq!(lock.header("x-wopi-lock"), Some("lock-A"));
    let meta: Value = serde_json::from_str(
        &std::fs::read_to_string(tg.root.path().join("doc1.meta.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(meta["lock_id"], "lock-A", "锁必须落盘，重启后可恢复");

    let conflict = tg.call(
        "POST",
        "doc1",
        "",
        &[("X-WOPI-Override", "LOCK"), ("X-WOPI-Lock", "lock-B")],
        b"",
    );
    assert_eq!(conflict.status, 409, "第二次 LOCK 应冲突");
    assert_eq!(
        conflict.header("x-wopi-lock"),
        Some("lock-A"),
        "409 必须回带当前锁 id"
    );

    let blocked = tg.call("POST", "doc1", "contents", &[], &edited);
    assert_eq!(blocked.status, 409, "锁下不带 lock_id 的 PutFile 应冲突");

    // 5. 编辑回调：ONLYOFFICE 持有锁时不回传 X-WOPI-Lock，写回仍必须成功
    let current = tg.call("GET", "doc1", "", &[], b"").json()["version"]
        .as_str()
        .expect("version")
        .to_string();
    let edited2 = generate_docx("回调写回", &["来自 ONLYOFFICE".to_string()]).unwrap();
    let cache = serve_bytes_once(edited2.clone());
    let body = format!(
        r#"{{"status":2,"url":"http://{cache}/cache/doc1.docx","key":"{current}"}}"#
    );
    let callback = tg.call("POST", "doc1", "", &[], body.as_bytes());
    assert_eq!(callback.status, 200, "回调失败：{}", callback.text());
    assert_eq!(callback.json()["error"], 0, "回调应返回 error:0");
    let after = tg.call("GET", "doc1", "contents", &[], b"");
    assert_eq!(after.body, edited2, "回调写回的内容应落盘");
    let version_after = tg.call("GET", "doc1", "", &[], b"").json()["version"]
        .as_str()
        .expect("version")
        .to_string();
    assert_ne!(version_after, current, "写回必须升版本");

    // 6. Unlock 后普通写入恢复
    let unlock = tg.call(
        "POST",
        "doc1",
        "",
        &[("X-WOPI-Override", "UNLOCK"), ("X-WOPI-Lock", "lock-A")],
        b"",
    );
    assert_eq!(unlock.status, 200, "UNLOCK 失败：{}", unlock.text());
    let again = generate_docx("解锁后", &[]).unwrap();
    assert_eq!(tg.call("POST", "doc1", "contents", &[], &again).status, 200);

    // 7. 文件真实落盘
    assert!(tg.root.path().join("doc1.bin").exists());
    assert!(tg.root.path().join("doc1.meta.json").exists());
}

#[test]
fn e2e_auth_rejects_unauthorized_requests() {
    let tg = TestGateway::start_with(&[], |gw| {
        gw.create_file("doc1", "a.docx", &generate_docx("a", &[]).unwrap())
            .unwrap();
        gw.create_file("doc2", "b.docx", &generate_docx("b", &[]).unwrap())
            .unwrap();
    });

    // /health 不参与 WOPI 认证（容器 healthcheck 用）
    assert_eq!(http(tg.addr, "GET", "/health", &[], b"").status, 200);
    // 非 /wopi/files/* 路径直接 404
    assert_eq!(http(tg.addr, "GET", "/not-a-wopi-path", &[], b"").status, 404);

    // 无 token
    let no_token = http(
        tg.addr,
        "GET",
        "/wopi/files/doc1",
        &tg.proof_headers("irrelevant"),
        b"",
    );
    assert_eq!(no_token.status, 401, "无 token 必须 401");
    assert!(no_token.text().contains("access_token"), "{}", no_token.text());

    // 拿 doc2 的 token 访问 doc1（旧实现可换文件复用）
    let token2 = tg.token("doc2");
    let wrong_file = http(
        tg.addr,
        "GET",
        &format!("/wopi/files/doc1?access_token={token2}"),
        &tg.proof_headers(&token2),
        b"",
    );
    assert_eq!(wrong_file.status, 401, "token 必须绑定 file id");
    assert!(
        wrong_file.text().contains("不匹配"),
        "{}",
        wrong_file.text()
    );

    // 坏 proof
    let token = tg.token("doc1");
    let ts = format!("{}000000", now_secs());
    let bad_proof = http(
        tg.addr,
        "GET",
        &format!("/wopi/files/doc1?access_token={token}"),
        &[
            ("X-WOPI-Proof".to_string(), "bm90LWEtcHJvb2Y=".to_string()),
            ("X-WOPI-TimeStamp".to_string(), ts.clone()),
        ],
        b"",
    );
    assert_eq!(bad_proof.status, 401, "坏 proof 必须 401");

    // 过期 timestamp（1 小时前，超过 20 分钟 proof 有效期）
    let old_ts = format!("{}000000", now_secs() - 3600);
    let expired = http(
        tg.addr,
        "GET",
        &format!("/wopi/files/doc1?access_token={token}"),
        &[
            (
                "X-WOPI-Proof".to_string(),
                tg.proof.sign(&token, &old_ts),
            ),
            ("X-WOPI-TimeStamp".to_string(), old_ts),
        ],
        b"",
    );
    assert_eq!(expired.status, 401, "过期 timestamp 必须 401");

    // 缺 X-WOPI-Proof / X-WOPI-TimeStamp
    let missing = http(
        tg.addr,
        "GET",
        &format!("/wopi/files/doc1?access_token={token}"),
        &[],
        b"",
    );
    assert_eq!(missing.status, 401, "缺 proof 头必须 401");
    assert!(missing.text().contains("X-WOPI-Proof"), "{}", missing.text());

    // token 合法但文件不存在 → 404（不是 401）
    let ghost_token = tg.token("ghost");
    let ghost = http(
        tg.addr,
        "GET",
        &format!("/wopi/files/ghost?access_token={ghost_token}"),
        &tg.proof_headers(&ghost_token),
        b"",
    );
    assert_eq!(ghost.status, 404);
}

#[test]
fn e2e_insecure_mode_keeps_token_requirement() {
    let mut tg = TestGateway::start_with(&[("WOPI_ALLOW_INSECURE", "1")], |gw| {
        gw.create_file("doc1", "a.docx", &generate_docx("a", &[]).unwrap())
            .unwrap();
    });
    tg.wait_stderr("WOPI_ALLOW_INSECURE=1");

    // 显式关闭 proof 后，不带 proof 头也能过——但 token 仍然必须正确
    let token = tg.token("doc1");
    let ok = http(
        tg.addr,
        "GET",
        &format!("/wopi/files/doc1?access_token={token}"),
        &[],
        b"",
    );
    assert_eq!(ok.status, 200, "{}", ok.text());
    assert_eq!(http(tg.addr, "GET", "/wopi/files/doc1", &[], b"").status, 401);
    assert_eq!(
        http(
            tg.addr,
            "GET",
            "/wopi/files/doc1?access_token=garbage",
            &[],
            b""
        )
        .status,
        401
    );
}
