//! MCP stdio 客户端：spawn 子进程，按行收发 JSON-RPC 2.0。
//!
//! 只实现 agent 需要的四个方法：`initialize` / `notifications/initialized` /
//! `tools/list` / `tools/call`。读线程负责把响应按 id 分发给等待者，
//! 子进程退出时所有等待者立刻收到「连接已关闭」而不是挂死；请求带超时。

use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::ffi::{OsStr, OsString};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// 三个随 workspace 交付的 MCP 服务：(链名, 可执行文件名)。
pub const DEFAULT_SERVERS: [(&str, &str); 3] = [
    ("context", "context-server"),
    ("office", "office-server"),
    ("cu", "cu-server"),
];

#[derive(Debug, thiserror::Error)]
pub enum McpError {
    #[error("找不到 {name} 服务二进制：{hint}")]
    ServerNotFound { name: String, hint: String },
    #[error("启动 MCP 子进程失败（{program}）：{source}")]
    Spawn {
        program: String,
        #[source]
        source: std::io::Error,
    },
    #[error("MCP 子进程缺少 {0} 管道")]
    NoPipe(&'static str),
    #[error("写入 MCP 请求失败：{0}")]
    Write(#[source] std::io::Error),
    #[error("等待 MCP 响应超时（{0:?}）")]
    Timeout(Duration),
    #[error("MCP 连接已关闭：{0}")]
    Closed(String),
    #[error("MCP 协议错误：{0}")]
    Protocol(String),
    #[error("MCP 返回错误 {code}：{message}")]
    Rpc { code: i64, message: String },
    #[error("MCP 工具 {tool} 执行失败：{message}")]
    ToolFailed { tool: String, message: String },
    #[error("JSON 编解码失败：{0}")]
    Json(#[from] serde_json::Error),
}

/// 一个已 spawn 的 MCP 服务连接。`Arc<McpClient>` 可以安全地挂进工具表。
pub struct McpClient {
    program: String,
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    next_id: AtomicU64,
    timeout: Duration,
    server_info: Mutex<Value>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

impl McpClient {
    /// 默认 10s 单请求超时。
    pub fn spawn(program: impl AsRef<OsStr>) -> Result<Self, McpError> {
        Self::spawn_full(program.as_ref(), &[], &[], Duration::from_secs(10))
    }

    pub fn spawn_with_env(program: impl AsRef<OsStr>, envs: &[(String, String)]) -> Result<Self, McpError> {
        let envs: Vec<(OsString, OsString)> = envs
            .iter()
            .map(|(k, v)| (OsString::from(k), OsString::from(v)))
            .collect();
        Self::spawn_full(program.as_ref(), &[], &envs, Duration::from_secs(10))
    }

    /// 按链名（context/office/cu）解析并 spawn 对应的服务二进制。
    pub fn spawn_named(name: &str) -> Result<Self, McpError> {
        let program = server_exe(name).ok_or_else(|| McpError::ServerNotFound {
            name: name.to_string(),
            hint: format!(
                "设置 {} 指向可执行文件，或先运行 cargo build -p relay-{} --bin {}",
                server_env_key(name),
                server_crate(name),
                server_bin(name)
            ),
        })?;
        Self::spawn(&program)
    }

    pub fn spawn_full(
        program: &OsStr,
        args: &[OsString],
        envs: &[(OsString, OsString)],
        timeout: Duration,
    ) -> Result<Self, McpError> {
        let display = program.to_string_lossy().into_owned();
        let mut cmd = Command::new(program);
        cmd.args(args)
            .envs(envs.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|source| McpError::Spawn {
            program: display.clone(),
            source,
        })?;
        let stdin = child.stdin.take().ok_or(McpError::NoPipe("stdin"))?;
        let stdout = child.stdout.take().ok_or(McpError::NoPipe("stdout"))?;
        let stderr = child.stderr.take();

        let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>> = Arc::new(Mutex::new(HashMap::new()));
        let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));

        {
            let pending = Arc::clone(&pending);
            std::thread::Builder::new()
                .name(format!("mcp-reader:{display}"))
                .spawn(move || {
                    let reader = BufReader::new(stdout);
                    for line in reader.lines() {
                        let Ok(line) = line else { break };
                        if line.trim().is_empty() {
                            continue;
                        }
                        let Ok(value) = serde_json::from_str::<Value>(&line) else {
                            continue;
                        };
                        if let Some(id) = value.get("id").and_then(Value::as_u64) {
                            let sender = pending.lock().ok().and_then(|mut p| p.remove(&id));
                            if let Some(sender) = sender {
                                let _ = sender.send(value);
                            }
                        }
                        // 通知（无 id）直接丢弃：客户端不依赖服务端通知。
                    }
                    // EOF：唤醒所有等待者，避免 recv_timeout 白等。
                    if let Ok(mut p) = pending.lock() {
                        for (_, sender) in p.drain() {
                            let _ = sender.send(Value::Null);
                        }
                    }
                })
                .map_err(|source| McpError::Spawn {
                    program: display.clone(),
                    source,
                })?;
        }

        if let Some(stderr) = stderr {
            let tail = Arc::clone(&stderr_tail);
            let _ = std::thread::Builder::new()
                .name(format!("mcp-stderr:{display}"))
                .spawn(move || {
                    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                        if let Ok(mut tail) = tail.lock() {
                            tail.push_back(line);
                            while tail.len() > 50 {
                                tail.pop_front();
                            }
                        }
                    }
                });
        }

        Ok(Self {
            program: display,
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending,
            next_id: AtomicU64::new(1),
            timeout,
            server_info: Mutex::new(Value::Null),
            stderr_tail,
        })
    }

    pub fn program(&self) -> &str {
        &self.program
    }

    pub fn pid(&self) -> Option<u32> {
        self.child.lock().ok().map(|child| child.id())
    }

    pub fn server_info(&self) -> Value {
        self.server_info
            .lock()
            .map(|info| info.clone())
            .unwrap_or(Value::Null)
    }

    pub fn stderr_tail(&self) -> Vec<String> {
        self.stderr_tail
            .lock()
            .map(|tail| tail.iter().cloned().collect())
            .unwrap_or_default()
    }

    fn write_value(&self, value: &Value) -> Result<(), McpError> {
        let mut stdin = self.stdin.lock().map_err(|_| McpError::Closed("stdin 锁中毒".into()))?;
        serde_json::to_writer(&mut *stdin, value)?;
        stdin.write_all(b"\n").map_err(McpError::Write)?;
        stdin.flush().map_err(McpError::Write)
    }

    /// 发送一条通知：不占 id，不等待响应。
    pub fn notify(&self, method: &str, params: Value) -> Result<(), McpError> {
        self.write_value(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
    }

    /// 发送请求并等待同 id 的响应；超时/EOF 都返回明确错误。
    pub fn request(&self, method: &str, params: Value) -> Result<Value, McpError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (sender, receiver) = mpsc::channel();
        {
            let mut pending = self
                .pending
                .lock()
                .map_err(|_| McpError::Closed("pending 锁中毒".into()))?;
            pending.insert(id, sender);
        }
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        if let Err(err) = self.write_value(&message) {
            if let Ok(mut pending) = self.pending.lock() {
                pending.remove(&id);
            }
            return Err(err);
        }
        match receiver.recv_timeout(self.timeout) {
            Ok(Value::Null) => Err(McpError::Closed(format!(
                "子进程 {} 在响应 {method} 前退出；stderr 尾部：{}",
                self.program,
                self.stderr_tail().join(" | ")
            ))),
            Ok(value) => {
                if let Some(error) = value.get("error") {
                    let code = error.get("code").and_then(Value::as_i64).unwrap_or(-32000);
                    let message = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("未知错误")
                        .to_string();
                    return Err(McpError::Rpc { code, message });
                }
                Ok(value.get("result").cloned().unwrap_or(Value::Null))
            }
            Err(RecvTimeoutError::Timeout) => {
                if let Ok(mut pending) = self.pending.lock() {
                    pending.remove(&id);
                }
                Err(McpError::Timeout(self.timeout))
            }
            Err(RecvTimeoutError::Disconnected) => {
                Err(McpError::Closed("等待响应的通道被关闭".into()))
            }
        }
    }

    /// initialize + notifications/initialized，返回服务端声明的 serverInfo。
    pub fn initialize(&self) -> Result<Value, McpError> {
        let result = self.request(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "clientInfo": { "name": "relay-agent", "version": env!("CARGO_PKG_VERSION") },
            }),
        )?;
        if let Ok(mut info) = self.server_info.lock() {
            *info = result.get("serverInfo").cloned().unwrap_or(Value::Null);
        }
        self.notify("notifications/initialized", json!({}))?;
        Ok(result)
    }

    /// `tools/list` 的 `result.tools` 数组。
    pub fn tools_list(&self) -> Result<Vec<Value>, McpError> {
        let result = self.request("tools/list", json!({}))?;
        match result.get("tools") {
            Some(Value::Array(tools)) => Ok(tools.clone()),
            _ => Err(McpError::Protocol("tools/list 缺少 tools 数组".into())),
        }
    }

    /// `tools/call`：isError=true 变成 `McpError::ToolFailed`；
    /// 文本内容若是 JSON 则解析成结构化值，否则保留字符串。
    pub fn tools_call(&self, tool: &str, args: Value) -> Result<Value, McpError> {
        let result = self.request("tools/call", json!({ "name": tool, "arguments": args }))?;
        let is_error = result.get("isError").and_then(Value::as_bool).unwrap_or(false);
        let text = content_text(&result);
        if is_error {
            return Err(McpError::ToolFailed {
                tool: tool.to_string(),
                message: if text.is_empty() { "工具返回 isError 但没有内容".into() } else { text },
            });
        }
        match result.get("content") {
            Some(Value::Array(items)) if !items.is_empty() => {
                if text.trim().is_empty() {
                    // 图片等非文本内容：原样返回，由调用方解释。
                    return Ok(result);
                }
                let trimmed = text.trim();
                if trimmed.starts_with('{') || trimmed.starts_with('[') {
                    Ok(serde_json::from_str(trimmed).unwrap_or(Value::String(text)))
                } else {
                    Ok(Value::String(text))
                }
            }
            _ => Ok(result),
        }
    }
}

