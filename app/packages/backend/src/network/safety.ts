/**
 * 出站 URL 安全：协议、域名、IP（含 IPv4-mapped IPv6）与重定向逐跳校验。
 *
 * DNS rebinding（TOCTOU）防护：
 * - `resolveValidatedUrl()` 把「解析 + 校验」合并成一步，返回被校验过的地址列表；
 * - `openValidatedHop()` 用这批地址构造 undici `Agent({ connect: { lookup } })`，
 *   连接期的 lookup 只回放已校验地址，绝不再次查询 DNS。因此「校验解析」与「连接解析」
 *   不可能指向不同 IP：域名解析到内网时无法用二次解析把连接劫持到内网/元数据地址。
 * - 重定向每一跳都重新调用 `openValidatedHop()`（重新解析 + 重新校验 + 新建 dispatcher），
 *   结束后关闭 agent，避免连接池里的旧 pin 泄漏到后续请求。
 * - hostname 不重写，SNI 与证书校验仍按原始域名进行；IP 字面量没有解析歧义，不需要 dispatcher。
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';

export interface NetworkPolicy {
  allowedDomains: string[];
  blockedDomains: string[];
  allowPrivate: boolean;
  maxRedirects: number;
  timeoutMs: number;
  maxBytes: number;
}

const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata', 'instance-data', '169.254.169.254']);

export function networkPolicy(env: NodeJS.ProcessEnv = process.env): NetworkPolicy {
  return {
    allowedDomains: splitDomains(env.OPC_NETWORK_ALLOWED_DOMAINS),
    blockedDomains: splitDomains(env.OPC_NETWORK_BLOCKED_DOMAINS),
    // 仅本地测试或用户显式策略可开；生产默认拒绝内网。
    allowPrivate: env.OPC_NETWORK_ALLOW_PRIVATE === '1',
    maxRedirects: 5,
    timeoutMs: Math.min(Math.max(Number(env.OPC_FETCH_TIMEOUT_MS ?? 20_000), 1000), 60_000),
    maxBytes: Math.min(Math.max(Number(env.OPC_FETCH_MAX_BYTES ?? 5 * 1024 * 1024), 1024), 5 * 1024 * 1024),
  };
}

function splitDomains(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
}

export function domainMatches(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const d = domain.toLowerCase().replace(/^\./, '');
  return host === d || host.endsWith(`.${d}`);
}

export function isBlockedIp(address: string): boolean {
  let ip = address.toLowerCase().split('%')[0]!;
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  const version = net.isIP(ip);
  if (version === 4) {
    const p = ip.split('.').map(Number);
    if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = p as [number, number, number, number];
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (p[2] === 0 || p[2] === 2))
      || (a === 198 && (b === 18 || b === 19 || b === 51))
      || (a === 203 && b === 0 && p[2] === 113)
      || a >= 224;
  }
  if (version === 6) {
    const first = Number.parseInt(ip.split(':')[0] || '0', 16);
    // fe80::/10 链路本地（fe80–febf），不能只匹配 fe80:
    const linkLocal = Number.isFinite(first) && first >= 0xfe80 && first <= 0xfebf;
    // NAT64 well-known prefix 可内嵌 IPv4（含 127.0.0.1），直接拒绝。
    const nat64 = ip.startsWith('64:ff9b:');
    return ip === '::' || ip === '::1' || linkLocal || nat64
      || ip.startsWith('fc') || ip.startsWith('fd')
      || ip.startsWith('ff') || ip.startsWith('2001:db8:') || ip.startsWith('2001:10:');
  }
  return true;
}

/* ------------------------------ 解析 + 钉定（防 DNS rebinding） ------------------------------ */

export interface DnsRecord { address: string; family: number }

/** 解析器签名：返回全部地址（已就绪的数组，便于测试注入） */
export type DnsResolver = (hostname: string) => Promise<DnsRecord[]>;

