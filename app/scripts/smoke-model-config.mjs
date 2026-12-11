/**
 * 设置页模型配置端到端验收：真实 HTTP 路由 + 真实 SQLite + 真实 127.0.0.1 桩端点。
 *
 * 真实性边界：
 * - 后端 HTTP 走真实 `handleRequest`（真实 Origin 校验、真实 CORS 预检、真实令牌校验）；
 * - DB 是真实 better-sqlite3（临时 dataRoot），traces/budget_usage 都真写库；
 * - 模型端点只有“模型协议”由本地桩提供（真实 undici 传输、真实 Authorization 头）。
 *
 * 覆盖：
 *  1) 未配置 → configured=false / realModel=false / degradeReason 非空；无远程请求
 *  2) 保存合法配置 + egressAck=true → realModel=true（桩端点）+ 真实选择器同步生效
 *  3) egressAck=false → 强制 fake、原因明确、零远程请求
 *  4) 测试连接：成功 / 401 / 超时，错误码可读；只发固定 ping；trace 只记元数据
 *  5) 无令牌 / 错误令牌 / 环境变量密钥存储只读 → 拒绝（401/403/400），不静默假装成功
 *  6) 清密钥 → 回 fake 且 semantic_judgement=false
 *  7) Origin 非本机 → 403；模型配置不落租户目录、不产生租户级副本
 *  8) 重启（closeDb/initDb）+ 内存密钥丢失 → 非密钥配置仍在、模型回落 fake、旧令牌失效
 *  9) 密钥扫描：dataRoot 全文件 + SQLite（traces/agent_messages/events/audit_log）+ model-config.json 0 命中
 *
 * 禁止 skip/xfail：任一断言失败即非零退出。
 * 运行：cd app && node --import tsx scripts/smoke-model-config.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appRoot = path.resolve(import.meta.dirname, '..');
const toUrl = (p) => pathToFileURL(path.join(appRoot, p)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-model-config-'));
/** 测试密钥：只允许出现在 Authorization 头；dataRoot/SQLite/响应体里必须 0 命中。 */
const API_KEY = 'sk-model-config-secret-must-never-land-0123456789';
const WRONG_KEY = 'sk-model-config-wrong-key-9999999999';
const ENV_KEY = 'sk-model-config-env-only-7777777777';
const TOKEN_HEADER = 'x-opc-local-token';

// 剥离继承的 OPC_MODEL_*：否则跑测的人本机真实模型配置会串进来，断言就不成立。
for (const key of Object.keys(process.env)) {
  if (key.startsWith('OPC_MODEL_')) delete process.env[key];
}
process.env.OPC_MODEL_KEYSTORE = 'memory';

const { startStubServer } = await import('./stub-openai-server.mjs');
const dbmod = await import(toUrl('packages/backend/src/data/db.ts'));
const { handleRequest } = await import(toUrl('packages/backend/src/api/routes.ts'));
const localToken = await import(toUrl('packages/backend/src/api/local-token.ts'));
const configStore = await import(toUrl('packages/backend/src/agents/model/config-store.ts'));
const modelIndex = await import(toUrl('packages/backend/src/agents/model/index.ts'));

let passed = 0;
function ok(label, detail) {
  passed++;
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
}
function group(title) {
  console.log(`\n[${title}]`);
}

let stub = null;
let server = null;
let port = 0;
let token = '';

dbmod.initDb(dataRoot);

