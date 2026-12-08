export type ModelPreset = {
  label: string
  baseUrl: string
  model: string
  docs: string
  note?: string
}

/**
 * 厂商预设（第一层选择）。
 *
 * 设计原则（对齐 AstrBot / Kimi 的做法）：
 * - 用户先选「厂商」，厂商的 baseUrl 是固定的、由官方文档确定；
 * - 选完厂商后，用当前 Key 调 `{baseUrl}/models` 拉取该账号**实际可用**的模型列表；
 * - 模型 ID 不写死在客户端——厂商发新模型（如 Kimi K3 → K3.1 Pro）不需要改版本；
 * - 拉取失败（厂商不提供 /models、Key 无权限、网络失败）时，用 fallback 兜底并允许手填。
 *
 * 全部 base_url 来自各家官方文档（2026-11-26 核对）。
 */
export type ProviderPreset = {
  id: string
  label: string
  baseUrl: string
  docs: string
  /** 拉取 /models 失败时的兜底模型 ID，按官方当前旗舰在前 */
  fallback: string[]
  note?: string
  /** 该厂商是否已知不支持 GET /models（仍需 fallback 或手填） */
  noModelsEndpoint?: boolean
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', docs: 'https://api-docs.deepseek.com/quick_start/pricing', fallback: ['deepseek-v4-pro', 'deepseek-v4-flash'], note: '旧名 deepseek-chat/reasoner 已弃用' },
  { id: 'moonshot', label: 'Kimi / Moonshot', baseUrl: 'https://api.moonshot.cn/v1', docs: 'https://www.kimi.com/resources/chat-completion-api', fallback: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'], note: 'K3.1 Pro 强制思考，reasoning_effort=low/high/max，1M 上下文' },
  { id: 'stepfun', label: '阶跃星辰', baseUrl: 'https://api.stepfun.com/v1', docs: 'https://platform.stepfun.com/docs/zh/guides/developer/openai', fallback: ['step-5-preview', 'step-3.7-flash'], note: '1M 上下文，三档推理强度' },
  { id: 'hunyuan', label: '腾讯混元', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', docs: 'https://cloud.tencent.cn/document/product/589/111007', fallback: ['hunyuan-turbos-latest', 'hunyuan-2.0-thinking-20251109'] },
  { id: 'volcengine', label: '火山方舟 · 豆包 Seed', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', docs: 'https://www.volcengine.com/docs/82379/1330626', fallback: ['doubao-seed-2-1-pro-260915'], note: 'thinking 走 extra_body；部分接入点需用 endpoint id' },
  { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', docs: 'https://docs.bigmodel.cn/cn/guide/develop/http/introduction.md', fallback: ['glm-5.3', 'glm-4.7', 'glm-4.5-air'] },
  { id: 'mimo', label: '小米 MiMo', baseUrl: 'https://api.xiaomimimo.com/v1', docs: 'https://platform.xiaomimimo.com/docs/zh-CN/quick-start/first-api-call', fallback: ['mimo-v2.5-pro'], note: '推理输出在 reasoning_content' },
  { id: 'minimax', label: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', docs: 'https://platform.minimax.net.cn/docs/api-reference/api-overview', fallback: ['MiniMax-M3', 'MiniMax-M2.7'], note: '国内 api.minimaxi.com，国际 api.minimax.io（账号独立）' },
  { id: 'qwen', label: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', docs: 'https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions', fallback: ['qwen4-max', 'qwen3.8-max', 'qwen3.7-plus'] },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', docs: 'https://platform.openai.com/docs/api-reference', fallback: ['gpt-5.1', 'gpt-4o-mini'] },
  { id: 'ollama', label: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', docs: 'https://docs.ollama.com/openai', fallback: ['qwen2.5:7b'], note: 'GET /api/tags 亦可列出本地模型' },
  { id: 'custom', label: '自定义端点', baseUrl: '', docs: '', fallback: [], note: '手填 baseUrl + 模型 ID（OpenAI 兼容）' }
]

/**
 * 运行时拉取到的模型列表项。由主进程 `models:list` action 返回。
 * source='live' 表示来自 GET {baseUrl}/models；source='fallback' 表示厂商没返回可用列表。
 */
export type ListedModel = {
  id: string
  ownedBy?: string
  source: 'live' | 'fallback'
}

/**
 * MODEL_PRESETS 是「扁平兜底清单」，由 PROVIDER_PRESETS.fallback 展开而来。
 * 保留它是为了兼容现有 DocPane / Settings 的直接遍历（编译不破坏）。
 * 新 UI 应先选厂商 → 调 models:list 拉实时列表 → 只在失败时回退到这里。
 */
export const MODEL_PRESETS: ModelPreset[] = PROVIDER_PRESETS.flatMap((p) =>
  p.fallback.map((m) => ({
    label: `${p.label} ${m}`,
    baseUrl: p.baseUrl,
    model: m,
    docs: p.docs,
    note: p.note
  }))
).filter((p) => p.baseUrl)

export const providerOfModel = (model: string, baseUrl: string): ProviderPreset | undefined =>
  PROVIDER_PRESETS.find((p) => p.baseUrl === baseUrl) ?? PROVIDER_PRESETS.find((p) => p.fallback.includes(model))
