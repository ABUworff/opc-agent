//! `relay mcp <context|office|cu>`：把 stdio 直接交给对应 MCP 服务进程。

use anyhow::{anyhow, bail, Result};
use relay_agent::{server_exe, DEFAULT_SERVERS};

pub fn run(args: &[String]) -> Result<i32> {
    let Some(target) = args.first() else {
        bail!("用法: relay mcp <context|office|cu> [透传参数...]");
    };
    if target == "--help" || target == "-h" {
        println!("用法: relay mcp <context|office|cu> [透传参数...]");
        return Ok(0);
    }
    let Some((_, bin_name)) = DEFAULT_SERVERS
        .iter()
        .find(|(name, _)| *name == target.as_str())
    else {
        bail!("未知 MCP 服务：{target}（可选 context / office / cu）");
    };
    let crate_name = target;
    let path = server_exe(target).ok_or_else(|| {
        anyhow!(
            "未找到 {bin_name}。设置 {} 指向可执行文件，或先运行 cargo build -p relay-{crate_name} --bin {bin_name}",
            relay_agent::mcp_client::server_env_key(target)
        )
    })?;
    eprintln!("[relay mcp] {target} → {}", path.display());
    let status = std::process::Command::new(&path)
        .args(&args[1..])
        .status()
        .map_err(|err| anyhow!("启动 {} 失败：{err}", path.display()))?;
    Ok(status.code().unwrap_or(1))
}
