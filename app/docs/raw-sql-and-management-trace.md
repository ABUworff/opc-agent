# 裸 SQL 清单与管理动作 trace（可靠性第三批 B）

本轮只做两件事：把 `api/routes.ts` / `api/platform-routes.ts` 里**低风险、语义明确**的裸 SQL 收敛到
服务/仓储层，并给「走 service、但不是工具调用」的管理动作补一条轻量 trace。
**没有为了消灭裸 SQL 做重构**：收敛不了的写清原因，留待以后。

## 1. 本轮收敛的裸 SQL

| 位置 | 原状 | 收敛到 | 语义是否等价 |
|---|---|---|---|
| `api/routes.ts` · `GET /api/sessions` | 路由内直接 `SELECT ... FROM sessions WHERE tenant_id AND kind='business' AND session_id NOT LIKE 'memory-%' ORDER BY updated_at DESC LIMIT 20` | `session/session.ts` · `listBusinessSessions(tenantId, limit=20)` | 等价。过滤条件、排序、默认上限不变；返回列从 6 列（session_id/tenant_id/status/created_at/updated_at/checkpoint）扩为 `Session` 全字段（多 kind/agent/parent_session_id），是超集，调用方（`seed-demo`、前端）不受影响 |
| `api/platform-routes.ts` · `POST /api/platform/owner-requests/:id/respond` | 路由内 `SELECT * FROM owner_requests ...` + `UPDATE owner_requests SET status='responded' ...` + 幂等判断散在路由里 | `data/owner-requests.ts` · `getOwnerRequest(tenantId, id)` / `respondOwnerRequest(tenantId, id, response)` | 等价。跨租户仍按「不存在」处理（`E_OWNER_REQUEST_NOT_FOUND`）；已回答再回答仍返回既有答复 + `duplicate=true` 且不覆盖原答复/原时间；条件 UPDATE `status='pending'` 守卫并发，唯一新增分支是并发抢写失败时按幂等语义回读既有答复 |

收敛后 `api/` 目录下只剩一处裸 SQL（见下一节）。

## 2. 未收敛的裸 SQL 及原因

| 位置 | 用途 | 这轮不动的原因 |
|---|---|---|
| `api/owner-session.ts`（`SELECT value FROM settings` + `INSERT INTO settings ... ON CONFLICT`） | owner 控制台会话指针的单键 upsert | 没有既有 settings 仓储；这里只有一个键的读写，另建仓储等于把 SQL 换个文件，收益低。等设置页的模型配置写入（`api/model-routes.ts`）一起收敛成 settings 服务更划算 |
| `tools/platform/identity_tools.ts`（`owner_requests` INSERT、`agents`/`tool_grants` SELECT） | 工具实现自身的数据访问 | 属于工具实现层，不是「路由拼业务 SQL」；工具已经过 invoke/policy，改动它属于工具层重构 |
| `extensions/service.ts`、`org/service.ts`、`tasks/common.ts` 等 | 各分片服务内部的 SQL | 已经是服务层内部实现（请求路径是 路由 → 服务），不是本轮目标 |
| `data/platform-query.ts`（`listPlatform` / `getPlatform` 白名单资源） | 平台只读列表的通用查询 | 已经是通用查询层，路由不拼 SQL；再抽通用 ORM 属于大重构 |

## 3. 管理动作 trace

封装：`trace/management-trace.ts` · `traceManagementAction(meta, input, run)`。
**复用现有 `traces` 表，无 schema 变更**，字段与工具 trace 对齐：`session_id / tenant_id / shard /
action（写进 tool 列）/ input 摘要 / ok / latency_ms / error`，`tier` 固定 `system`。

规则：
- `input` **只放摘要**（谁、对什么、什么操作、入参规模），不放密钥、令牌、完整命令、正文或理由原文；
  调用方自己构造摘要，`describeValue()` 把剩余入参压成 `{kind, size}`，`writeTrace` 落库前再做一次脱敏。
- 失败也写一条 `ok=false`，`error` 保留 `E_*` 归类码前缀；写 trace 失败不影响响应语义（`writeTrace` 自身降级）。
- 管理动作不是工具，因此**不经过 policy/审批**，trace 只做观测，不构成执行路径。

| 路由 | 动作名（trace.tool） | trace 归属 session | input 摘要 |
|---|---|---|---|
| `POST /api/platform/agents/runs` | `platform.agent_run.start` | 请求带的 `session_id`；缺省用 `startAgentRun` 返回的 `run.session_id`；再缺省 `bootstrap` | `{agent_id, session_id, has_idempotency_key, input:{kind,size}}` |
| `POST /api/platform/cu/permission` | `platform.cu.permission` | 被改的目标会话 | `{session_id, agent_id, permission, has_reason}` |
| `POST /api/platform/cu/estop` | `platform.cu.estop` | 会话级动作挂该会话；全局急停没有会话，落 `bootstrap` | `{stopped, scope: session\|global, session_id, has_reason}` |

本轮**没有**补 trace 的其它管理动作（都已有 `audit_log` + `platform_events` 证据，留待以后按需补）：
`POST /api/platform/approvals/:id/decide`、`POST /api/platform/heartbeats/:id/cancel`、
`POST /api/platform/waits/:id/cancel`、`PATCH /api/platform/agents/:id`、`PUT /api/platform/agents/grants`。

冒烟断言（`scripts/smoke-platform-api.mjs`，41 项 → 44 项）：
起运行成功留 `ok=1` 管理动作 trace 且正文不入 trace；起运行失败留 `ok=0` + `E_AGENT_NOT_FOUND`；
CU 权限 trace 归属目标会话、CU 急停全局落 `bootstrap` / 会话级挂会话，两者都带 `latency_ms` 且不含理由原文。