const systemResolver: DnsResolver = async (hostname) => {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family === 4 || record.family === 6 ? record.family : net.isIP(record.address),
  }));
};

/**
 * 当前解析器。默认走系统 DNS；`setDnsLookupResolver` 只给 smoke/单测注入确定性解析，
 * 生产路径没有任何环境变量能替换它（只有同进程代码才能改，与 setCuAdapter 同级权限）。
 */
let dnsResolver: DnsResolver = systemResolver;

export function setDnsLookupResolver(resolver: DnsResolver | null): void {
  dnsResolver = resolver ?? systemResolver;
}
export function getDnsLookupResolver(): DnsResolver {
  return dnsResolver;
}

export interface ValidatedTarget {
  /** 规范化后的目标 URL（hostname 保持原样，不改写成 IP，保证 SNI/证书校验不变） */
  url: URL;
  hostname: string;
  /** 已通过 SSRF 校验的地址列表；IP 字面量时就是它自身 */
  addresses: DnsRecord[];
  /** URL 直接使用 IP 字面量：不存在解析歧义，无需钉定 */
  ipLiteral: boolean;
}

/**
 * 解析并校验，返回「已校验地址」。校验与解析是同一次调用，因此后续连接只能使用这里的地址。
 * `validateUrl` 是本函数只取 URL 的兼容包装。
 */
export async function resolveValidatedUrl(raw: string, policy: NetworkPolicy): Promise<ValidatedTarget> {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error('E_URL_INVALID: 不是合法 URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('E_URL_PROTOCOL_BLOCKED: 仅允许 http/https');
  if (url.username || url.password) throw new Error('E_URL_CREDENTIALS_BLOCKED: URL 不允许包含账号密码');
  // 去掉尾部点：evil.example.com. 与 evil.example.com 等价，不能绕过黑名单/元数据名单。
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (METADATA_HOSTS.has(hostname) || policy.blockedDomains.some((d) => domainMatches(hostname, d))) {
    throw new Error('E_DOMAIN_BLOCKED: 域名命中黑名单或云元数据地址');
  }
  if (policy.allowedDomains.length && !policy.allowedDomains.some((d) => domainMatches(hostname, d))) {
    throw new Error('E_DOMAIN_NOT_ALLOWED: 域名不在允许列表');
  }
  if (net.isIP(hostname)) {
    if (!policy.allowPrivate && isBlockedIp(hostname)) throw new Error('E_SSRF_BLOCKED: 禁止访问内网、回环、链路本地或保留地址');
    return { url, hostname, addresses: [{ address: hostname, family: net.isIP(hostname) }], ipLiteral: true };
  }
  let records: DnsRecord[];
  try { records = await dnsResolver(hostname); }
  catch { throw new Error('E_DNS_RESOLVE_FAILED: 域名解析失败'); }
  if (!records.length) throw new Error('E_DNS_RESOLVE_FAILED: 域名没有解析地址');
  const normalized = records.map((record) => ({
    address: String(record.address),
    family: record.family === 4 || record.family === 6 ? record.family : net.isIP(String(record.address)),
  }));
  if (!policy.allowPrivate && normalized.some((record) => isBlockedIp(record.address))) {
    throw new Error('E_SSRF_BLOCKED: 域名解析到内网或保留地址，整次请求拒绝');
  }
  return { url, hostname, addresses: normalized, ipLiteral: false };
}

/** 兼容旧调用方：只关心 URL 的地方继续用 validateUrl。 */
export async function validateUrl(raw: string, policy: NetworkPolicy): Promise<URL> {
  return (await resolveValidatedUrl(raw, policy)).url;
}

type NodeLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

/**
 * undici connect.lookup：只回放已校验地址，永不查询 DNS。
 * 任何 hostname 不符（理论上不该发生）都直接失败，避免把 pin 用在别的域名上。
 */
export function createPinnedLookup(target: ValidatedTarget) {
  return (hostname: string, options: { all?: boolean } | undefined, callback: NodeLookupCallback): void => {
    const asked = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
    if (asked !== target.hostname || !target.addresses.length) {
      callback(Object.assign(new Error(`E_DNS_PIN_MISMATCH: 连接主机 ${asked} 与已校验主机 ${target.hostname} 不一致`), { code: 'E_DNS_PIN_MISMATCH' }), '');
      return;
    }
    if (options && options.all) {
      callback(null, target.addresses.map((record) => ({ address: record.address, family: record.family })));
      return;
    }
    const first = target.addresses[0]!;
    callback(null, first.address, first.family);
  };
}

/** 为单个已校验目标建立 pin 过的 dispatcher；调用方负责 close()。 */
export function createPinnedDispatcher(target: ValidatedTarget): Dispatcher {
  return new Agent({ connect: { lookup: createPinnedLookup(target) } });
}

export interface HopOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
}

