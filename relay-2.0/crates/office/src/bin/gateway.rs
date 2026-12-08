//! WOPI HTTP 网关二进制。
//!
//! 环境变量：
//! - `WOPI_BIND` 监听地址（默认 0.0.0.0；测试/本机用 127.0.0.1）
//! - `WOPI_PORT` 监听端口（0 = 由 OS 分配，启动后把真实地址打到 stderr）
//! - `WOPI_ROOT` 文件根目录（默认 ./docs）
//! - `WOPI_PUBLIC_URL` 对外地址（默认 http://localhost:PORT）
//! - `WOPI_PROOF_KEY` proof key（base64；不设则本次随机生成并打印）
//! - `WOPI_ALLOW_INSECURE` 设为 1 才关闭 X-WOPI-Proof 校验（默认开启，关闭会 warn）
//!
//! 认证：所有 `/wopi/files/*` 请求都必须带 `?access_token=`，token 由
//! `Gateway::issue_token` 按 file id 签发并签名；换文件、改签名、过期一律 401。
//! `/health` 不参与 WOPI 认证，供容器 healthcheck 使用。

use relay_office::{http_get, CallbackAck, EditCallback, Gateway, GatewayConfig, GatewayError, ProofKey};
use serde_json::Value;
use std::env;
use std::io::Cursor;
use tiny_http::{Header, Method, Request, Response, StatusCode};

type BytesResponse = Response<Cursor<Vec<u8>>>;

