//! CU MCP stdio 服务端：复用 relay-mcp::McpServer，暴露 9 个 cu.* 工具。
//!
//! 默认（也是本轮唯一可用）后端是 MemoryBackend——一个可断言动作效果的假桌面。
//! 真桌面需要 `--features native` 与可用的 computer-use-rs/桌面会话，本轮未启用：
//! 这里是「代码实现 + MemoryBackend 真实调用」，不是视觉通过。

use relay_cu::{mcp, MemoryBackend, Session};

fn main() {
    // with_screenshot：让 cu.screenshot 在无头环境也能返回真实的 base64 PNG（1×1 占位）。
    let backend = MemoryBackend::new().with_screenshot();
    let session = Session::new(Box::new(backend));
    eprintln!("[cu] 后端 = MemoryBackend（无头假桌面）；native 真实桌面未启用，共注册 9 个 cu.* 工具。");
    let server = mcp::build_server(session);
    if let Err(err) = server.serve_stdio() {
        eprintln!("[cu] stdio 错误：{err}");
    }
}
