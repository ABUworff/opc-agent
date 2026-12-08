# Relay 2.0 整合施工 · 子代理总简报（Lead 下发）

生成：2026-11-28 11:2x +08:00 ｜ 工作区：D:\desktop\Relay-2.0.0-integrated

## 0. 总目标（用户原话）

> 查 rust 版 bug 并修补，并采用新版，同时把 computer-use 和 office 工具和上下文并进去。
> 两份是：relay-deliverables_1795835084286515694.zip 和 Relay-2.0.0-source-ubuntu.zip

交付判据：底座 = relay-v2（Rust workspace，13 个 crate）；把 context 引擎、office/WOPI 网关、cu 三条链路真正接进 workspace 并接线到 agent/工具面；修掉已知 bug；cargo check/test 真实跑过；给出可交付源码 + INTEGRATION-REPORT.md。

**状态口径只有四词**：通过 / 部分通过 / 未通过 / 环境阻塞。且必须区分：代码实现 / 真实调用 / 视觉通过 / 安装版通过 / 环境阻塞。没跑过的绝不许写「通过」。

## 1. 环境事实（Lead 已核实）

- 工作区**不是 Git 仓库**。禁止 git init / add / commit / reset / status 之外的任何 git 操作。GitHub 上传由 Lead 最后统一做，你不要碰。
- 原始 zip 与 D:\desktop\_relay2-inspect 是**只读参考**，禁止覆盖/修改。所有改动只写 D:\desktop\Relay-2.0.0-integrated。
- 不读取、不复制、不外传任何密钥/模型配置/.env。
- 禁止连续拖拽类桌面自动化（历史事故：全局鼠标锁死）。cu 相关一律用 MemoryBackend 测试，不要启动真实桌面操作。
- VS BuildTools 完整：E:\toolchains\VSBuildTools\VC\Auxiliary\Build\vcvars64.bat（cl.exe 14.44）。Rust 只缺工具链本体。
- Lead 正在后台用 rustup 重装 stable-x86_64-pc-windows-msvc（镜像/代理已开）。你开工时若 `rustc --version` 还报 `missing manifest`，先读代码、写方案，隔 60–90 秒重试；不要自己去装 rustup、不要 Stop-Process 别人的安装进程。
- Rust 1.100.1（stable 2026-11-27），workspace rust-version=1.91，edition 2021。cargo 1.100.1。
- crates.io / static.crates.io 直连可用（已测 200）。首次编译要下全量依赖，会有几分钟。
- Node v24.16.0；npm/pnpm 的 .ps1 被 ExecutionPolicy 拦，**必须用 npm.cmd / pnpm.cmd**。
- 桌面真实路径是 D:\desktop（不是 C:\Users\USER\Desktop）。

### 编译命令（统一包装器：已设 cargo PATH + vcvars64 + cd 工作区）

```powershell
& "D:\desktop\Relay-2.0.0-integrated\tools\cargo-env.cmd" check -p relay-context --all-targets
& "D:\desktop\Relay-2.0.0-integrated\tools\cargo-env.cmd" test -p relay-context
& "D:\desktop\Relay-2.0.0-integrated\tools\cargo-env.cmd" run -p relay-context --bin context-server
```

不要再用 `cmd /c "vcvars64.bat && cargo ..."` 嵌套引号写法（实测报 `'\' is not recognized`）。
硬性要求：`cargo-env.cmd` 的退出码就是 cargo 退出码，回报里贴真实输出尾部。

- 统一用**默认 target 目录**（共享，不要设 CARGO_TARGET_DIR）。看到 `Blocking waiting for file lock on build directory` 是正常的——别的人正在编，等它，**绝不要 cargo clean、不要杀 cargo 进程**。
- 只看自己 crate 的错误：`cargo check -p <crate> --all-targets` / `cargo test -p <crate>`。全 workspace 由 Lead/QA 跑。

## 2. 文件所有权（硬边界，违者会互相覆盖）

