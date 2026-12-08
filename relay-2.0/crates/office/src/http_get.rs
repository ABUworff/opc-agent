//! 最小 HTTP/1.1 GET 客户端（只支持 http://，无 TLS）。
//!
//! 用途：下载 ONLYOFFICE 编辑回调里的新文件（`EditCallback.url`）。
//!
//! 为什么不用 `curl` 子进程：回调 url 来自外部，一旦拼进命令行就有参数注入面
//! （`-o /path`、`--output=...` 都能把下载变成任意文件写入）。这里自己做 URL
//! 解析 + TcpStream 请求，url 只当数据用，永远不进入命令行。

use crate::error::{GatewayError, Result};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

/// 单次下载上限，避免被异常/恶意大文件撑爆内存。
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
/// 最多跟随的重定向次数。
const MAX_REDIRECTS: usize = 3;

/// GET 一个 http url，返回响应体。
pub fn get(url: &str) -> Result<Vec<u8>> {
    get_inner(url, 0)
}

fn get_inner(url: &str, redirects: usize) -> Result<Vec<u8>> {
    if redirects > MAX_REDIRECTS {
        return Err(GatewayError::BadRequest(format!(
            "回调 url 重定向超过 {MAX_REDIRECTS} 次"
        )));
    }
    let parsed = ParsedUrl::parse(url)?;
    let (status, headers, body) = request(&parsed)?;
    if (300..400).contains(&status) {
        let location = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("location"))
            .map(|(_, v)| v.clone())
            .ok_or_else(|| GatewayError::BadRequest(format!("HTTP {status} 但没有 Location 头")))?;
        let next = if location.starts_with("http://") || location.starts_with("https://") {
            location
        } else if location.starts_with('/') {
            format!("http://{}{location}", parsed.host_header())
        } else {
            return Err(GatewayError::BadRequest(format!(
                "重定向目标既不是绝对 url 也不是绝对路径：{location}"
            )));
        };
        return get_inner(&next, redirects + 1);
    }
    if !(200..300).contains(&status) {
        return Err(GatewayError::Io(format!("下载编辑文件失败：HTTP {status}")));
    }
    Ok(body)
}

struct ParsedUrl {
    host: String,
    port: u16,
    path: String,
}

