# Relay 2.0 整合验收报告（qa 席位）

- 生成时间：2026-11-28 11:43（最后一次全量运行 11:41，95s）（Asia/Shanghai）
- 工作目录：`D:\desktop\Relay-2.0.0-integrated`（非 Git 仓库，本轮无 commit 级溯源）
- 终版全量运行：`artifacts/verify-20261128-114141-final2`（overall=PASS，12 PASS / 0 FAIL / 1 INFO，95s）
- 机器可读汇总：`artifacts/verify-summary.json`；人读：`artifacts/verify-latest.txt`
- 本报告与 `scripts/**`、`artifacts/**` 由 qa 独写；qa 未修改任何 crate 代码、根 `Cargo.toml`、`Cargo.lock`、`web/`、`HANDOFF.md`。

## 0. 口径与证据分级

状态只用四词：**通过 / 部分通过 / 未通过 / 环境阻塞**。

证据分级（不得混用）：

| 级别 | 含义 |
|---|---|
| 代码实现 | 代码存在且编译通过，未在真实进程/真实请求中跑过 |
| 真实调用（MemoryBackend） | MCP 进程真实启动、stdio 真实握手，但后端是无头假桌面 |
| 真实调用（本机进程） | 真实二进制进程 + 真实 stdio/HTTP 调用（本轮 context/office 达到） |
| 视觉通过 | 人眼确认 UI；本轮无人眼确认，故不声称 |
| 安装版通过 | 打包安装后运行；本轮未打包，不声称 |
| 环境阻塞 | 缺外部条件（桌面会话、ONLYOFFICE、模型 key），不是代码失败 |

规则：`没跑 ≠ 通过`；SKIP 不计通过；cargo 失败必须附原始错误首行。

## 1. 结论摘要

| 验收项 | 状态 | 证据 |
|---|---|---|
| workspace 编译（`cargo check --workspace --all-targets`） | **通过** | exit 0，errors=0（§3） |
| workspace 测试（`cargo test --workspace`） | **通过** | 234 passed / 0 failed / 0 ignored / 48 targets（§4） |
| MCP 冒烟 context | **通过** | 真实进程，tools=15，responses=2，noise=0，exit=0（§6/§7） |
| MCP 冒烟 office | **通过** | 真实进程，tools=11，responses=2，noise=0，exit=0（§6/§7） |
| MCP 冒烟 cu | **通过** | 真实进程，tools=9，responses=2，noise=0，exit=0（MemoryBackend）（§6/§7） |
| `relay.exe doctor` 三链路 | **通过** | exit=0，ok=3 fail=0（§6.2） |
| HTTP 网关真实请求 | **通过** | /health、/api/context/status、/api/office/files 均 200（§6.3） |
| web 构建 | **通过** | pnpm run build exit 0，dist 生成（§8） |
| web 测试 | **通过** | vitest 1 file / 10 tests passed（§8） |
| cu native 真桌面 | **环境阻塞** | 本机无桌面会话，native 未启用（§9） |
| office 真实编辑器（WOPI） | **环境阻塞** | 未部署 ONLYOFFICE，只验证到网关协议层与 MCP 工具层（§9） |
| **总体** | **通过** | 上述通过项均为真实执行结果；环境阻塞项未计入通过 |

## 2. 验收环境

