# 平台 API 契约（/api/platform 写接口、错误码与分页）

> 适用代码：`app/packages/backend/src/api/routes.ts`、`app/packages/backend/src/api/platform-routes.ts`、
> `app/packages/backend/src/data/platform-query.ts`。
> 本文由 Task 13 交接补齐（2026-12-10）。契约如与代码不一致，以代码为准并回改本文。

## 1. 入口与鉴权

后端只监听回环地址（默认 `127.0.0.1:4317`，`OPC_PORT` / `OPC_HOST` 可覆盖）。

| 规则 | 行为 |
|---|---|
| 跨站 Origin | `E_ORIGIN_FORBIDDEN` 403。只允许 `file://`、`null`、`app://`、`localhost` / `127.0.0.1` / `[::1]` |
| `/api/platform/*` 来源 | 必须回环 socket，否则 `E_LOCAL_ONLY` 403；设置了 `OPC_CONTROL_TOKEN` 时还必须带 `x-opc-control-token`，否则 `E_CONTROL_TOKEN_INVALID` 401 |
| 请求身份 | 恒为本机 owner（`{type:'owner', id:'owner'}`）。请求体里的 `actor` / `agentId` / `trustedInternal` 一律**不采纳** |
| `tenant_id` | 必填，`/^[A-Za-z0-9_-]{1,64}$/`，否则 `E_TENANT_ID_INVALID` 400。可用 query 或 body 传 |
| 请求体 | 上限 1 MiB（`E_BODY_TOO_LARGE` 400）；非法 JSON → `E_BAD_JSON` 400 |
| CORS 预检 | `OPTIONS` 统一 204，回显已允许源，不再返回 `access-control-allow-origin: *` |

**session 解析**（写接口统一走 `invokeOptions()`）：

- 不传 `session_id` 或传别名 `owner-console` → 解析为该租户持久化的 owner 控制台 session（真实入库，不伪造 id）。
- 传具体 `session_id` → 必须属于本租户，否则 `E_SESSION_NOT_FOUND` 404。
- agent 身份必须显式带本租户 session，不继承 owner 会话。

所有写操作最终都经 `invokeByName()`（统一执行器），不新增绕过工具层的执行路径。

## 2. 响应约定

- 成功：HTTP 2xx + `{ ok: true, output: {...} }`（写接口原样返回 invoke 结果）。
- 失败：HTTP 状态由错误码映射，body 为 `{ ok: false, error: { code, message } }`。
- 入口异常：`{ error: { code, message } }`（与工具失败共用同一张状态映射表，避免漂移）。

### 2.1 错误码 → HTTP 状态（`httpStatusForCode`）

| 状态 | 错误码 |
|---:|---|
| 400 | `*_INVALID`、`E_INVALID_INPUT`、`E_SCHEMA_INVALID`、`E_APPROVAL_HASH_MISMATCH`、`E_APPROVAL_ACTION_MISMATCH`、`E_SENSITIVE_*`、`E_AUDIT_*`、`E_PATH_*`、`E_TENANT_*`、`E_REVIEW_*`、`E_MEMORY_*`、`E_CHECKPOINT_*`、`E_PLAN_*`、`E_TASKS_*`、`E_TOOL_*`、`E_EXTENSION_*`、`E_SESSION_NOT_EVENT_TARGET`、`E_BODY_TOO_LARGE`、`E_BAD_JSON` |
| 401 | `E_CONTROL_TOKEN_INVALID` |
| 402 | `E_BUDGET_EXHAUSTED` |
| 403 | `E_FORBIDDEN`、`E_PERMISSION_DENIED`、`E_APPROVAL_FORBIDDEN`、`E_LOCAL_ONLY`、`E_ORIGIN_FORBIDDEN` |
| 404 | `E_NOT_FOUND`、`*_NOT_FOUND`、`E_CROSS_TENANT` |
| 409 | `E_EXISTS`、`E_IDEMPOTENT_CONFLICT`、`E_EXTENSION_IDEMPOTENT_CONFLICT`、`E_APPROVAL_REQUIRED`、`E_APPROVAL_DECIDED`、`E_APPROVAL_EXECUTION_BUSY`、`E_SKILL_*`、`E_PLUGIN_*`（状态类） |
| 429 | `E_RATE_LIMITED`、`E_CONCURRENCY_LIMITED` |
| 500 | 其余（含 `E_INTERNAL`） |

