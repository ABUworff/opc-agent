# 已知问题

> 记录本项目**已确认的缺陷、未闭环的限制和踩过的坑**。按状态分三类：
> **已修复** / **未解决** / **刻意不做**。
> 最后更新：2026-12-11（v0.3.1 发布后）。

反馈方式：开 Issue 并贴上现象（哪个窗口、点了什么、报什么错）。

---

## 一、未解决（会影响使用，但已有替代路径或披露）

| # | 问题 | 影响 | 现状 / 计划 |
|---|---|---|---|
| U1 | **主窗消息页主体是空态**，真实内容只在右上 420px「真实工作区」面板 | 首屏看起来像没做完，客户第一印象差 | v0.4 第一批正在做：接 `/api/sessions`、`/api/artifacts`、`/api/reviews`，三态区分 |
| U2 | **设置页仍有原型控件**：技能与插件、记忆系统、代理与更新等未接后端 | 界面标注「未接后端 / 示例数据」，容易被误认为已完成 | 分批接；模型服务商已接真实后端（v0.3.0 起） |
| U3 | **`.ps1` 项目脚本通道未验收** | 只有 node 通道被真实验证；`.ps1` 在本机无法执行（无 pwsh，5.1 默认 Restricted） | v0.4 做 5.1 回落；口径：不隐式加 `-ExecutionPolicy Bypass`，检测到 Restricted 返回 `E_PWSH_POLICY_RESTRICTED` + 显式开关 |
| U4 | **整轮冒烟串跑偶发启动失败** | `smoke-t9` / `smoke-review` 在整轮串跑时偶发 `startBackend` 超时，单跑必过 | 根因已定位：`freePort()` 探口-关闭与系统动态端口池争用（1024–15000），端口被出站连接当源端口占走后 `listen` 仍成功（SO_REUSEADDR）但连接到不了新监听。修法：从动态范围之外取口并在 spawn 前紧邻校验，或换口重试一次；排在 v0.4 |
| U5 | **未签名** | 双击安装包触发 SmartScreen | 靠 sha256 + README 披露；是否买证书待定 |
| U6 | **发布产物不可逐字节复现** | 同一源码重建 sha 不同（pkg SEA 特性） | 发布纪律：构建一次→验证→打包→不再重建；sha 只用于校验下载完整性 |
| U7 | **未在干净无 Node 的 Windows 上实测** | 安装/升级/卸载、无 Node 环境未验证 | 待做（需要一台干净 VM） |
| U8 | **主窗消息页之外，部分 tab 演示数据不满** | Swarm 小队 0、技能 0、任务阻塞列 0、审批仅 1 条 | seed 缺口已列清单，v0.4 补；不影响功能，只是演示不饱满 |
| U9 | **CU 真桌面默认关闭** | 未开 `native` feature 时为内存假桌面 | 真实桌面操作未验收，属 v0.4+ |

## 一-B、用户实测反馈（2026-12-11，owner 桌面版 v0.3.1）

| # | 问题 | 现象 | 处理 |
|---|---|---|---|
| R1 | **设置有两套入口，内容重复** | 主窗里有内联「设置」页（关于 Owner / 设置窗口 / 本机数据），同时又有独立设置窗；同一个开关在两处出现 | 计划：删除主窗内联设置页，只保留一个入口（打开设置窗口）；需要确认哪些内联项在独立设置窗里没有对应项，先补齐再删 |
| R2 | **疑似重复的员工列表** | 公司运行台「沟通」页左栏列出 5 名员工，「组织」页也有员工/部门；同一信息在两处出现 | 待确认是设计如此（沟通页需要成员列表）还是冗余；若冗余，沟通页改成只显示群成员 |
| R3 | **亮色主题不彻底** | 切到亮色后，左侧图标栏仍是深色；部分卡片/分隔线对比不足，"有部分没有亮" | 需要把**全部**界面改用主题变量（含左侧 rail、边框、悬浮态），逐项核对 |
| R4 | **右侧「真实工作区」悬浮面板多余** | 主窗右边缘挂一个竖排标签，点开是 420px 证据面板；owner 明确要求删除 | 顺序：v0.4 先把会话/产物/复核接进主窗主体，数据搬进去之后再删这个面板，避免删了看不到东西 |

### 一-C、v0.4 主窗接入真实数据后的已知缺口

