//! Office MCP stdio 服务端：让 Agent 直接创建/读取/改写 Office 文件。
//!
//! 环境变量：WOPI_ROOT（存储目录，默认 ./office-docs）、WOPI_PROOF_KEY（base64，可选）。

use relay_mcp::McpServer;
use relay_office::{Gateway, GatewayConfig, ProofKey};
use std::sync::Arc;

fn main() {
    let root = std::env::var("WOPI_ROOT").unwrap_or_else(|_| "./office-docs".into());
    let proof_b64 = std::env::var("WOPI_PROOF_KEY").unwrap_or_else(|_| ProofKey::generate().to_base64());
    let config = GatewayConfig {
        root: root.into(),
        proof_key_base64: proof_b64,
        public_base_url: std::env::var("WOPI_PUBLIC_URL")
            .unwrap_or_else(|_| "http://localhost:8080".into()),
        // 与 HTTP 网关保持一致：默认要求 proof，关闭必须显式声明。
        require_proof: true,
    };
    let gateway = Arc::new(Gateway::new(config).expect("初始化 Office 网关失败"));
    let mut server = McpServer::new("relay-office", env!("CARGO_PKG_VERSION"));
    relay_office::mcp::register_tools(&mut server, gateway);
    if let Err(err) = server.serve_stdio() {
        eprintln!("[office] stdio 错误：{err}");
    }
}