| 项 | 值 |
|---|---|
| rustc | 1.100.1 (20ddd0171 2026-11-25)，msvc |
| cargo | 1.100.1 (3acc79c0c 2026-11-05) |
| 编译入口 | `tools\cargo-env.cmd`（cargo PATH → `E:\toolchains\VSBuildTools\VC\Auxiliary\Build\vcvars64.bat` → cd 工作区 → `cargo %*`）；退出码即 cargo 退出码 |
| target | 默认 `target/`，未设 `CARGO_TARGET_DIR` |
| 并发 | 见到 `Blocking waiting for file lock on build directory` 等待，不 cargo clean、不杀 cargo |
| Node / 包管理器 | Node v24.16.0；pnpm 11.7.0（本机 npm.cmd 是 DSH shim，报 “npm cli not found”，不可用） |
| 脚本运行方式 | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify.ps1`（本机 ExecutionPolicy 禁止直接跑 .ps1） |

## 3. 编译：`cargo check --workspace --all-targets`

| 项 | 结果 |
|---|---|
| 退出码 | **0（PASS）**，2026-11-28 11:41，run=`verify-20261128-114141-final2` |
| 错误数 | 0（仅 warning：unused dependency） |
| 原始日志 | `artifacts/verify-20261128-114141-final2/cargo-check.log` |

施工期历史红点（均已消失，留证，qa 未改这些文件）：

```text
error[E0308]: mismatched types --> crates\office\src\bin\gateway.rs:240:57        （11:29 r1）
error[E0432]: unresolved import `relay_api::BackendFuture` --> crates\api\tests\common\mod.rs:3:43   （11:32 r2）
error: could not compile `relay-api` (test "ws") due to 1 previous error
```

## 4. 测试：`cargo test --workspace`

### 4.1 每 crate passed / total

命令：`tools\cargo-env.cmd test --workspace`；每 crate 计数由 `cargo test -p <pkg>` 单独复核（步骤 `test-by-crate`）。

| crate | passed / total | failed | ignored | 组成（来自 cargo test -p 日志） |
|---|---:|---:|---:|---|
| relay-shared | 27/27 | 0 | 0 | lib 27 |
| relay-core | 19/19 | 0 | 0 | core_selftest 12 + core_regressions 4 + lib 2 + legacy_db 1 |
| relay-workspace | 36/36 | 0 | 0 | lib 21 + security 15 |
| relay-design | 6/6 | 0 | 0 | tests/design.rs 6 |
| relay-context | 33/33 | 0 | 0 | mcp_tools 20 + lib 8 + layer 5 |
| relay-mcp | 4/4 | 0 | 0 | lib 4 |
| relay-office | 38/38 | 0 | 0 | lib 21 + regressions 8 + gateway 3 + e2e 3 + mcp_tools 3 |
| relay-media | 10/10 | 0 | 0 | tests/media.rs 10 |
| relay-skills | 5/5 | 0 | 0 | tests/skills.rs 5 |
| relay-cu | 19/19 | 0 | 0 | cu_mcp 12 + cu_session 7 |
| relay-api | 9/9 | 0 | 0 | http 5 + lib 3 + ws 1 |
| relay-agent | 28/28 | 0 | 0 | lib 18 + agent_loop 6 + mcp_client 4 |
| relay-bin | 0/0 | 0 | 0 | main 无测试 |
| **合计** | **234/234** | **0** | **0** | 48 个测试目标（含 12 个 doctest 目标，均 0 用例） |

合计 234 = 13 个 crate 的 passed 之和，与 `cargo test --workspace` 的 `passed=234` 完全一致；total 与 passed 相同，因为 failed=0、ignored=0。

### 4.2 被跳过的测试

**无**：`ignored-tests=0`。没有 `#[ignore]`，也没有运行时 SKIP 计数。

平台门控（编译期排除，因此不出现在 234 内，也不计 passed）：

- `crates/context/tests/layer.rs:125,135` 的 `#[cfg(unix)]` 分支：unix 用 symlink，Windows 走 `mklink /J`（`layer.rs:114-123,130-133`），Windows 上实际执行的是 junction 版本，两个软链逃逸用例（`layer_read_rejects_directory_link_escape`、`layer_read_rejects_file_symlink_escape`）均真实运行并通过。
- `crates/workspace/tests/security.rs:35-48` 的 `link_dir` 同样按平台切换（unix symlink / Windows `mklink /J`）。
- 少数用例在环境不满足时运行时自跳过并打印原因（如 `crates/workspace/tests/security.rs:286-297` 的 `regression_verify_root_is_case_insensitive`，遇到大小写敏感文件系统会 eprintln 后 return）；本轮未观察到触发。

## 5. 已修 bug 的证据（文件:行）

HANDOFF §6 列出的 10 个高危/中危 bug，本轮全部可在代码与测试中找到修复证据（qa 只读核验，未改代码）。回归测试均计入 §4 的 234。

### 高危

| # | bug | 修复位置 | 回归测试 |
|---|---|---|---|
| 1 | lease epoch 求和碰撞 | `crates/core/src/lease.rs:57-93`：注释明写“对有序 (key, epoch) 做稳定哈希，而不是把祖先计数相加”；`epoch_of` 在 `lease.rs:64-72` 用 hasher `write_u64(epoch)` 后 `finish() | 1`（保留非零），`bump_epoch` 于 `lease.rs:84-86` 逐 key 递增 | `crates/core/tests/core_regressions.rs:70` `regression_epoch_fold_collision_rejects_stale_op`；`:120` `regression_epoch_sum_collision_distributions_stay_distinct`；`:140` `epoch_of_reacts_to_every_ancestor_bump` |
| 2 | ledger.events 返回最旧而非最新 | `crates/core/src/ledger.rs:200-210`：注释指出旧实现 `ORDER BY seq ASC LIMIT ?1`，现为 `FROM events ORDER BY seq DESC LIMIT ?1` 再反转 | `crates/core/tests/core_regressions.rs:156` `regression_events_returns_newest_n_in_ascending_order` |

