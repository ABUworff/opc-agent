# 真实模型接入说明（T9 + 设置页模型配置）

本文件说明如何把 fake-model 换成真实 OpenAI 兼容模型，以及系统在未配置/配置错误时的行为。
密钥只经 `KeyStore` 读取：Windows DPAPI 加密持久化（默认）、进程内存或只读环境变量。
明文密钥永不进 trace/事件/审核记录/日志/SQLite；落盘的只有 DPAPI 密文。
非密钥配置（供应商/端点/模型/超时/预算/外发确认）可由设置页保存到 `<dataRoot>/model-config.json`。

## 1. 最小配置

| 环境变量 | 必填 | 说明 |
|---|---|---|
| `OPC_MODEL_BASE_URL` | 是 | 端点根地址或完整 `/chat/completions` 地址，如 `https://api.example.com/v1` |
| `OPC_MODEL_API_KEY` | 是（`OPC_MODEL_KEYSTORE=env` 时） | 仅进 `Authorization: Bearer`，不会出现在任何记录中 |
| `OPC_MODEL_NAME` | 是 | 模型名，写入审核结论与 trace |
| `OPC_MODEL_CONTENT_EGRESS_ACK` | 是 | 必须显式为 `1`，确认允许把方案/产物/规则/样例发送到远程端点 |

可选：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `OPC_MODEL_KEYSTORE` | `dpapi` | 密钥存储：`dpapi`（Windows DPAPI 加密持久化，重启可恢复）、`memory`（进程内存，重启丢失）、`env`（只读环境变量） |
| `OPC_MODEL_TIMEOUT_MS` | 60000 | 单次请求超时（1000–300000） |
| `OPC_MODEL_MAX_OUTPUT_TOKENS` | 1500 | 输出上限（128–16000） |
| `OPC_MODEL_TEMPERATURE` | 0 | 0–2；内容生产建议低温度 |
| `OPC_MODEL_JSON_MODE` | 1 | 传 `response_format: json_object`；端点不支持时设 0 |
| `OPC_MODEL_MAX_RETRIES` | 2 | 仅对 429/5xx/网络错误重试（0–3） |
| `OPC_MODEL_ALLOW_PRIVATE_NETWORK` | 未设 | 私有网段端点需设 `1` |
| `OPC_MODEL_ALLOW_INSECURE_HTTP` | 未设 | 非回环明文 HTTP 需设 `1`（不建议） |

取值优先级：**环境变量 > `model-config.json` > 默认值**。运维侧的启动配置不会被设置页悄悄覆盖。
密钥同理：`OPC_MODEL_API_KEY`（若配置）优先于 DPAPI 文件里的密钥。

启动日志会明确打印当前模型：

```
[backend] local-token file=<dataRoot>/local-token (写接口需要 x-opc-local-token 头，重启即失效)
[backend] keystore = dpapi (降级: dpapi_unavailable: ...)      # 无降级时括号省略 / 或 "(未配置密钥)"
[backend] model = openai-compatible:<model>@<host> (真实语义/风格判断已启用)
[backend] model = fake-model-v1 (降级: fake-model：未配置真实模型...)
```

启动顺序：读并解密 DPAPI 密钥 → 有值则用它构造模型 → 没有/解不开就显式 fake（日志与状态都写原因，不崩）。

## 2. 安全边界（已实现并有 T9 断言）

- **密钥不外泄**：不进 trace、event、agent_messages、audit report/record、日志；T9 会扫描整个 dataRoot 验证。
- **内容外发需显式确认**：没有 `OPC_MODEL_CONTENT_EGRESS_ACK=1` 时零远程请求，回退 fake 并标注降级原因。
- **端点校验**：拒绝云元数据主机（169.254.169.254 等）、链路本地、私有网段（未显式放行）、非回环明文 HTTP、URL 内嵌用户名密码。
- **失败不放行**：401/403 → `E_MODEL_UNAUTHORIZED`；429/5xx 按配置重试后失败；非 JSON / 空 choices / 结构不符 → 对应 `E_MODEL_*`，审核层转 `needs_human`。
- **不伪称语义通过**：fake 或未确认外发时，模型层 `semantic_judgement=false` 且写入 `MODEL.SEMANTIC_DISABLED` 与降级原因。
- **模型自报 pass 但无 findings** → 强制 `degraded`/`needs_human`，防止空结论被当通过。

## 3. 可审计信息

每次审核的结论里包含：

- `model`：`openai-compatible:<model>@<host>` 或 `fake-model-v1`
- 模型层 `metrics`：`semantic_judgement`、`attempts`、`prompt_sha256`、`input_sha256`、`latency_ms`、`http_status`
- 独立 `model_call` trace：端点主机、模型名、提示词/输入哈希、重试次数、token 用量

