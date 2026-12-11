import { Type } from '@sinclair/typebox';
import type { ToolDefinition } from '@opc-agent/shared';
import { networkPolicy, openValidatedHop, readLimited, extractTextDetailed, type NetworkPolicy } from '../../network/safety.js';

const meta = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' as const, additionalProperties: false };

/**
 * 抓取实现要点（AC-12 DNS rebinding）：
 * - 每一跳都调用 `openValidatedHop()`：解析 + 校验在同一次调用里完成，返回已校验地址；
 * - 域名目标用 undici `Agent({ connect: { lookup } })` 把校验过的 IP 钉到实际连接上，
 *   连接期不会再查 DNS，因此「校验解析 → 连接解析」之间不存在可被 rebinding 利用的窗口；
 * - 重定向不交给 fetch 自动跟随（redirect: 'manual'），逐跳重新校验并重建 dispatcher；
 * - 每跳结束后 `close()` 关闭 pinned agent，连接池里的旧 pin 不会泄漏到后续请求；
 * - IP 字面量不需要 dispatcher（连接目标就是 URL 里的 IP）。
 */
export const tool: ToolDefinition = {
  name: 'fetch_url', shard: 'tools', tier: 'specific', family: 'network',
  description: '抓取网页并提取文本/Markdown/HTML；逐跳防 SSRF 并把已校验 IP 钉到连接上，限制超时、重定向和响应大小',
  inputSchema: Type.Object({
    url: Type.String({ minLength: 1, maxLength: 4000 }),
    max_bytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: 5_000_000 })),
    extract: Type.Optional(Type.Union([Type.Literal('text'), Type.Literal('markdown'), Type.Literal('html')])),
  }, meta),
  outputSchema: Type.Object({
    url: Type.String(), status: Type.Integer(), content_type: Type.String(),
    content: Type.String(), bytes: Type.Integer(), truncated: Type.Boolean(),
  }, meta),
  errors: [
    { code: 'E_URL_INVALID', meaning: 'URL 非法' },
    { code: 'E_DOMAIN_NOT_ALLOWED', meaning: '域名不在允许列表' },
    { code: 'E_DOMAIN_BLOCKED', meaning: '域名或云元数据主机在黑名单中' },
    { code: 'E_URL_PROTOCOL_BLOCKED', meaning: '仅允许 http/https' },
    { code: 'E_URL_CREDENTIALS_BLOCKED', meaning: 'URL 不允许包含账号密码' },
    { code: 'E_DNS_RESOLVE_FAILED', meaning: '域名解析失败' },
    { code: 'E_DNS_PIN_MISMATCH', meaning: '连接主机与已校验主机不一致（pin 拒绝回放）' },
    { code: 'E_FETCH_HTTP_ERROR', meaning: '目标返回非 2xx' },
    { code: 'E_FETCH_FAILED', meaning: '抓取失败或重定向缺少 Location' },
    { code: 'E_SSRF_BLOCKED', meaning: '目标为内网/保留地址' },
    { code: 'E_FETCH_TOO_LARGE', meaning: '响应超过大小上限' },
    { code: 'E_FETCH_TIMEOUT', meaning: '抓取超时' },
    { code: 'E_TOO_MANY_REDIRECTS', meaning: '重定向超过上限' },
  ],
  retryable: true, risk: 'medium', sideEffects: 'external', idempotent: true, approval: 'policy',
  exposures: ['agent', 'http', 'internal'], timeoutMs: 60_000,
  rateLimit: { per_minute: 20, concurrency: 2 },
  run: async (input) => {
    const i = input as { url: string; max_bytes?: number; extract?: 'text' | 'markdown' | 'html' };
    const base = networkPolicy();
    const policy: NetworkPolicy = { ...base, maxBytes: Math.min(i.max_bytes ?? base.maxBytes, base.maxBytes) };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), policy.timeoutMs);
    timer.unref?.();
    const headers = { 'user-agent': 'opc-agent-fetch/1.0', accept: 'text/html,text/plain,application/json' };
    try {
      let currentUrl = i.url;
      for (let redirect = 0; redirect <= policy.maxRedirects; redirect++) {
        // 解析 + 校验 + 钉定在 openValidatedHop 内一次完成（每跳重新来过）。
        const hop = await openValidatedHop(currentUrl, policy, { signal: controller.signal, headers });
        try {
          const { response } = hop;
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location');
            // 丢弃重定向响应体，避免 pinned 连接一直占着导致 close() 挂住。
            await response.body?.cancel().catch(() => {});
            if (!location) throw new Error('E_FETCH_FAILED: 重定向缺少 Location');
            if (redirect === policy.maxRedirects) throw new Error('E_TOO_MANY_REDIRECTS');
            currentUrl = new URL(location, hop.url).toString();
            continue;
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`E_FETCH_HTTP_ERROR: HTTP ${response.status}`);
          }
          const buf = await readLimited(response, policy.maxBytes);
          const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
          const raw = buf.toString('utf8');
          const extracted = extractTextDetailed(raw, i.extract ?? 'text');
          return {
            url: hop.url.toString(), status: response.status, content_type: contentType,
            content: extracted.text, bytes: buf.length, truncated: extracted.truncated,
          };
        } finally {
          await hop.close();
        }
      }
      throw new Error('E_TOO_MANY_REDIRECTS');
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw new Error('E_FETCH_TIMEOUT');
      throw err;
    } finally { clearTimeout(timer); }
  },
};