fn content_text(result: &Value) -> String {
    result
        .get("content")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| item.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|item| item.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

impl Drop for McpClient {
    fn drop(&mut self) {
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub fn server_env_key(name: &str) -> String {
    format!(
        "RELAY_{}_SERVER",
        name.to_uppercase().replace('-', "_")
    )
}

fn server_crate(name: &str) -> &str {
    match name {
        "context" => "context",
        "office" => "office",
        "cu" => "cu",
        _ => "bin",
    }
}

fn server_bin(name: &str) -> &str {
    match name {
        "context" => "context-server",
        "office" => "office-server",
        "cu" => "cu-server",
        _ => name,
    }
}

/// 解析服务二进制：环境变量 → 当前可执行文件同目录 → 上级目录（target/debug）→ PATH。
pub fn server_exe(name: &str) -> Option<PathBuf> {
    if let Ok(raw) = std::env::var(server_env_key(name)) {
        let raw = raw.trim();
        if !raw.is_empty() {
            let path = PathBuf::from(raw);
            if path.is_file() {
                return Some(path);
            }
        }
    }

    let bin = server_bin(name);
    if let Ok(exe) = std::env::current_exe() {
        let mut dir = exe.parent();
        for _ in 0..3 {
            let Some(current) = dir else { break };
            if let Some(found) = existing_in_dir(current, bin) {
                return Some(found);
            }
            dir = current.parent();
        }
    }

    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        if let Some(found) = existing_in_dir(&dir, bin) {
            return Some(found);
        }
    }
    None
}

fn existing_in_dir(dir: &Path, bin: &str) -> Option<PathBuf> {
    let mut candidates = vec![dir.join(bin)];
    for ext in ["exe", "cmd", "bat"] {
        candidates.push(dir.join(format!("{bin}.{ext}")));
    }
    candidates.into_iter().find(|candidate| candidate.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_env_key_is_upper_snake() {
        assert_eq!(server_env_key("context"), "RELAY_CONTEXT_SERVER");
        assert_eq!(server_env_key("cu"), "RELAY_CU_SERVER");
    }

    #[test]
    fn spawn_failure_is_reported_not_panicked() {
        let err = match McpClient::spawn("D:\\definitely-missing\\mcp-server.exe") {
            Ok(_) => panic!("不存在的程序不应该 spawn 成功"),
            Err(err) => err,
        };
        match err {
            McpError::Spawn { program, .. } => assert!(program.contains("mcp-server.exe")),
            other => panic!("unexpected error: {other}"),
        }
    }

    #[test]
    fn existing_in_dir_prefers_plain_name_then_exe() {
        let dir = std::env::temp_dir().join(format!("relay-mcp-exe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(existing_in_dir(&dir, "context-server").is_none());
        std::fs::write(dir.join("context-server.exe"), b"x").unwrap();
        let found = existing_in_dir(&dir, "context-server").expect("exe found");
        assert!(found.ends_with("context-server.exe"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unknown_server_name_has_hint() {
        // 名字故意不存在：错误必须带「设置环境变量 / cargo build」的可执行提示。
        if let Err(McpError::ServerNotFound { hint, .. }) = McpClient::spawn_named("nonexistent-chain") {
            assert!(hint.contains("cargo build"));
        }
    }
}