fn main() {
    let port: u16 = env::var("WOPI_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8080);
    // 默认只听本机：旧的 0.0.0.0 会把 proof 网关暴露到局域网。
    let bind = env::var("WOPI_BIND").unwrap_or_else(|_| "127.0.0.1".into());
    let root = env::var("WOPI_ROOT").unwrap_or_else(|_| "./docs".into());
    let public_url =
        env::var("WOPI_PUBLIC_URL").unwrap_or_else(|_| format!("http://localhost:{port}"));
    let proof_b64 = env::var("WOPI_PROOF_KEY").unwrap_or_else(|_| {
        let pk = ProofKey::generate();
        let b64 = pk.to_base64();
        eprintln!("[wopi] 未设置 WOPI_PROOF_KEY，本次自动生成：{b64}");
        b64
    });

    if env::var_os("WOPI_REQUIRE_PROOF").is_some() {
        eprintln!(
            "[wopi] WOPI_REQUIRE_PROOF 已废弃：proof 校验默认开启，关闭请显式设置 WOPI_ALLOW_INSECURE=1"
        );
    }
    let allow_insecure = env_flag("WOPI_ALLOW_INSECURE");
    if allow_insecure {
        eprintln!(
            "[wopi] WARNING: WOPI_ALLOW_INSECURE=1，已关闭 X-WOPI-Proof 校验；仅限本地调试/受信内网，生产必须去掉"
        );
    }

    let config = GatewayConfig {
        root: root.into(),
        proof_key_base64: proof_b64,
        public_base_url: public_url,
        // 默认必须校验 proof；旧实现默认 false，等于网关裸奔。
        require_proof: !allow_insecure,
    };
    let gateway = Gateway::new(config).expect("初始化网关失败");

    let server = tiny_http::Server::http(format!("{bind}:{port}")).expect("启动 HTTP 服务失败");
    eprintln!("[wopi] gateway listening on {}", server.server_addr());
    for mut request in server.incoming_requests() {
        let resp = handle(&gateway, &mut request);
        let _ = request.respond(resp);
    }
}

fn env_flag(name: &str) -> bool {
    env::var(name)
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("yes"))
        .unwrap_or(false)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn handle(gateway: &Gateway, req: &mut Request) -> BytesResponse {
    let path = req.url().split('?').next().unwrap_or("").to_string();

    // 探活端点不参与 WOPI 认证：容器 healthcheck / 测试等待就绪用。
    if path == "/health" {
        return json_response(StatusCode(200), &serde_json::json!({"ok": true}));
    }

    let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
    if !(segments.len() >= 3 && segments[0] == "wopi" && segments[1] == "files") {
        return json_response(StatusCode(404), &serde_json::json!({"error": "not found"}));
    }
    let id = segments[2];
    let is_contents = segments.get(3) == Some(&"contents");

    let query = req.url().split_once('?').map(|(_, q)| q).unwrap_or("");
    let token = query
        .split('&')
        .find_map(|p| p.strip_prefix("access_token="))
        .map(percent_decode)
        .unwrap_or_default();
    let now = now_secs();

    // 1) access_token 必填，且必须是为「这个 file id」签发的（换文件即失效）。
    if token.is_empty() {
        return json_response(
            StatusCode(401),
            &serde_json::json!({"error": "缺少 access_token"}),
        );
    }
    if let Err(e) = gateway.verify_token(id, &token, now) {
        return json_response(StatusCode(401), &serde_json::json!({"error": e.to_string()}));
    }

    // 2) proof 校验默认开启；关闭必须显式 WOPI_ALLOW_INSECURE=1。
    //    缺 X-WOPI-Proof / X-WOPI-TimeStamp 一律 401，旧实现在这里静默放行。
    if gateway.config().require_proof {
        let proof = header(req, "X-WOPI-Proof");
        let proof_old = header(req, "X-WOPI-ProofOld");
        let ts = header(req, "X-WOPI-TimeStamp");
        let (Some(proof), Some(ts)) = (proof.as_deref(), ts.as_deref()) else {
            return json_response(
                StatusCode(401),
                &serde_json::json!({"error": "缺少 X-WOPI-Proof / X-WOPI-TimeStamp"}),
            );
        };
        if let Err(e) =
            gateway
                .proof_key()
                .verify(&token, ts, Some(proof), proof_old.as_deref(), now)
        {
            return json_response(StatusCode(401), &serde_json::json!({"error": e.to_string()}));
        }
    }

    let wopi_override = header(req, "X-WOPI-Override");
    let lock_id = header(req, "X-WOPI-Lock");

    match (req.method(), is_contents, wopi_override.as_deref()) {
        (Method::Get, false, _) => match gateway.check_file_info(id) {
            Ok(info) => json_response(StatusCode(200), &serde_json::to_value(info).unwrap()),
            Err(e) => error_response(&e),
        },
        (Method::Get, true, _) => match gateway.get_file_meta(id) {
            Ok((bytes, ctype)) => binary_response(StatusCode(200), bytes, &ctype),
            Err(e) => error_response(&e),
        },
        (Method::Post, true, _) => {
            let body = read_body(req);
            match gateway.put_file(id, &body, lock_id.as_deref()) {
                Ok(_) => empty_response(StatusCode(200)),
                Err(e) => error_response(&e),
            }
        }
        (Method::Post, false, Some("LOCK")) => {
            let lock = lock_id.unwrap_or_default();
            match gateway.lock(id, &lock) {
                Ok(_) => lock_response(StatusCode(200), &lock),
                Err(e) => error_response(&e),
            }
        }
        (Method::Post, false, Some("REFRESH_LOCK")) => {
            let lock = lock_id.unwrap_or_default();
            match gateway.refresh_lock(id, &lock) {
                Ok(_) => lock_response(StatusCode(200), &lock),
                Err(e) => error_response(&e),
            }
        }
        (Method::Post, false, Some("UNLOCK")) => {
            let lock = lock_id.unwrap_or_default();
            match gateway.unlock(id, &lock) {
                Ok(_) => empty_response(StatusCode(200)),
                Err(e) => error_response(&e),
            }
        }
        (Method::Post, false, Some("UNLOCK_AND_RELOCK")) => {
            let lock = lock_id.unwrap_or_default();
            match gateway.refresh_lock(id, &lock) {
                Ok(_) => lock_response(StatusCode(200), &lock),
                Err(e) => error_response(&e),
            }
        }
        (Method::Post, false, None) => {
            let body = read_body(req);
            match serde_json::from_slice::<EditCallback>(&body) {
                Ok(cb) => match gateway.handle_callback(id, &cb, fetch_url) {
                    Ok(_) => json_response(
                        StatusCode(200),
                        &serde_json::to_value(CallbackAck::ok()).unwrap(),
                    ),
                    Err(e) => json_response(
                        StatusCode(200),
                        &serde_json::json!({"error": 1, "msg": e.to_string()}),
                    ),
                },
                Err(e) => json_response(
                    StatusCode(400),
                    &serde_json::json!({"error": e.to_string()}),
                ),
            }
        }
        _ => json_response(
            StatusCode(501),
            &serde_json::json!({"error": "未实现的 WOPI 操作"}),
        ),
    }
}

/// 只解码 %XX；保留 + 原样（access_token 不是表单编码）。
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn header(req: &Request, name: &str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

fn read_body(req: &mut Request) -> Vec<u8> {
    let mut buf = Vec::new();
    let _ = req.as_reader().read_to_end(&mut buf);
    buf
}

/// 从 ONLYOFFICE 下载编辑后的文件。
///
/// 用内置 HTTP 客户端而不是 `curl` 子进程：回调 url 来自外部，拼进命令行就有
/// 选项注入面（`--output=...` 能把"下载"变成任意文件写入）。
fn fetch_url(url: &str) -> relay_office::Result<Vec<u8>> {
    http_get::get(url)
}

fn json_response(status: StatusCode, value: &Value) -> BytesResponse {
    let body = serde_json::to_vec(value).unwrap_or_default();
    let mut resp = Response::from_data(body).with_status_code(status);
    if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]) {
        resp.add_header(h);
    }
    resp
}

