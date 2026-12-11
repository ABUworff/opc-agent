/**
 * OpenAI 兼容模型适配器（真实语义/风格判断）。
 *
 * 约束：
 * - 只用显式引入并锁定的 undici 8.14.1，不裸用全局 fetch（红线 §7-7）。
 * - 密钥只进 Authorization 头；错误信息、trace、审核结论都不含密钥与请求头。
 * - 输出必须是严格 JSON；解析失败或结构不符一律按该层 degraded（转人工），
 *   不静默放行。
 * - 提示词模板与规则/样例内容哈希随结果返回，便于证明“用哪一版判断的”。
 */
// undici 是 CJS 包：用默认导入再解构，既能在 esbuild bundle 中工作，
// 也能在“external + pkg 快照内 require”场景下保持命名导出兼容。
import undici from 'undici';
import crypto from 'node:crypto';
import type {
  AuditFinding, MarketingPlan, DispatchTask, AuditLayerStatus,
} from '@opc-agent/shared';
import type { AuditModelDecision, AuditModelInput, ModelAdapter } from '../fake-model.js';
import type { RemoteModelConfig } from './config.js';
import { assertModelBudgetAllows } from './budget-guard.js';

export interface ModelCallTrace {
  /** 仅主机名，不含路径/查询串/密钥 */
  endpoint_host: string;
  model: string;
  prompt_sha256: string;
  input_sha256: string;
  attempts: number;
  latency_ms: number;
  ok: boolean;
  error_code: string | null;
  http_status: number | null;
  /** 模型自报的用量；端点不返回时为 null */
  usage: { prompt_tokens?: number; completion_tokens?: number } | null;
}

export interface ModelAdapterResult<T> {
  value: T;
  trace: ModelCallTrace;
}

export interface ModelDecisionWithTrace {
  decision: AuditModelDecision;
  trace: ModelCallTrace;
}

const PROMPT_VERSION = 'opc-model-v1';
const MAX_INPUT_CHARS = 60_000;
const JSON_RESPONSE_HINT = '只输出一个 JSON 对象，不要 Markdown 代码块，不要解释文字。';

/**
 * 外部可注入的 HTTP 发送器，便于用本地桩服务做真实回归。
 *
 * 预算绕过的两个字段是**窄口子**：只有连接测试（`connection-test.ts`）会传，
 * 而且 `skipBudgetGuard` 只有在 `guardPurpose === 'connection_test'` 时才被承认
 * （见 `budget-guard.assertModelBudgetAllows`）。内容生产/审核/Agent 运行三条路径
 * 既不传这两个字段，也无法从请求体/外部输入里把它们带进来。
 */
export type HttpTransport = (options: {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  /** 取消信号（可选）：超时必须真正打断底层连接，而不只是让上层 promise reject。 */
  signal?: AbortSignal;
  skipBudgetGuard?: boolean;
  guardPurpose?: 'connection_test';
}) => Promise<{ status: number; body: string }>;

/**
 * 骨架是 master 的 per-request dispatcher（§19.4-3 泄漏修复），不是常驻单实例 Agent。
 *
 * 因此**没有 `close()`**：每次请求结束（成功/失败/超时/取消四条路径的 finally）都会
 * `dispatcher.destroy()` 强制释放，本来就不存在需要显式关闭的常驻连接池；
 * 留一个空实现的 close() 只会误导后来的人以为这里有资源要管。
 */
export function createUndiciTransport(): HttpTransport {
  const { Agent, request } = undici as typeof import('undici');
  return async ({ url, headers, body, timeoutMs, signal, skipBudgetGuard, guardPurpose }) => {
    // 预算硬阻断：最后一道门放在发出请求之前（内容生产/审核/连接测试共用这条传输）。
    // 只有 skipBudgetGuard=true 且 purpose 恰好是 connection_test 时才允许放行（并在 guard 里留审计）；
    // 先判预算再建 dispatcher：被拒的调用连一个连接池对象都不该创建。
    assertModelBudgetAllows({
      endpointHost: hostOf(url),
      purpose: guardPurpose === 'connection_test' ? 'connection_test' : 'openai-compatible',
      skipBudgetGuard: skipBudgetGuard === true,
      // 只有走排障口子时才解析请求体里的 max_tokens（给审计留“口子有多窄”的证据）。
      probe: skipBudgetGuard === true ? { maxOutputTokens: probeMaxTokensOf(body), timeoutMs } : undefined,
    });
    // 每次调用一个独立 dispatcher，结束后无条件回收：复用长生命周期 Agent 又不 close
    // 时，超时/取消后的 socket 会一直挂着（§19.4-3）。
    const dispatcher = new Agent({
      connect: { timeout: 10_000 },
      headersTimeout: 120_000,
      bodyTimeout: 120_000,
    });
    try {
      const res = await request(url, {
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        body,
        dispatcher,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
        signal,
      });
      const text = await res.body.text();
      return { status: res.statusCode, body: text };
    } finally {
      // 成功 / 失败 / 超时 / 取消四条路径都必须释放；destroy 是强制的，close 会等残留请求。
      await dispatcher.destroy().catch(() => {});
    }
  };
}