| # | 问题 | 说明 |
|---|---|---|
| M1 | 跨 session 待复核汇总未做 | 底部角标只统计当前 session；全局待办需要另做汇总接口或前端聚合 |
| M2 | 批准/打回后主区不自动刷新 | 需重拉当前 session 的 sessions/artifacts/reviews 三份数据；排下一批 |
| M3 | 产物类型中文名只有 draft/lead/opener | 其余类型回退英文，需要补齐映射 |
| M4 | 列表接口无分页 | 会话/产物/复核在数据量增大后需要 offset 或游标 |

### 一-D、R1–R3 的修复方案（仅记录，未改代码）

> owner 要求「先记录问题，不要现在开修」，因此以下只是方案，代码未动。

**R1 设置重复**：内联页 9 项里，独立设置窗**已有真开关**的只有主题与界面缩放；「网格参考线」只有原型行；「待拍板角标」「关于 Owner 三条规则」「清除本机偏好」**完全没有对应项**；「每日汇总」「预算闸门」有内容/阈值但**没有开关**。
→ 顺序必须是「先补 6 处（网格开关、角标开关、汇总开关、预算开关、产品规则区块、清除主窗偏好）→ 再删内联页 → 主窗只留一个入口」。
→ 前置待实测：独立设置窗与主窗都是 `file://`，**是否共享同一 localStorage**；主窗启动读 `owner-demo-badge` 等键，不共享则新开关不生效。

**R2 沟通页员工列表**：判定为**冗余**。`.opcp-person` 由 `state.agents.map()` 渲染、无 `data-act` 不可点，发送表单只针对当前选中的群，且数据源与「组织」页同为 `/api/platform/agents`。
→ 应改成只列群成员（当前群消息里出现过的发言人）。

**R3 亮色不彻底**：真正要改的只有三处——亮色主题的 `--rail` 变量整套、`.ib:hover` 写死的 `rgba(255,255,255,.07)`、`.ib.on` 写死的纯白字。
其余硬编码已全量核对：`styles.css` 主题块外 9 处、`platform.css` 6 处；底图与 3D 场景**恒暗是设计决定**，`platform.css` 那 6 处是 `var(--x, 兜底)` 形式，均不改。

### 一-E、暂停中、未合入的改动（恢复前必须处理）

R4 面板搬移那批工作区改动（分支 `feat/main-window-real-data`，未提交、未合入）里有一处**必须回退或兼容**的问题：

- worker 把 `platform.js` 里的 localStorage 键 `opc-live-tenant` / `opc-live-session` 改名为 `opc-real-tenant` / `opc-real-session`。
- 后果：**已安装版用户此前保存的租户/会话选择会读不到**，静默回落到 `local` 或空。这不是命名问题，是兼容性回归。
- 恢复这批工作时必须二选一：回退改名，或**同时读写旧键**做兼容；并且恢复「`platform.js` 一行不动」的约束（除经批准的改动）。

对应 WIP 证据：`E:/opc-agent-archive/wip/item25-r4-wip.patch`（91,559 B，sha256 `78ac3cdb…`）。

## 二、已修复（本轮及之前，留档避免重犯）