function request(method, pathname, { body, headers = {}, withToken, tokenValue } = {}) {
  const useToken = withToken === undefined ? false : withToken;
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathname,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(useToken ? { [TOKEN_HEADER]: tokenValue ?? token } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const getStatus = async () => {
  const res = await request('GET', '/api/model/config');
  assert.equal(res.status, 200, `GET /api/model/config 应 200：${res.text.slice(0, 400)}`);
  return res.body;
};

const saveConfig = (overrides = {}) => request('PUT', '/api/model/config', {
  withToken: true,
  body: {
    provider: 'openai-compatible',
    baseUrl: `${stub.base_url}/ok_probe`,
    model: 'stub-model-v1',
    egressAck: true,
    timeoutMs: 15_000,
    maxOutputTokens: 1_024,
    temperature: 0,
    budgetLimitCny: 10,
    ...overrides,
  },
});

const configFile = () => path.join(dataRoot, 'model-config.json');
const readConfigFile = () => JSON.parse(fs.readFileSync(configFile(), 'utf8'));
const traceRows = (tool) => dbmod.getDb().sqlite
  .prepare('SELECT * FROM traces WHERE tool = ? ORDER BY id ASC').all(tool);

/** dataRoot 全文件扫描：任何文件（含 SQLite/WAL）出现测试密钥都算失败。 */
function scanDataRootFor(secret) {
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      let buf;
      try { buf = fs.readFileSync(full); } catch { continue; }
      if (buf.includes(Buffer.from(secret, 'utf8'))) hits.push(full);
    }
  };
  walk(dataRoot);
  return hits;
}

/** SQLite 全表扫描（指定表的所有文本列），确认密钥没进库。 */
function scanTablesFor(secret) {
  const sqlite = dbmod.getDb().sqlite;
  const hits = [];
  for (const table of ['traces', 'agent_messages', 'events', 'audit_log', 'budget_usage', 'agent_runs']) {
    const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name));
    if (!columns.length) continue;
    const where = columns.map((c) => `CAST(${c} AS TEXT) LIKE ?`).join(' OR ');
    const args = columns.map(() => `%${secret}%`);
    const row = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...args);
    if (Number(row.n) > 0) hits.push(`${table}=${row.n}`);
  }
  return hits;
}

