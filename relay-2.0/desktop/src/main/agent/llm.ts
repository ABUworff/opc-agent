import { contextLengthSupportOf, REASONING_WIRE, type LlmConfig, type ReasoningEffort } from '../../shared/agent'

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

export type LlmUsage = {
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  ttftMs: number
  /** 九-2.2：实际生效的思考强度；服务商不支持时为 unsupported（静默降级） */
  reasoningEffort?: ReasoningEffort | 'unsupported'
}

export type LlmErrorCode =
  | 'NO_KEY'
  | 'AUTH'
  | 'RATE'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'SERVER'
  | 'BAD_RESPONSE'

export class LlmError extends Error {
  constructor(
    public code: LlmErrorCode,
    message: string,
    public retryable = false
  ) {
    super(message)
    this.name = 'LlmError'
  }
}

function endpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (!base) throw new LlmError('BAD_RESPONSE', 'Base URL 为空')
  if (/\/(chat\/completions|completions)$/i.test(base)) return base
  return `${base}/chat/completions`
}

/** 从可能带围栏或前后缀的输出里取出一个 JSON 对象 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const body = fenced ? fenced[1].trim() : trimmed
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) throw new LlmError('BAD_RESPONSE', '模型输出里没有 JSON 对象')
  const slice = body.slice(start, end + 1)
  try {
    return JSON.parse(slice)
  } catch (err) {
    throw new LlmError('BAD_RESPONSE', `JSON 解析失败：${(err as Error).message}`)
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/**
 * OpenAI 兼容的 chat/completions 调用。
 * 不绑定任何厂商：baseUrl 指向 DeepSeek / OpenAI / 任意兼容端点即可。
 */