## 3. 只读资源与分页契约

`GET /api/platform/<resource>`，resource 白名单来自 `platform-query.ts` 的 `RESOURCES`
（不在白名单 → 返回 false → 由入口回 404 `E_ROUTE_NOT_FOUND`）。

**分页响应固定形状**：`{ items: object[], total: number, limit: number, offset: number }`

| 参数 | 说明 |
|---|---|
| `limit` | 默认 50，钳制到 `[1, 200]` |
| `offset` | 默认 0，负值按 0 |
| `include_archived=1` | 含软删行（默认排除 `archived_at`/`deleted_at` 非空行） |
| 过滤字段 | 只接受该资源 `filterable` 白名单；未知字段忽略（不报错、不拼 SQL） |
| 排序 | 由服务端 `order` 固定，客户端不可指定 |

资源清单（表名 → 可过滤字段）：

| resource | 可过滤 |
|---|---|
| `agents` | status, department_id, manager_id, role |
| `departments` | parent_id, manager_agent_id |
| `groups` | kind |
| `messages` | group_id, conversation_id, from_agent_id, to_agent_id, kind, reply_to |
| `tasks` | status, priority, assignee_agent_id, creator_agent_id, goal_id, parent_task_id |
| `goals` | status, owner_agent_id, parent_id |
| `plans` | status, goal_id, owner_agent_id |
| `plan_steps` | plan_id, status, task_id |
| `waits` | status, agent_id, session_id, kind |
| `heartbeats` | agent_id, enabled |
| `swarms` | status, parent_agent_id |
| `swarm_members` | swarm_id, agent_id, status |
| `approvals` | status, agent_id, action, session_id, execution_status |
| `skills` | name, enabled, approved |
| `plugins` | name, enabled, approved, install_status |
| `tool_grants` | agent_id, tool_name, allowed |
| `audit_log` | actor_id, action, entity_type, entity_id, risk |
| `budget_usage` | agent_id, run_id, session_id, kind |
| `agent_runs` | agent_id, session_id, status |
| `owner_requests` | status, agent_id, kind |
| `users` | role |

单个资源：`GET /api/platform/<resource>/<id>` → `{ item }`；不存在或跨租户 → 404 `E_NOT_FOUND`。

工具目录：`GET /api/platform/tools[?keyword=]` → `{ tools: [...] }`；
`GET /api/platform/tools/<name>` → `{ tool: {...,inputSchema,outputSchema,errors,examples} }`，缺失 → `E_TOOL_MISSING`。
`POST /api/platform/tools/invoke` 由旧 `/api/tools/invoke` 统一处理（不设第二执行入口）。

实时事件：`GET /api/platform/events?tenant_id=` → SSE，`retry: 2000`，25s keepalive，
支持 `Last-Event-ID` 或 `after_id` 续传。

## 4. 写接口（Task 11 接入的前端动作）

