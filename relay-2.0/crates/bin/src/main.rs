//! Relay 2.0 统一命令行：`serve` / `mcp` / `doctor`。
//!
//! 手写参数解析（不引第三方 CLI 依赖），三条 MCP 链路都通过 relay-agent 的
//! `McpClient` / `server_exe` 定位，不依赖其它 crate 的内部结构。

use anyhow::{anyhow, bail, Result};
use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;
use tracing_subscriber::EnvFilter;

mod doctor;
mod mcp_cmd;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_ADDR: &str = "127.0.0.1:8080";

const HELP: &str = "relay 2.0 — Relay 桌面协作运行时

用法:
  relay serve [--addr 127.0.0.1:8080]    启动 HTTP/WebSocket 网关
  relay mcp <context|office|cu> [参数...]  以 stdio 方式启动一个 MCP 服务
  relay doctor [--json]                   探测三条 MCP 链路
  relay --help | --version

环境变量:
  RELAY_CONTEXT_SERVER / RELAY_OFFICE_SERVER / RELAY_CU_SERVER
      指向对应 MCP 服务可执行文件（不设则按当前 exe 同目录 / PATH 查找）
  RELAY_MCP_TIMEOUT_MS   单次 MCP 请求超时，默认 15000
  RELAY_WEB_DIST         前端产物目录（默认探测 exe 同级的 web/ 与开发态 web/dist）
  RUST_LOG               日志级别，默认 info
";

#[tokio::main]
async fn main() -> ExitCode {
    init_tracing();
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args).await {
        Ok(code) => code,
        Err(err) => {
            eprintln!("relay: {err}");
            ExitCode::from(2)
        }
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init();
}

async fn run(args: &[String]) -> Result<ExitCode> {
    match args.first().map(String::as_str) {
        None | Some("help") | Some("--help") | Some("-h") => {
            print!("{HELP}");
            Ok(ExitCode::SUCCESS)
        }
        Some("--version") | Some("-V") | Some("version") => {
            println!("relay {VERSION}");
            Ok(ExitCode::SUCCESS)
        }
        Some("serve") => serve(&args[1..]).await,
        Some("mcp") => Ok(ExitCode::from(mcp_cmd::run(&args[1..])? as u8)),
        Some("doctor") => Ok(doctor::run(&args[1..])),
        Some(other) => {
            eprintln!("未知子命令：{other}\n");
            print!("{HELP}");
            Ok(ExitCode::from(2))
        }
    }
}

async fn serve(rest: &[String]) -> Result<ExitCode> {
    let Some(addr) = parse_serve_addr(rest)? else {
        print!("{HELP}");
        return Ok(ExitCode::SUCCESS);
    };
    let (listener, local) = relay_api::bind(addr)
        .await
        .map_err(|err| anyhow!("监听 {addr} 失败：{err}"))?;
    let dist = relay_api::detect_web_dist();
    println!("relay serve 已启动");
    match &dist {
        Some(dir) => {
            println!("  界面      http://{local}/");
            println!("  前端产物  {}", dir.display());
        }
        None => println!("  界面      未找到前端产物（设置 RELAY_WEB_DIST 指向 web/dist）"),
    }
    println!("  HTTP      http://{local}/health");
    println!("  Context   http://{local}/api/context/status");
    println!("  Office    http://{local}/api/office/files");
    println!("  WebSocket ws://{local}/ws");
    relay_api::serve_listener_with_web(listener, Arc::new(relay_api::McpBackend::from_env()), dist)
        .await
        .map_err(|err| anyhow!("服务异常退出：{err}"))?;
    Ok(ExitCode::SUCCESS)
}

fn parse_serve_addr(rest: &[String]) -> Result<Option<SocketAddr>> {
    let mut addr: SocketAddr = DEFAULT_ADDR.parse().expect("默认地址合法");
    let mut index = 0;
    while index < rest.len() {
        let arg = rest[index].as_str();
        match arg {
            "--help" | "-h" => return Ok(None),
            "--addr" => {
                let value = rest
                    .get(index + 1)
                    .ok_or_else(|| anyhow!("--addr 需要参数，例如 --addr 127.0.0.1:9000"))?;
                addr = value
                    .parse()
                    .map_err(|err| anyhow!("无法解析监听地址 {value}：{err}"))?;
                index += 2;
            }
            other if other.starts_with("--addr=") => {
                let value = &other["--addr=".len()..];
                addr = value
                    .parse()
                    .map_err(|err| anyhow!("无法解析监听地址 {value}：{err}"))?;
                index += 1;
            }
            other => bail!("serve 不认识的参数：{other}（可用 --addr <IP:PORT>）"),
        }
    }
    Ok(Some(addr))
}