### 中危

| # | bug | 修复位置 | 回归测试 |
|---|---|---|---|
| 3 | workspace 盘符根未拦 / 大小写误判 | `crates/workspace/src/grants.rs:170-188` `same_path`（Windows 小写化 + 分隔符归一）与 `is_filesystem_root`（`Prefix` + `RootDir` 无后续组件）；`grants.rs:282` `verify_root_still_valid` 改用 `same_path` | `crates/workspace/src/grants.rs:795` `same_path_is_case_and_separator_insensitive_on_windows`、`:813` `is_filesystem_root_detects_windows_drive_roots`、`:820` unix root；`crates/workspace/tests/security.rs:286` `regression_verify_root_is_case_insensitive` |
| 4 | bash 白名单可绕过（C:\、git 破坏性、npm 任意脚本） | `crates/workspace/src/bash.rs:136-164` `is_absolute_path_like`/`token_has_absolute_path` 拦截盘符、UNC、`--opt=C:\x`；`bash.rs:177-202` `git_deny_reason` 限制 `git branch` 危险 flag 与 `git remote` 写操作；`bash.rs:204-215` npx 强制 `--no-install` | `crates/workspace/src/bash.rs:579` `regression_denies_windows_absolute_paths`（另 `bash.rs:678` 覆盖 `npm --prefix=D:\x`） |
| 5 | coding 工具 Windows 找不到 npm/npx | `crates/workspace/src/coding.rs:294-355`：按 `PATHEXT`（默认 `.COM;.EXE;.BAT;.CMD`）扩展名解析，`which` 支持 `.cmd`，并跳过 git usr/bin 无扩展名脚本 | `crates/workspace/src/coding.rs:407` `regression_finds_program_by_pathext`（断言解析到 `npm.cmd`；`:424-431` 覆盖同目录 `npm.exe` 优先，且不把 git usr/bin 的无扩展名 `npm` 当可执行） |
| 6 | store session id 目录穿越 | `crates/workspace/src/store.rs:58-66` `session_dir` 先做字符集/.. 校验再拼路径 | `crates/workspace/src/store.rs:403` `regression_store_rejects_traversal`（`../outside`、`..` 均被拒） |
| 7 | context layer 软链/目录联接逃逸 | `crates/context/src/layer.rs:255-275`：注释写明只做字符串 `..` 检查挡不住软链，现对 base 与目标文件均 `fs::canonicalize` 后校验前缀 | `crates/context/tests/layer.rs:141` `layer_read_rejects_directory_link_escape`、`:202` `layer_read_rejects_file_symlink_escape`、`:179` 正常文件不误伤 |
| 8 | office 网关无人认证（require_proof） | `crates/office/src/engine.rs:40` `require_proof: true` 作默认；`crates/office/src/bin/gateway.rs:56` 仅 `--allow-insecure` 才关闭，`:117` 请求处校验；`crates/office/src/bin/office-server.rs:18` 同样 true | `crates/office/tests/e2e.rs:580` `e2e_insecure_mode_keeps_token_requirement`（insecure 模式仍要 token） |
| 9 | office e2e 是 Linux 假设 | `crates/office/tests/e2e.rs:15` 改用 `tempfile::TempDir`；dev-dependency 见 `crates/office/Cargo.toml:20-21` | e2e 3 个用例在 Windows 真实通过（`e2e.rs` 计入 38） |
| 10 | context observe 截图无上限 | `crates/context/src/engine.rs:44-48` `screenshot_max_bytes`（默认 `200_000`，`engine.rs:63`）；`engine.rs:178-185` 超限截断/丢弃并计数；`crates/context/src/ledger.rs:100-110` 在 ledger 行显示“截图丢弃 N” | 由 `crates/context/tests/mcp_tools.rs`（20 用例）与 lib 测试覆盖；无单独命名回归 |

构建期另修：`crates/office/Cargo.toml:20-21` 增加 `tempfile` dev-dependency，解决 `crates/office/tests/e2e.rs:15:5 use tempfile::TempDir` 的 `error[E0432]: unresolved import tempfile`。

## 6. 三条链路：真实调用分级

### 6.1 分级表

