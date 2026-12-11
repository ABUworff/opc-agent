import { Type } from '@sinclair/typebox';
import type { ToolDefinition } from '@opc-agent/shared';
import { networkPolicy, openValidatedHop, readLimited } from '../../network/safety.js';

const meta = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' as const, additionalProperties: false };

export const tool: ToolDefinition = {
  name: 'web_search', shard: 'tools', tier: 'general', family: 'network',
  description: '通过配置的搜索 API 搜索公网；未配置端点时明确不可用，不生成虚构结果',
  inputSchema: Type.Object({
    query: Type.String({ minLength: 1, maxLength: 1000 }),
    max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  }, meta),
  outputSchema: Type.Object({
    query: Type.String(), provider: Type.String(),
    results: Type.Array(Type.Object({
      title: Type.String(), url: Type.String(), snippet: Type.String(),
    }, { additionalProperties: false })),
  }, meta),
  errors: [
    { code: 'E_WEB_SEARCH_NOT_CONFIGURED', meaning: '未配置 OPC_WEB_SEARCH_ENDPOINT；不提供假搜索' },
    { code: 'E_WEB_SEARCH_FAILED', meaning: '搜索服务返回错误或响应结构无效' },
  ],
  retryable: true, risk: 'low', sideEffects: 'external', idempotent: true, approval: 'policy',
  exposures: ['agent', 'http', 'internal'], timeoutMs: 30_000,
  rateLimit: { per_minute: 10, concurrency: 1 },
  run: async (input) => {
    const i = input as { query: string; max_results?: number };
    const endpoint = process.env.OPC_WEB_SEARCH_ENDPOINT;
    if (!endpoint) throw new Error('E_WEB_SEARCH_NOT_CONFIGURED: 请配置兼容搜索端点；当前不会返回虚构搜索结果');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    // 与 fetch_url 同一套 SSRF 管线：解析→校验→把已校验 IP 钉到连接，避免 DNS rebinding。
    const policy = networkPolicy();
    let hop: Awaited<ReturnType<typeof openValidatedHop>> | null = null;
    try {
      hop = await openValidatedHop(endpoint, policy, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(process.env.OPC_WEB_SEARCH_API_KEY ? { authorization: `Bearer ${process.env.OPC_WEB_SEARCH_API_KEY}` } : {}),
        },
        body: JSON.stringify({ query: i.query, max_results: i.max_results ?? 5 }),
      });
      const response = hop.response;
      if (!response.ok) throw new Error(`E_WEB_SEARCH_FAILED: HTTP ${response.status}`);
      const buf = await readLimited(response, policy.maxBytes);
      let data: { results?: Array<Record<string, unknown>> };
      try { data = JSON.parse(buf.toString('utf8')) as { results?: Array<Record<string, unknown>> }; }
      catch { throw new Error('E_WEB_SEARCH_FAILED: 响应不是合法 JSON'); }
      if (!Array.isArray(data.results)) throw new Error('E_WEB_SEARCH_FAILED: 响应缺少 results 数组');
      return {
        query: i.query, provider: new URL(endpoint).hostname,
        results: data.results.slice(0, i.max_results ?? 5).map((r) => ({
          title: String(r.title ?? ''), url: String(r.url ?? ''), snippet: String(r.snippet ?? ''),
        })),
      };
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('E_')) throw err;
      throw new Error('E_WEB_SEARCH_FAILED: 搜索请求失败');
    } finally {
      clearTimeout(timer);
      await hop?.close().catch(() => {});
    }
  },
};