这足以回答「这次判断用了哪个模型、哪一版提示词、哪一版规则/样例」。

## 4. 设置页配置接口（backend 分片已实现）

设置页要读真实状态、保存配置、测试连接、清密钥，对应四个接口（唯一入口 `api/routes.ts`，逻辑在
`api/model-routes.ts`；契约在 `@opc-agent/shared` 的 `model-schemas.ts`）：

| 方法 | 路径 | 令牌 | 作用 |
|---|---|---|---|
| GET | `/api/model/config` | 不需要 | 返回 `ModelConfigStatus`：是否已配置/真实可用/降级原因/端点主机/最近调用/预算 |
| PUT | `/api/model/config` | **需要** | 保存非密钥配置 + 可选密钥，返回 `ModelConfigSaveOutput`（含 `apply: immediate`） |
| POST | `/api/model/test` | **需要** | 只发固定短文本 `ping` 测连通性，返回 `ModelTestResult` |
| DELETE | `/api/model/key` | **需要** | 清密钥回 fake，返回 `{cleared, status}`（`semanticJudgement=false`） |

### 4.1 密钥存储（`agents/model/config-store.ts`）

| `OPC_MODEL_KEYSTORE` | 实现 | 行为 |
|---|---|---|
| 未设置 / `dpapi` | `DpapiKeyStore` | Windows DPAPI（`DataProtectionScope.CurrentUser`）加密持久化到 `<dataRoot>/keys/model-key.bin`，**产品默认** |
| `memory` | `MemoryKeyStore` | 只在后端进程内存里，**重启即失效并自动回退 fake** |
| `env` | `EnvKeyStore` | 只读 `OPC_MODEL_API_KEY`；设置页写/清返回 `E_MODEL_KEYSTORE_READONLY`，不会假装保存成功 |

- 密钥解析优先级：环境变量 `OPC_MODEL_API_KEY`（运维显式覆盖）> DPAPI 文件。
- DPAPI 细节：固定应用 entropy `opc-agent/model-key/v1`；密文以 base64 文本存单行文件（原子写：临时文件 → rename，
  权限尽力 0600/0700）；只能被**同一 Windows 用户在同一台机器**解开。
- 调用方式：`powershell.exe -NoProfile -NonInteractive -EncodedCommand <base64 脚本>`（脚本是常量）；
  **明文只走 stdin，密文只走 stdout**，密钥与密文都不进命令行参数、不落临时明文文件。
- 失败一律显式降级，不静默：
  - 非 Windows / `powershell.exe` 缺失 → 回落进程内存，状态里 `keystoreKind=memory` +
    `keystoreDegradeReason=dpapi_unavailable: …`；
  - 密文损坏 / 换了 Windows 用户 / 迁移了数据目录 → `keystoreDegradeReason=dpapi_decrypt_failed: DPAPI 调用失败（…，HResult …）`，
    模型回退 fake，进程不崩；
  - 写盘失败 → `dpapi_persist_failed: …`，密钥只在本次进程内存（重启丢失），PUT 响应 warnings 会写明。
- 清除（`DELETE /api/model/key`）同时删除密文文件与内存副本；删不掉就报 `E_MODEL_KEYSTORE_CLEAR_FAILED`，
  绝不谎报“已清除”。

### 4.2 非密钥配置（`<dataRoot>/model-config.json`）

白名单字段：`provider / baseUrl / model / timeoutMs / maxOutputTokens / temperature / egressAck /
budgetLimitCny / pricePer1kTokensCny / updatedAt`。**不含 apiKey**；文件里若出现 `apiKey` 字段按损坏处理并拒读。
原子写（临时文件 → rename），权限尽力收到 0600。文件损坏时 fail-closed：忽略持久化配置、只用环境变量，
并在状态里通过 `configFileError` 说明原因。

### 4.3 本机一次性写令牌（`api/local-token.ts`）

后端启动时生成 32 字节随机令牌，写入 `<dataRoot>/local-token`（尽力 0600）；Electron 主进程读取后经
preload 交给 renderer，写请求放在 `x-opc-local-token` 头。进程重启即换新，旧令牌立即失效。

- 不进 `/api/health`、不写日志、不进 trace/DB。
- 缺失 → 401 `E_LOCAL_TOKEN_REQUIRED`；不匹配 → 403 `E_LOCAL_TOKEN_INVALID`。
- 威胁模型：挡“本机任意网页通过 127.0.0.1 匿名驱动设置接口”（网页读不到本地文件）；挡不住已在同一
  Windows 用户下运行的本地进程——那类进程本来就能读环境变量与后端内存。