只允许改「你的列」里的路径 + 你自己 crate 的 Cargo.toml（仅限 crates/<你的crate>/Cargo.toml）。
**禁止**改：根 Cargo.toml、Cargo.lock（让 cargo 自己写）、其他 crate、web、HANDOFF.md、INTEGRATION-REPORT.md（QA 专属）。
需要加 workspace 级依赖 → 直接在自己 crate 的 Cargo.toml 里写 `dep = { workspace = true }`（根里已有 relay-* 全部成员、serde/serde_json/tokio/thiserror/anyhow/tracing/tracing-subscriber/ts-rs/schemars/rusqlite/sha2/hex/regex/base64/hmac/zip/chrono/tiny_http/getrandom）。若确实需要根里没有的第三方 crate：在自己 crate Cargo.toml 写普通版本依赖（如 `tempfile = "3"`），**不要**动根。

| 角色 | 名字 | 允许路径 |
|---|---|---|
| Context 引擎 | ctx | crates/context/** |
| Office | office | crates/office/** |
| Core | core | crates/core/** |
| Workspace 安全 | ws | crates/workspace/** |
| CU | cu | crates/cu/** |
| Agent/API/Bin | agent | crates/agent/**、crates/api/**、crates/bin/** |
| Web | web | web/** |
| QA/报告 | qa | INTEGRATION-REPORT.md、scripts/**（新建） |

## 3. 通用工程约束

- 先编译、再测试、再优化。**不要为消 warning 改业务逻辑**（unused/dead_code 留着）。
- 每修一个 bug：补一个能复现旧行为的回归测试；测试名写成 `regression_<主题>`。
- 不要重写已完成的三块（mcp / context engine / office gateway），在现有代码上修。
- Windows 平台不成立的测试：用 `#[cfg(unix)]` 标注并写明原因，或改成跨平台实现（首选）；不许删除测试、不许假装修好。任何 skip 都要在最终回报里列出「测试名 + 原因」。
- 只写真实代码，禁止 stub 假装成功；未实现的函数返回明确的 `Err/Unimplemented` 并在报告里标注「未通过」。
- 提交给 Lead 的回报必须包含：改动文件:行、cargo 命令与真实输出摘要（passed/failed 数字）、未修项与风险、状态四词判定。

## 4. 各角色任务卡

### ctx（crates/context）
1. `cargo check -p relay-context --all-targets` 清零（新代码 1998 行，首次编译风险最高）。
2. 15 个 MCP 工具逐个验证：context.observe / record / compile / read / read_seq / status / notes.patch / add_open / add_done / resolve_open / add_decision / set_goal / set_status / archive / ledger。写 crates/context/tests/mcp_tools.rs，用 McpServer::handle_line 驱动，每个工具至少 1 条断言（共 ≥15 个测试）。`context-server` 二进制要能真正启动、initialize/tools/list 正确、notifications 不回包。
3. 修 bug #10（crates/context/src/engine.rs observe）：每轮把 base64 screenshot 全量塞进 messages，无上限会爆上下文。加 `screenshot_max_bytes`（默认 200_000）配置：超限则丢弃并写 LedgerAction 说明（或截断+标注），并补测试。规则要可解释、不能静默丢。
4. 修 bug #7（crates/context/src/layer.rs read）：只做字符串 `..` 检查，软链可逃逸。改用 canonicalize 后校验前缀（根不存在时按失败处理），补 `#[cfg(unix)]` 或 Windows junction 测试（能跨平台就跨平台）。
5. 报告 context 引擎 4 个已修 bug（rev 漏更新 / full_text 丢失 / patch_notes 半截 / token 重复计数）是否在真实 MCP 调用路径上生效——各给一条证据（测试名）。

### office（crates/office）
1. `cargo check -p relay-office --all-targets` 清零；`cargo test -p relay-office` 全绿。
2. 修 bug #9（crates/office/tests/e2e.rs）：/tmp、curl、`?access_token=tok` 是 Linux 假设。改成 tempfile + 自写最小 HTTP 客户端（std::net::TcpStream，自己拼请求/解析响应），让 e2e 在 Windows 真跑（启动 gateway 用 127.0.0.1:0 或随机高位端口）。禁止 `#[ignore]` 了事。
3. 修 bug #8（crates/office/src/bin/gateway.rs）：require_proof 默认必须 true；false 时必须显式环境变量（如 WOPI_ALLOW_INSECURE=1）并打 warn；access_token 至少要绑定到 file id（例如 token = file_id 的签名/映射校验），补测试：错 file、无 token、过期 timestamp、坏 proof 全部 401。
4. 为 11 个 MCP 工具写测试（office.list/info/read/create_docx/create_xlsx/put/fill_template/formula/lock/unlock/kind），含 create→read→put→lock→unlock 的链路，落盘用 tempfile。
5. 验证已修的 10 条 office bug 确实生效（getrandom CSPRNG、validate_id 目录穿越、CheckFileInfo 时间、ignore_lock 回调、SaveError 前置、旧版本回调、缺头 401、percent_decode、URL 注入、list_files）。每条给测试或代码行证据。

### core（crates/core）
1. `cargo test -p relay-core` 全绿（含现有 core_selftest / legacy_db）。
2. 修高危 #1（crates/core/src/lease.rs epoch_of）：祖先 epoch 求和会碰撞（block=2,subtree=1,doc=1→4；doc 被 fold 后 1+1+2=4 同值），STALE_LEASE_EPOCH 失效。改成对有序 (key, epoch) 做稳定哈希（如 FNV-1a/xxhash 手写，非零兜底），或全局单调计数；先读代码选能保持现有语义的最小改法。补回归测试：精确复现「旧 agent op 用旧 epoch 在新 fold 后仍被接受」的场景，断言现在被拒。
3. 修高危 #2（crates/core/src/ledger.rs events）：`ORDER BY seq ASC LIMIT ?1` 返回最旧 N 条。改成取最新 N 条再按时间正序返回（SQL 用 DESC LIMIT 再 reverse）。补测试：写 30 条查 10 条，断言拿到 seq 21..30。
4. 顺手核对 promote.rs / docstore.rs 是否受 epoch 改动影响（只读检查，别扩大改动面）。

### ws（crates/workspace）
1. `cargo test -p relay-workspace` 真实结果为准（Windows 上 bash 测试会失败，属已知）。
2. 中危 #3 grants：Windows 盘符根（C:\）未拦 → 判 RootDir；verify_root_still_valid 用字符串 same_path，Windows 大小写差异误判 → 规范化（canonicalize 或 lowercase + 分隔符统一）后比较。补测试。
3. 中危 #4 bash：只拒 `/` 开头绝对路径，`cat C:\secret` 可过；`git branch -D`/`git remote add` 被 GIT_READ_ONLY 放行；npm/npx 任意脚本。补：绝对路径检测同时覆盖 Windows 盘符/UNC；git 破坏性子命令（branch -D、push、reset --hard、remote add、clean -fdx、checkout 覆盖等）一律拒；npm/npx 限制为只读脚本（test/lint/build? 按现有语义定，写明理由）。补测试。
4. 中危 #5 coding：which 不处理 PATHEXT，找不到 npm.cmd/npx.cmd → 加 PATHEXT 解析；lint/typecheck/test 在 Windows 能真跑（至少 which 能找到 npm.cmd）。
5. 中危 #6 store：session_dir 直接拼 id，`../x` 逃逸 → 校验 id 只允许 [A-Za-z0-9_-]，否则 Err。补测试。
6. bash 类测试：能跨平台就跨平台（cmd/pwsh 分支），否则 `#[cfg(unix)]` 并列出。

### cu（crates/cu）
1. 新增 crates/cu/src/mcp.rs：工具 cu.observe / screenshot / click / type / key / scroll / drag / move / wait，统一走 `Session::step(&mut self, Action)`；工具描述里必须写清快照 id 规则 `s{n}` 与元素 ref `@s{n}:{index}`、旧 ref 返回 StaleRef。screenshot 返回 base64 + 尺寸，注意别无限大。
2. 新增 crates/cu/src/bin/cu-server.rs（stdio，复用 relay-mcp::McpServer），crate Cargo.toml 加 `relay-mcp = { workspace = true }` 与 `[[bin]] name = "cu-server"`。
3. `native` feature 不要启用、不要尝试下载 computer-use-rs（0.3 可能不存在/需真桌面）；保持 optional，默认 MemoryBackend。若 0.3 解析失败，允许把 optional 依赖版本改成可解析的（或注释掉 feature 本体并在报告说明环境阻塞）。
4. 测试：9 个工具在 MemoryBackend 下的完整链路（observe→click→snapshot 变化→旧 ref 报 StaleRef；screenshot 返回 png/base64；wait 超时行为），`cargo test -p relay-cu` 全绿。
5. 报告里明确写「cu 是代码实现 + MemoryBackend 真实调用；真实桌面（native）未启用 = 环境阻塞/未通过」，不许写成视觉通过。

### agent（crates/agent + crates/api + crates/bin）
1. relay-agent 最小但真实的循环：`tool registry`（合并 doc/browser/export 既有 primitive + cu.* + office.* + context.* 的 MCP 工具描述）+ `ModelClient` trait + `ScriptedModel`（测试用）+ 一轮 agent loop（context.compile 出 system/messages → 模型返回 tool_call → 执行 → 结果回灌 → 结束条件）。真实 HTTP 模型客户端放到 `http` feature（用 ureq/reqwest 均可，自己 crate 加依赖），默认关闭；没网没 key 时不得 panic，返回明确错误。
2. relay-api：axum 0.8 WebSocket `/ws` 实现 crates/shared 的 ClientMsg/ServerMsg 协议（hello/welcome、action→observation、ping/pong、error+ReasonCode），以及 `GET /health`、`GET /api/context/status`、`GET /api/office/files` 三个只读 HTTP 端点（数据源用 relay-context::Engine / relay-office::Gateway，可用环境变量配置根目录；不存在时返回 503 + 明确 body）。`cargo test -p relay-api` 至少覆盖：消息往返、reason code 拒绝、health。
3. relay-bin：`relay` 子命令：`serve`（起 api）、`mcp <context|office|cu>`（exec 对应 server 二进制或内嵌 serve_stdio）、`doctor`（打印探活结果）。`cargo run -p relay-bin -- --help` 可用。
4. 三条链路要能在「无桌面、无 Office 服务器、无模型 key」的本机跑通到 MemoryBackend/本地文件层，这是本轮的验收线。

### web（web/**）
1. `cd web && npm.cmd install`（有 pnpm-lock.yaml，pnpm.cmd 也行；不要用 .ps1）。`npm.cmd run build` 必须通过（tsc --noEmit + vite build）。
2. 接三条新链路（对 api 的契约以 agent 角色实现为准，缺端点时优雅降级显示「后端未连接」，不许崩）：
   - Office 面板：移植 crates/office/deploy/OfficeEditor.tsx 的思路，做文件列表 + 只读预览/iframe 占位（WOPI 需要真 ONLYOFFICE 时显示「需部署 ONLYOFFICE」）。
   - Context 面板：/api/context/status 的 goal/status/open/decisions/ledger 摘要。
   - CU 面板：截图（base64 img）+ 元素列表 + 点击/输入按钮（走 ws action）。
3. 保持现有 store/transport 结构，不要推翻；新增文件放 web/src/panels/。
4. 产出：web/dist 构建成功 + 一条 `npm.cmd run build` 的真实输出摘要（含 bundle 体积）。

### qa（报告与验收）
1. 写 scripts/verify.ps1：一条命令跑完（vcvars → cargo check --workspace --all-targets → cargo test --workspace → 3 个 MCP 冒烟 → web build），输出机器可读的 PASS/FAIL 汇总与日志到 D:\desktop\Relay-2.0.0-integrated\artifacts\。
2. 等各角色完工后跑全量，采集每个 crate 的 passed/total、每个 skip 的测试名+原因、每个 bug 的 文件:行 + 是否已修 + 证据（测试名或手工命令输出）。
3. 写 INTEGRATION-REPORT.md：按 HANDOFF 第 8.5 节要求；状态四词；cu/office/context 三链路标注「代码实现 / 真实调用(MemoryBackend) / 真实调用(本机进程) / 环境阻塞」；附 MCP 冒烟真实 JSON 片段；附未修项清单与风险。
4. 严禁把「没跑」写成「通过」；cargo 失败要附原始错误首行。

## 5. 回报格式（发给 Lead 的消息，≤40 行）

```
[角色] 状态：通过/部分通过/未通过/环境阻塞
cargo check -p X --all-targets: PASS/FAIL（错误数）
cargo test -p X: 12 passed / 0 failed（含 skip 列表）
改动：path:line 一句话 × N
修复 bug：#编号 → 证据（测试名/命令）
未修/风险：…
需要 Lead 协调：…
```