| 链路 | 二进制 | 证据级别 | 实测 | 状态 |
|---|---|---|---|---|
| context | `target\debug\context-server.exe` | 真实调用（本机进程，stdio MCP） | initialize + tools/list 成功，15 工具，responses=2，noise=0，exit=0；doctor `[ok]` + `[context.status]` | 通过 |
| office | `target\debug\office-server.exe` | 真实调用（本机进程，stdio MCP + HTTP 网关） | 11 工具，responses=2，noise=0，exit=0；doctor `[ok]` + `[office.list]`；`GET /api/office/files` 200 | 通过 |
| cu | `target\debug\cu-server.exe` | 真实调用（MemoryBackend 无头假桌面） | 9 工具，responses=2，noise=0，exit=0；doctor `[ok]` + `[cu.observe]` 返回 1×1 PNG 与演示窗口元素树 | 通过（native 真桌面=环境阻塞） |

未声称：office 真实编辑器（WOPI/ONLYOFFICE）视觉通过、cu native 真桌面视觉通过、安装版通过——本轮均未做，归入 §9 环境阻塞。

### 6.2 `relay.exe doctor`（真实进程，exit=0）

```text
relay doctor · relay 2.0.0 · protocol 2
[ok      ] context  tools=15  server=D:\...\target\debug\context-server.exe
           [context.status] {"archive_count":0,"decision_count":0,"done_count":0,"event_count":0,"goal":"","open_count":0,"read_ids":[],"rev":0,"round":0,"status":"running"}
[ok      ] office   tools=11  server=D:\...\target\debug\office-server.exe
           [office.list] {"files":[]}
[ok      ] cu       tools=9   server=D:\...\target\debug\cu-server.exe
           [cu.observe] {"at":1795837207620,"cursor":{"x":0,"y":0},"elapsedMs":32,"elements":[{"depth":1,"enabled":true,...,"name":"Relay 演示","role":"window","w":1280,"x":0,"y":0}...]}
```

### 6.3 真实 HTTP（`relay.exe serve --addr 127.0.0.1:18081`，进程已 Kill）

```text
GET /health -> 200 {"components":[{"available":true,"name":"context",...},{"available":true,"name":"office",...},{"available":true,"name":"cu",...}],"protocol":2,"service":"relay-api","status":"ok","version":"2.0.0"}
GET /api/context/status -> 200 {"chain":"context","ok":true,"status":{"rev":0,"status":"running",...}}
GET /api/office/files -> 200 {"chain":"office","files":{"files":[]},"ok":true,...}
```

原始：`artifacts/verify-20261128-114141-final2/http-smoke.log`；端口占用时脚本自动换 18082/18083。

## 7. MCP 冒烟（`scripts/smoke-mcp.ps1` 与 verify 内建步骤）

协议路径：stdin 写入 initialize(id=1) → notifications/initialized（无 id）→ tools/list(id=2)，关闭 stdin 等退出；断言 exit=0、serverInfo.name、tools>0、响应恰 2 条、无 JSON 噪声。