export async function chatCompletion(
  cfg: LlmConfig,
  messages: ChatMessage[],
  opts: { json?: boolean; signal?: AbortSignal; stream?: boolean } = {}
): Promise<{ content: string; usage: LlmUsage }> {
  if (!cfg.apiKey.trim()) {
    throw new LlmError('NO_KEY', '还没有配置模型密钥，请先在设置里填写')
  }

  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    temperature: cfg.temperature,
    max_tokens: cfg.maxTokens,
    stream: opts.stream === true
  }
  if (opts.stream) body.stream_options = { include_usage: true }
  if (opts.json) body.response_format = { type: 'json_object' }

  // 上下文长度：只在明确支持的服务端发，避免被严格端点当非法字段拒绝
  const ctxKind = contextLengthSupportOf(cfg.baseUrl)
  if (ctxKind === 'context_length') body.context_length = cfg.contextLength
  else if (ctxKind === 'context_management') body.context_management = { max_input_tokens: cfg.contextLength }

  // 思考强度：不再按 chat/reasoner 分档特判，统一先尝试 reasoning_effort；
  // 服务商不支持时在 catch 里静默摘掉字段重试，并把实际值记成 unsupported。
  const effort = cfg.reasoningEffort
  let appliedEffort: LlmUsage['reasoningEffort'] = effort
  const wireEffort = REASONING_WIRE[effort] ?? null
  if (wireEffort) body.reasoning_effort = wireEffort

  let lastError: LlmError | null = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs)
    const onAbort = () => controller.abort()
    opts.signal?.addEventListener('abort', onAbort)

    try {
      const reqStart = Date.now()
      const res = await fetch(endpoint(cfg.baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      })

      if (res.status === 401 || res.status === 403) {
        const text = await res.text().catch(() => '')
        throw new LlmError('AUTH', `鉴权失败（${res.status}）：检查 API Key 与 Base URL${text ? ` · ${text.slice(0, 160)}` : ''}`)
      }
      if (res.status === 429) {
        throw new LlmError('RATE', '请求被限流（429），请稍后重试', true)
      }
      if (res.status >= 500) {
        throw new LlmError('SERVER', `模型服务错误（${res.status}）`, true)
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new LlmError('BAD_RESPONSE', `请求失败（${res.status}）：${text.slice(0, 200)}`)
      }

      const ctype = res.headers.get('content-type') ?? ''
      if (ctype.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let content = ''
        let ttftMs = 0
        const usage = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed.startsWith('data:')) continue
            const payload = trimmed.slice(5).trim()
            if (!payload || payload === '[DONE]') continue
            try {
              const chunk = JSON.parse(payload) as {
                choices?: { delta?: { content?: string } }[]
                usage?: {
                  prompt_tokens?: number
                  completion_tokens?: number
                  prompt_cache_hit_tokens?: number
                  prompt_tokens_details?: { cached_tokens?: number }
                  cache_read_input_tokens?: number
                  cache_creation_input_tokens?: number
                }
              }
              const delta = chunk.choices?.[0]?.delta?.content
              if (delta) {
                if (!ttftMs) ttftMs = Date.now() - reqStart
                content += delta
              }
              if (chunk.usage) {
                usage.promptTokens = chunk.usage.prompt_tokens ?? usage.promptTokens
                usage.completionTokens = chunk.usage.completion_tokens ?? usage.completionTokens
                usage.cacheReadTokens =
                  chunk.usage.prompt_tokens_details?.cached_tokens ??
                  chunk.usage.prompt_cache_hit_tokens ??
                  chunk.usage.cache_read_input_tokens ??
                  usage.cacheReadTokens
                usage.cacheWriteTokens =
                  chunk.usage.cache_creation_input_tokens ?? usage.cacheWriteTokens
              }
            } catch {
              // 跳过无法解析的 SSE 片段
            }
          }
        }
        if (!content.trim()) throw new LlmError('BAD_RESPONSE', '流式返回了空内容', true)
        return { content, usage: { ...usage, ttftMs, reasoningEffort: appliedEffort } }
      }

      const data = (await res.json()) as {
        choices?: { message?: { content?: string } }[]
        usage?: {
          prompt_tokens?: number
          completion_tokens?: number
          prompt_cache_hit_tokens?: number
          prompt_cache_miss_tokens?: number
          prompt_tokens_details?: { cached_tokens?: number }
          cache_creation_input_tokens?: number
          cache_read_input_tokens?: number
        }
      }
      const content = data.choices?.[0]?.message?.content
      if (!content || !content.trim()) {
        throw new LlmError('BAD_RESPONSE', '模型返回了空内容', true)
      }
      const u = data.usage ?? {}
      return {
        content,
        usage: {
          promptTokens: u.prompt_tokens ?? 0,
          completionTokens: u.completion_tokens ?? 0,
          cacheReadTokens: u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens ?? 0,
          cacheWriteTokens: u.cache_creation_input_tokens ?? u.prompt_cache_miss_tokens ?? 0,
          ttftMs: 0,
          reasoningEffort: appliedEffort
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // 九-2.2：reasoning_effort 被服务商拒绝时静默降级，不打扰用户，也不改配置
      if (
        err instanceof LlmError &&
        err.code === 'BAD_RESPONSE' &&
        appliedEffort !== 'unsupported' &&
        'reasoning_effort' in body &&
        /reasoning_effort|unsupported|unknown.{0,20}(param|field)|invalid.{0,20}param/i.test(msg)
      ) {
        delete (body as Record<string, unknown>).reasoning_effort
        appliedEffort = 'unsupported'
        attempt -= 1
        continue
      }
      if (err instanceof LlmError) {
        lastError = err
        if (!err.retryable) throw err
      } else if ((err as Error).name === 'AbortError') {
        lastError = new LlmError('TIMEOUT', `请求超过 ${cfg.timeoutMs}ms 未返回`)
        throw lastError
      } else {
        lastError = new LlmError('NETWORK', `网络错误：${(err as Error).message}`, true)
      }
      if (attempt < 2) await sleep(600 * (attempt + 1))
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
  }

  throw lastError ?? new LlmError('NETWORK', '请求失败')
}

/** 设置面板的"测试连接"：只发一条最小请求，不产生副作用 */
export async function testConnection(cfg: LlmConfig): Promise<{ ok: boolean; message: string; model?: string }> {
  try {
    const res = await chatCompletion(
      { ...cfg, maxTokens: 16, timeoutMs: 20000 },
      [
        { role: 'system', content: '你是一个连通性测试端点，只回复 OK。' },
        { role: 'user', content: 'ping' }
      ]
    )
    return { ok: true, message: `连接成功 · 模型 ${cfg.model} · 回复「${res.content.trim().slice(0, 20)}」`, model: cfg.model }
  } catch (err) {
    const e = err as LlmError
    return { ok: false, message: `${e.code ?? 'ERROR'}：${e.message}` }
  }
}