try {
  stub = await startStubServer({ apiKey: API_KEY });
  stub.script('ok_probe', [{ content: 'pong' }]);
  // 端点迟迟不回包：验证连接测试按配置超时终止，而不是一直挂着。
  stub.script('slow_probe', [{ content: 'pong', delay_ms: 2500 }]);

  server = http.createServer((req, res) => {
    void handleRequest(req, res, { version: 'smoke-model-config' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  token = localToken.ensureLocalToken(dataRoot).token;

  /* ====================================================================== *
   * 1. 未配置
   * ====================================================================== */
  group('1. 未配置：configured=false / realModel=false / 原因明确');
  {
    const status = await getStatus();
    assert.equal(status.configured, false, JSON.stringify(status));
    assert.equal(status.realModel, false);
    assert.equal(status.semanticJudgement, false, '未配置时绝不能声称做过语义判断');
    assert.ok(typeof status.degradeReason === 'string' && status.degradeReason.length > 0, '必须给出降级原因');
    assert.match(status.degradeReason, /fake-model/, status.degradeReason);
    assert.equal(status.endpointHost, null);
    assert.equal(status.model, null);
    assert.equal(status.lastCallAt, null);
    assert.equal(status.keystoreKind, 'memory', 'OPC_MODEL_KEYSTORE=memory 应被识别');
    assert.equal(status.configFileError, null);
    assert.equal(stub.requests.length, 0, '未配置时不得有任何远程请求');

    // 状态响应里不能出现密钥字段，也不能出现“密钥已保存”这类误导信息。
    assert.equal(JSON.stringify(status).includes('apiKey'), false, '状态响应不得含 apiKey 字段');
    assert.equal(JSON.stringify(status).includes('api_key'), false);

    // 未配置时测试连接：明确报缺项，且同样零远程请求。
    const test = await request('POST', '/api/model/test', { withToken: true, body: {} });
    assert.equal(test.status, 200);
    assert.equal(test.body.ok, false);
    assert.equal(test.body.errorCode, 'E_MODEL_CONFIG_INCOMPLETE', JSON.stringify(test.body));
    assert.equal(test.body.httpStatus, null);
    assert.equal(stub.requests.length, 0, '缺项测试不得发远程请求');
    ok('未配置状态与测试连接都显式降级，零远程请求');
  }

  /* ====================================================================== *
   * 2. 保存合法配置 + egressAck=true
   * ====================================================================== */
  group('2. 保存合法配置（egressAck=true）→ 真实模型生效');
  {
    // 无令牌 / 错令牌：写接口必须先拒绝，而且不能留下半截配置。
    const noToken = await request('PUT', '/api/model/config', {
      body: { provider: 'openai-compatible', baseUrl: `${stub.base_url}/ok_probe`, model: 'stub-model-v1', apiKey: API_KEY, egressAck: true, timeoutMs: 15000, maxOutputTokens: 1024, temperature: 0, budgetLimitCny: null },
    });
    assert.equal(noToken.status, 401, buildDebug(noToken));
    assert.equal(noToken.body.error.code, 'E_LOCAL_TOKEN_REQUIRED');
    assert.equal(fs.existsSync(configFile()), false, '无令牌的写请求不得落盘任何配置');

    const badToken = await request('PUT', '/api/model/config', {
      withToken: true, tokenValue: 'not-the-real-token',
      body: { provider: 'openai-compatible', baseUrl: `${stub.base_url}/ok_probe`, model: 'stub-model-v1', apiKey: API_KEY, egressAck: true, timeoutMs: 15000, maxOutputTokens: 1024, temperature: 0, budgetLimitCny: null },
    });
    assert.equal(badToken.status, 403, buildDebug(badToken));
    assert.equal(badToken.body.error.code, 'E_LOCAL_TOKEN_INVALID');
    assert.equal(fs.existsSync(configFile()), false, '错令牌的写请求不得落盘任何配置');
    ok('无令牌 401 / 错令牌 403，且都不落盘（fail-closed）');

    const saved = await saveConfig({ apiKey: API_KEY });
    assert.equal(saved.status, 200, buildDebug(saved));
    assert.equal(saved.body.apply, 'immediate');
    assert.equal(saved.body.keyStored, true);
    assert.ok(saved.body.status.realModel, `保存后应启用真实模型：${JSON.stringify(saved.body.status)}`);
    assert.equal(saved.body.status.semanticJudgement, true);
    assert.equal(saved.body.status.configured, true);
    assert.equal(saved.body.status.degradeReason, null);
    assert.equal(saved.body.status.endpointHost, `127.0.0.1:${stub.port}`, '只暴露主机名+端口，不含路径');
    assert.equal(saved.body.status.model, 'stub-model-v1');
    assert.equal(saved.body.status.provider, 'openai-compatible');
    assert.equal(saved.body.status.budgetLimitCny, 10);
    assert.equal(saved.body.status.budgetUsedCny, null, '没有单价就不许把 token 数当人民币');
    assert.equal(saved.body.status.budgetUsedTokens, 0);
    assert.ok(saved.body.status.budgetNote.includes('token'), '预算口径必须说明');
    assert.ok(saved.body.warnings.some((w) => w.includes('内存')), `内存 KeyStore 必须显式警告：${saved.body.warnings}`);
    assert.equal(JSON.stringify(saved.body).includes(API_KEY), false, '响应体不得回显密钥');
    ok('保存成功：immediate 生效、真实可用、端点只给主机名、密钥不回显');

    // 落盘内容：非密钥配置在，密钥绝不在。
    const onDisk = readConfigFile();
    assert.equal(onDisk.baseUrl, `${stub.base_url}/ok_probe`);
    assert.equal(onDisk.model, 'stub-model-v1');
    assert.equal(onDisk.egressAck, true);
    assert.equal(Object.hasOwn(onDisk, 'apiKey'), false, 'model-config.json 不得含 apiKey 字段');
    assert.deepEqual(Object.keys(onDisk).sort(), [
      'baseUrl', 'budgetLimitCny', 'egressAck', 'maxOutputTokens', 'model',
      'provider', 'temperature', 'timeoutMs', 'updatedAt',
    ]);
    const rawConfig = fs.readFileSync(configFile(), 'utf8');
    assert.equal(rawConfig.includes(API_KEY), false, '配置文件不得含密钥明文');

    // 真实选择器同步生效：activeModel() 走同一套判断（不是设置页自己算的）。
    const active = modelIndex.activeModel();
    assert.equal(active.semantic, true, 'activeModel 必须真的切换到真实模型');
    assert.match(active.identity, /^openai-compatible:stub-model-v1@127\.0\.0\.1/, active.identity);
    ok('model-config.json 只含白名单非密钥字段；activeModel 同步切换');
  }

  /* ====================================================================== *
   * 3. egressAck=false → 强制 fake
   * ====================================================================== */
  group('3. egressAck=false：配置已保存但零远程请求、强制 fake');
  {
    const before = stub.requests.length;
    const saved = await saveConfig({ egressAck: false });
    assert.equal(saved.status, 200, buildDebug(saved));
    assert.equal(saved.body.keyStored, false, '掩码提交（无 apiKey）不得改动已保存密钥');
    assert.equal(saved.body.status.configured, true, '非密钥配置齐备，只是没确认外发');
    assert.equal(saved.body.status.realModel, false, '未确认外发必须强制 fake');
    assert.equal(saved.body.status.semanticJudgement, false);
    assert.match(saved.body.status.degradeReason, /未确认内容外发/, saved.body.status.degradeReason);
    assert.ok(saved.body.warnings.some((w) => w.includes('未确认内容外发')), JSON.stringify(saved.body.warnings));
    // 未确认外发时连“测试连接”都不许发请求。
    const test = await request('POST', '/api/model/test', { withToken: true, body: {} });
    assert.equal(test.body.ok, false);
    assert.equal(test.body.errorCode, 'E_MODEL_EGRESS_NOT_ACKED', JSON.stringify(test.body));
    assert.equal(stub.requests.length, before, '未确认外发时必须零远程请求');
    ok('egressAck=false：状态回 fake、原因明确、测试连接也零远程请求');
  }

  /* ====================================================================== *
   * 4. 测试连接三类：成功 / 401 / 超时
   * ====================================================================== */
  group('4. 测试连接：成功 / 401 / 超时，只发固定 ping');
  {
    const restored = await saveConfig({ apiKey: API_KEY });
    assert.equal(restored.body.status.realModel, true, JSON.stringify(restored.body.status));

    const beforeOk = stub.requests.length;
    const success = await request('POST', '/api/model/test', { withToken: true, body: { timeoutMs: 5000 } });
    assert.equal(success.status, 200, buildDebug(success));
    assert.equal(success.body.ok, true, JSON.stringify(success.body));
    assert.equal(success.body.errorCode, null);
    assert.equal(success.body.httpStatus, 200);
    assert.ok(success.body.latencyMs >= 0, '必须给出真实耗时');
    const probeReq = stub.requests.at(-1);
    assert.equal(stub.requests.length, beforeOk + 1, '成功测试应恰好一次远程请求');
    assert.deepEqual(probeReq.body.messages, [{ role: 'user', content: 'ping' }], '只发固定短文本 ping');
    assert.equal(probeReq.body.max_tokens, 8, '探测请求必须限制输出长度');
    assert.equal(probeReq.authorization, `Bearer ${API_KEY}`, '密钥只走 Authorization 头');
    assert.equal(probeReq.api_key_in_body, false);
    assert.equal(JSON.stringify(probeReq.body).includes(API_KEY), false);
    assert.equal(JSON.stringify(success.body).includes(API_KEY), false, '测试响应不得回显密钥');
    ok(`测试连接成功：${success.body.latencyMs}ms，请求体仅 ping`);

    // 401：密钥不对 → 错误码可读，且不得把密钥回显出来。
    const wrongKeySaved = await request('PUT', '/api/model/config', {
      withToken: true,
      body: { provider: 'openai-compatible', baseUrl: `${stub.base_url}/ok_probe`, model: 'stub-model-v1', apiKey: WRONG_KEY, egressAck: true, timeoutMs: 5000, maxOutputTokens: 1024, temperature: 0, budgetLimitCny: 10 },
    });
    assert.equal(wrongKeySaved.status, 200, buildDebug(wrongKeySaved));
    const unauthorized = await request('POST', '/api/model/test', { withToken: true, body: {} });
    assert.equal(unauthorized.body.ok, false);
    assert.equal(unauthorized.body.errorCode, 'E_MODEL_TEST_UNAUTHORIZED', JSON.stringify(unauthorized.body));
    assert.equal(unauthorized.body.httpStatus, 401);
    assert.match(String(unauthorized.body.errorMessage), /拒绝鉴权/);
    assert.equal(String(unauthorized.body.errorMessage).includes(WRONG_KEY), false, '错误信息必须脱敏');
    assert.equal(unauthorized.text.includes(WRONG_KEY), false);
    ok('401 → E_MODEL_TEST_UNAUTHORIZED，错误信息脱敏');

    // 超时：端点 2500ms 才回包，探测超时配 1000ms（契约下限）→ 明确超时且早于回包结束。
    const slow = await saveConfig({ baseUrl: `${stub.base_url}/slow_probe`, apiKey: API_KEY, timeoutMs: 5000 });
    assert.equal(slow.body.status.realModel, true, JSON.stringify(slow.body.status));
    const startedAt = Date.now();
    const timeout = await request('POST', '/api/model/test', { withToken: true, body: { timeoutMs: 1000 } });
    const elapsed = Date.now() - startedAt;
    assert.equal(timeout.body.ok, false, JSON.stringify(timeout.body));
    assert.equal(timeout.body.errorCode, 'E_MODEL_TEST_TIMEOUT', JSON.stringify(timeout.body));
    assert.equal(timeout.body.httpStatus, null, '超时没有 HTTP 状态');
    assert.ok(elapsed < 2500, `超时必须早于端点回包（2500ms）就终止，实际 ${elapsed}ms`);
    assert.ok(elapsed >= 1000, `超时必须真的等满配置的 1000ms，实际 ${elapsed}ms`);
    ok(`超时 → E_MODEL_TEST_TIMEOUT（${elapsed}ms 终止，未等 2500ms 回包）`);

    // trace：只记元数据（host/model/ok/latency），不含探测正文与密钥。
    const rows = traceRows('model_test');
    assert.ok(rows.length >= 4, `应至少 4 条 model_test trace，实际 ${rows.length}`);
    for (const row of rows) {
      const input = JSON.parse(String(row.input));
      const output = JSON.parse(String(row.output));
      assert.equal(JSON.stringify(input).includes('ping'), false, 'trace 不得写探测正文');
      assert.equal(JSON.stringify(output).includes('ping'), false);
      assert.equal(Object.hasOwn(output, 'content'), false);
      assert.ok(Object.hasOwn(output, 'endpoint_host'), 'trace 必须能定位端点主机');
      assert.ok(Object.hasOwn(output, 'ok'), 'trace 必须记 ok');
      assert.ok(Number(row.latency_ms) >= 0, 'trace 必须记耗时');
      assert.equal(JSON.stringify(row).includes(API_KEY), false, 'trace 不得含密钥');
    }
    const okRows = rows.filter((r) => Number(r.ok) === 1);
    assert.ok(okRows.length >= 1, '成功探测也要留 trace');
    ok('model_test trace 只记 host/model/ok/latency，无正文无密钥');
  }

  /* ====================================================================== *
   * 5. 无令牌的 DELETE
   * ====================================================================== */
  group('5. 清密钥写接口同样要求令牌');
  {
    const noToken = await request('DELETE', '/api/model/key');
    assert.equal(noToken.status, 401, buildDebug(noToken));
    assert.equal(noToken.body.error.code, 'E_LOCAL_TOKEN_REQUIRED');
    const badToken = await request('DELETE', '/api/model/key', { withToken: true, tokenValue: 'nope' });
    assert.equal(badToken.status, 403, buildDebug(badToken));
    assert.equal(badToken.body.error.code, 'E_LOCAL_TOKEN_INVALID');
    const stillReal = await getStatus();
    assert.equal(stillReal.realModel, true, '被拒绝的 DELETE 不得改动状态');
    ok('无令牌 401 / 错令牌 403，DELETE 被拒后状态不变');
  }

  /* ====================================================================== *
   * 6. 清密钥 → 回 fake
   * ====================================================================== */
  group('6. 清密钥 → 回 fake，semantic_judgement=false');
  {
    const cleared = await request('DELETE', '/api/model/key', { withToken: true });
    assert.equal(cleared.status, 200, buildDebug(cleared));
    assert.equal(cleared.body.cleared, true);
    assert.equal(cleared.body.status.realModel, false, JSON.stringify(cleared.body.status));
    assert.equal(cleared.body.status.semanticJudgement, false, '清密钥后必须显式标注未做语义判断');
    assert.equal(cleared.body.status.configured, false);
    assert.ok(String(cleared.body.status.degradeReason).length > 0, '必须给出降级原因');
    const after = await getStatus();
    assert.equal(after.realModel, false);
    assert.equal(after.semanticJudgement, false);
    // 非密钥配置保留（下次填密钥即可用），但密钥确实没了。
    assert.equal(readConfigFile().model, 'stub-model-v1');
    assert.equal(modelIndex.activeModel().semantic, false, '真实选择器也必须回落 fake');
    ok('DELETE /api/model/key 回 fake，配置保留、语义判断显式关闭');
  }

  /* ====================================================================== *
   * 7. Origin 非本机 / 租户隔离
   * ====================================================================== */
  group('7. Origin 非本机拒绝；配置不落租户目录');
  {
    const foreignGet = await request('GET', '/api/model/config', { headers: { origin: 'https://evil.example' } });
    assert.equal(foreignGet.status, 403, buildDebug(foreignGet));
    assert.equal(foreignGet.body.error.code, 'E_ORIGIN_FORBIDDEN');
    const foreignPut = await request('PUT', '/api/model/config', {
      withToken: true,
      headers: { origin: 'https://evil.example' },
      body: { provider: 'openai-compatible', baseUrl: `${stub.base_url}/ok_probe`, model: 'stub-model-v1', apiKey: API_KEY, egressAck: true, timeoutMs: 15000, maxOutputTokens: 1024, temperature: 0, budgetLimitCny: 10 },
    });
    assert.equal(foreignPut.status, 403, buildDebug(foreignPut));
    assert.equal(foreignPut.body.error.code, 'E_ORIGIN_FORBIDDEN');
    assert.equal(readConfigFile().egressAck, true, '跨站请求不得改动配置');
    // 本机来源放行（file:// 与回环），证明拦的是跨站而不是把正常入口也挡了。
    const localOrigin = await request('GET', '/api/model/config', { headers: { origin: 'file://' } });
    assert.equal(localOrigin.status, 200);
    ok('跨站 Origin 403（GET/PUT 都拦），本机 file:// 放行');

    // 模型配置是机器全局：不写进任何租户目录，也不存在租户级副本。
    const tenantsDir = path.join(dataRoot, 'tenants');
    const tenantCopies = fs.existsSync(tenantsDir)
      ? fs.readdirSync(tenantsDir, { recursive: true }).filter((p) => String(p).includes('model-config'))
      : [];
    assert.deepEqual(tenantCopies, [], '模型配置不得落进 tenants/<id>/');
    assert.ok(fs.existsSync(configFile()), '配置应在 dataRoot 根部');
    // 带不同 tenant_id 查询串读到的是同一份（不是租户数据），且不泄漏密钥。
    const a = await request('GET', '/api/model/config?tenant_id=tenant-a');
    const b = await request('GET', '/api/model/config?tenant_id=tenant-b');
    assert.deepEqual(a.body, b.body, '模型配置是机器级状态，不随租户变化');
    assert.equal(a.text.includes(API_KEY), false);

    // 预算聚合读现有 budget_usage：两个租户的当日用量都计入（机器级总账）。
    const now = new Date().toISOString();
    const insert = dbmod.getDb().sqlite.prepare(`
      INSERT INTO budget_usage (tenant_id, agent_id, run_id, session_id, kind, units, cost, detail, at)
      VALUES (?,?,?,?, 'model_tokens', ?, ?, '{}', ?)
    `);
    insert.run('tenant-a', null, 'run-a', 'sess-a', 120, 120, now);
    insert.run('tenant-b', null, 'run-b', 'sess-b', 80, 80, now);
    const usageStatus = await getStatus();
    assert.equal(usageStatus.budgetUsedTokens, 200, `当日 token 用量应为 200：${usageStatus.budgetUsedTokens}`);
    assert.equal(usageStatus.lastCallAt, now, '最近调用时间取自现有 budget_usage');
    assert.equal(usageStatus.budgetUsedCny, null, '没有单价就不编造人民币金额');
    ok('预算/最近调用聚合自现有 budget_usage（跨租户计入，无新表）');
  }

  /* ====================================================================== *
   * 8. 环境变量密钥存储：只读，拒绝写入/清除
   * ====================================================================== */
  group('8. OPC_MODEL_KEYSTORE=env：密钥存储只读，拒绝写/清');
  {
    process.env.OPC_MODEL_KEYSTORE = 'env';
    process.env.OPC_MODEL_API_KEY = ENV_KEY;
    configStore.resetKeyStoreState();

    const envStatus = await getStatus();
    assert.equal(envStatus.keystoreKind, 'env');
    assert.equal(envStatus.realModel, true, '环境变量密钥 + 已保存的非密钥配置 → 真实可用');

    const put = await request('PUT', '/api/model/config', {
      withToken: true,
      body: { provider: 'openai-compatible', baseUrl: `${stub.base_url}/ok_probe`, model: 'stub-model-v1', apiKey: ENV_KEY, egressAck: true, timeoutMs: 15000, maxOutputTokens: 1024, temperature: 0, budgetLimitCny: 10 },
    });
    assert.equal(put.status, 400, buildDebug(put));
    assert.equal(put.body.error.code, 'E_MODEL_KEYSTORE_READONLY');
    const del = await request('DELETE', '/api/model/key', { withToken: true });
    assert.equal(del.status, 400, buildDebug(del));
    assert.equal(del.body.error.code, 'E_MODEL_KEYSTORE_READONLY');
    assert.equal(fs.readFileSync(configFile(), 'utf8').includes(ENV_KEY), false, '环境变量密钥不得被写进配置文件');
    assert.equal(scanDataRootFor(ENV_KEY).length, 0, '环境变量密钥不得落任何文件');
    ok('env 存储拒绝写入/清除（400 E_MODEL_KEYSTORE_READONLY），密钥不落盘');

    delete process.env.OPC_MODEL_API_KEY;
    process.env.OPC_MODEL_KEYSTORE = 'memory';
    configStore.resetKeyStoreState();
    modelIndex.resetActiveModelCache();
  }

  /* ====================================================================== *
   * 9. 重启：非密钥配置仍在，内存密钥回落到 fake，旧令牌失效
   * ====================================================================== */
  group('9. 重启（closeDb/initDb）：配置在、密钥丢、旧令牌失效');
  {
    const saved = await saveConfig({ apiKey: API_KEY });
    assert.equal(saved.body.status.realModel, true, JSON.stringify(saved.body.status));
    const oldToken = token;

    dbmod.closeDb();
    dbmod.initDb(dataRoot);
    // 进程重启语义：内存密钥随进程消失，令牌与模型缓存都要重建。
    configStore.resetKeyStoreState();
    modelIndex.resetActiveModelCache();
    localToken.resetLocalToken();
    token = localToken.ensureLocalToken(dataRoot).token;
    assert.notEqual(token, oldToken, '重启后必须换新令牌');

    const afterRestart = await getStatus();
    assert.equal(afterRestart.realModel, false, '内存密钥丢失后必须回落 fake');
    assert.equal(afterRestart.semanticJudgement, false);
    assert.equal(afterRestart.configured, false);
    assert.equal(afterRestart.model, 'stub-model-v1', '非密钥配置必须仍在');
    assert.equal(afterRestart.endpointHost, `127.0.0.1:${stub.port}`);
    assert.equal(afterRestart.budgetLimitCny, 10);
    assert.ok(String(afterRestart.degradeReason).length > 0);

    const staleToken = await request('PUT', '/api/model/config', {
      withToken: true, tokenValue: oldToken,
      body: { provider: 'openai-compatible', baseUrl: `${stub.base_url}/ok_probe`, model: 'stub-model-v1', egressAck: true, timeoutMs: 15000, maxOutputTokens: 1024, temperature: 0, budgetLimitCny: 10 },
    });
    assert.equal(staleToken.status, 403, buildDebug(staleToken));
    assert.equal(staleToken.body.error.code, 'E_LOCAL_TOKEN_INVALID', '旧令牌必须随重启失效');
    ok('重启后：非密钥配置仍在、模型回落 fake、旧令牌 403');
  }

  /* ====================================================================== *
   * 10. 密钥扫描
   * ====================================================================== */
  group('10. 密钥扫描：dataRoot + SQLite + model-config.json 0 命中');
  {
    const fileHits = [
      ...scanDataRootFor(API_KEY),
      ...scanDataRootFor(WRONG_KEY),
      ...scanDataRootFor(ENV_KEY),
    ];
    assert.deepEqual(fileHits, [], `dataRoot 内不得出现任何测试密钥：${fileHits.join(', ')}`);
    const tableHits = [
      ...scanTablesFor(API_KEY), ...scanTablesFor(WRONG_KEY), ...scanTablesFor(ENV_KEY),
    ];
    assert.deepEqual(tableHits, [], `SQLite 内不得出现任何测试密钥：${tableHits.join(', ')}`);
    const onDisk = readConfigFile();
    assert.equal(JSON.stringify(onDisk).includes('apiKey'), false, 'model-config.json 不得含 apiKey 字段');
    assert.equal(JSON.stringify(onDisk).includes('api_key'), false);
    for (const secret of [API_KEY, WRONG_KEY, ENV_KEY]) {
      assert.equal(fs.readFileSync(configFile(), 'utf8').includes(secret), false);
    }
    // 令牌不放 health、不进日志文件：health 响应里搜不到当前令牌。
    const health = await request('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.text.includes(token), false, 'health 响应不得带本机写令牌');
    assert.ok(fs.existsSync(path.join(dataRoot, 'local-token')), '令牌文件应存在（Electron 主进程从这里读）');
    ok(`扫描 dataRoot ${countFiles(dataRoot)} 个文件、6 张表、${traceRows('model_test').length} 条 model_test trace：0 命中`);
  }

  console.log(`\n[smoke-model-config] ${passed} 组场景全部通过；dataRoot=${dataRoot}`);
} catch (err) {
  console.error('\n[smoke-model-config] FAILED:', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
} finally {
  try { if (server) await new Promise((resolve) => server.close(resolve)); } catch { /* ignore */ }
  try { if (stub) await stub.close(); } catch { /* ignore */ }
  try { dbmod.closeDb(); } catch { /* ignore */ }
  // 需要人工复核扫描证据时用 OPC_SMOKE_KEEP_DATA=1 保留临时 dataRoot（默认清理）。
  if (!process.exitCode && process.env.OPC_SMOKE_KEEP_DATA !== '1') {
    try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* OS 兜底清理 */ }
  } else {
    console.log(`[smoke-model-config] dataRoot 已保留：${dataRoot}`);
  }
}

function buildDebug(res) {
  return `${res.status} ${res.text.slice(0, 600)}`;
}

function countFiles(dir) {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countFiles(path.join(dir, entry.name));
    else n += 1;
  }
  return n;
}
