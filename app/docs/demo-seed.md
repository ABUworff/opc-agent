# demo 数据灌入（seed-demo.mjs）

首屏截图、演示、验收都缺一份**真实跑出来的数据**。`app/scripts/seed-demo.mjs` 对**正在运行的后端**
灌入一套可复现、可清理的演示数据：两条完整业务链（含方案、产物、四层校验、待复核记录）、
目标与任务、部门群与群聊、记忆、一条待审批。

它不是「造数据脚本」而是「驱动脚本」：所有内容都走真实接口（业务事件、复核决定、记忆写入、
平台写接口、统一工具执行器），所以 trace、事件、checkpoint、审计记录、预算都是后端自己产生的。

## 1. 起一个隔离后端

演示数据不要写进 `app/data/`（真实数据目录）。用临时 dataRoot 起一个独立后端：

```bash
cd app
export OPC_DATA_DIR="$(mktemp -d -t opc-seed-demo-XXXXXX)"
OPC_PORT=4317 node --import tsx packages/backend/src/index.ts
```

启动日志会打印 `dataRoot=...` 与当前模型（`fake-model-v1` 或 `openai-compatible:<model>@<host>`）。

## 2. 灌数据

```bash
cd app
node --import tsx scripts/seed-demo.mjs --base-url http://127.0.0.1:4317 --tenant demo-co
```

| 参数 | 说明 |
|---|---|
| `--base-url` | 运行中的后端地址；默认 `$OPC_URL` 或 `http://127.0.0.1:4317` |
| `--tenant` | 目标租户；`auto` 等同 `demo-co`（固定值，保证 `auto` 也幂等） |
| `--reset` | 先清掉**该租户**的数据再灌（见 §5） |
| `--force-reset` | 允许清理非 `demo*` 命名的租户 |
| `--help` | 用法 |

⚠️ 必须用 `node --import tsx`（或 `npm run seed:demo -- …`）：老板消息走 HTTP，员工发言要在本进程里
加载后端工具层（HTTP 没有 Agent 身份入口），原因与代价见 §7.2。

**默认幂等**：脚本对每一步都是「先查后建」。业务链的 session_id 由后端随机生成，所以脚本把已灌的
`session_id / goal_id / group_id` 记在演示群自己的 `rules.demo_seed` 里（群规则是真实业务字段，前端只渲染
`rules.description`）。重跑时：链只回读不重跑，任务靠 `idempotency_key`、群消息靠
`meta.demo_seed_index`、记忆靠 `category+key` 去重，插件靠名称查重。

同一次运行里脚本还会把整套「先查后建」再跑一遍并比对 ID 集合，不增长才算通过——所以「跑两次不重复」
不必靠人工比对。

## 3. 数据里有什么

| 内容 | 走哪个真实接口 |
|---|---|
| 业务链 A（王先生·暖行保温杯，停在**待复核**） | `POST /api/events`（`kind=lead.inbound`）→ 队列自动跑 营销 → 秘书 → 开发 → 四层校验 → `review.requested` |
| 业务链 B（李女士·爪爪宠物，当场**批准**） | 同上 + `POST /api/reviews/decide`（`decision=approved`） |
| 营销方案文件 | `GET /api/artifacts`、`GET /api/reviews`（`checkpoints[step=marketing].detail.plan_path`） |
| 产物文件 + 复核文件 | `GET /api/artifacts`（`missing=false`）、`GET /api/reviews`（`artifact_path` / `review_path`） |
| 四层校验结论（硬规则/经验规则/历史样例/模型） | `GET /api/audit`、`GET /api/platform/audit_log` |
| 1 个目标 + 3 个任务（done / doing / todo） | `POST /api/tools/invoke`（`goal_create`）、`POST /api/platform/tasks`、`POST /api/platform/tasks/:id/complete`、`POST /api/tools/invoke`（`task_update`） |
| 部门群「内容交付部」+ 3 名员工 | `POST /api/tools/invoke`（`create_agent` / `create_group` / `group_add_member`）→ `GET /api/platform/agents`、`GET /api/platform/groups` |
| 12 条群聊消息（5 条老板、7 条员工，`reply_to` 串成往返） | 老板：`POST /api/platform/messages`（`kind=group`）；员工：统一执行器 `group_send` + Agent 身份 → `GET /api/platform/messages?group_id=` |
| 3 名员工的发言授权 | `PUT /api/platform/agents/grants`（`group_send` / `group_read`）→ `GET /api/platform/tool_grants` |
| 4 条记忆（客户偏好 / 客户要求 / 复核方法 / 经验教训） | `POST /api/memory` → `GET /api/memory` |
| 1 条待审批（插件安装） | `POST /api/platform/plugins` → `GET /api/platform/approvals?status=pending` |

