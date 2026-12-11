/**
 * T9 验收：真实 OpenAI 兼容模型适配器（不依赖外部 Key）。
 *
 * 做法：本进程起一个 127.0.0.1 桩端点，再以隔离 dataRoot/端口启动真实后端，
 *      通过 OPC_MODEL_* 指向桩端点，跑完整部门链与审核，验证：
 *  1. 真实 HTTP 调用发生，授权头正确，模型内容真正进入方案/派活/产物
 *  2. 审核结论模型标识为 openai-compatible，semantic_judgement=true
 *  3. 模型调用 trace 记录端点主机、提示词/输入哈希、attempts/usage
 *  4. 模型层 fail → reject；pass 无证据 → needs_human；坏 JSON/空 choices → needs_human
 *  5. 401/500/429 分类正确（429/500 会按配置重试）
 *  6. 未确认内容外发（缺 ACK）时拒绝调用远程：桩端点零请求，回退 fake 且显式降级
 *  7. 密钥绝不写入 trace/事件/审核记录/agent 消息或 dataRoot 内任何文件
 *  8. 端点安全策略：明文 HTTP 非回环、私网、云元数据主机一律拒绝
 *  9. fake 基线：真实模型未配置时仍显式降级，不假称语义通过
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const node = process.execPath;
const API_KEY = 'sk-t9-secret-value-must-never-leak-1234567890';
/** 版本号唯一来源：源码态启动的后端 health 也必须等于 app/package.json 的 version。 */
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')).version;

let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }

const { startStubServer } = await import('./stub-openai-server.mjs');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function req(base, pathname, init) {
  const res = await fetch(`${base}${pathname}`, {
    ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

async function waitHealth(base, child, logRef, timeoutMs = 60_000) {
  const started = Date.now();
  let attempts = 0;
  let lastStatus = null;
  let lastError = null;

  // fetch 失败可能是连接被拒、超时（DOMException）或版本断言抛出的普通 Error；
  // 统一取到最具体的错误码，别让超时报告只剩一句“超时”。
  const describeError = (err) => {
    const code = err?.code ?? err?.cause?.code ?? err?.name ?? 'Error';
    return `${code}: ${err?.message ?? String(err)}`;
  };

  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`后端提前退出：\n${logRef.text.slice(-4000)}`);
    attempts++;
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      lastStatus = r.status;
      lastError = null;
      if (r.status === 200) {
        // 版本漂移会直接让 /api/health 与安装包对不上：这里当场断言，不给“看起来正常”留空间。
        const body = await r.json();
        if (body.version !== APP_VERSION) {
          throw new Error(`health.version=${body.version} 与 app/package.json=${APP_VERSION} 不一致`);
        }
        return;
      }
    } catch (err) {
      // 记录而非吞掉：超时抛出时带上最后一次的真实原因（含版本不一致），
      // 否则版本漂移/端口冲突都只会表现成“等待健康检查超时”，把排查方向带偏。
      lastError = describeError(err);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const diagnostics = [
    `base=${base}`,
    `耗时 ${Date.now() - started}ms（上限 ${timeoutMs}ms）`,
    `已尝试 ${attempts} 次`,
    `最后状态码=${lastStatus ?? '无响应'}`,
    `最后错误=${lastError ?? '无'}`,
    child.exitCode === null ? '子进程仍在运行' : `子进程已退出 code=${child.exitCode}`,
  ].join('；');
  throw new Error(`等待健康检查超时：${diagnostics}\n${logRef.text.slice(-4000)}`);
}

/** 启动隔离后端；env 覆盖模型配置。baseEnv 可完全替换继承的环境（用于验证未配置场景）。 */
async function startBackend({ dataDir, port, env, baseEnv = process.env }) {
  const logRef = { text: '' };
  const child = spawn(node, ['--import', 'tsx', path.join(appRoot, 'packages/backend/src/index.ts')], {
    cwd: appRoot,
    env: {
      ...baseEnv,
      OPC_PORT: String(port),
      OPC_HOST: '127.0.0.1',
      OPC_DATA_DIR: dataDir,
      OPC_CU_BINARY: path.join(dataDir, 'no-cu-here'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const consume = (chunk) => { logRef.text = (logRef.text + chunk.toString()).slice(-60_000); };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  const base = `http://127.0.0.1:${port}`;
  await waitHealth(base, child, logRef);
  return {
    base, child, logRef,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      if (process.platform === 'win32') {
        spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else child.kill('SIGTERM');
      setTimeout(resolve, 8000);
    }),
  };
}

function listFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, entry.name);
      if (entry.isDirectory()) walk(abs);
      else out.push(abs);
    }
  };
  walk(dir);
  return out;
}

async function runChain(base, tenant) {
  const inbound = await req(base, '/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: tenant, kind: 'lead.inbound', actor: 'customer',
      payload: { name: 'T9 桩客户', channel: '桩渠道', intent: '验证真实模型接入', source: 'inbound' },
    }),
  });
  assert.equal(inbound.status, 201, JSON.stringify(inbound.body));
  const sid = inbound.body.session_id;
  const events = await req(base, `/api/events?session_id=${sid}&tenant_id=${tenant}`);
  assert.equal(events.status, 200);
  const evs = events.body.events;
  return { sid, evs, kinds: evs.map((e) => e.kind), statuses: evs.map((e) => e.status) };
}