独立脚本复核（2026-11-28 11:43，logdir=\`artifacts/smoke-mcp-20261128-114330\`）：`SMOKE-SUMMARY total=3 pass=3 fail=0 skip=0`，与 verify 内建步骤结果一致。

| server | 状态 | serverInfo | tools | responses | noise | exit |
|---|---|---|---|---:|---:|---:|
| relay-context | PASS | relay-context v2.0.0 | 15 | 2 | 0 | 0 |
| relay-office | PASS | relay-office v2.0.0 | 11 | 2 | 0 | 0 |
| relay-cu | PASS | relay-cu v2.0.0 | 9 | 2 | 0 | 0 |

真实 JSON 片段（完整见 `artifacts/mcp-smoke-latest.md`）：

```json
{"id":1,"jsonrpc":"2.0","result":{"capabilities":{"tools":{}},"protocolVersion":"2024-11-05","serverInfo":{"name":"relay-context","version":"2.0.0"}}}
{"id":1,"jsonrpc":"2.0","result":{"capabilities":{"tools":{}},"protocolVersion":"2024-11-05","serverInfo":{"name":"relay-office","version":"2.0.0"}}}
{"id":1,"jsonrpc":"2.0","result":{"capabilities":{"tools":{}},"protocolVersion":"2024-11-05","serverInfo":{"name":"relay-cu","version":"2.0.0"}}}
```

工具清单：

- context（15）：context.add_decision, context.add_done, context.add_open, context.archive, context.compile, context.ledger, context.notes.patch, context.observe, context.read, context.read_seq, context.record, context.resolve_open, context.set_goal, context.set_status, context.status
- office（11）：office.create_docx, office.create_xlsx, office.fill_template, office.formula, office.info, office.kind, office.list, office.lock, office.put, office.read, office.unlock
- cu（9）：cu.click, cu.drag, cu.key, cu.move, cu.observe, cu.screenshot, cu.scroll, cu.type, cu.wait

cu stderr 真实声明（如实记录）：`[cu] 后端 = MemoryBackend（无头假桌面）；native 真实桌面未启用，共注册 9 个 cu.* 工具。`

## 8. web 构建与测试

| 项 | 结果 |
|---|---|
| 命令 | `cd web; pnpm.cmd run build`（`tsc --noEmit && vite build`）、`pnpm.cmd run test`（`vitest run`） |
| 包管理器 | pnpm 11.7.0；pnpm 警告 `package.json` 的 `pnpm.onlyBuiltDependencies` 字段已被忽略（非阻断） |
| build 退出码 | 0，`✓ built in 1.57s` |
| dist | `dist/index.html` 0.59 kB / `dist/assets/index-E5rqvMTY.css` 6.68 kB（gzip 1.75）/ `dist/assets/index-CN7CaDZ5.js` 164.18 kB（gzip 53.98）/ `dist/registerSW.js` / `dist/manifest.webmanifest` / `dist/sw.js` / `dist/workbox-9c191d2f.js` |
| PWA | v0.20.5 generateSW，precache 5 entries (169.00 KiB) |
| test 退出码 | 0，`src/panels/api.test.ts` 10 tests passed，1 file passed，1.74s |
| 原始日志 | `artifacts/verify-20261128-114141-final2/web-build.log`、`web-test.log` |

## 9. 未修项与风险

未修 bug：**0**（HANDOFF §6 的 10 项均已在代码中找到修复与回归证据，见 §5）。

非 bug 的已知风险 / 未覆盖项：

| 项 | 风险 | 归属 |
|---|---|---|
| cu native 真桌面 | 本机无桌面会话，native feature 未启用；`move_to` 是否真移动未验证；MemoryBackend 只证明协议与工具链 | 环境阻塞 |
| office 真实编辑器 | 未部署 ONLYOFFICE/WOPI 编辑器；`require_proof` 与 `put/read` 协议已验证，但没有真实编辑回写 | 环境阻塞 |
| agent 模型调用 | 无模型 key，真实 HTTP 模型对话未验证；只测了“明确报错不 panic”与 MCP 客户端 | 环境阻塞 |
| web 测试覆盖 | 仅 1 个测试文件 / 10 用例，主要覆盖 api 面板；无组件渲染/路由/E2E | 风险（非阻塞） |
| cargo warning | 多个 crate 有 unused dependency（如 `crates/workspace/Cargo.toml:9,15,19`、`crates/shared/Cargo.toml:12`），不影响构建 | 风险（非阻塞） |
| 无 git 仓库 | 无法给出 commit diff 级证据；证据以运行日志与文件:行为准 | 过程限制 |
| 安装版 | 本轮未打包安装，不声称“安装版通过” | 未覆盖 |

## 10. 怎么复现这次验收

```powershell
cd D:\desktop\Relay-2.0.0-integrated

# 一键全量（env → check --workspace --all-targets → test --workspace → 每 crate 计数
# → build-bins → 3 个 MCP 冒烟 → web build → web test → relay doctor → HTTP 三端点）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify.ps1 -Label final

# 也可单跑
tools\cargo-env.cmd check --workspace --all-targets
tools\cargo-env.cmd test --workspace
target\debug\relay.exe doctor
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\smoke-mcp.ps1 -Servers context,office,cu
cd web; pnpm.cmd run build; pnpm.cmd run test; cd ..

# HTTP 复核（verify.ps1 内已自动完成并 Kill）
target\debug\relay.exe serve --addr 127.0.0.1:18081
```

产物：`artifacts/verify-<时间戳>-<label>/\*.log`、`artifacts/verify-summary.json`、`artifacts/verify-latest.txt`、`artifacts/mcp-smoke-latest.md`。脚本自动只保留最近 3 次运行目录。

## 11. 终判（四词）

| 维度 | 状态 |
|---|---|
| 编译 | **通过** |
| 测试 | **通过**（234 cargo + 10 web，0 failed） |
| context 链路 | **通过**（真实进程 + 真实 stdio） |
| office 链路 | **通过**（真实进程 + 真实 stdio + 真实 HTTP） |
| cu 链路 | **通过**（真实进程，MemoryBackend）；native 真桌面 **环境阻塞** |
| web | **通过**（build + test） |
| **总体** | **通过** |