### 4.4 预算口径（已定）与边界

- 账本（`budget_usage.cost`）记的是 **token 数**，不是金额；金额只在设置了单价时折算。
- `ModelConfigInput.pricePer1kTokensCny`（可选，0–1000 元 / 1k tokens，null=不折算）：
  - 设置后 `budgetUsedCny = 当日 tokens ÷ 1000 × 单价`，**四舍五入到分**（如 200 tokens × 12.5 元/1k = 2.5 元；
    200 tokens × 0.03 元/1k = 0.006 → 0.01 元）；
  - 未设置时 `budgetUsedCny = null`，`budgetUsedTokens` 照常返回，`budgetNote` 写“未设置单价，仅显示 token 用量”。
- `budgetLimitCny` 是**硬阻断**上限（owner 拍板 D2）：同时设置了单价时，
  `当日已用人民币 >= 上限` → 下一次**模型调用直接拒绝**并返回 `E_BUDGET_EXHAUSTED`，
  不发任何远程请求、也不静默降级成 fake（降级会让人以为还在跑）。
  - 阻断位置：模型 HTTP 传输层（`agents/model/openai-compatible.ts` 与 `runtime/agent-model.ts`），
    所以内容生产、审核、Agent 运行、设置页「测试连接」四条路径都被同一处拦住；
  - **唯一窄口子（owner 拍板）**：阻断期仍允许 `POST /api/model/test` 做排障探测，条件是
    `skipBudgetGuard === true` **且** `guardPurpose === 'connection_test'` 同时成立（缺一即拒绝，fail-closed）；
    该路径强制只发固定文本 `ping`、`max_tokens ≤ 16`、超时 `≤ 15s`，且每次放行都写
    `audit_log.action='model.call.blocked_bypass'`（含已用/上限/用途/端点主机/探测上限）+
    `platform_events.model.call.blocked_bypass`；`budgetBlocked` 保持 true，说明里注明
    「测试连接为排障用途，不计入正常调用」。内容生产/审核/Agent 运行**没有**这个开关（`runtime/agent-model.ts` 里根本不带该字段）；
  - 每次阻断写一条 `audit_log`（`action=model.call.blocked`，含已用/上限/单价/tokens/端点主机，不含密钥）
    与一条 `platform_events.model.call.blocked`；
  - 状态里 `budgetBlocked=true`，`budgetNote` 给出「已用 X / 上限 Y」与解除方式（调高上限或清空单价）；
  - **没设单价时不阻断**（账本只有 token，无法比较金额），只显示 token 用量。
- 最近调用时间取自现有 `traces(tool='model_call')` 与 `budget_usage`，未新建表。
- **DPAPI 的可迁移性（已定 D1：不做导出/导入）**：密文绑定 Windows 用户 + 机器。换用户、换机器、
  重置系统凭据，密文都解不开，**必须重新填写一次 Key**（会显式降级 fake 并给出 `dpapi_decrypt_failed`
  原因，不会崩、不会静默）。不做导出的理由：受 DPAPI 保护的导出要么让用户自己保管一段可导出密钥
  （等于把密钥搬回明文体系），要么引入口令派生（扩大攻击面），收益只是省一次粘贴。
- **威胁模型（已定 D3）**：DPAPI `CurrentUser` 防的是**磁盘泄露与跨用户/跨机器读取**；
  它**不防**“已经能在该 Windows 用户下执行进程”的攻击者——那种能力本来就能读环境变量、后端内存与解密结果。
  更强的边界（每次启动输入口令派生密钥）会让每次启动都要人工输入，对目标客户（3-20 人小团队、老板自己用）不划算。

## 5. 回归

```bash
# T9：真实模型链（自起隔离后端 + 127.0.0.1 桩端点，不依赖外部 Key 与常驻后端）
node --import tsx scripts/smoke-t9.mjs

# 设置页模型配置：状态/保存/测试连接/清密钥/令牌/Origin/重启/密钥扫描（自起隔离后端 + 桩端点）
node --import tsx scripts/smoke-model-config.mjs
```

T9 用本机 `127.0.0.1` 桩端点做真实 HTTP 调用，覆盖：正常链、模型打回、空证据、坏 JSON、401、5xx 重试、未确认外发、端点安全策略、fake 基线、密钥不落盘。

**注意**：桩端点验证的是协议与安全边界，不能替代真实模型的内容质量评估。真实模型的质量结论仍需用户提供 Key 与规则/样例后单独验收。