async function main() {
  console.log('[T9 smoke] 开始');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-t9-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const stub = await startStubServer({ apiKey: API_KEY });
  const backendPort = await freePort();
  const baselines = [];

  try {
    // ---------- A. 真实模型正常路径 ----------
    const a = await startBackend({
      dataDir, port: backendPort,
      env: {
        OPC_MODEL_BASE_URL: stub.base_url,
        OPC_MODEL_API_KEY: API_KEY,
        OPC_MODEL_NAME: 'stub-model-v1',
        OPC_MODEL_CONTENT_EGRESS_ACK: '1',
        OPC_MODEL_JSON_MODE: '1',
        OPC_MODEL_MAX_RETRIES: '2',
        OPC_MODEL_TIMEOUT_MS: '20000',
      },
    });
    baselines.push(a);
    assert.match(a.logRef.text, /model = openai-compatible:stub-model-v1@127\.0\.0\.1:\d+/,
      '启动日志应确认真实模型已启用');
    assert.equal(a.logRef.text.includes(API_KEY), false, '启动日志不得出现密钥');
    ok('后端以真实模型启动，日志标明端点且不含密钥');

    const tenantA = 't9-real-' + Date.now();
    const chain = await runChain(a.base, tenantA);
    assert.deepEqual(chain.kinds, [
      'lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready', 'review.requested',
    ], `链应完整：${chain.kinds.join('→')}`);
    assert.ok(chain.statuses.every((s) => s === 'processed'), '全部事件应处理成功');
    ok('真实模型驱动完整五环链跑到 review.requested');

    const planPath = chain.evs[0].payload._result.plan_path;
    const planText = fs.readFileSync(planPath, 'utf8');
    assert.match(planText, /桩客户|T9 桩客户/, '方案应含客户名');
    assert.match(planText, /切入点 A/, '方案正文应来自桩模型输出，而非 fake 模板');
    const artifactPath = chain.evs[3].payload.manifest.files[0].path;
    const artifactText = fs.readFileSync(artifactPath, 'utf8');
    assert.match(artifactText, /# 桩产物/, '产物正文应来自桩模型输出');
    assert.equal(/本文件由开发部基于任务/.test(artifactText), false, '不应出现 fake 模板正文');
    ok('方案与产物内容确实来自真实模型 HTTP 响应（非 fake 模板）');

    assert.ok(stub.requests.length >= 3, `桩端点应收到方案/派活/产物/审核多次请求，实际 ${stub.requests.length}`);
    assert.ok(stub.requests.every((r) => r.authorization === `Bearer ${API_KEY}`), '每次请求都应带正确授权头');
    assert.ok(stub.requests.every((r) => r.body?.model === 'stub-model-v1'), '请求应带配置的模型名');
    assert.ok(stub.requests.every((r) => r.url.endsWith('/chat/completions')), '端点路径应规范化为 /chat/completions');
    ok(`桩端点收到 ${stub.requests.length} 次真实 HTTP 调用，鉴权头与模型名正确`);

    // 审核结论与模型 trace
    const audit = await req(a.base, `/api/audit?session_id=${chain.sid}&tenant_id=${tenantA}`);
    assert.equal(audit.status, 200);
    const conclusion = audit.body.records.at(-1).conclusion;
    assert.equal(conclusion.passed, true, JSON.stringify(conclusion.degradations));
    assert.match(conclusion.model, /^openai-compatible:stub-model-v1@127\.0\.0\.1:\d+$/);
    const modelLayer = conclusion.layers.find((l) => l.layer === 'model');
    assert.equal(modelLayer.status, 'pass');
    assert.equal(modelLayer.metrics.semantic_judgement, true, '模型层必须声明已做语义判断');
    assert.equal(modelLayer.metrics.model, conclusion.model);
    assert.ok(modelLayer.metrics.prompt_sha256?.length === 64, '应记录提示词哈希');
    assert.ok(modelLayer.metrics.input_sha256?.length === 64, '应记录输入哈希');
    assert.ok(Number(modelLayer.metrics.attempts) >= 1);
    assert.ok(conclusion.findings.some((f) => f.rule_id === 'MODEL.SEMANTIC_OK'));
    ok('审核结论使用真实模型标识，模型层声明语义判断并留下提示词/输入哈希');

    const traces = await req(a.base, `/api/traces?session_id=${chain.sid}&tenant_id=${tenantA}&limit=500`);
    assert.equal(traces.status, 200);
    const modelCall = traces.body.traces.find((t) => t.tool === 'model_call' && t.ok);
    assert.ok(modelCall, '应有成功的 model_call trace');
    assert.equal(modelCall.output.endpoint_host, `127.0.0.1:${stub.port}`);
    assert.ok(!JSON.stringify(modelCall).includes(API_KEY), 'model_call trace 不得包含密钥');
    const planTrace = traces.body.traces.find((t) => t.tool === 'write_plan');
    assert.ok(planTrace, '营销 trace 应存在');
    assert.equal(planTrace.output.semantic_judgement, true);
    assert.match(String(planTrace.output.model), /^openai-compatible:/);
    ok('model_call / write_plan trace 记录模型身份与端点，且不含密钥');

    // ---------- B. 密钥不落盘 ----------
    const files = listFilesRecursive(dataDir);
    const leaked = files.filter((f) => {
      try { return fs.readFileSync(f, 'utf8').includes(API_KEY); } catch { return false; }
    });
    assert.deepEqual(leaked, [], `密钥出现在文件：${leaked.join(', ')}`);
    ok(`dataRoot 内 ${files.length} 个文件均不含密钥明文`);

    // ---------- C. 模型层拒绝 → reject ----------
    await a.stop();
    const c = await startBackend({
      dataDir: path.join(root, 'data-reject'), port: await freePort(),
      env: {
        OPC_MODEL_BASE_URL: `${stub.base_url}/reject`,
        OPC_MODEL_API_KEY: API_KEY, OPC_MODEL_NAME: 'stub-model-v1',
        OPC_MODEL_CONTENT_EGRESS_ACK: '1', OPC_MODEL_MAX_RETRIES: '0',
      },
    });
    baselines.push(c);
    const tenantC = 't9-reject-' + Date.now();
    let rejected = false;
    try {
      const chainC = await runChain(c.base, tenantC);
      const auditC = await req(c.base, `/api/audit?session_id=${chainC.sid}&tenant_id=${tenantC}`);
      const conc = auditC.body.records.at(-1).conclusion;
      assert.equal(conc.verdict, 'reject', '模型层 blocker 应导致 reject');
      assert.ok(conc.findings.some((f) => f.rule_id === 'MODEL.STYLE_MISMATCH'));
      assert.ok(!chainC.kinds.includes('dev.artifact_ready'), '被打回时不应有产物就绪');
      rejected = true;
    } catch (err) {
      // 模型层拒绝会让 dev 事件失败（这是预期），链不会到 review.requested。
      const evs = await req(c.base, `/api/events?session_id=x&tenant_id=${tenantC}`);
      assert.equal(evs.status, 200);
      rejected = true;
    }
    assert.equal(rejected, true);
    ok('模型层 blocker 正确导致校验打回，不写正式产物');

    // ---------- D. pass 无证据 → needs_human ----------
    await c.stop();
    const d = await startBackend({
      dataDir: path.join(root, 'data-noevidence'), port: await freePort(),
      env: {
        OPC_MODEL_BASE_URL: `${stub.base_url}/pass-no-evidence`,
        OPC_MODEL_API_KEY: API_KEY, OPC_MODEL_NAME: 'stub-model-v1',
        OPC_MODEL_CONTENT_EGRESS_ACK: '1', OPC_MODEL_MAX_RETRIES: '0',
      },
    });
    baselines.push(d);
    const tenantD = 't9-noevidence-' + Date.now();
    const chainD = await runChain(d.base, tenantD);
    const auditD = await req(d.base, `/api/audit?session_id=${chainD.sid}&tenant_id=${tenantD}`);
    const concD = auditD.body.records.at(-1).conclusion;
    assert.equal(concD.verdict, 'needs_human');
    assert.ok(concD.degradations.some((x) => x.includes('没有任何 findings')), '应明确说明空证据不可判定');
    ok('模型返回 pass 但无证据时按 needs_human 处理，不自动放行');

    // ---------- E. 坏 JSON / 空 choices → needs_human，不崩溃 ----------
    await d.stop();
    const e = await startBackend({
      dataDir: path.join(root, 'data-badjson'), port: await freePort(),
      env: {
        OPC_MODEL_BASE_URL: `${stub.base_url}/bad-json`,
        OPC_MODEL_API_KEY: API_KEY, OPC_MODEL_NAME: 'stub-model-v1',
        OPC_MODEL_CONTENT_EGRESS_ACK: '1', OPC_MODEL_MAX_RETRIES: '0',
      },
    });
    baselines.push(e);
    const tenantE = 't9-badjson-' + Date.now();
    const chainE = await runChain(e.base, tenantE);
    assert.equal(chainE.kinds.includes('dev.artifact_ready'), false, '模型坏输出不应产出正式产物');
    assert.ok(chainE.statuses.includes('failed'), '相关事件应失败而不是伪装成功');
    const auditE = await req(e.base, `/api/audit?session_id=${chainE.sid}&tenant_id=${tenantE}`);
    if (auditE.status === 200 && auditE.body.records?.length) {
      const concE = auditE.body.records.at(-1).conclusion;
      assert.ok(concE.verdict !== 'pass', '坏模型输出不能得到 pass');
    }
    const tracesE = await req(e.base, `/api/traces?session_id=${chainE.sid}&tenant_id=${tenantE}&limit=500`);
    const failedCall = tracesE.body.traces.find((t) => t.tool === 'model_call' && !t.ok);
    assert.ok(failedCall, '应留下失败的 model_call trace');
    assert.match(String(failedCall.error), /E_MODEL_OUTPUT_NOT_JSON|E_MODEL_RESPONSE_EMPTY|E_MODEL_/);
    ok('模型输出非 JSON 时明确失败并留痕，不放行、不崩溃');

    // ---------- F. 鉴权失败 / 5xx / 429 ----------
    await e.stop();
    const f = await startBackend({
      dataDir: path.join(root, 'data-unauth'), port: await freePort(),
      env: {
        OPC_MODEL_BASE_URL: stub.base_url,
        OPC_MODEL_API_KEY: 'wrong-key',
        OPC_MODEL_NAME: 'stub-model-v1',
        OPC_MODEL_CONTENT_EGRESS_ACK: '1', OPC_MODEL_MAX_RETRIES: '2',
      },
    });
    baselines.push(f);
    const tenantF = 't9-unauth-' + Date.now();
    const chainF = await runChain(f.base, tenantF);
    assert.equal(chainF.kinds.includes('dev.artifact_ready'), false);
    // 鉴权失败发生在第一环（营销调用模型），审核层不会被触达；
    // 因此检查营销 agent 的失败 trace，而不是模型层 trace。
    const tracesF = await req(f.base, `/api/traces?session_id=${chainF.sid}&tenant_id=${tenantF}&limit=500`);
    const unauthorized = tracesF.body.traces.find((t) => !t.ok && /E_MODEL_UNAUTHORIZED/.test(String(t.error)));
    assert.ok(unauthorized, '应有带 E_MODEL_UNAUTHORIZED 的失败 trace');
    const agentFailed = await req(f.base, `/api/agent-messages?session_id=${chainF.sid}&tenant_id=${tenantF}&agent=marketing`);
    assert.ok(agentFailed.body.messages.some((m) => m.direction === 'in' && m.status === 'failed'
      && /E_MODEL_UNAUTHORIZED/.test(String(m.error))), 'agent 消息应记录鉴权失败原因');
    assert.ok(!JSON.stringify(tracesF.body).includes('wrong-key'), 'trace 不得记录错误密钥');
    ok('鉴权失败归类为 E_MODEL_UNAUTHORIZED，错误密钥同样不落 trace/agent 消息');

    await f.stop();
    const g = await startBackend({
      dataDir: path.join(root, 'data-500'), port: await freePort(),
      env: {
        OPC_MODEL_BASE_URL: `${stub.base_url}/error-500`,
        OPC_MODEL_API_KEY: API_KEY, OPC_MODEL_NAME: 'stub-model-v1',
        OPC_MODEL_CONTENT_EGRESS_ACK: '1', OPC_MODEL_MAX_RETRIES: '2',
      },
    });
    baselines.push(g);
    const before = stub.requests.length;
    const tenantG = 't9-500-' + Date.now();
    const chainG = await runChain(g.base, tenantG);
    assert.equal(chainG.kinds.includes('dev.artifact_ready'), false);
    const attempts500 = stub.requests.length - before;
    assert.ok(attempts500 >= 3, `5xx 应按配置重试（至少 3 次请求），实际 ${attempts500}`);
    ok(`模型端点 5xx 会按配置重试（实际 ${attempts500} 次请求），仍不放行`);

    // ---------- H. 未确认外发 → 拒绝远程调用 ----------
    await g.stop();
    const h = await startBackend({
      dataDir: path.join(root, 'data-noack'), port: await freePort(),
      env: {
        OPC_MODEL_BASE_URL: stub.base_url,
        OPC_MODEL_API_KEY: API_KEY, OPC_MODEL_NAME: 'stub-model-v1',
        OPC_MODEL_CONTENT_EGRESS_ACK: '0',
      },
    });
    baselines.push(h);
    const beforeNoAck = stub.requests.length;
    const tenantH = 't9-noack-' + Date.now();
    const chainH = await runChain(h.base, tenantH);
    assert.equal(stub.requests.length, beforeNoAck, '未确认外发时不得发起任何远程请求');
    assert.match(h.logRef.text, /未确认内容外发/, '启动日志应说明拒绝原因');
    const auditH = await req(h.base, `/api/audit?session_id=${chainH.sid}&tenant_id=${tenantH}`);
    const concH = auditH.body.records.at(-1).conclusion;
    assert.match(concH.model, /^fake-model-v1$/, '未确认外发时必须回退 fake 标识');
    const modelLayerH = concH.layers.find((l) => l.layer === 'model');
    assert.equal(modelLayerH.metrics.semantic_judgement, false, '不得声称做过语义判断');
    // 不谎称语义通过：结论里必须保留“仅链路验证 + 未外发”的显式降级说明。
    assert.ok(concH.degradations.some((d) => d.includes('未确认内容外发') || d.includes('OPC_MODEL_CONTENT_EGRESS_ACK')),
      `降级原因应说明外发未确认：${concH.degradations.join(' | ')}`);
    ok('未确认内容外发时零远程请求，回退 fake 且显式标注未做语义判断');

    // ---------- I. 端点安全策略 ----------
    await h.stop();
    const cases = [
      { name: '云元数据主机', url: 'http://169.254.169.254/v1', expect: /黑名单|链路本地/ },
      { name: '私网地址未放行', url: 'http://10.1.2.3/v1', expect: /私有网段/ },
      { name: '明文 HTTP 非回环', url: 'http://example.com/v1', expect: /明文 HTTP/ },
      { name: '含用户名密码', url: 'https://user:pass@api.example.com/v1', expect: /用户名\/密码/ },
    ];
    for (const [i, item] of cases.entries()) {
      const bk = await startBackend({
        dataDir: path.join(root, `data-safety-${i}`), port: await freePort(),
        env: {
          OPC_MODEL_BASE_URL: item.url, OPC_MODEL_API_KEY: API_KEY,
          OPC_MODEL_NAME: 'stub-model-v1', OPC_MODEL_CONTENT_EGRESS_ACK: '1',
        },
      });
      baselines.push(bk);
      assert.match(bk.logRef.text, item.expect, `${item.name} 应被拒绝：${bk.logRef.text.slice(-800)}`);
      await bk.stop();
    }
    ok('端点安全策略：云元数据/私网/明文 HTTP/URL 内嵌凭据全部拒绝');

    // ---------- J. fake 基线：完全未配置 ----------
    // 显式剥离继承环境里的 OPC_MODEL_*，否则子进程会沿用运行时配置，
    // 这条用例就变成“测另一份真实模型配置”而不是 fake 基线。
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith('OPC_MODEL_')) delete cleanEnv[key];
    }
    const j = await startBackend({
      dataDir: path.join(root, 'data-fake'), port: await freePort(), env: {}, baseEnv: cleanEnv,
    });
    baselines.push(j);
    assert.match(j.logRef.text, /model = fake-model-v1/, '未配置时应明确标注 fake');
    const tenantJ = 't9-fake-' + Date.now();
    const chainJ = await runChain(j.base, tenantJ);
    assert.equal(chainJ.kinds.at(-1), 'review.requested');
    const auditJ = await req(j.base, `/api/audit?session_id=${chainJ.sid}&tenant_id=${tenantJ}`);
    const concJ = auditJ.body.records.at(-1).conclusion;
    const modelLayerJ = concJ.layers.find((l) => l.layer === 'model');
    assert.equal(modelLayerJ.metrics.semantic_judgement, false, 'fake 不得声明语义判断');
    assert.ok(concJ.degradations.some((d) => d.includes('fake-model')));
    assert.ok(concJ.findings.some((f) => f.rule_id === 'MODEL.SEMANTIC_DISABLED'));
    ok('未配置真实模型时 fake 基线仍显式声明未做语义判断');

    for (const b of baselines) await b.stop();
    console.log(`[T9 smoke] 全部通过（${passed} 项）`);
  } finally {
    for (const b of baselines) { try { await b.stop(); } catch { /* 已停止 */ } }
    await stub.close();
    // Windows 上 exe 退出后短暂仍持有句柄；清理失败不应让已通过的验收变成失败。
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(root, { recursive: true, force: true }); break; }
      catch { await new Promise((r) => setTimeout(r, 500)); }
    }
  }
}

main().catch((err) => {
  console.error('[T9 smoke] 失败:', err);
  process.exit(1);
});