class ModelCallError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus: number | null = null) {
    // 错误码写进 message：队列/trace/agent 消息只透传 message，不能丢掉分类。
    super(`${code}: ${message}`);
    this.name = 'ModelCallError';
  }
}

export class OpenAiCompatibleModel implements ModelAdapter {
  private readonly transport: HttpTransport;

  constructor(
    private readonly config: RemoteModelConfig,
    transport: HttpTransport = createUndiciTransport(),
  ) {
    this.transport = transport;
  }

  get identity(): string {
    return `openai-compatible:${this.config.model}@${this.config.endpointHost}`;
  }

  hasSemanticJudgement(): boolean {
    return true;
  }

  async generatePlan(clientName: string, channel: string, intent: string): Promise<MarketingPlan> {
    const prompt = buildPlanPrompt(clientName, channel, intent);
    const raw = await this.complete(prompt, 'plan');
    const plan = normalizePlan(raw.json, { clientName, channel, intent });
    return plan;
  }

  async dispatchTasks(plan: MarketingPlan): Promise<DispatchTask[]> {
    const prompt = buildDispatchPrompt(plan);
    const raw = await this.complete(prompt, 'dispatch');
    return normalizeTasks(raw.json, plan);
  }

  async generateArtifact(task: DispatchTask, plan: MarketingPlan): Promise<string> {
    const prompt = buildArtifactPrompt(task, plan);
    const raw = await this.complete(prompt, 'artifact');
    const content = typeof raw.json.content === 'string' ? raw.json.content : '';
    if (!content.trim()) throw new ModelCallError('E_MODEL_OUTPUT_EMPTY', '模型未返回产物正文');
    return content.trim() + '\n';
  }

  /** 语义/风格审核：失败必须显式降级，不能把“调用失败”当成通过。 */
  async auditWithTrace(input: AuditModelInput): Promise<ModelDecisionWithTrace> {
    const started = performance.now();
    const prompt = buildAuditPrompt(input);
    const promptHash = sha256(prompt);
    const inputHash = sha256(canonicalJson(input));
    try {
      const { json, trace } = await this.complete(prompt, 'audit', {
        promptSha256: promptHash,
        inputSha256: inputHash,
      });
      const decision = normalizeAuditDecision(json);
      return { decision, trace: { ...trace, latency_ms: Math.round(performance.now() - started) } };
    } catch (err) {
      if (err instanceof ModelCallError) throw err;
      throw new ModelCallError('E_MODEL_CALL_FAILED', err instanceof Error ? err.message : String(err));
    }
  }

  async audit(input: AuditModelInput): Promise<AuditModelDecision> {
    return (await this.auditWithTrace(input)).decision;
  }

  private async complete(
    prompt: string,
    purpose: 'plan' | 'dispatch' | 'artifact' | 'audit',
    hashes?: { promptSha256: string; inputSha256: string },
  ): Promise<{ json: Record<string, unknown>; trace: ModelCallTrace }> {
    const body = JSON.stringify({
      model: this.config.model,
      temperature: this.config.temperature,
      max_tokens: this.config.maxOutputTokens,
      ...(this.config.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `${prompt}\n\n${JSON_RESPONSE_HINT}` },
      ],
      // 非标准字段：多数兼容端点会忽略；显式带上只用于排障，不含敏感内容。
      metadata: { prompt_version: PROMPT_VERSION, purpose },
    });

