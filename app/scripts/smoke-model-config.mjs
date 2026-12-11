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
// 不设置 OPC_MODEL_KEYSTORE → 走默认 dpapi（owner 拍板后的产品默认），先验证 DPAPI 持久化。
for (const key of Object.keys(process.env)) {
  if (key.startsWith('OPC_MODEL_')) delete process.env[key];
}

const { startStubServer } = await import('./stub-openai-server.mjs');
const { spawnSync } = await import('node:child_process');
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
const keyFile = () => path.join(dataRoot, 'keys', 'model-key.bin');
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
    assert.equal(status.keystoreKind, 'dpapi', '未显式指定时默认走 Windows DPAPI 持久化');
    assert.equal(status.keystoreDegradeReason, null, 'DPAPI 可用时不得有降级原因');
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
    // 设置页表单回填所需的字段：整段 baseUrl + 模型参数 + 是否已存密钥（永不回密钥本身）。
    assert.equal(saved.body.status.baseUrl, `${stub.base_url}/ok_probe`, '状态必须回传完整 baseUrl 供表单回填');
    assert.equal(typeof saved.body.status.hasKey, 'boolean', 'hasKey 只回布尔，不回掩码/长度');
    assert.equal(saved.body.status.hasKey, true);
    assert.equal(saved.body.status.egressAck, true);
    assert.equal(saved.body.status.timeoutMs, 15000);
    assert.equal(saved.body.status.maxOutputTokens, 1024);
    assert.equal(saved.body.status.temperature, 0);
    assert.equal(saved.body.status.budgetLimitCny, 10);
    assert.equal(saved.body.status.budgetUsedCny, null, '没有单价就不许把 token 数当人民币');
    assert.equal(saved.body.status.budgetUsedTokens, 0);
    assert.ok(saved.body.status.budgetNote.includes('token'), '预算口径必须说明');
    assert.ok(saved.body.warnings.some((w) => w.includes('DPAPI')), `DPAPI 持久化必须显式告知：${saved.body.warnings}`);
    assert.equal(JSON.stringify(saved.body).includes(API_KEY), false, '响应体不得回显密钥');
    ok('保存成功：immediate 生效、真实可用、端点只给主机名、密钥不回显');

    // 密钥落 DPAPI 密文：文件存在、可解出、但绝不含明文。
    const cipherText = fs.readFileSync(keyFile(), 'utf8').trim();
    assert.ok(cipherText.length > 0, 'DPAPI 密文文件必须非空');
    assert.equal(cipherText.includes(API_KEY), false, 'DPAPI 文件不得含密钥明文');
    assert.ok(/^[A-Za-z0-9+/=]+$/.test(cipherText), '密文应是 base64 文本（单行）');
    assert.ok(Buffer.from(cipherText, 'base64').length > 0, 'base64 必须可解码');
    assert.equal(fs.readFileSync(configFile(), 'utf8').includes(API_KEY), false, 'model-config.json 不得含密钥');

    // 落盘内容：非密钥配置在，密钥绝不在。
    const onDisk = readConfigFile();
    assert.equal(onDisk.baseUrl, `${stub.base_url}/ok_probe`);
    assert.equal(onDisk.model, 'stub-model-v1');
    assert.equal(onDisk.egressAck, true);
    assert.equal(Object.hasOwn(onDisk, 'apiKey'), false, 'model-config.json 不得含 apiKey 字段');
    assert.deepEqual(Object.keys(onDisk).sort(), [
      'baseUrl', 'budgetLimitCny', 'egressAck', 'maxOutputTokens', 'model',
      'pricePer1kTokensCny', 'provider', 'temperature', 'timeoutMs', 'updatedAt',
    ]);
    assert.equal(onDisk.pricePer1kTokensCny, null, '未提交单价时落盘应为 null（不是 0 元）');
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
    assert.equal(after.hasKey, false, '清密钥后 hasKey 必须为 false');
    assert.equal(after.baseUrl, readConfigFile().baseUrl, '清密钥不能丢非密钥配置（baseUrl 应与落盘一致）');
    // 非密钥配置保留（下次填密钥即可用），但密钥确实没了：DPAPI 密文文件必须不存在。
    assert.equal(readConfigFile().model, 'stub-model-v1');
    assert.equal(fs.existsSync(keyFile()), false, '清密钥必须同时删掉 DPAPI 密文文件');
    assert.equal(modelIndex.activeModel().semantic, false, '真实选择器也必须回落 fake');
    ok('DELETE /api/model/key 回 fake，DPAPI 文件已删除，配置保留、语义判断显式关闭');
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
    assert.equal(usageStatus.budgetUsedCny, null, '没有单价时金额必须为 null，不能把 token 当钱');
    assert.equal(usageStatus.pricePer1kTokensCny, null);
    assert.match(String(usageStatus.budgetNote), /未设置单价/, '没单价时要说明“只显示 token 用量”');
    ok('预算/最近调用聚合自现有 budget_usage（跨租户计入，无新表）');

    // 填单价 → 人民币金额按 当日 tokens ÷ 1000 × 单价 折算，四舍五入到分。
    const priced = await saveConfig({ pricePer1kTokensCny: 12.5 });
    assert.equal(priced.status, 200, buildDebug(priced));
    assert.equal(priced.body.status.pricePer1kTokensCny, 12.5);
    assert.equal(priced.body.status.budgetUsedCny, 2.5, `200 tokens × 12.5 元/1k = 2.5 元：${priced.body.status.budgetUsedCny}`);
    assert.equal(priced.body.status.budgetUsedTokens, 200, '金额与 token 用量并存');
    assert.match(String(priced.body.status.budgetNote), /单价/, '有单价时说明折算口径');
    assert.equal(readConfigFile().pricePer1kTokensCny, 12.5, '单价要落盘（非密钥配置）');

    // 分位四舍五入：200 tokens × 0.03 元/1k = 0.006 → 0.01 元。
    const rounded = await saveConfig({ pricePer1kTokensCny: 0.03 });
    assert.equal(rounded.body.status.budgetUsedCny, 0.01, `0.006 应四舍五入到 0.01：${rounded.body.status.budgetUsedCny}`);

    // 单价校验：非负、上限 1000 元 / 1k tokens。
    for (const badPrice of [-1, 1001]) {
      const bad = await saveConfig({ pricePer1kTokensCny: badPrice });
      assert.equal(bad.status, 400, `单价 ${badPrice} 必须被拒绝：${buildDebug(bad)}`);
      assert.equal(bad.body.error.code, 'E_MODEL_CONFIG_INVALID');
    }
    assert.equal(readConfigFile().pricePer1kTokensCny, 0.03, '被拒绝的单价不得覆盖已存值');
    ok('单价：12.5 元/1k → 2.5 元；0.03 → 四舍五入 0.01；-1/1001 被 400 拒绝');
    // 回到“不折算”，后续分组与最初口径一致。
    const clearedPrice = await saveConfig({ pricePer1kTokensCny: null });
    assert.equal(clearedPrice.body.status.budgetUsedCny, null);
    assert.equal(clearedPrice.body.status.budgetUsedTokens, 200);
  }

  /* ====================================================================== *
   * 8. DPAPI 重启：非密钥配置与密钥都还在 → 仍 realModel=true
   * ====================================================================== */
  group('8. DPAPI 重启（closeDb/initDb + 真新进程）：密钥从密文恢复');
  {
    const saved = await saveConfig({ apiKey: API_KEY, pricePer1kTokensCny: 12.5 });
    assert.equal(saved.body.status.realModel, true, JSON.stringify(saved.body.status));
    assert.equal(saved.body.status.keystoreKind, 'dpapi');
    assert.equal(saved.body.status.pricePer1kTokensCny, 12.5);
    assert.equal(saved.body.status.budgetUsedCny, 2.5, '重启前金额按单价折算');
    const cipherBefore = fs.readFileSync(keyFile(), 'utf8').trim();
    const oldToken = token;

    // (a) 进程内重启语义：关库重开 + 丢掉所有密钥缓存/令牌，下一次读取必须真的从磁盘解密。
    dbmod.closeDb();
    dbmod.initDb(dataRoot);
    configStore.resetKeyStoreState();
    modelIndex.resetActiveModelCache();
    localToken.resetLocalToken();
    token = localToken.ensureLocalToken(dataRoot).token;
    assert.notEqual(token, oldToken, '重启后必须换新令牌');

    const afterRestart = await getStatus();
    assert.equal(afterRestart.realModel, true, 'DPAPI 密文必须能恢复密钥，不能回退 fake');
    assert.equal(afterRestart.semanticJudgement, true);
    assert.equal(afterRestart.configured, true);
    assert.equal(afterRestart.keystoreKind, 'dpapi');
    assert.equal(afterRestart.keystoreDegradeReason, null, `解密不该有降级原因：${afterRestart.keystoreDegradeReason}`);
    assert.equal(afterRestart.model, 'stub-model-v1');
    assert.equal(afterRestart.endpointHost, `127.0.0.1:${stub.port}`);
    assert.equal(afterRestart.pricePer1kTokensCny, 12.5, '单价属非密钥配置，重启必须仍在');
    assert.equal(afterRestart.budgetUsedCny, 2.5, '重启后金额口径不变');
    assert.equal(fs.readFileSync(keyFile(), 'utf8').trim(), cipherBefore, '重启不应改动密文');
    ok('closeDb/initDb + 清缓存后仍 realModel=true（密钥由 DPAPI 从磁盘解密恢复）');

    // (b) 真·新进程：另一个 node 进程读同一 dataRoot、同一 DPAPI 密文 → 必须同样可用。
    dbmod.closeDb();
    const childCode = [
      `const dbmod = await import(${JSON.stringify(toUrl('packages/backend/src/data/db.ts'))});`,
      'dbmod.initDb(process.env.OPC_DATA_DIR);',
      `const status = await import(${JSON.stringify(toUrl('packages/backend/src/agents/model/status.ts'))});`,
      'process.stdout.write(JSON.stringify(status.readModelConfigStatus()));',
      'dbmod.closeDb();',
    ].join('\n');
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childCode], {
      cwd: appRoot,
      env: { ...process.env, OPC_DATA_DIR: dataRoot },
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(child.status, 0, `子进程应成功：${String(child.stderr).slice(0, 800)}`);
    const childStatus = JSON.parse(String(child.stdout));
    assert.equal(childStatus.realModel, true, `新进程也必须能解密：${JSON.stringify(childStatus)}`);
    assert.equal(childStatus.keystoreKind, 'dpapi');
    assert.equal(childStatus.model, 'stub-model-v1');
    dbmod.initDb(dataRoot);
    ok('真·新进程（独立 node）读同一密文同样 realModel=true');

    const staleToken = await request('PUT', '/api/model/config', {
      withToken: true, tokenValue: oldToken,
      body: { provider: 'openai-compatible', baseUrl: `${stub.base_url}/ok_probe`, model: 'stub-model-v1', egressAck: true, timeoutMs: 15000, maxOutputTokens: 1024, temperature: 0, budgetLimitCny: 10 },
    });
    assert.equal(staleToken.status, 403, buildDebug(staleToken));
    assert.equal(staleToken.body.error.code, 'E_LOCAL_TOKEN_INVALID', '旧令牌必须随重启失效');
    ok('重启后旧令牌 403（令牌随进程重启失效）');
  }

  /* ====================================================================== *
   * 9. DPAPI 密文损坏：显式降级 fake，原因可读，不崩
   * ====================================================================== */
  group('9. DPAPI 密文损坏：降级 fake 且原因可读');
  {
    fs.writeFileSync(keyFile(), `${Buffer.from('not-a-valid-dpapi-blob').toString('base64')}\n`, 'utf8');
    configStore.resetKeyStoreState();
    modelIndex.resetActiveModelCache();

    const status = await getStatus();
    assert.equal(status.realModel, false, '密文损坏必须降级 fake，不能拿坏密文继续用');
    assert.equal(status.semanticJudgement, false);
    assert.equal(status.keystoreKind, 'dpapi');
    assert.match(String(status.keystoreDegradeReason), /^dpapi_(decrypt_failed|corrupt)/, String(status.keystoreDegradeReason));
    assert.match(String(status.degradeReason), /dpapi_/, `模型级降级原因也要带密钥存储原因：${status.degradeReason}`);
    assert.equal(status.model, 'stub-model-v1', '非密钥配置仍在');
    // 设置页保存能覆盖坏密文（重新写一份有效密文），不需要手工删文件。
    const resaved = await saveConfig({ apiKey: API_KEY });
    assert.equal(resaved.status, 200, buildDebug(resaved));
    assert.equal(resaved.body.status.realModel, true, JSON.stringify(resaved.body.status));
    assert.equal(resaved.body.status.keystoreDegradeReason, null);
    ok(`坏密文 → fake（${String(status.keystoreDegradeReason).slice(0, 60)}…），重新保存后恢复真实模型`);
  }

  /* ====================================================================== *
   * 10. 其它密钥存储：memory 重启丢失 / env 只读
   * ====================================================================== */
  group('10. memory 重启丢密钥 → fake；env 只读拒绝写入/清除');
  {
    process.env.OPC_MODEL_KEYSTORE = 'memory';
    configStore.resetKeyStoreState();
    modelIndex.resetActiveModelCache();
    const saved = await saveConfig({ apiKey: API_KEY });
    assert.equal(saved.body.status.realModel, true, JSON.stringify(saved.body.status));
    assert.equal(fs.readFileSync(keyFile(), 'utf8').includes(API_KEY), false, 'memory 模式不得改动 DPAPI 文件');

    dbmod.closeDb();
    dbmod.initDb(dataRoot);
    configStore.resetKeyStoreState();
    modelIndex.resetActiveModelCache();
    const afterRestart = await getStatus();
    assert.equal(afterRestart.realModel, false, 'memory 模式的密钥必须随重启丢失');
    assert.equal(afterRestart.semanticJudgement, false);
    assert.equal(afterRestart.configured, false);
    assert.equal(afterRestart.model, 'stub-model-v1', '非密钥配置必须仍在');
    ok('memory 模式重启 → 密钥丢失、回落 fake、非密钥配置仍在');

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
    assert.equal(scanDataRootFor(ENV_KEY).length, 0, '环境变量密钥不得落任何文件');

    delete process.env.OPC_MODEL_API_KEY;
    delete process.env.OPC_MODEL_KEYSTORE;
    configStore.resetKeyStoreState();
    modelIndex.resetActiveModelCache();
    // 回到默认 dpapi：文件里还是上一次保存的有效密文 → 真实可用（证明三种模式互不影响）。
    const backToDpapi = await getStatus();
    assert.equal(backToDpapi.keystoreKind, 'dpapi');
    assert.equal(backToDpapi.realModel, true, '切回默认 dpapi 后应恢复真实模型');
    ok('env 只读拒绝写入/清除（400 E_MODEL_KEYSTORE_READONLY）；切回 dpapi 后恢复正常');
  }

  /* ====================================================================== *
   * 11. 密钥扫描
   * ====================================================================== */
  group('11. 密钥扫描：dataRoot + DPAPI 密文 + SQLite + model-config.json 0 命中');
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
    // DPAPI 密文文件单独复核：存在、非空、不含明文、解密后才是密钥。
    const cipherText = fs.readFileSync(keyFile(), 'utf8').trim();
    assert.ok(cipherText.length > 0, 'DPAPI 密文文件必须存在');
    for (const secret of [API_KEY, WRONG_KEY, ENV_KEY]) {
      assert.equal(cipherText.includes(secret), false, `keys/model-key.bin 不得含明文 ${secret.slice(0, 12)}…`);
    }
    assert.equal(cipherText.includes('sk-'), false, '密文里不该出现任何 sk- 前缀片段');
    // 完整 baseUrl（含路径）只回给本机 renderer：trace / 审计 / 平台事件里只能有主机名。
    const savedBaseUrl = readConfigFile().baseUrl;
    const urlPath = new URL(savedBaseUrl).pathname;
    assert.ok(urlPath && urlPath.length > 1, `测试端点应带路径：${savedBaseUrl}`);
    for (const table of ['traces', 'audit_log', 'platform_events', 'budget_usage', 'agent_runs']) {
      const hits = scanTablesFor(urlPath).filter((h) => h.startsWith(`${table}=`));
      assert.deepEqual(hits, [], `${table} 不得出现完整端点 URL 的路径（只允许主机名）：${hits.join(', ')}`);
    }
    // 负向对照：主机名确实在 trace 里，证明上面“路径 0 命中”不是扫描空转。
    const hostHits = scanTablesFor(`127.0.0.1:${stub.port}`).filter((h) => h.startsWith('traces='));
    assert.ok(hostHits.length > 0, 'trace 里应当留有端点主机名（否则说明扫描没生效）');
    // 状态响应只给本机 renderer：既有完整 baseUrl 供表单回填，也只有布尔 hasKey。
    const statusForLeak = await getStatus();
    assert.equal(typeof statusForLeak.hasKey, 'boolean');
    assert.equal(statusForLeak.baseUrl, savedBaseUrl);
    assert.equal(JSON.stringify(statusForLeak).includes(API_KEY), false, '状态响应不得含密钥');

    // 令牌不放 health、不进日志文件：health 响应里搜不到当前令牌。
    const health = await request('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.text.includes(token), false, 'health 响应不得带本机写令牌');
    assert.ok(fs.existsSync(path.join(dataRoot, 'local-token')), '令牌文件应存在（Electron 主进程从这里读）');
    ok(`扫描 dataRoot ${countFiles(dataRoot)} 个文件（含 keys/model-key.bin 密文）、6 张表、${traceRows('model_test').length} 条 model_test trace：0 命中`);
  }


  /* ====================================================================== *
   * 12. 预算硬阻断：超限后下一次模型调用被拒绝，且零远程请求
   * ====================================================================== */
  group('12. 预算硬阻断（D2）：超限拒绝调用 + 审计 + 恢复后放行');
  {
    // 前置：当前是真实的 dpapi 配置（第 10 组已恢复），当日账本已有 200 tokens（第 7 组写入）。
    const before = stub.requests.length;
    // 单价 12.5 元/1k → 200 tokens = 2.50 元；上限压到 1 元 → 已用 >= 上限。
    const tightened = await saveConfig({ apiKey: API_KEY, pricePer1kTokensCny: 12.5, budgetLimitCny: 1 });
    assert.equal(tightened.status, 200, buildDebug(tightened));
    const blockedStatus = tightened.body.status;
    assert.equal(blockedStatus.budgetBlocked, true, `应判定为预算阻断：${JSON.stringify(blockedStatus)}`);
    assert.equal(blockedStatus.budgetUsedCny, 2.5);
    assert.equal(blockedStatus.budgetLimitCny, 1);
    assert.match(String(blockedStatus.budgetNote), /预算已用尽/, '状态必须说明“预算已用尽”');
    assert.match(String(blockedStatus.budgetNote), /已用 2\.50 元/, '状态要带已用金额');
    assert.match(String(blockedStatus.budgetNote), /上限 1\.00 元/, '状态要带上限');
    assert.match(String(blockedStatus.budgetNote), /解除方式/, '状态要告诉用户怎么解除');

    // 真实调用路径（内容生产走同一个 transport）：必须被拒，且一个远程请求都没发。
    const guardedAdapter = modelIndex.activeModel().adapter;
    let guardError = null;
    try {
      await guardedAdapter.generatePlan('预算测试客户', '小红书', '验证预算硬阻断');
    } catch (err) {
      guardError = err;
    }
    assert.ok(guardError, '预算超限时模型调用必须失败，不能照常调用');
    assert.match(String(guardError && guardError.message), /^E_BUDGET_EXHAUSTED/, `错误码必须是 E_BUDGET_EXHAUSTED：${guardError && guardError.message}`);
    assert.equal(stub.requests.length, before, '被阻断的调用不得发出任何远程请求');

    // 窄口子（owner 拍板）：阻断期只放行「测试连接」，而且只发固定短文本、输出 <=16 tokens、超时 <=15s。
    const beforeProbe = stub.requests.length;
    // 故意传一个超大的 timeoutMs（120s），验证会被夹到 15s 上限（审计里能看到实际值）。
    const bypassProbe = await request('POST', '/api/model/test', { withToken: true, body: { timeoutMs: 120000 } });
    assert.equal(bypassProbe.status, 200, buildDebug(bypassProbe));
    assert.equal(bypassProbe.body.ok, true, `阻断期测试连接应被放行：${JSON.stringify(bypassProbe.body)}`);
    assert.equal(bypassProbe.body.httpStatus, 200);
    assert.equal(stub.requests.length, beforeProbe + 1, '排障探测只允许发出 1 次请求');
    const probeReq = stub.requests.at(-1);
    assert.deepEqual(probeReq.body.messages, [{ role: 'user', content: 'ping' }], '只发固定探测文本，不带业务内容');
    assert.ok(Number(probeReq.body.max_tokens) <= 16, `探测输出必须 <=16 tokens：${probeReq.body.max_tokens}`);
    assert.equal(probeReq.body.max_tokens, 8);
    assert.equal(JSON.stringify(probeReq.body).includes(API_KEY), false);

    // 同一窗口、同一传输：内容生产仍然被拒（口子只开在测试连接这一条路径上）。
    let stillBlocked = null;
    try {
      await modelIndex.activeModel().adapter.generatePlan('预算测试客户', '小红书', '阻断期内容生产必须仍被拒');
    } catch (err) {
      stillBlocked = err;
    }
    assert.ok(stillBlocked, '放行探测不得顺带放行内容生产');
    assert.match(String(stillBlocked && stillBlocked.message), /^E_BUDGET_EXHAUSTED/);
    assert.equal(stub.requests.length, beforeProbe + 1, '被拒的内容生产不得新增远程请求');

    // 状态口径：阻断照旧，说明里加“测试连接为排障用途，不计入正常调用”。
    const stillBlockedStatus = await getStatus();
    assert.equal(stillBlockedStatus.budgetBlocked, true, '放行探测不改变 budgetBlocked');
    assert.match(String(stillBlockedStatus.budgetNote), /排障用途/, '说明要写清测试连接是排障用途');

    // 绕过也必须可审计：model.call.blocked_bypass（含已用/上限/用途/端点主机/探测上限）。
    const bypassRows = dbmod.getDb().sqlite.prepare(
      "SELECT action, summary, detail, risk FROM audit_log WHERE action = 'model.call.blocked_bypass'",
    ).all();
    assert.ok(bypassRows.length >= 1, '每次绕过都要留审计');
    const bypassDetail = JSON.parse(String(bypassRows.at(-1).detail));
    assert.equal(bypassDetail.purpose, 'connection_test');
    assert.equal(bypassDetail.used_cny, 2.5);
    assert.equal(bypassDetail.limit_cny, 1);
    assert.equal(bypassDetail.probe_max_output_tokens, 8, '审计要记探测输出上限');
    assert.ok(bypassDetail.probe_timeout_ms <= 15000, `探测超时必须 <=15s：${bypassDetail.probe_timeout_ms}`);
    assert.equal(bypassDetail.probe_timeout_ms, 15000, '调用方传 120s 也应被夹到 15s 上限');
    assert.equal(bypassDetail.endpoint_host, `127.0.0.1:${stub.port}`, '审计只记主机名');
    assert.equal(JSON.stringify(bypassRows).includes(API_KEY), false, '绕过审计不得含密钥');
    const bypassEvents = dbmod.getDb().sqlite.prepare(
      "SELECT payload FROM platform_events WHERE kind = 'model.call.blocked_bypass'",
    ).all();
    assert.ok(bypassEvents.length >= 1, '绕过也要有平台事件');

    // 静态防线：Agent 运行那条 transport 里根本没有跳过字段；放行条件必须同时看 purpose。
    const agentModelSrc = fs.readFileSync(path.join(appRoot, 'packages/backend/src/runtime/agent-model.ts'), 'utf8');
    // 去注释后再判：注释里提这个词是为了解释“为什么这里没有”，真正的防线是类型与调用点里不准出现。
    const stripComments = (src) => src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    assert.equal(stripComments(agentModelSrc).includes('skipBudgetGuard'), false,
      'Agent 运行路径（类型与调用点）不得携带预算跳过开关');
    const guardSrc = fs.readFileSync(path.join(appRoot, 'packages/backend/src/agents/model/budget-guard.ts'), 'utf8');
    assert.match(guardSrc, /skipBudgetGuard === true && context\.purpose === 'connection_test'/, '放行必须同时满足 skip 与 purpose 两个条件');
    ok('阻断期探测放行：1 次 ≤16 tokens 的固定文本 + 审计/事件；内容生产仍被拒');

    // 审计：一条 audit_log + 一条平台事件，且不含密钥与正文。
    const auditRows = dbmod.getDb().sqlite.prepare(
      "SELECT action, summary, detail, risk FROM audit_log WHERE action = 'model.call.blocked'",
    ).all();
    assert.ok(auditRows.length >= 2, `每次阻断都要留审计：${auditRows.length}`);
    const auditDetail = JSON.parse(String(auditRows.at(-1).detail));
    assert.equal(auditDetail.limit_cny, 1);
    assert.equal(auditDetail.used_cny, 2.5);
    assert.equal(auditDetail.used_tokens, 200);
    assert.equal(JSON.stringify(auditRows).includes(API_KEY), false, '审计记录不得含密钥');
    const blockedEvents = dbmod.getDb().sqlite.prepare(
      "SELECT payload FROM platform_events WHERE kind = 'model.call.blocked'",
    ).all();
    assert.ok(blockedEvents.length >= 2, '平台事件也要留痕');

    // 恢复：调高上限 → 下一次调用真的发出去（证明阻断是可解除的，不是永久锁死）。
    const raised = await saveConfig({ pricePer1kTokensCny: 12.5, budgetLimitCny: 100 });
    assert.equal(raised.body.status.budgetBlocked, false);
    const beforeOk = stub.requests.length;
    let allowedError = null;
    try {
      await modelIndex.activeModel().adapter.generatePlan('预算测试客户', '小红书', '恢复后应当放行');
    } catch (err) {
      allowedError = err;
    }
    assert.equal(stub.requests.length, beforeOk + 1, '上限调高后应真的发出一次远程请求');
    assert.equal(/^E_BUDGET_EXHAUSTED/.test(String(allowedError && allowedError.message)), false,
      `解除后不应再被预算拦住：${allowedError && allowedError.message}`);

    // 没设单价 → 不阻断（账本只有 token，无法比较金额）。
    const noPrice = await saveConfig({ pricePer1kTokensCny: null, budgetLimitCny: 1 });
    assert.equal(noPrice.body.status.budgetBlocked, false, '没有单价时不得按金额阻断');
    assert.equal(noPrice.body.status.budgetUsedCny, null);
    ok('超限拒绝调用（零远程请求）+ 审计 + 可恢复；没单价时不阻断');
  }

  /* ====================================================================== *
   * 13. 渲染层接线（不起 Electron）：静态文案断言 + 伪 DOM 行为断言
   * ====================================================================== */
  group('13. 渲染层接线：设置页面板真的调桥接、真的显示后端结果');
  {
    const rendererDir = path.join(appRoot, 'packages/frontend/src/renderer');
    const settingsDir = path.join(rendererDir, 'settings');
    const readFile = (p) => fs.readFileSync(p, 'utf8');
    const html = readFile(path.join(settingsDir, 'index.html'));
    const appJs = readFile(path.join(settingsDir, 'app.js'));
    const dataJs = readFile(path.join(settingsDir, 'data.js'));
    const panelJs = readFile(path.join(settingsDir, 'model-panel.js'));
    const preloadTs = readFile(path.join(appRoot, 'packages/frontend/src/preload/settings.ts'));
    const mainTs = readFile(path.join(appRoot, 'packages/frontend/src/main/index.ts'));

    // (a) 与现状矛盾的旧文案必须消失（现在默认 DPAPI，不是“仅环境变量”）
    for (const [name, text] of [['settings/index.html', html], ['settings/app.js', appJs], ['settings/data.js', dataJs], ['settings/model-panel.js', panelJs]]) {
      assert.equal(text.includes('仅环境变量'), false, `${name} 不得再出现“仅环境变量”文案`);
      assert.equal(/OPC_MODEL_KEY\b/.test(text), false, `${name} 不得残留 OPC_MODEL_KEY 原型文案`);
    }
    // (b) 面板挂载与脚本顺序
    assert.ok(html.indexOf('model-panel.js') > 0, 'index.html 必须加载 model-panel.js');
    assert.ok(html.indexOf('model-panel.js') < html.indexOf('app.js'), 'model-panel.js 必须在 app.js 之前加载');
    assert.ok(appJs.includes('OPC_MODEL_PANEL'), 'providers 页必须挂载真实模型面板');
    // (c) 桥接方法名在 preload / 主进程 / 面板三处对齐
    for (const fn of ['getModelConfig', 'saveModelConfig', 'testModelConnection', 'clearModelKey']) {
      assert.ok(preloadTs.includes(fn), `preload 必须暴露 ${fn}`);
      assert.ok(panelJs.includes(fn), `面板必须调用 ${fn}`);
    }
    for (const channel of ['settings:model:get', 'settings:model:save', 'settings:model:test', 'settings:model:clear-key']) {
      assert.ok(preloadTs.includes(channel) && mainTs.includes(channel), `通道 ${channel} 必须在 preload 与主进程同时存在`);
    }
    // (d) 令牌与后端地址只在主进程：渲染层不得出现
    assert.equal(panelJs.includes('x-opc-local-token'), false, '渲染层不得带一次性令牌（令牌只在主进程）');
    assert.equal(panelJs.includes('127.0.0.1'), false, '渲染层不得拼后端地址');
    assert.ok(mainTs.includes('x-opc-local-token'), '主进程写接口必须带一次性令牌头');
    assert.ok(mainTs.includes('readLocalToken'), '主进程必须从数据目录读取令牌（不落盘、不回传）');
    // 令牌不得进日志：主进程不得打印令牌值
    assert.equal(/console\.[a-z]+\([^)]*\btoken\b/i.test(mainTs), false, '主进程不得把令牌打进日志');
    ok('渲染层静态接线：文案不矛盾、脚本顺序正确、通道对齐、令牌只在主进程');

    // (e) 伪 DOM 行为：面板真的把表单值交给桥接，真的显示后端错误
    const fake = makeFakeDom();
    const calls = { save: [], test: 0, clear: 0, confirm: 0 };
    const baseStatus = {
      configured: false, provider: null, endpointHost: null, baseUrl: null, model: null,
      realModel: false, semanticJudgement: false, hasKey: false, egressAck: null,
      timeoutMs: null, maxOutputTokens: null, temperature: null,
      degradeReason: 'fake-model：未配置真实模型（OPC_MODEL_BASE_URL / OPC_MODEL_API_KEY / OPC_MODEL_NAME），语义与风格判断未执行',
      lastCallAt: null, budgetLimitCny: null, pricePer1kTokensCny: null,
      budgetUsedCny: null, budgetUsedTokens: 0,
      budgetNote: '未设置单价（pricePer1kTokensCny），仅显示 token 用量；在模型配置里填单价即可折算人民币',
      keystoreKind: 'dpapi', keystoreDegradeReason: null, configFileError: null,
    };
    const canned = { status: baseStatus, test: null };
    const bridge = {
      getModelConfig: async () => ({ ok: true, status: 200, body: canned.status }),
      saveModelConfig: async (input) => {
        calls.save.push(input);
        return {
          ok: true, status: 200,
          body: {
            status: { ...baseStatus, configured: true, provider: input.provider, realModel: true, semanticJudgement: true, hasKey: Boolean(input.apiKey), baseUrl: input.baseUrl, model: input.model, degradeReason: null, pricePer1kTokensCny: input.pricePer1kTokensCny ?? null },
            apply: 'immediate', keyStored: Boolean(input.apiKey), warnings: ['当前密钥存储为进程内存（OPC_MODEL_KEYSTORE=memory）'],
          },
        };
      },
      testModelConnection: async () => {
        calls.test += 1;
        if (canned.test) return { ok: true, status: 200, body: canned.test };
        return { ok: true, status: 200, body: { ok: false, latencyMs: 1234, errorCode: 'E_MODEL_TEST_UNAUTHORIZED', errorMessage: '端点拒绝鉴权（HTTP 401）；密钥未写入任何记录', httpStatus: 401 } };
      },
      clearModelKey: async () => {
        calls.clear += 1;
        return { ok: true, status: 200, body: { cleared: true, status: { ...baseStatus, hasKey: false, realModel: false, semanticJudgement: false } } };
      },
    };
    const win = { opcSettings: bridge };
    new Function('window', 'document', panelJs)(win, fake.document);
    assert.ok(win.OPC_MODEL_PANEL && typeof win.OPC_MODEL_PANEL.render === 'function', 'model-panel.js 必须暴露 OPC_MODEL_PANEL.render');

    const panel = win.OPC_MODEL_PANEL;
    panel.__reset();
    let root = null;
    const ctx = {
      rerender: () => { root = panel.render(ctx); },
      toast: () => {},
      setStatus: () => {},
      confirm: (_title, _body, _cta, onOk) => { calls.confirm += 1; onOk(); },
    };
    root = panel.render(ctx);
    assert.match(fakeText(root), /尚未读取|未读取/, '首次渲染应显示“未读取”，不能假装有状态');

    // 拉真实状态
    panel.ensureLoaded(ctx);
    await new Promise((r) => setTimeout(r, 10));
    root = panel.render(ctx);
    assert.match(fakeText(root), /fake · 已降级/, '未配置时应显示 fake 已降级');
    assert.match(fakeText(root), /语义判断：无/, 'fake 必须显示没有语义判断');
    assert.match(fakeText(root), /密钥：未配置/);
    assert.match(fakeText(root), /未设置单价/, '没有单价要显示“仅 token”口径');

    // 表单 → 保存：Key 留空时不得提交 apiKey 字段
    const inputs = root.querySelectorAll('input');
    assert.ok(inputs.length >= 7, `表单应有 provider/baseUrl/model/apiKey/price/budget/egress 七个输入：${inputs.length}`);
    inputs[1].value = 'https://api.example.com/v1'; inputs[1].dispatch('input');
    inputs[2].value = 'gpt-4o-mini'; inputs[2].dispatch('input');
    const saveBtn = () => root.querySelectorAll('button').filter((b) => b.textContent === '保存配置')[0];
    assert.ok(saveBtn(), '必须有「保存配置」按钮');
    saveBtn().dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.save.length, 1, '点一次保存应恰好调一次 saveModelConfig');
    assert.equal(calls.save[0].baseUrl, 'https://api.example.com/v1');
    assert.equal(calls.save[0].model, 'gpt-4o-mini');
    assert.equal(Object.hasOwn(calls.save[0], 'apiKey'), false, 'Key 留空时不得提交 apiKey 字段（避免清空已保存密钥）');
    assert.equal(calls.save[0].egressAck, false, '外发确认应跟随勾选框');
    root = panel.render(ctx);
    assert.match(fakeText(root), /已保存（立即生效）/, '保存后必须显示生效方式');

    // 填了 Key 就必须提交
    root.querySelectorAll('input')[3].value = 'sk-ui-test-key-1234567890';
    root.querySelectorAll('input')[3].dispatch('input');
    root.querySelectorAll('button').filter((b) => b.textContent === '保存配置')[0].dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.save[1].apiKey, 'sk-ui-test-key-1234567890', '填了 Key 必须提交');

    // 测试连接失败：错误码要原样显示
    root = panel.render(ctx);
    root.querySelectorAll('button').filter((b) => b.textContent === '测试连接')[0].dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.test, 1);
    assert.match(fakeText(root), /E_MODEL_TEST_UNAUTHORIZED/, '测试失败必须显示后端错误码');
    assert.match(fakeText(root), /1234ms/, '测试失败也要显示耗时');

    // 清除 Key：必须二次确认，且回 fake
    root = panel.render(ctx);
    root.querySelectorAll('button').filter((b) => b.textContent === '清除密钥')[0].dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.confirm, 1, '清除密钥必须二次确认');
    assert.equal(calls.clear, 1);
    assert.match(fakeText(root), /密钥已清除/, '清除后必须给出明确反馈');

    // 预算阻断的状态与测试反馈：不能只显示一个红点，要给出原因与解除方式。
    canned.status = {
      ...baseStatus,
      configured: true, provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o-mini',
      realModel: true, semanticJudgement: true, hasKey: true, egressAck: true,
      degradeReason: null, budgetLimitCny: 1, pricePer1kTokensCny: 12.5,
      budgetUsedCny: 2.5, budgetUsedTokens: 200, budgetBlocked: true,
      budgetNote: '预算已用尽，模型调用被阻断：当日已用 2.50 元 / 上限 1.00 元。解除方式：调高或清空预算上限，或清空单价。测试连接为排障用途，不计入正常调用。',
    };
    canned.test = { ok: false, latencyMs: 0, errorCode: 'E_BUDGET_EXHAUSTED', errorMessage: '预算已用尽，模型调用被阻断', httpStatus: null };
    root.querySelectorAll('button').filter((b) => b.textContent === '重新读取')[0].dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    root = panel.render(ctx);
    assert.match(fakeText(root), /预算已阻断/, '状态胶囊要显示“预算已阻断”');
    assert.match(fakeText(root), /预算已用尽，模型调用被阻断/, '要说明调用被阻断');
    assert.match(fakeText(root), /调高或清空预算上限/, '要给出解除方式');
    assert.match(fakeText(root), /排障用途/, '要说明测试连接是排障用途（阻断期唯一口子）');
    assert.match(fakeText(root), /测试连接」仍可用于排障/, '要告诉用户阻断期还能怎么排障');
    root.querySelectorAll('button').filter((b) => b.textContent === '测试连接')[0].dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.match(fakeText(root), /E_BUDGET_EXHAUSTED|预算已用尽，模型调用被阻断/, '测试被预算拦住时要显示阻断原因');
    ok('伪 DOM：状态/表单/保存/测试失败/清除/预算阻断全部走桥接并显示后端结果');
  }

  console.log(`
[smoke-model-config] ${passed} 组场景全部通过；dataRoot=${dataRoot}`);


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

