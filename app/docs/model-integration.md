# 真实模型接入说明（T9）

本文件说明如何把 fake-model 换成真实 OpenAI 兼容模型，以及系统在未配置/配置错误时的行为。
所有密钥只从环境变量读取，不写盘、不进 trace/事件/审核记录。

## 1. 最小配置

| 环境变量 | 必填 | 说明 |
|---|---|---|
| `OPC_MODEL_BASE_URL` | 是 | 端点根地址或完整 `/chat/completions` 地址，如 `https://api.example.com/v1` |
| `OPC_MODEL_API_KEY` | 是 | 仅进 `Authorization: Bearer`，不会出现在任何记录中 |
| `OPC_MODEL_NAME` | 是 | 模型名，写入审核结论与 trace |
| `OPC_MODEL_CONTENT_EGRESS_ACK` | 是 | 必须显式为 `1`，确认允许把方案/产物/规则/样例发送到远程端点 |

可选：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `OPC_MODEL_TIMEOUT_MS` | 60000 | 单次请求超时（1000–300000） |
| `OPC_MODEL_MAX_OUTPUT_TOKENS` | 1500 | 输出上限（128–16000） |
| `OPC_MODEL_TEMPERATURE` | 0 | 0–2；内容生产建议低温度 |
| `OPC_MODEL_JSON_MODE` | 1 | 传 `response_format: json_object`；端点不支持时设 0 |
| `OPC_MODEL_MAX_RETRIES` | 2 | 仅对 429/5xx/网络错误重试（0–3） |
| `OPC_MODEL_ALLOW_PRIVATE_NETWORK` | 未设 | 私有网段端点需设 `1` |
| `OPC_MODEL_ALLOW_INSECURE_HTTP` | 未设 | 非回环明文 HTTP 需设 `1`（不建议） |

启动日志会明确打印当前模型：

```
[backend] model = openai-compatible:<model>@<host> (真实语义/风格判断已启用)
[backend] model = fake-model-v1 (降级: fake-model：未配置真实模型...)
```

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

## 4. 回归

```bash
# 需要真实后端在 4317（T9 自己起隔离后端与桩端点，不依赖它）
node scripts/smoke-t9.mjs
```

T9 用本机 `127.0.0.1` 桩端点做真实 HTTP 调用，覆盖：正常链、模型打回、空证据、坏 JSON、401、5xx 重试、未确认外发、端点安全策略、fake 基线、密钥不落盘。

**注意**：桩端点验证的是协议与安全边界，不能替代真实模型的内容质量评估。真实模型的质量结论仍需用户提供 Key 与规则/样例后单独验收。