    const started = performance.now();
    let attempt = 0;
    let lastCode = 'E_MODEL_CALL_FAILED';
    let lastStatus: number | null = null;
    while (attempt <= this.config.maxRetries) {
      attempt++;
      try {
        const res = await this.sendWithTimeout(body);
        lastStatus = res.status;
        if (res.status === 429 || res.status >= 500) {
          lastCode = res.status === 429 ? 'E_MODEL_RATE_LIMITED' : 'E_MODEL_SERVER_ERROR';
          if (attempt <= this.config.maxRetries) { await sleep(backoff(attempt)); continue; }
          throw new ModelCallError(lastCode, `模型端点返回 HTTP ${res.status}`, res.status);
        }
        if (res.status === 401 || res.status === 403) {
          throw new ModelCallError('E_MODEL_UNAUTHORIZED', `模型端点拒绝鉴权（HTTP ${res.status}）；密钥未写入任何记录`, res.status);
        }
        if (res.status < 200 || res.status >= 300) {
          throw new ModelCallError('E_MODEL_HTTP_ERROR', `模型端点返回 HTTP ${res.status}`, res.status);
        }
        const parsed = parseCompletion(res.body);
        return {
          json: parsed.json,
          trace: {
            endpoint_host: this.config.endpointHost,
            model: this.config.model,
            prompt_sha256: hashes?.promptSha256 ?? sha256(prompt),
            input_sha256: hashes?.inputSha256 ?? '',
            attempts: attempt,
            latency_ms: Math.round(performance.now() - started),
            ok: true,
            error_code: null,
            http_status: res.status,
            usage: parsed.usage,
          },
        };
      } catch (err) {
        // 预算硬阻断来自 transport（发请求之前就拒绝）：不是网络错误、不该重试，也不该被改写成
        // E_MODEL_NETWORK —— 必须原样抛给调用方，错误码才是 E_BUDGET_EXHAUSTED。
        if (err instanceof Error && err.message.startsWith('E_BUDGET_EXHAUSTED')) throw err;
        if (err instanceof ModelCallError && err.code !== 'E_MODEL_RATE_LIMITED' && err.code !== 'E_MODEL_SERVER_ERROR') throw err;
        lastCode = err instanceof ModelCallError ? err.code : 'E_MODEL_NETWORK';
        if (attempt > this.config.maxRetries) {
          throw new ModelCallError(lastCode, err instanceof Error ? err.message : String(err), lastStatus);
        }
        await sleep(backoff(attempt));
      }
    }
    throw new ModelCallError(lastCode, '模型调用重试耗尽', lastStatus);
  }

  /**
   * 单次 HTTP 传输：timeoutMs 到点先 abort 再失败。
   * undici 的 headersTimeout 不能当作唯一防线（按请求传入不保证生效）；只 reject 上层
   * promise 又会让底层请求继续跑到底，慢端点因此一直占 socket。
   */
  private async sendWithTimeout(body: string): Promise<{ status: number; body: string }> {
    const controller = new AbortController();
    const timeoutMs = this.config.timeoutMs;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new ModelCallError('E_MODEL_TIMEOUT', `模型端点超过 ${timeoutMs}ms 未响应`);
        // abort 先于 reject：底层连接必须先被终止，否则上层失败但请求仍在跑。
        controller.abort(error);
        reject(error);
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        this.transport({
          url: this.config.endpoint,
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body,
          timeoutMs,
          signal: controller.signal,
        }),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

const SYSTEM_PROMPT = [
  '你是 OPC Agent 的内容生产与质检模型。',
  '严格遵守调用方给出的规则、样例与边界；不得编造来源、报价或收益承诺。',
  '只输出符合要求的 JSON；不要输出解释、免责声明或 Markdown 代码块。',
].join('\n');

function buildPlanPrompt(clientName: string, channel: string, intent: string): string {
  return [
    '为一位新客户生成营销方案 JSON。',
    `客户：${clip(clientName, 200)}`,
    `渠道：${clip(channel, 100)}`,
    `需求：${clip(intent, 2000)}`,
    '',
    '输出字段：',
    '- client_name: string',
    '- channel: string',
    '- intent: string',
    '- approach: string[]（3-5 条可落地切入点，不得含报价/成交承诺）',
    '- deliverables: string[]（取值只能是 content / proposal / report）',
  ].join('\n');
}

function buildDispatchPrompt(plan: MarketingPlan): string {
  return [
    '把营销方案拆成可执行任务数组 JSON。',
    `方案：${clip(JSON.stringify(plan), 8000)}`,
    '',
    '输出字段：',
    '- tasks: array，每项含',
    '  - task_index: integer（从 1 开始）',
    '  - type: write_content | write_proposal | write_report',
    '  - title: string',
    '  - spec: string（不含报价或收益承诺）',
    '  - layout: { items_per_file: integer>=1, format: "md" | "txt" }',
    '最多 5 个任务，覆盖方案里的 deliverables。',
  ].join('\n');
}

function buildArtifactPrompt(task: DispatchTask, plan: MarketingPlan): string {
  return [
    '按任务生成一份可直接进入人工复核的 Markdown 内容。',
    `任务：${clip(JSON.stringify(task), 4000)}`,
    `方案：${clip(JSON.stringify(plan), 6000)}`,
    '',
    '要求：',
    '- 输出字段 content: string，正文为中文 Markdown。',
    '- 必须写明来源说明，不得出现报价、收益承诺或联系方式。',
    '- 结尾保留一行提示：本产物尚未经过人工复核，请勿直接对外发布。',
  ].join('\n');
}

function buildAuditPrompt(input: AuditModelInput): string {
  const rules = input.rules
    .map((r) => `- ${r.id} [${r.operator}] ${r.description}`)
    .join('\n') || '（无经验规则）';
  const samples = input.samples
    .map((s) => `### ${s.id}\n${clip(s.body, 1200)}`)
    .join('\n\n') || '（无历史样例）';
  const artifacts = input.artifacts
    .map((a, i) => `### 产物 ${i + 1}（${a.path}）\n${clip(a.content, 6000)}`)
    .join('\n\n');
  const prior = input.prior_findings.length
    ? input.prior_findings.map((f) => `- ${f.rule_id} [${f.severity}] ${f.passed ? 'pass' : 'fail'}: ${f.message}`).join('\n')
    : '（无前序发现）';

  return clip([
    '对下列内容做语义与风格审核，判断是否满足用户经验与历史样例体现的要求。',
    '',
    `## 营销方案\n${clip(input.plan, 6000)}`,
    '',
    `## 经验规则\n${rules}`,
    '',
    `## 历史样例\n${samples}`,
    '',
    `## 待审产物\n${artifacts}`,
    '',
    `## 前序确定性检查结果\n${prior}`,
    '',
    '输出字段：',
    '- status: "pass" | "fail" | "degraded"',
    '- findings: array，每项含 rule_id, category, message, severity("blocker"|"warning"|"info"), passed(boolean), 可选 field',
    '- degradations: string[]（仅在无法可靠判断时说明原因）',
    '只依据给定材料判断；证据不足时用 degraded 并把原因写进 degradations，不要猜。',
  ].join('\n'), MAX_INPUT_CHARS);
}

function parseCompletion(body: string): { json: Record<string, unknown>; usage: ModelCallTrace['usage'] } {
  let envelope: unknown;
  try {
    envelope = JSON.parse(body);
  } catch {
    throw new ModelCallError('E_MODEL_RESPONSE_NOT_JSON', '模型端点返回的不是 JSON');
  }
  const e = envelope as Record<string, unknown>;
  if (e && typeof e === 'object' && e.error) {
    throw new ModelCallError('E_MODEL_ERROR_PAYLOAD', '模型端点返回错误对象');
  }
  const choices = (e as { choices?: Array<{ message?: { content?: unknown } }> }).choices;
  const content = choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new ModelCallError('E_MODEL_RESPONSE_EMPTY', '模型响应缺少 choices[0].message.content');
  }
  const json = parseJsonLoose(content);
  const usageRaw = (e as { usage?: Record<string, unknown> }).usage;
  const usage = usageRaw && typeof usageRaw === 'object'
    ? {
      prompt_tokens: typeof usageRaw.prompt_tokens === 'number' ? usageRaw.prompt_tokens : undefined,
      completion_tokens: typeof usageRaw.completion_tokens === 'number' ? usageRaw.completion_tokens : undefined,
    }
    : null;
  return { json, usage };
}

