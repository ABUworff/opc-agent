<p align="center">
  <img src="app/assets/brand/svg/opc-agent-logo.svg" width="260" alt="OWNER（opc-agent）">
</p>

<h1 align="center">OWNER（opc-agent）</h1>

<p align="center">一人公司员工工作台：AI 员工替你接活、派活、交付，你只在关键处复核。</p>

<p align="center">
  <img alt="license: MIT" src="https://img.shields.io/badge/license-MIT-15181E">
  <img alt="platform: Windows" src="https://img.shields.io/badge/platform-Windows%2010%2F11-C8402B">
  <img alt="node: >=22.19" src="https://img.shields.io/badge/node-%3E%3D22.19-43853d">
</p>

**一句话**：它把「一个人开公司」里真正占时间的部分——接来客、出营销方案、把活派下去、盯着交付、做关键复核——交给一组有组织的 AI 员工去做，你只保留批准权。

它解决的是一条完整的活：**来客消息 → 营销方案 → 秘书派活 → 产出候选 → 四层校验 → 人工复核 → 批准或打回**。其中「批准 ≠ 发布」是硬约束：批准只表示这次产出可以进下一步，发布动作仍是独立的一步，需要单独确认。

## 界面

下面四张是 v0.3.0 的真实截图，用的是演示租户（`npm run seed:demo` 灌出来的数据），不是设计稿。

| 公司群聊：老板提问，员工当场给结论 | 审批：关键动作进队列等你拍板 |
|---|---|
| ![公司运行台 · 沟通](docs/images/company-chat.png) | ![审批中心](docs/images/approvals.png) |

| 任务：待办 / 进行中 / 阻塞 / 完成 | 四层校验：降级了会写明原因 |
|---|---|
| ![任务看板](docs/images/tasks.png) | ![四层校验结论](docs/images/audit-panel.png) |

第四张是主窗右上「真实工作区」面板的裁切取景（不是整窗截图）：硬规则 pass、经验规则 degraded、历史样例 degraded、模型结论 pass——**降级原因逐条写得出**，产物卡片上的按钮写的是「批准（仅标记）」，这就是「批准 ≠ 发布」。

> 取景说明：运行台两张按 1440×900、设置窗按 1080×720 的视口渲染（CDP 视口模拟），主窗与群聊两张是 1280×820 真实窗口；窗口实际尺寸与渲染视口在 1440×900 那几张上不一致，属于截图方式，不是界面支持任意缩放。

> 数据说明：截图用的是 `npm run seed:demo` 灌出来的演示租户。演示数据没覆盖全部页面——Swarm、扩展、组织、工具等 tab 能看出功能已经接上后端，但数据不满（例如 Swarm 小队 0 条、技能 0 条）。**空的是业务数据，不是没接后端**。

> [!IMPORTANT]
> **现状：v0.3.0 预览版，还不是能直接装给非技术用户的产品。** 具体缺口见下面「它现在还不做什么」，请先读完再动手。

## 快速开始

要求：**Node.js ≥ 22.19**（`engines` 字段；仓库 `.nvmrc` 固定 **22.23.5**）、npm、Windows 10/11。以下命令在仓库根目录执行，`app/` 是工作区根（npm workspace）。

```bash
node -v                 # 需要 v22.19.0 及以上
cd app

# 1) 安装依赖（按 app/package-lock.json 固定版本，lockfileVersion 3）
#    首次安装需要联网：会下载 Electron 45.2.2 二进制（约 120MB），
#    走 app/.npmrc 里配的 npmmirror 镜像；离线环境装不全。
npm ci

# 2) 类型检查：shared / backend / frontend 三端 tsc --noEmit
npm run typecheck

# 3) 工具层验收：真实后端 smoke 串行执行，任一失败即非零退出
#    套件清单见 app/scripts/smoke-tool-layer-suites.mjs（不要在文档里写死套数）
npm run smoke:tool-layer

# 4) 启动：先起后端（默认 127.0.0.1:4317），健康检查通过后构建静态前端并打开 Electron 主窗
npm run dev
```

跑起来之后：

- 后端默认 `http://127.0.0.1:4317`，健康检查 `GET /api/health`；端口可用 `OPC_PORT` 改。
- 数据目录：源码模式默认 `app/data`（SQLite 库 `opc-agent.db`），可用 `OPC_DATA_DIR` 指向别处。
- 默认是 `fake-model`（不联网、不做语义判断）。要接真实模型，按 [`app/docs/model-integration.md`](app/docs/model-integration.md) 配 `OPC_MODEL_BASE_URL` / `OPC_MODEL_API_KEY` / `OPC_MODEL_NAME` 三个环境变量——**密钥只从环境变量读，不写盘、不进 trace**。
- CU（桌面操作）执行器是可选的：没有 `cu-server` 二进制时自动降级为 mock，构建方法见 [`relay-2.0/README.md`](relay-2.0/README.md)。

