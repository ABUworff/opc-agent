/** 通用 Agent 聊天/工具调用模型网关；与旧 plan/audit 专用适配器分离。 */
import undici from 'undici';
import type { RemoteModelConfig } from '../agents/model/config.js';
import { assertModelBudgetAllows } from '../agents/model/budget-guard.js';

export interface ChatToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: object;
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface AgentModelResponse {
  message: ChatMessage;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
  raw?: unknown;
}

export interface AgentModel {
  complete(messages: ChatMessage[], tools: ChatToolDefinition[]): Promise<AgentModelResponse>;
  identity: string;
}

export type AgentModelTransport = (options: {
  url: string; headers: Record<string, string>; body: string; timeoutMs: number;
  /**
   * 取消信号（可选，旧调用方不传即保持原行为）。
   * 超时/取消时必须靠它真正打断底层连接：只 reject 上层 promise 会让 undici 把请求跑到底。
   */
  signal?: AbortSignal;
}) => Promise<{ status: number; body: string }>;

export function createAgentModelTransport(): AgentModelTransport {
  const { Agent, request } = undici as typeof import('undici');
  return async ({ url, headers, body, timeoutMs, signal }) => {
    // 预算硬阻断：Agent 运行循环的模型调用同样在发请求前被拦住（不静默降级成 fake）。
    // 这里不传预算跳过开关（AgentModelTransport 类型里也没有该字段）：排障口子只开在连接测试那一条路径上。
    assertModelBudgetAllows({ endpointHost: hostOf(url), purpose: 'agent_tool_loop' });
    // 每次请求一个独立 dispatcher，并在结束后无条件回收。
    // 复用同一个长生命周期 Agent 且不 close，会在超时/取消后继续占着 socket 与句柄；
    // destroy() 会强制关掉本次请求的残留连接（含 keep-alive 空闲连接）。
    const dispatcher = new Agent({ connect: { timeout: 10_000 }, headersTimeout: 120_000, bodyTimeout: 120_000 });
    try {
      const res = await request(url, {
        method: 'POST', headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        body, dispatcher, headersTimeout: timeoutMs, bodyTimeout: timeoutMs, signal,
      });
      return { status: res.statusCode, body: await res.body.text() };
    } finally {
      // 成功 / 失败 / 超时 / 取消四条路径都必须走到这里，不能只覆盖成功路径。
      await dispatcher.destroy().catch(() => {});
    }
  };
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

export class OpenAiAgentModel implements AgentModel {
  readonly identity: string;
  constructor(private readonly config: RemoteModelConfig, private readonly transport = createAgentModelTransport()) {
    this.identity = `openai-tool-loop:${config.model}@${config.endpointHost}`;
  }

  async complete(messages: ChatMessage[], tools: ChatToolDefinition[]): Promise<AgentModelResponse> {
    const body = JSON.stringify({
      model: this.config.model,
      temperature: this.config.temperature,
      max_tokens: this.config.maxOutputTokens,
      messages,
      tools: tools.length ? tools : undefined,
      tool_choice: tools.length ? 'auto' : undefined,
    });
    const res = await this.send(body);
    if (res.status === 401 || res.status === 403) {
      throw new Error(`E_MODEL_UNAUTHORIZED: 模型端点拒绝鉴权（HTTP ${res.status}）；密钥未写入记录`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`E_MODEL_HTTP_ERROR: 模型端点返回 HTTP ${res.status}`);
    }
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(res.body) as Record<string, unknown>; }
    catch { throw new Error('E_MODEL_INVALID_JSON: 模型响应不是合法 JSON'); }
    const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
    const first = choices?.[0];
    const message = first?.message as ChatMessage | undefined;
    if (!message || typeof message !== 'object') throw new Error('E_MODEL_RESPONSE_INVALID: 缺少 choices[0].message');
    const usageRaw = parsed.usage as Record<string, number> | undefined;
    return {
      message,
      usage: usageRaw ? {
        prompt_tokens: Number(usageRaw.prompt_tokens ?? 0),
        completion_tokens: Number(usageRaw.completion_tokens ?? 0),
        total_tokens: Number(usageRaw.total_tokens ?? 0),
      } : null,
    };
  }

  /**
   * 传输层统一出口：把“超时”“连接失败”归类成可读错误码。
   * undici 的 headersTimeout/bodyTimeout 是 dispatcher 级配置，按请求传入并不保证生效
   * （实测配置 150ms 时端点 900ms 才返回仍被当作成功），因此这里显式 race 配置的 timeoutMs。
   * 超时必须真正打断底层请求：先 abort 再 reject——只 reject 上层 promise 的话，
   * undici 会继续把请求跑到底，慢端点/挂死端点会一直占着 socket（§19.4-3）。
   */
  private async send(body: string): Promise<{ status: number; body: string }> {
    const timeoutMs = this.config.timeoutMs;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const onTimeout = (): Error => {
      timedOut = true;
      const error = new Error(`E_MODEL_TIMEOUT: 模型端点超过 ${timeoutMs}ms 未响应`);
      // abort 先于 reject：底层连接必须先被终止，否则上层失败但请求仍在跑。
      controller.abort(error);
      return error;
    };
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        this.transport({
          url: this.config.endpoint,
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            'content-type': 'application/json', accept: 'application/json',
          },
          body, timeoutMs, signal: controller.signal,
        }),
        timeout,
      ]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (timedOut || message.startsWith('E_MODEL_TIMEOUT')) throw err;
      throw new Error(`E_MODEL_TRANSPORT_FAILED: 模型端点不可用（${message.slice(0, 200)}）`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** 不支持原生 tool calling 的端点：要求严格 JSON，再归一化为同一消息结构。 */
export class JsonFallbackAgentModel implements AgentModel {
  readonly identity: string;
  constructor(private readonly delegate: AgentModel) {
    this.identity = `${delegate.identity}:json-fallback`;
  }
  async complete(messages: ChatMessage[], tools: ChatToolDefinition[]): Promise<AgentModelResponse> {
    const instruction = {
      role: 'system' as const,
      content: '你当前模型不支持原生 tool_calls。只输出一个 JSON 对象：'
        + '{"content":string|null,"tool_calls":[{"name":string,"arguments":object}]}。'
        + '无工具调用时 tool_calls 为空数组；禁止 Markdown 代码块或额外解释。',
    };
    const response = await this.delegate.complete([instruction, ...messages], []);
    const text = response.message.content ?? '';
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as Record<string, unknown>;
    } catch { throw new Error('E_TOOL_CALL_JSON_INVALID: 兜底模型未返回严格 JSON'); }
    const calls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
    return {
      ...response,
      message: {
        role: 'assistant', content: typeof parsed.content === 'string' ? parsed.content : null,
        tool_calls: calls.map((c, i) => {
          const call = c as { name?: unknown; arguments?: unknown; id?: unknown };
          if (typeof call.name !== 'string') throw new Error('E_TOOL_CALL_INVALID: tool_calls[].name 缺失');
          return {
            id: typeof call.id === 'string' ? call.id : `fallback_${Date.now()}_${i}`,
            type: 'function',
            function: {
              name: call.name,
              arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
            },
          };
        }),
      },
    };
  }
}