/** 容忍 ```json 包裹与前后空白；仍不接受非对象。 */
export function parseJsonLoose(content: string): Record<string, unknown> {
  let text = content.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fence) text = fence[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) {
      throw new ModelCallError('E_MODEL_OUTPUT_NOT_JSON', '模型输出无法解析为 JSON');
    }
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      throw new ModelCallError('E_MODEL_OUTPUT_NOT_JSON', '模型输出无法解析为 JSON');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ModelCallError('E_MODEL_OUTPUT_NOT_OBJECT', '模型输出 JSON 顶层必须是对象');
  }
  return parsed as Record<string, unknown>;
}

function normalizePlan(
  raw: Record<string, unknown>,
  fallback: { clientName: string; channel: string; intent: string },
): MarketingPlan {
  const approach = asStringArray(raw.approach).slice(0, 8);
  if (!approach.length) throw new ModelCallError('E_MODEL_OUTPUT_INVALID', '方案缺少 approach');
  const allowed = new Set(['content', 'proposal', 'report']);
  const deliverables = asStringArray(raw.deliverables)
    .map((d) => d.toLowerCase())
    .filter((d): d is 'content' | 'proposal' | 'report' => allowed.has(d));
  return {
    client_name: asString(raw.client_name) || fallback.clientName,
    channel: asString(raw.channel) || fallback.channel,
    intent: asString(raw.intent) || fallback.intent,
    approach,
    deliverables: deliverables.length ? deliverables : ['content'],
    created_at: new Date().toISOString(),
  };
}