## 架构一图流

```text
┌─ frontend（Electron）──────────────────────────────────────────────┐
│  主窗 Owner 消息 · 公司运行台 8 个 tab · 独立设置窗                 │
└───────────────┬────────────────────────────────────────────────────┘
                │ HTTP（127.0.0.1，本机回环）/ Electron IPC
┌─ backend（Node，可打包成独立 opc-agent-backend.exe）───────────────┐
│  统一工具层：90 个工具，单一 invoke 入口 + trace + 失败分类重试     │
│              + 审批挂点（这是整个系统的收敛点）                     │
│  组织/任务：org · tasks · approvals · swarm · extensions · network  │
│  业务链：来客 → 营销方案 → 派活 → 产物 → 四层校验 → 人工复核        │
│  持久化：SQLite（better-sqlite3 13.2 + drizzle-orm 0.45）           │
│          租户隔离 = tenant_id 字段 + 目录双隔离                     │
└───────────────┬────────────────────────────────────────────────────┘
                │
        shared（三端共用）：类型 · 契约 · JSON Schema · 工具治理规则
```

- **三个包**：`app/packages/shared`（契约与类型）、`app/packages/backend`（运行时与工具层）、`app/packages/frontend`（Electron 主进程 + 渲染层）。
- **双 exe**：前端与后端是两个独立进程，也可以各自打包成独立可执行文件；前端主进程会自己拉起后端、注入数据根，并拒绝复用数据根不一致的已有后端。
- **SQLite 单机落盘**：事件、任务、审批、记忆、checkpoint、审核记录都在库里，重启可续跑、可查产物。

## 它现在能做什么

- **统一工具层**：90 个工具走同一个调用入口（`tool_invoke`），每次调用都有 trace、失败分类重试和审批挂点。工具注册表按分片加载，加工具不需要改入口。
- **一条完整业务链**：来客 → 营销方案（按 session 分目录）→ 秘书派活 → 开发产物 → 四层校验（硬规则 → 经验规则 → 历史样例 → 模型）→ 人工复核 → 批准/打回，理由进记忆。**批准不触发发布。**
- **公司式协作**：部门、群聊、私聊；任务带目标和计划；等待环节有心跳（崩溃后能恢复）；复杂活可开 Swarm 小队并行。
- **可扩展**：技能与插件注册、受控网络访问（SSRF 防护）、独立的 agent session。
- **界面**：老板消息主窗 + 公司运行台 8 个 tab（沟通、任务、目标/计划、审批、Swarm、扩展、组织、工具）+ 独立设置窗。

以上每一项都有对应的 smoke 覆盖，`npm run smoke:all` 会串起全部历史套件（T1–T9 + 工具层 + 前端）。

## 它现在还不做什么（先说清楚）