fn binary_response(status: StatusCode, bytes: Vec<u8>, ctype: &str) -> BytesResponse {
    let mut resp = Response::from_data(bytes).with_status_code(status);
    if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], ctype.as_bytes()) {
        resp.add_header(h);
    }
    resp
}

fn empty_response(status: StatusCode) -> BytesResponse {
    Response::from_data(Vec::new()).with_status_code(status)
}

fn lock_response(status: StatusCode, lock: &str) -> BytesResponse {
    let mut resp = Response::from_data(Vec::new()).with_status_code(status);
    if let Ok(h) = Header::from_bytes(&b"X-WOPI-Lock"[..], lock.as_bytes()) {
        resp.add_header(h);
    }
    resp
}

fn error_response(e: &GatewayError) -> BytesResponse {
    let status = StatusCode(e.http_status());
    let mut resp = json_response(status, &serde_json::json!({"error": e.to_string()}));
    if let GatewayError::LockConflict(lock) = e {
        if let Ok(h) = Header::from_bytes(&b"X-WOPI-Lock"[..], lock.as_bytes()) {
            resp.add_header(h);
        }
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn regression_percent_decode_only_decodes_hex_and_keeps_plus() {
        assert_eq!(percent_decode("a%2Fb"), "a/b");
        assert_eq!(percent_decode("a%2fb"), "a/b");
        assert_eq!(percent_decode("%41%42C"), "ABC");
        // '+' 是合法 token 字符，旧实现若用表单解码会把它变成空格。
        assert_eq!(percent_decode("a+b"), "a+b");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
        assert_eq!(percent_decode("tok%2Den"), "tok-en");
    }

    #[test]
    fn regression_fetch_url_rejects_non_http_and_option_injection() {
        // 旧实现直接把这些字符串交给 curl：会按协议读本地文件 / 按选项写任意路径。
        for bad in [
            "file:///C:/Windows/win.ini",
            "--output=C:\\pwned",
            "-o",
            "ftp://127.0.0.1/x",
            "https://127.0.0.1/x",
        ] {
            let err = fetch_url(bad).unwrap_err();
            assert!(
                matches!(err, GatewayError::BadRequest(_)),
                "{bad} 应被拒绝，实际 {err:?}"
            );
        }
    }

    #[test]
    fn fetch_url_downloads_over_http() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定端口");
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf);
                let body = b"PK\x03\x04edited";
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                use std::io::Write;
                let _ = sock.write_all(head.as_bytes());
                let _ = sock.write_all(body);
                let _ = sock.flush();
            }
        });
        let got = fetch_url(&format!("http://127.0.0.1:{port}/cache/x.docx")).expect("应下载成功");
        assert_eq!(got, b"PK\x03\x04edited");
    }
}