/** 伪 DOM 节点：只实现 model-panel.js 用到的最小面（完全在 Node 里跑，不起 Electron）。 */
function makeFakeDom() {
  const document = {
    createElement: (tag) => {
      const node = {
        tagName: String(tag).toUpperCase(),
        className: '', textContent: '', id: '', value: '', type: '', placeholder: '',
        autocomplete: '', spellcheck: true, checked: false, disabled: false,
        min: '', max: '', step: '', hidden: false,
        style: {},
        children: [],
        listeners: {},
        appendChild(child) { node.children.push(child); return child; },
        addEventListener(ev, fn) { (node.listeners[ev] = node.listeners[ev] || []).push(fn); },
        dispatch(ev) { for (const fn of node.listeners[ev] || []) fn({ target: node }); },
        querySelectorAll(sel) {
          const want = String(sel).toUpperCase();
          const out = [];
          (function walk(n) {
            for (const child of n.children) {
              if (child.tagName === want) out.push(child);
              walk(child);
            }
          })(node);
          return out;
        },
      };
      return node;
    },
  };
  return { document };
}

/** 收集节点树里的可见文本（含输入框当前值），用于断言渲染结果。 */
function fakeText(node, out = []) {
  if (!node) return '';
  if (node.tagName === 'INPUT') {
    out.push(`${node.placeholder || ''}${node.value || ''}${node.checked ? 'checked' : ''}`);
  } else if (node.textContent) {
    out.push(String(node.textContent));
  }
  for (const child of node.children || []) fakeText(child, out);
  return out.join(' ');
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