impl ParsedUrl {
    fn parse(url: &str) -> Result<Self> {
        let rest = if let Some(rest) = url.strip_prefix("http://") {
            rest
        } else if url.starts_with("https://") {
            return Err(GatewayError::BadRequest(format!(
                "回调 url 是 https，内置客户端不支持 TLS：{url}"
            )));
        } else {
            return Err(GatewayError::BadRequest(format!(
                "回调 url 必须是 http(s)：{url}"
            )));
        };
        let (authority, path) = match rest.find('/') {
            Some(idx) => (&rest[..idx], rest[idx..].to_string()),
            None => (rest, "/".to_string()),
        };
        if authority.is_empty() {
            return Err(GatewayError::BadRequest(format!("回调 url 缺少主机名：{url}")));
        }
        if authority.contains('@') {
            return Err(GatewayError::BadRequest(format!(
                "回调 url 不允许携带 userinfo：{url}"
            )));
        }
        let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
            // IPv6 字面量：[::1]:8080
            let end = inner
                .find(']')
                .ok_or_else(|| GatewayError::BadRequest(format!("IPv6 主机非法：{url}")))?;
            let host = &inner[..end];
            let after = &inner[end + 1..];
            let port = if after.is_empty() {
                80
            } else {
                after
                    .strip_prefix(':')
                    .ok_or_else(|| GatewayError::BadRequest(format!("IPv6 端口非法：{url}")))?
                    .parse()
                    .map_err(|_| GatewayError::BadRequest(format!("回调 url 端口非法：{url}")))?
            };
            (host.to_string(), port)
        } else {
            match authority.rsplit_once(':') {
                Some((host, port)) => {
                    let port: u16 = port.parse().map_err(|_| {
                        GatewayError::BadRequest(format!("回调 url 端口非法：{url}"))
                    })?;
                    (host.to_string(), port)
                }
                None => (authority.to_string(), 80),
            }
        };
        if host.is_empty() {
            return Err(GatewayError::BadRequest(format!("回调 url 缺少主机名：{url}")));
        }
        Ok(Self { host, port, path })
    }

    fn host_header(&self) -> String {
        if self.port == 80 {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    fn connect_addr(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

type Headers = Vec<(String, String)>;

fn request(url: &ParsedUrl) -> Result<(u16, Headers, Vec<u8>)> {
    let addrs: Vec<_> = url
        .connect_addr()
        .to_socket_addrs()
        .map_err(|e| GatewayError::Io(format!("解析主机 {} 失败: {e}", url.host)))?
        .collect();
    if addrs.is_empty() {
        return Err(GatewayError::Io(format!("主机 {} 没有可用地址", url.host)));
    }
    let mut last_err = None;
    let mut stream = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, Duration::from_secs(10)) {
            Ok(s) => {
                stream = Some(s);
                break;
            }
            Err(e) => last_err = Some(e),
        }
    }
    let mut stream = stream.ok_or_else(|| {
        GatewayError::Io(format!(
            "连接 {} 失败: {}",
            url.connect_addr(),
            last_err.map(|e| e.to_string()).unwrap_or_default()
        ))
    })?;
    stream.set_read_timeout(Some(Duration::from_secs(30))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(30))).ok();

    let req = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: relay-office-wopi/2.0\r\nAccept: */*\r\nConnection: close\r\n\r\n",
        url.path,
        url.host_header()
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| GatewayError::Io(format!("发送 HTTP 请求失败: {e}")))?;
    stream.flush().ok();

    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > MAX_BODY_BYTES + 64 * 1024 {
                    return Err(GatewayError::Io(format!(
                        "响应超过 {} 字节上限",
                        MAX_BODY_BYTES
                    )));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(GatewayError::Io(format!("读取 HTTP 响应失败: {e}"))),
        }
    }
    parse_response(&raw)
}

fn parse_response(raw: &[u8]) -> Result<(u16, Headers, Vec<u8>)> {
    let head_end = find(raw, b"\r\n\r\n")
        .ok_or_else(|| GatewayError::Io("HTTP 响应缺少头部结束标记".into()))?;
    let head = String::from_utf8_lossy(&raw[..head_end]);
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| GatewayError::Io(format!("HTTP 状态行非法：{status_line}")))?;
    let mut headers: Headers = Vec::new();
    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }

    let body_raw = &raw[head_end + 4..];
    let chunked = headers.iter().any(|(k, v)| {
        k.eq_ignore_ascii_case("transfer-encoding") && v.to_ascii_lowercase().contains("chunked")
    });
    let content_length = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.parse::<usize>().ok());
    let body = if chunked {
        dechunk(body_raw)?
    } else if let Some(len) = content_length {
        if body_raw.len() < len {
            return Err(GatewayError::Io(format!(
                "HTTP 响应体不完整：{}/{} 字节",
                body_raw.len(),
                len
            )));
        }
        body_raw[..len].to_vec()
    } else {
        body_raw.to_vec()
    };
    Ok((status, headers, body))
}

fn dechunk(mut data: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let pos = find(data, b"\r\n")
            .ok_or_else(|| GatewayError::Io("chunked 响应缺少块长度行".into()))?;
        let line = String::from_utf8_lossy(&data[..pos]);
        let size_str = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_str, 16)
            .map_err(|_| GatewayError::Io(format!("chunk 长度非法：{size_str}")))?;
        data = &data[pos + 2..];
        if size == 0 {
            return Ok(out);
        }
        if data.len() < size + 2 {
            return Err(GatewayError::Io("chunked 响应体不完整".into()));
        }
        if &data[size..size + 2] != b"\r\n" {
            return Err(GatewayError::Io("chunk 结束标记非法".into()));
        }
        out.extend_from_slice(&data[..size]);
        if out.len() > MAX_BODY_BYTES {
            return Err(GatewayError::Io(format!(
                "chunked 响应超过 {} 字节上限",
                MAX_BODY_BYTES
            )));
        }
        data = &data[size + 2..];
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    /// 起一个只服务一次的本地 HTTP 服务器，返回端口。
    fn serve_once(response: Vec<u8>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定本地端口");
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf);
                let _ = sock.write_all(&response);
                let _ = sock.flush();
            }
        });
        port
    }

    fn response_with_body(body: &[u8]) -> Vec<u8> {
        let mut resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        resp.extend_from_slice(body);
        resp
    }

    #[test]
    fn http_get_downloads_content_length_payload() {
        let payload = b"PK\x03\x04 edited docx".to_vec();
        let port = serve_once(response_with_body(&payload));
        let got = get(&format!("http://127.0.0.1:{port}/cache/file.docx")).expect("应下载成功");
        assert_eq!(got, payload);
    }

    #[test]
    fn http_get_decodes_chunked_payload() {
        let mut resp = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".to_vec();
        resp.extend_from_slice(b"5\r\nhello\r\n");
        resp.extend_from_slice(b"6\r\n world\r\n");
        resp.extend_from_slice(b"0\r\n\r\n");
        let port = serve_once(resp);
        let got = get(&format!("http://127.0.0.1:{port}/x")).expect("chunked 应可解码");
        assert_eq!(got, b"hello world");
    }

    #[test]
    fn http_get_reports_http_error_status() {
        let port = serve_once(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec());
        let err = get(&format!("http://127.0.0.1:{port}/missing")).unwrap_err();
        assert!(matches!(err, GatewayError::Io(_)), "{err:?}");
        assert!(err.to_string().contains("404"), "{err}");
    }

    #[test]
    fn http_get_follows_redirect() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            // 第一个请求：302 到 /real；第二个请求：200 内容
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf);
                let body = format!("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/real\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                let _ = sock.write_all(body.as_bytes());
            }
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf);
                let body = b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nreal";
                let _ = sock.write_all(body);
            }
        });
        let got = get(&format!("http://127.0.0.1:{port}/start")).expect("应跟随 302");
        assert_eq!(got, b"real");
    }

    #[test]
    fn regression_http_get_rejects_non_http_urls_and_option_injection() {
        // 旧实现把这些字符串直接交给 curl 当参数：前四个会被 curl 当成选项/其他协议。
        for bad in [
            "file:///C:/Windows/win.ini",
            "--output=C:\\pwned",
            "-o",
            "ftp://127.0.0.1/x",
            "https://127.0.0.1/x",
            "",
            "http://",
            "http://user:pass@127.0.0.1/x",
        ] {
            let err = get(bad).unwrap_err();
            assert!(
                matches!(err, GatewayError::BadRequest(_)),
                "{bad} 应被拒绝为 BadRequest，实际 {err:?}"
            );
        }
    }
}