| # | 问题 | 根因 | 修复 |
|---|---|---|---|
| F1 | **心跳 claim 从未生效** | `parseClaim` 用 `indexOf(':')` 切 `E_HEARTBEAT_RUNNING:<ISO>:<token>`，ISO 自带冒号 → 解析恒 null | 改 `lastIndexOf`；连带修启动崩溃循环（next_run_at 推后）、trigger 超时、busy 分支可观测 |
| F2 | **Swarm 成员被过早归档** | 归档判据只看 swarm 聚合状态，不看成员 run 是否终态 | 改为「不存在未终态 run 才归档」+ 新增 `E_RUN_AGENT_ARCHIVED`；归档时同步 status |
| F3 | **模型超时只 reject 未 abort** | 底层请求继续跑、undici Agent 未释放 | per-request dispatcher + `finally` destroy，四条路径（成功/失败/超时/取消）都释放 |
| F4 | **CU 截图免审批** | 把 screenshot 当只读 op | 进审批门，与 click/type 同策略；readonly 下即批准也拒绝 |
| F5 | **非法 pwsh 声明先建审批** | 先判断是否需要审批，再做纯校验 | `preValidateInput` 钩子，非法零审批；执行层校验保留 |
| F6 | **命令缺失被伪装成执行失败** | Windows 裸命令名兜底走 cmd.exe，返回 `ok=true` + exitCode 1 | 只认 `ENOENT` + `resolveOnPath` 真实文件判断，抛 `E_COMMAND_NOT_FOUND` |
| F7 | **设置窗所有确认弹窗打不开** | `openModal` 访问不存在的 `#scrim`，抛异常后 `modal.hidden=false` 永不执行 | 补 `#scrim` 元素 + `requireEl` fail-loud；回归断言确认回调恰好一次 |
| F8 | **无桥接时静态打开设置页递归爆栈** | `ensureLoaded → loadStatus → rerender` 循环 | `hasBridge` 不存在时直接 return |
| F9 | **版本号写死 0.2.0** | 后端 `VERSION` 常量未随 package.json | 构建时注入（esbuild define），打包态零文件读；verify 断言 health.version === package.json |
| F10 | **CI 从不构建 shared/dist** | 只跑 typecheck + smoke | CI 加 `build -w @opc-agent/shared`；CONTRIBUTING 记「切 commit 后先重建 dist，否则一堆 E_SCHEMA_INVALID」 |
| F11 | **临时目录泄漏** | 6 个 smoke/verify 脚本只 closeDb 不删 temp；verify 失败现场也被删 | 补清理；失败时保留 `verificationRoot` 作为排查证据；实测清空后跑 5 套脚本零残留 |
| F12 | **公开仓历史含内部文档与用户名** | 只从 HEAD 移除，历史仍在 | filter-repo 删 16 份文档 + 脱敏用户名与路径，force push；tag 重写 |
| F13 | **渲染层与 smoke 里的本机绝对路径** | 原型数据写死 `E:/opc-agent/...` | 改为平台无关占位；asar 内 0 命中 |
| F14 | **office-floor.jpg 是 AI 生成图** | MiniMax 生成、EXIF 带 AIGC 标识、再分发权未核实 | v0.3.1 删除 5 份 jpg，换自绘 SVG；界面 AI 文案清除、构建守卫改 svg |

## 三、刻意不做（有理由，不是遗漏）

| # | 项 | 理由 |
|---|---|---|
| N1 | 跨机器/跨用户的密钥导出 | DPAPI 迁移要么要求用户自管明文，要么引入口令派生，两条都扩大攻击面；换机重填一次即可 |
| N2 | 阻断期完全禁止测试连接 | 预算耗尽常见原因是单价填错或 Key 失效；全锁会逼用户瞎猜。改为窄口子：仅测试连接、max_tokens ≤16、固定文本、每次写审计 |
| N3 | 隐式 `-ExecutionPolicy Bypass` | 产品不应偷偷绕过系统安全策略；改显式开关 + 审计 |
| N4 | 用 stderr 文案判断"命令不存在" | 中文 Windows 代码页 936 下 GBK 字节按 UTF-8 匹配不到真缺失，反而命中脚本自己打印的句子——只有误报没有正报 |
| N5 | 主窗消息页阻塞 v0.3.0 发布 | 预览版可用沟通/审批/任务/校验四张图说明产品，诚实披露比硬凑首屏更好 |

## 四、踩过的工程坑（给后来的人）

1. **`git branch -d` 的合并校验基准是当前 HEAD，不是 master**。删分支前用 `git rev-list --count master..<branch>`；处理 cherry-pick/rebase 过的分支先用 `git patch-id` 比对内容。
2. **`git merge-tree` 只证明文本不冲突，不证明合并后门禁还过**。拆分测试套件时，套件数字不变但覆盖可能悄悄变少。
3. **shared/dist 陈旧会造成"功能没实现"的假象**：`E_SCHEMA_INVALID` 一大片，实际是没重建。
4. **清理要有边界**：判断标准不是"这个文件有没有用"，而是"删掉后还能不能复现同一个问题"——失败现场必须保留。
5. **junction 目录不能递归删**：`Remove-Item -Recurse` 打在 junction 上删的是目标目录内容；量体积只量真实路径，删除只写真实路径。
6. **直接跑 forge CLI 会绕过 npm 注入的 mirror**：`ELECTRON_CACHE` 不生效，`@electron/get` 读 `%LOCALAPPDATA%\electron`；需临时设 `npm_config_electron_mirror`。
7. **不要把工作区建在主工作区**：worker 用 `--worktree new-child`；主工作区只用于合并与门禁。