function normalizeTasks(raw: Record<string, unknown>, plan: MarketingPlan): DispatchTask[] {
  const list = Array.isArray(raw.tasks) ? raw.tasks : [];
  const allowedType = new Set(['write_content', 'write_proposal', 'write_report']);
  const tasks: DispatchTask[] = [];
  for (const [i, item] of list.entries()) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    const type = asString(t.type);
    if (!allowedType.has(type)) continue;
    const title = asString(t.title) || `${plan.client_name} 交付物 ${i + 1}`;
    const spec = asString(t.spec) || `基于方案产出 ${type}`;
    const layout = (t.layout ?? {}) as Record<string, unknown>;
    tasks.push({
      task_index: tasks.length + 1,
      type: type as DispatchTask['type'],
      title,
      spec,
      layout: {
        items_per_file: Number.isInteger(layout.items_per_file) && Number(layout.items_per_file) > 0
          ? Number(layout.items_per_file) : 1,
        format: layout.format === 'txt' ? 'txt' : 'md',
      },
    });
    if (tasks.length >= 5) break;
  }
  if (!tasks.length) throw new ModelCallError('E_MODEL_OUTPUT_INVALID', '派活结果为空或类型非法');
  return tasks;
}

function normalizeAuditDecision(raw: Record<string, unknown>): AuditModelDecision {
  const statusRaw = asString(raw.status).toLowerCase();
  const status: Extract<AuditLayerStatus, 'pass' | 'fail' | 'degraded'> =
    statusRaw === 'pass' ? 'pass' : statusRaw === 'fail' ? 'fail' : 'degraded';

  const findings: Array<Omit<AuditFinding, 'layer'>> = [];
  for (const item of Array.isArray(raw.findings) ? raw.findings : []) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    const ruleId = asString(f.rule_id);
    const message = asString(f.message);
    if (!ruleId || !message) continue;
    const severityRaw = asString(f.severity).toLowerCase();
    findings.push({
      rule_id: clip(ruleId, 120),
      category: clip(asString(f.category) || 'model_semantic', 80),
      message: clip(message, 1000),
      severity: severityRaw === 'blocker' ? 'blocker' : severityRaw === 'info' ? 'info' : 'warning',
      passed: f.passed === true,
      ...(asString(f.field) ? { field: clip(asString(f.field), 200) } : {}),
    });
    if (findings.length >= 50) break;
  }

  const degradations = asStringArray(raw.degradations).map((d) => clip(d, 500)).slice(0, 20);
  // 模型给 pass 但不给任何证据：按不可判定处理，避免空结论被当通过。
  if (status === 'pass' && !findings.length) {
    degradations.push('模型返回 pass 但没有任何 findings 证据，按不可判定转人工');
    return { status: 'degraded', findings, degradations };
  }
  return { status, findings, degradations };
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}
function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
}
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}
function backoff(attempt: number): number {
  return Math.min(250 * 2 ** (attempt - 1), 4000);
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export { ModelCallError };

/** 探测请求体里的 max_tokens（审计用）；解析失败返回 null。 */
function probeMaxTokensOf(body: string): number | null {
  try {
    const parsed = JSON.parse(body) as { max_tokens?: unknown };
    return typeof parsed.max_tokens === 'number' && Number.isFinite(parsed.max_tokens)
      ? Math.trunc(parsed.max_tokens) : null;
  } catch {
    return null;
  }
}

/** 只从 URL 取主机（含端口），失败返回 null：审计里不落完整地址/查询串。 */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}