- **设置页部分控件已接后端，其余仍是原型。** 已接真实后端：**主题、界面缩放、打开数据目录、后端健康检查、模型服务商配置**（真实状态、保存、测试连接、清除密钥、预算上限与已用量；密钥用 Windows DPAPI 加密存 `keys/model-key.bin`，不写 `model-config.json`、不进 trace）。仍未接后端的：技能与插件、记忆系统、代理与更新等——界面上会标注「未接后端」与「示例数据」，**不要按截图判断功能进度**。
- **没有代码签名。** 自己打包出来的安装包双击会触发 SmartScreen「未知发布者」。请校验 sha256 后再安装，见 [`SECURITY.md`](SECURITY.md)。
- **发布产物不可逐字节复现。** 同一份源码每次重建 sha256 都会变（pkg SEA 打包特性）：release 附带的 sha256 只用于校验下载完整性，**不代表可重现构建**；你重建出来的哈希和我们的不一致属于正常现象，不是被篡改。发布纪律是「构建一次 → 验证 → 打包 → 不再重建」，详见 [`SECURITY.md`](SECURITY.md#发布产物不可逐字节复现)。
- **没在干净无 Node 的机器上验证过。** 目前只在开发机上验过源码模式与打包形态；`app/release/installers/` 里是本地打包产物，随版本更新，请以 Release 页为准。
- **发布闭环没走完**：Squirrel 的安装/升级/卸载、干净虚拟机验收、签名仍在待办里。
- **主窗消息页还没接真实会话列表。** 这一版真实数据只在主窗右上「真实工作区」面板里可见；消息页主体在无数据时是空态。已列为下一版优先项。
- **CU 真桌面后端默认关闭**：不开 `native` feature 时 CU 走的是内存假桌面。
- **整轮冒烟串跑有已知偶发**：`smoke-t9` / `smoke-review` 在整轮串跑时偶发启动失败（测试脚本 `freePort()` 先探口再交给子进程，端口可能在窗口期被出站连接当源端口占走），单跑可通过。**这是测试脚本问题，不影响产品运行**，修复排下一版。
- **`.ps1` 项目脚本通道未验收**：本机只有 Windows PowerShell 5.1（默认 Restricted）且没有 PowerShell 7，真实执行未验证；当前只覆盖 node 通道。

## 文档

- [`docs/known-issues.md`](docs/known-issues.md) — 已确认缺陷、未闭环限制与踩过的坑（含修复记录）
- [`app/docs/api-contract.md`](app/docs/api-contract.md) — 平台 API 契约（写接口、错误码、分页）
- [`app/docs/demo-seed.md`](app/docs/demo-seed.md) — demo 数据灌入：起隔离后端、灌数据、清理、自检与截图建议
- [`app/docs/model-integration.md`](app/docs/model-integration.md) — 接入真实 OpenAI 兼容模型，以及未配置时的降级行为
- [`app/docs/raw-sql-and-management-trace.md`](app/docs/raw-sql-and-management-trace.md) — 哪些路由还有裸 SQL、哪些管理动作已补 trace
- [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — 第三方依赖、字体与素材的许可与来源
- [`design/前端设计方案.md`](design/前端设计方案.md) — 前端设计说明与高保真原型（`design/demos/`，纯静态可直接打开）
- [`relay-2.0/README.md`](relay-2.0/README.md) — CU 执行器（`cu-server`）的构建说明

## 需要人帮你落地？

这套东西能跑通，但「跑通」和「在你公司里真的用起来」之间还有距离：接你自己的模型与 Key、把业务链改成你的行业话术、演示数据、部署与日常运维。

可以联系作者做**部署与陪跑（付费）**，三档：基础部署约 ¥2,980、标准陪跑约 ¥9,800、深度定制 ¥28,000 起。先做一次免费诊断再决定。

👉 **入口：开一个 [部署咨询 Issue](https://github.com/ABUworff/opc-agent/issues/new?template=deployment-request.yml)**（表单会问行业、团队规模、最耗时的环节、预算档；不要贴密钥）。

> 也可以直接发邮件：**kaolanglao@gmail.com**（商务咨询用；请勿在邮件里附 API Key 或客户敏感数据）。会在 2 个工作日内回复。

## 许可证

[MIT](LICENSE) © 2026 dengwenbo。

第三方组件与素材（含 SIL OFL 1.1 字体、Apache-2.0 依赖、MIT 的 three.js）各自的许可不因本仓库是 MIT 而改变，详见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)。

---

## English summary

**OWNER (opc-agent)** — a workbench for one-person companies. AI employees take the incoming work, plan it, dispatch it and deliver; you review only where it matters.

- **One unified tool layer**: 90 tools behind a single invoke path, with tracing, classified retries and approval hooks.
- **One end-to-end business chain**: lead → marketing plan → dispatch → artifact → four-layer verification → human review. **Approval is not publication** — publishing is a separate, explicit step.
- **Company-style collaboration**: departments, group chats and DMs, tasks with goals and plans, heartbeat-backed waits, Swarm teams for parallel work.
- **Extensibility**: skills and plugins, controlled network access, independent agent sessions.
- **Local-first**: everything persists in a single SQLite database with tenant isolation by both `tenant_id` and directory layout.

**Status: v0.3.0 preview, not production-ready.** Theme, zoom, data directory, health check and model provider configuration (status, save, connection test, key clearing, budget limits) are wired to the backend; the remaining settings widgets are still prototype data and are labelled as such. Builds are not code-signed — verify the sha256 before installing. Builds are not byte-for-byte reproducible (pkg SEA), so hashes only prove that the tested artifact is the shipped one. Not yet validated on a clean machine without Node. Requires Node.js ≥ 22.19 (or use `.nvmrc`, 22.23.5). Windows 10/11 is the primary target.

Quick start: `cd app && npm ci && npm run typecheck && npm run smoke:tool-layer && npm run dev`. License: MIT.

Commercial help with deployment and hands-on rollout is available — open a [deployment request](https://github.com/ABUworff/opc-agent/issues/new?template=deployment-request.yml) or email **kaolanglao@gmail.com**.