export interface ValidatedHop {
  /** 本跳实际请求的 URL（已校验） */
  url: URL;
  target: ValidatedTarget;
  response: Response;
  /** 读/丢弃完响应体后必须调用：关闭被 pin 的 agent，释放连接。 */
  close: () => Promise<void>;
}

/**
 * 打开一次「已校验 + 已钉定」的出站请求。每一跳（含每次重定向）都要重新调用：
 * 解析与校验重新做一遍，dispatcher 重新建一个，不复用上一跳的连接池。
 */
export async function openValidatedHop(
  raw: string,
  policy: NetworkPolicy,
  options: HopOptions = {},
): Promise<ValidatedHop> {
  const target = await resolveValidatedUrl(raw, policy);
  const init = {
    method: options.method ?? 'GET',
    redirect: 'manual' as const,
    signal: options.signal,
    ...(options.body === undefined ? {} : { body: options.body }),
    ...(options.headers ? { headers: options.headers } : {}),
  };
  if (target.ipLiteral) {
    // IP 字面量：连接目标就是 URL 里的 IP，不存在「第二次解析」，无需 dispatcher。
    const response = await fetch(target.url, init as RequestInit);
    return { url: target.url, target, response, close: async () => {} };
  }
  const dispatcher = createPinnedDispatcher(target);
  try {
    const response = await undiciFetch(
      target.url.toString(),
      { ...init, dispatcher } as unknown as Parameters<typeof undiciFetch>[1],
    );
    return {
      url: target.url,
      target,
      response: response as unknown as Response,
      close: async () => { await dispatcher.close().catch(() => {}); },
    };
  } catch (err) {
    await dispatcher.close().catch(() => {});
    throw err;
  }
}

/** 响应体只读 maxBytes+1；超过即取消并失败，绝不把截断正文当完整结果。 */
export async function readLimited(response: Response, maxBytes: number): Promise<Buffer> {
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > maxBytes) throw new Error('E_FETCH_TOO_LARGE: Content-Length 超过上限');
  if (!response.body) {
    const text = await response.text();
    const buf = Buffer.from(text);
    if (buf.length > maxBytes) throw new Error('E_FETCH_TOO_LARGE: 响应超过上限');
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = []; let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('E_FETCH_TOO_LARGE: 响应超过上限并已中止');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export function extractTextDetailed(
  html: string,
  mode: 'text' | 'markdown' | 'html',
): { text: string; truncated: boolean } {
  if (mode === 'html') {
    const limit = 5_000_000;
    return { text: html.slice(0, limit), truncated: html.length > limit };
  }
  const without = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>(?=\s*)/gi, '\n')
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, mode === 'markdown' ? ' ' : ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const text = without.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n');
  const limit = 2_000_000;
  return { text: text.slice(0, limit), truncated: text.length > limit };
}

export function extractText(html: string, mode: 'text' | 'markdown' | 'html'): string {
  return extractTextDetailed(html, mode).text;
}