客户只用「王先生 / 李女士」，员工用岗位名（内容策划岗 / 视觉设计岗 / 客户对接岗），
**不写任何手机号、邮箱、真实姓名**——后端有自己的敏感扫描，带「电话：…」这类标签的字段会被判隐私命中并拒绝入库。

## 4. 自检（脚本内置，任一不过即非零退出）

1. `GET /api/sessions` 能看到两条业务 session
2. `GET /api/artifacts` 返回真实文件，每份 `missing=false`、`bytes>0`
3. `GET /api/reviews` 同时存在 `pending` 与 `approved`
4. `GET /api/audit` 四层结论 `verdict=pass`
5. `GET /api/platform/tasks` 恰好 3 条，状态为 `done / doing / todo`
6. `GET /api/platform/messages?group_id=` 8–12 条，且老板与员工都发过言
7. 3 名员工各自在群里 ≥2 条，且每人至少有一条 `reply_to` 指向老板
8. `GET /api/memory` 含 4 条种子记忆
9. `GET /api/platform/approvals?status=pending` ≥ 1 条
10. `dataRoot/seed-demo.json` 存在且含两条链的 session/方案/产物/复核路径
11. 同一租户再跑一遍不新增会话/任务/消息/记忆/插件
12. `--reset` 后旧 session 一个都不在了

## 5. 清理

```bash
node --import tsx scripts/seed-demo.mjs --base-url http://127.0.0.1:4317 --tenant demo-co --reset
```

`--reset` 是脚本唯一碰存储的地方，且只按 `tenant_id` 删：

- 逐表 `DELETE FROM <table> WHERE tenant_id = ?`（表清单从 `sqlite_master` 动态取，新增表不会漏）；
- 删 `tenants/<tenant>/` 目录与该租户 session 的 `traces/<session>.jsonl`；
- 删 `dataRoot/seed-demo.json`（可复现摘要跟着这个租户一起清）。

不删库、不改表结构、不碰其他租户。它需要读到后端 `dataRoot`（`GET /api/health` 返回），
所以只适用于**同机**后端；跨机时脚本会直接报 `E_SEED_RESET_NO_STORAGE` 而不是假装清干净。
租户名不以 `demo` 开头时默认拒绝清理，确认无误加 `--force-reset`。

想彻底回到空环境，直接删掉临时 dataRoot 再重启后端即可。

## 6. 可复现摘要 `dataRoot/seed-demo.json`

每次跑完（含 `--reset`）都会写一份 `dataRoot/seed-demo.json`，前端拍图、后续 demo、排查都不用再人肉记 id：

```json
{ "schema": "opc-demo-seed-v1", "seed_mode": "created", "tenant_id": "demo-co",
  "data_root": "…", "models": ["fake-model-v1"], "owner_console_session": "…",
  "counts": { "sessions": 3, "tasks": 3, "goals": 1, "agents": 8, "groups": 1,
              "messages": 12, "memories": 5, "pending_approvals": 1, "plugins": 1 },
  "chains": [{ "chain": "pending", "session_id": "…", "plan_path": "…",
               "artifact_files": [{ "path": "…", "bytes": 942, "missing": false }],
               "reviews": [{ "item_key": "seq3-task1-v1", "status": "pending", "review_path": "…" }] }],
  "group": { "group_id": "…", "name": "内容交付部", "members": ["…"] },
  "messages": { "by_sender": { "owner": 5, "内容策划岗": 3, "视觉设计岗": 2, "客户对接岗": 2 } },
  "queries": ["GET /api/sessions?tenant_id=demo-co", "…"], "notes": ["…"] }
```

`queries` 是可直接喂给前端的接口清单；`notes` 记录本次的模型与已知边界。远端后端/只读 dataRoot
写不进去时，摘要里的 `seed_demo_json.warning` 会说明原因，不影响灌入本身。

## 7. 已知边界（别当成缺陷，但要知道）

1. **产物文案质量取决于模型**。后端跑 fake-model 时，产物是模型层的确定性模板
   （`本文件由开发部基于任务 #1 真实生成（演习：数据可假，产物真实）` 那段），链路、校验、复核都是真的，
   但文案本身不是可发布的详情页文案。要真实文案：按 `docs/model-integration.md` 配 `OPC_MODEL_*`
   起后端，再 `--reset` 重灌一次。脚本摘要在 `models` / `notes` 里会写明本次用的是哪个模型。