| 方法/路径 | 底层工具 | 成功状态 | 关键约束 |
|---|---|---:|---|
| `POST /api/platform/tasks` | `task_create` | 201 | `{input:{...}}` 优先；扁平模式只取 `title/description/assignee_agent_id/priority/due_at/depends_on/goal_id/parent_task_id/acceptance/idempotency_key`，身份字段不透传 |
| `POST /api/platform/tasks/:id/complete` | `task_complete` | 200 | 路径 id 为准；body 给不同 `task_id` → `E_PATH_TASK_ID_MISMATCH` 400 |
| `POST /api/platform/swarms` | `swarm_spawn` | 201 | 数量/深度/预算上限由工具拒绝 |
| `POST /api/platform/swarms/:id/cancel` | `swarm_cancel` | 200 | `reason` 缺省填「老板在控制台取消」；级联取消 |
| `POST /api/platform/swarms/:id/aggregate` | `swarm_aggregate` | 200 | — |
| `POST /api/platform/skills` | `skill_register` | 201 | — |
| `POST /api/platform/skills/:id/{enable,disable}` | `skill_enable` / `skill_disable` | 200 | 未 approved/未注册 → 409 |
| `POST /api/platform/skills/:id/{bind,unbind}` | `skill_bind` / `skill_unbind` | 200 | `agent_id` 必填，否则 `E_SCHEMA_INVALID` 400 |
| `POST /api/platform/plugins` | `plugin_install` | 201 | 安装必须审批 |
| `POST /api/platform/plugins/:id/apply` | `plugin_install_apply` | 200 | `approval_id` 只从该插件库内安装记录取，不接受前端指定；缺失 → `E_PLUGIN_APPROVAL_INVALID` |
| `POST /api/platform/plugins/:id/trust` | `plugin_trust` | 200 | `trusted` 缺省 true |
| `POST /api/platform/plugins/:id/{enable,disable}` | `plugin_enable` / `plugin_disable` | 200 | 未信任/未安装 → 409 |
| `POST /api/platform/plugins/:id/{bind,unbind}` | `plugin_bind` / `plugin_unbind` | 200 | `agent_id` 必填 |
| `POST /api/platform/messages` | `group_send`（`kind:'group'`）/ `dm_send` | 201 | 身份只来自入口 owner；agent 限额/循环规则在工具内 |
| `POST /api/platform/approvals/:id/decide` | `decideApproval` + 续跑 | 200 | `decision` ∈ {approved,rejected}；agent 身份 → `E_FORBIDDEN`；重复决定 noop；续跑失败发 `agent.run.resume_deferred` 事件由调度器兜底 |
| `PATCH /api/platform/agents/:id` | `updateAgent` | 200 | owner/admin 才能改 |
| `PUT /api/platform/agents/grants` | `setToolGrants` | 200 | body `{agent_id, grants[]}` |
| `POST /api/platform/cu/permission` | `setSessionPermission` | 200 | 只有 owner/admin；权限只能取 `min(granted, requested)`，不能自提升 |
| `POST /api/platform/cu/estop` | `setStopped` | 200 | `stopped !== false`；写 `cu_stops` 并持久化，重启保持 |
| `POST /api/platform/owner-requests/:id/respond` | 写 `owner_requests` + `resolveMatchingEvent(tenant,'owner')` | 200 | `response` 1–4000 字符；已响应 → 200 且 `duplicate:true` |
| `POST /api/platform/agents/runs` | `startAgentRun` | 202 | 支持 `idempotency_key` |
| `POST /api/platform/heartbeats/:id/cancel` | `cancelHeartbeat` | 200 | — |
| `POST /api/platform/waits/:id/cancel` | `cancelWait` | 200 | — |

## 5. 已知缺口（未闭环，不得宣称完成）

1. 写接口的 `approval_id` 仍是“服务端代取”，没有把 owner 决定与具体审批动作做强绑定回传（审批中心 `/api/approvals/:id/decide` 是另一条路径）。
2. `messages` 写接口未对 `kind` 之外的模式做枚举校验，非法值最终由工具契约报 400。
3. 分页只支持 offset，未提供游标分页；大表（`messages`、`audit_log`）在 10k 级别以上会有扫描成本。
4. 平台只读资源里 `users` 仍是占位（无账号体系）。
5. 本文没有覆盖旧的 T1–T9 业务接口（`/api/events`、`/api/artifacts`、`/api/reviews`、`/api/audit`、`/api/memory`、`/api/tools/invoke`）；它们的行为见 `HANDOFF.md` §15 与各自 smoke。
