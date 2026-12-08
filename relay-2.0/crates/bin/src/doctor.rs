//! `relay doctor`：真实 spawn 三条 MCP 链路，报告工具数量与一次样本调用。

use relay_agent::mcp_client::server_env_key;
use relay_agent::{server_exe, McpClient};
use relay_shared::PROTOCOL_VERSION;
use serde_json::{json, Value};
use std::process::ExitCode;
use std::time::Duration;

struct Probe {
    chain: &'static str,
    server: Option<String>,
    tools: usize,
    /// 进程能 spawn、initialize 成功、tools/list 成功。
    up: bool,
    /// 样本工具调用成功（cu 在没有桌面时会失败，属降级而非链路不可用）。
    sample_ok: Option<bool>,
    detail: String,
}

pub fn run(args: &[String]) -> ExitCode {
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!("用法: relay doctor [--json]");
        return ExitCode::SUCCESS;
    }
    let json_mode = args.iter().any(|arg| arg == "--json");
    let probes = [
        probe("context", "context.status"),
        probe("office", "office.list"),
        probe("cu", "cu.observe"),
    ];

    let all_up = probes.iter().all(|probe| probe.up);
    if json_mode {
        let chains: Vec<Value> = probes.iter().map(probe_json).collect();
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "ok": all_up,
                "service": "relay",
                "version": env!("CARGO_PKG_VERSION"),
                "protocol": PROTOCOL_VERSION,
                "chains": chains,
            }))
            .unwrap_or_else(|_| "{}".into())
        );
    } else {
        println!(
            "relay doctor · relay {} · protocol {}",
            env!("CARGO_PKG_VERSION"),
            PROTOCOL_VERSION
        );
        for probe in &probes {
            let label = if !probe.up {
                "fail"
            } else if probe.sample_ok == Some(false) {
                "degraded"
            } else {
                "ok"
            };
            let server = probe.server.as_deref().unwrap_or("未找到");
            println!(
                "[{label:<8}] {:<8} tools={:<3} server={server}",
                probe.chain, probe.tools
            );
            println!("           {}", probe.detail);
        }
        if !all_up {
            println!();
            println!("提示：缺失链路用 RELAY_<CHAIN>_SERVER 指定可执行文件，或先构建对应 MCP 服务：");
            println!("  cargo build -p relay-context --bin context-server");
            println!("  cargo build -p relay-office  --bin office-server");
            println!("  cargo build -p relay-cu      --bin cu-server");
        }
    }
    if all_up {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn probe(chain: &'static str, sample_tool: &str) -> Probe {
    let Some(path) = server_exe(chain) else {
        return Probe {
            chain,
            server: None,
            tools: 0,
            up: false,
            sample_ok: None,
            detail: format!(
                "未找到 {} 可执行文件；设置 {} 或先构建",
                chain,
                server_env_key(chain)
            ),
        };
    };
    let server = path.display().to_string();
    let client = match McpClient::spawn_full(path.as_os_str(), &[], &[], Duration::from_secs(20)) {
        Ok(client) => client,
        Err(err) => {
            return Probe {
                chain,
                server: Some(server),
                tools: 0,
                up: false,
                sample_ok: None,
                detail: format!("spawn 失败：{err}"),
            }
        }
    };
    if let Err(err) = client.initialize() {
        return Probe {
            chain,
            server: Some(server),
            tools: 0,
            up: false,
            sample_ok: None,
            detail: format!("initialize 失败：{err}"),
        };
    }
    let tools = match client.tools_list() {
        Ok(tools) => tools.len(),
        Err(err) => {
            return Probe {
                chain,
                server: Some(server),
                tools: 0,
                up: false,
                sample_ok: None,
                detail: format!("tools/list 失败：{err}"),
            }
        }
    };
    let (sample_ok, detail) = match client.tools_call(sample_tool, json!({})) {
        Ok(value) => (true, format!("[{sample_tool}] {}", truncate(&value.to_string(), 200))),
        Err(err) => (false, format!("[{sample_tool}] {err}")),
    };
    Probe {
        chain,
        server: Some(server),
        tools,
        up: true,
        sample_ok: Some(sample_ok),
        detail,
    }
}

fn probe_json(probe: &Probe) -> Value {
    json!({
        "chain": probe.chain,
        "server": probe.server,
        "tools": probe.tools,
        "up": probe.up,
        "sampleOk": probe.sample_ok,
        "detail": probe.detail,
    })
}

fn truncate(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}