2. **员工发言走统一执行器，而不是 HTTP**。HTTP 入口（`/api/tools/invoke`、`/api/platform/messages`）
   的身份恒为本机 owner，没有任何 Agent 身份入口；所以员工那 7 条是脚本在本进程里调
   `invokeByName('group_send', …, {actor:{type:'agent'}})` 完成的——与 `smoke-org-chat.mjs` 同一做法。
   走的是完整策略链：需要真实 `tool_grants` 授权（脚本经 `PUT /api/platform/agents/grants` 真的授予了
   `group_send` / `group_read`）、真实群成员资格，落同一张 `messages` 表，并写 `audit_log`
   与 `platform_events`，所以 UI 里看不出区别。代价：**必须 `node --import tsx` 运行，且后端 dataRoot 在本机**；
   远端后端会报 `E_SEED_AGENT_CHANNEL_UNAVAILABLE`。要让员工身份走 HTTP，需要产品面新增入口，不在本脚本范围。
3. **`departments` 表没有 HTTP 写入路径**。`create_department` 工具存在，但不在
   `/api/tools/invoke` 的 HTTP 白名单里，owner 无法经 HTTP 建部门。演示用 `kind=department` 的群组
   「内容交付部」承载部门语义（前端群组卡片会显示群规则里的 `description`），群成员就是 3 名员工。
4. **经验规则层与样例层是 degraded**。要在四层校验里看到经验规则/历史样例真正执行，需要租户目录下的
   `audit/experience-rules.md` 与 `audit/history-samples.md`；这两个文件属于运营资料，不由本脚本写。
5. 演示后端里 CU 适配器是 mock（未编译 relay-cu），CU 状态页看到的是真实接口返回的 mock 适配器名。

## 8. 截图建议

截图规范见 `design/前端设计方案.md`（v1.6）：**桌面 1440×900、暗色主题为默认**，窄屏补充 390×844；
同组截图保持同一主题与同一缩放；文件名沿用 `design/shots/` 的两位数序号约定。

灌完数据后按「先看结论、再看过程、最后看边界」的顺序拍：

| 顺序 | 页面 / 入口 | 用到的数据 | 拍照要点 |
|---|---|---|---|
| 1 | 公司运行台 → 沟通 | 群「内容交付部」选中后的 12 条群聊（老板 5 / 员工 7，带回复线）+ 成员 3 人 | 一屏里要能看到「老板问 → 员工答 → 老板再确认」的往返，别只截一条 |
| 2 | 公司运行台 → 任务 | 3 条任务（done / doing / todo 各一） | 三状态同屏，证明状态机真的在动 |
| 3 | 公司运行台 → 目标/计划 | 目标「2026 Q1 内容代运营交付目标」+ 关联任务 | 让 goal_id 与任务列同屏，说明任务不是散的 |
| 4 | 公司运行台 → 审批 | 插件安装 pending 一条 | 只截 pending；批准动作留到下一张 |
| 5 | 复核入口（业务 session） | 链 A 的 pending 复核 + 链 B 的 approved | **两张不同状态**对照：同一份界面，一个待你拍板、一个已批准 |
| 6 | 产物 / 方案文件 | `artifact-seq3-task1.md`、`plan-seq1.md` | 截文件名+正文首屏（验证 `missing=false`）；fake-model 下正文会写明是模板，别裁掉 |
| 7 | 校验结论 | `/api/audit` 的四层结果（硬规则 pass / 经验规则 degraded / 样例 degraded / 模型 pass） | 这张图的价值是「降级原因写得出来」，比全绿更可信 |
| 8 | 公司运行台 → 组织 / 扩展 | 3 名员工 + 群组卡片；插件「小红书发布助手」pending_approval | 员工是岗位名，正好呼应「不出现真人姓名」 |
| 8.5 | 公司运行台 → 工具（授权） | `tool_grants`：3 名员工各有 `group_send` / `group_read` | 证明群里员工能说话是**被授权**的，不是渲染出来的假身份 |
| 9 | 公司运行台 → 工具 | 工具目录（真实工具数与分片） | 说明能力来自工具层，不是硬编码流程 |

不要拍的：空态页、`--reset` 刚清完的租户、`audit/staging` 中间草稿（那是过程垃圾，不是产物）。

## 9. 相关

- 业务链回归：`node scripts/smoke-t3.mjs`（T1–T9 + `smoke-tool-layer.mjs` 17 套仍是准入门禁）
- 平台 API 契约：`docs/api-contract.md`
- 模型接入：`docs/model-integration.md`
- 事件注入单次调试：`node scripts/inject.mjs inbound --tenant demo-co`
