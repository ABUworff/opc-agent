# relay-2.0 · CU 子系统（Computer Use）

本目录只公开 opc-agent 用到的 **CU（Computer Use）执行器**，即 `cu-server` 二进制与其依赖闭包。原 relay-2.0 上游工程（Electron 桌面壳、Web 前端、其它 crate）**不在本仓库公开范围**，也未被 opc-agent 使用。

## 内容

| 路径 | 说明 |
|---|---|
| `crates/cu` | `relay-cu`：CU 会话、后端抽象（`MemoryBackend` / `native`）、MCP 工具层、`cu-server` 可执行文件 |
| `crates/mcp` | `relay-mcp`：极简 MCP stdio 服务端（`McpServer`） |
| `crates/shared` | `relay-shared`：共用类型与 schema 生成 |
| `Cargo.toml` / `Cargo.lock` | workspace 清单，members 只有上面三个 crate |

## 构建

```bash
cd relay-2.0
cargo build -p relay-cu --bin cu-server
# 产物：relay-2.0/target/debug/cu-server(.exe)
```

需要 Rust 1.91+（见 `Cargo.toml` 的 `rust-version`）。

## 两种后端

- **默认（无 feature）**：`MemoryBackend`，一个可断言动作效果的假桌面。无头环境可用，`cu.screenshot` 返回占位 PNG；`cu-server` 启动时会打印「后端 = MemoryBackend」。
- **`native` feature**：接真桌面，依赖 crates.io 的 `computer-use-rs` 0.3：

  ```bash
  cargo build -p relay-cu --bin cu-server --features native
  ```

  需要可用的桌面会话；无头环境不要开。

`cu-server` 以 stdio 传输 MCP 协议，注册 9 个 `cu.*` 工具：`observe`、`screenshot`、`click`、`type`、`key`、`drag`、`move`、`scroll`、`wait`。

## 与 opc-agent 的衔接

opc-agent 后端通过 `app/packages/backend/src/tools/tools/cu-mcp-adapter.ts` 启动该二进制，查找顺序：

1. 环境变量 `OPC_CU_BINARY`
2. 后端可执行文件同级的 `bin/cu-server(.exe)`（发行布局）
3. `app/bin/cu-server(.exe)`
4. `<repo>/relay-2.0/target/debug/cu-server(.exe)`（开发布局）

找不到时安全降级为 mock，CU 相关 smoke 仍可全绿。

## 许可

`MIT`，见仓库根 `LICENSE` 与根 `THIRD-PARTY-NOTICES.md`。本目录代码源自第三方 relay-2.0 工程，公开前已确认依赖闭包只含上述三个 crate 与其 crates.io 依赖。
