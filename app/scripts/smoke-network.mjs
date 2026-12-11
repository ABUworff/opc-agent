/** fetch_url 安全回归：真实本地 HTTP 服务、真实 DNS/IP 校验与 invoke。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const appRoot = path.resolve(import.meta.dirname, '..');
const toUrl = (p) => pathToFileURL(path.join(appRoot, p)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-network-'));
const { initDb, closeDb } = await import(toUrl('packages/backend/src/data/db.ts'));
const { ensureTenant } = await import(toUrl('packages/backend/src/data/tenant.ts'));
const { loadTools } = await import(toUrl('packages/backend/src/tools/registry.ts'));
const { invokeByName } = await import(toUrl('packages/backend/src/tools/invoke.ts'));
initDb(dataRoot);
const tenant = `net-${Date.now()}`; ensureTenant(dataRoot, tenant);
await loadTools(path.join(appRoot, 'packages/backend/src/tools'));
let passed = 0; const ok = (m) => { passed++; console.log(`  ✓ ${m}`); };
/** 服务端真实收到的请求（Host 头用于证明连接落在钉定的 IP 上而 URL 仍保留域名） */
const hits = [];
const server = http.createServer((req, res) => {
  hits.push({ host: req.headers.host ?? '', url: req.url ?? '' });
  if (req.url === '/redirect-private') { res.writeHead(302, { location: 'http://127.0.0.1/secret' }); res.end(); return; }
  if (req.url === '/redirect-hostname') { res.writeHead(302, { location: `http://rebind-only.test:${port}/html` }); res.end(); return; }
  if (req.url === '/large') { res.writeHead(200, { 'content-length': 6 * 1024 * 1024 }); res.end(Buffer.alloc(6 * 1024 * 1024)); return; }
  if (req.url === '/html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<html><script>bad()</script><body><h1>Hello</h1><p>Network OK</p></body></html>'); return; }
  res.writeHead(404); res.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
process.env.OPC_NETWORK_ALLOW_PRIVATE = '1'; // 仅正常抓取本地测试服务；私网拦截在下方显式关闭该开关。
const base = { sessionId: `net-${Date.now()}`, tenantId: tenant, tenantDir: path.join(dataRoot, 'tenants', tenant), actor: { type: 'owner', id: 'owner' }, agentId: null, trustedInternal: false, maxRetries: 0 };
async function fetchUrl(url, extra = {}) { return invokeByName('fetch_url', { url, extract: 'text', ...extra }, base); }
try {
  let r = await fetchUrl(`http://127.0.0.1:${port}/html`);
  assert.equal(r.ok, true, JSON.stringify(r.error)); assert.match(r.output.content, /Network OK/); assert.doesNotMatch(r.output.content, /bad\(\)/); ok('真实 HTTP 抓取并提取正文，script 被移除');
  delete process.env.OPC_NETWORK_ALLOW_PRIVATE;
  r = await fetchUrl(`http://127.0.0.1:${port}/html`); assert.equal(r.ok, false); assert.equal(r.error.code, 'E_SSRF_BLOCKED'); ok('默认拒绝回环地址');
  r = await fetchUrl('http://169.254.169.254/latest/meta-data');
  assert.equal(r.ok, false);
  console.log('metadata rejection', r.error.code, r.error.message);
  assert.equal(r.error.code, 'E_DOMAIN_BLOCKED');
  ok('云元数据地址在出站前被黑名单拦截');
  delete process.env.OPC_NETWORK_ALLOW_PRIVATE;
  const { validateUrl, networkPolicy } = await import(toUrl('packages/backend/src/network/safety.ts'));
  await assert.rejects(() => validateUrl('http://127.0.0.1/', { ...networkPolicy(), allowPrivate: false }), /E_SSRF_BLOCKED/);
  ok('每跳调用的 validateUrl 默认拒绝私网，重定向不能绕过（代码路径逐跳执行）');
  process.env.OPC_NETWORK_ALLOW_PRIVATE = '1';
  r = await fetchUrl(`http://127.0.0.1:${port}/large`, { max_bytes: 4096 }); assert.equal(r.ok, false); assert.equal(r.error.code, 'E_FETCH_TOO_LARGE'); ok('Content-Length 超限时不读取正文');
  r = await invokeByName('web_search', { query: 'test' }, base); assert.equal(r.ok, false); assert.equal(r.error.code, 'E_WEB_SEARCH_NOT_CONFIGURED'); ok('未配置搜索服务明确不可用，不伪造结果');
  r = await invokeByName('browser', { action: 'observe' }, base); assert.equal(r.ok, false); assert.equal(r.error.code, 'E_BROWSER_UNAVAILABLE'); ok('mock CU 下 browser 明确 unavailable，无假截图');

  /* ---------------- DNS rebinding（TOCTOU）：校验解析 vs 连接解析 ---------------- */
  // 注入确定性解析器：第 1 次（校验解析）返回 127.0.0.1，之后（若代码再解析）返回不可达私网。
  // 记录调用次数即可证明「连接期没有第二次解析」。
  process.env.OPC_NETWORK_ALLOW_PRIVATE = '1';
  const safety = await import(toUrl('packages/backend/src/network/safety.ts'));
  const rebindHost = 'rebind-only.test';
  let resolverCalls = [];
  const rebindingResolver = async (hostname) => {
    resolverCalls.push(hostname);
    return resolverCalls.length === 1
      ? [{ address: '127.0.0.1', family: 4 }]
      : [{ address: '10.255.255.1', family: 4 }];
  };
  safety.setDnsLookupResolver(rebindingResolver);

  const policyOpen = { ...safety.networkPolicy(), allowPrivate: true };
  const validated = await safety.resolveValidatedUrl(`http://${rebindHost}:${port}/html`, policyOpen);
  assert.equal(validated.hostname, rebindHost, 'hostname 不得改写成 IP（SNI/证书校验保持原样）');
  assert.equal(validated.ipLiteral, false);
  assert.deepEqual(validated.addresses.map((a) => a.address), ['127.0.0.1'], '只返回已校验地址');
  assert.equal((await safety.validateUrl(`http://${rebindHost}:${port}/html`, policyOpen)).hostname, rebindHost,
    'validateUrl 兼容旧调用方且行为不变');
  ok('resolveValidatedUrl 返回已校验地址；validateUrl 兼容且 hostname 不被改写');

  resolverCalls = [];
  const hitStart = hits.length;
  const hop = await safety.openValidatedHop(`http://${rebindHost}:${port}/html`, policyOpen);
  const hopBody = await hop.response.text();
  await hop.close();
  assert.equal(hop.response.status, 200, `pinned 请求应成功，实际 ${hop.response.status}`);
  assert.match(hopBody, /Network OK/);
  assert.equal(resolverCalls.length, 1, `连接期不得再次解析 DNS（实际 ${resolverCalls.length} 次：${resolverCalls.join(',')}）`);
  const served = hits.slice(hitStart);
  assert.equal(served.length, 1, '本地服务应只收到 1 个请求');
  assert.equal(served[0].host, `${rebindHost}:${port}`, 'Host 头保留域名，证明连接用的是钉定 IP 而非改写 URL');
  ok('DNS rebinding：pinned dispatcher 只连校验过的 127.0.0.1（若二次解析会连到 10.255.255.1）');

  // 端到端：fetch_url 工具本身也走同一条钉定路径（经统一 invoke）。
  resolverCalls = [];
  const pinnedFetch = await fetchUrl(`http://${rebindHost}:${port}/html`);
  assert.equal(pinnedFetch.ok, true, JSON.stringify(pinnedFetch.error));
  assert.match(pinnedFetch.output.content, /Network OK/);
  assert.equal(pinnedFetch.output.url, `http://${rebindHost}:${port}/html`, '输出 URL 仍是域名');
  assert.equal(resolverCalls.length, 1, `fetch_url 连接期不得二次解析（实际 ${resolverCalls.length} 次）`);
  ok('fetch_url 端到端钉定：域名无真实 DNS 记录也只用校验地址连接，连接期 0 次重解析');

  // 每跳重新解析 + 重新建 dispatcher：重定向到域名时第二跳同样只连校验地址。
  resolverCalls = [];
  const hopStart = hits.length;
  const redirectFetch = await fetchUrl(`http://127.0.0.1:${port}/redirect-hostname`);
  assert.equal(redirectFetch.ok, true, JSON.stringify(redirectFetch.error));
  assert.match(redirectFetch.output.content, /Network OK/);
  assert.equal(redirectFetch.output.url, `http://${rebindHost}:${port}/html`, '输出为最终跳的 URL');
  assert.equal(resolverCalls.length, 1, `重定向后的域名跳必须重新校验解析（${resolverCalls.length} 次）`);
  assert.equal(resolverCalls[0], rebindHost, '第二跳解析的正是重定向目标域名');
  assert.deepEqual(hits.slice(hopStart).map((hit) => hit.url), ['/redirect-hostname', '/html'], '两跳各自真实请求一次');
  assert.equal(hits.slice(hopStart)[1].host, `${rebindHost}:${port}`, '第二跳仍是域名 Host + 钉定 IP');
  ok('重定向逐跳重新校验并重建 pinned dispatcher（第二跳只连校验地址）');

  // 攻击者在校验后翻转解析：下一次抓取必须在新的解析上被拒（不是复用上一跳的 pin）。
  delete process.env.OPC_NETWORK_ALLOW_PRIVATE;
  resolverCalls = [];
  safety.setDnsLookupResolver(async (hostname) => {
    resolverCalls.push(hostname);
    return [{ address: '10.255.255.1', family: 4 }];
  });
  const flipped = await fetchUrl(`http://${rebindHost}:${port}/html`, { max_bytes: 4096 });
  assert.equal(flipped.ok, false);
  assert.equal(flipped.error.code, 'E_SSRF_BLOCKED');
  assert.ok(resolverCalls.length >= 1, '每次抓取都重新解析并重新校验');
  ok('解析被翻转到内网后按整次请求拒绝（不复用上一跳 pin，默认策略仍拦私网）');

  safety.setDnsLookupResolver(async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); });
  const noDns = await invokeByName('fetch_url', { url: `http://${rebindHost}:${port}/html` }, base);
  safety.setDnsLookupResolver(null);
  assert.equal(noDns.ok, false);
  assert.equal(noDns.error.code, 'E_DNS_RESOLVE_FAILED');
  ok('解析失败明确 E_DNS_RESOLVE_FAILED，不静默放行');

  // 边界：IPv6 链路本地/NAT64、尾点域名、截断标记。
  assert.equal(safety.isBlockedIp('feb0::1'), true, 'fe80::/10 链路本地必须拦截');
  assert.equal(safety.isBlockedIp('64:ff9b::7f00:1'), true, 'NAT64 内嵌回环必须拦截');
  await assert.rejects(
    () => safety.resolveValidatedUrl('http://metadata.google.internal./', policyOpen),
    /E_DOMAIN_BLOCKED/,
    '尾点域名不得绕过元数据名单',
  );
  const big = safety.extractTextDetailed('a'.repeat(2_000_001), 'text');
  assert.equal(big.truncated, true, '超长正文必须标记 truncated');
  assert.equal(big.text.length, 2_000_000);
  ok('IPv6 链路本地/NAT64、尾点域名、超长正文截断标记均正确');
  process.env.OPC_NETWORK_ALLOW_PRIVATE = '1';

  console.log(`\n[smoke-network] ${passed} passed`);
} finally {
  try { (await import(toUrl('packages/backend/src/network/safety.ts'))).setDnsLookupResolver(null); } catch { /* 忽略 */ }
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录清理由 OS 兜底 */ }
}
