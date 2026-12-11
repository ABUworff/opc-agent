/**
 * Task 5 / TR-5.1 / TR-5.2 端到端验收：真实 OpenAI 兼容端点 + 真实 Agent 运行循环。
 *
 * 真实性边界：
 * - 只有“模型决策”由本地可编排桩提供（HTTP + JSON，走真实 undici 传输、真实 Authorization 头）；
 * - DB（better-sqlite3 临时 dataRoot）、工具注册表、策略、invoke、trace、预算、事件全部真实；
 * - 没有任何 mock 业务副作用，工具真的写 trace / 真的读表，run 真的落 state。
 *
 * 覆盖（每项都是真实 startAgentRun + 真实 OpenAiAgentModel 指向桩）：
 *  1) 多步原生 tool_calls：连续两个不同工具（whoami / tool_search），每次经真实 invoke 执行并回填，
 *     最终答复落库、trace 绑定 run/agent、usage 写入 budget_usage、逐步 checkpoint 落 agent_run_calls。
 *  2) 严格 JSON 兜底：JsonFallbackAgentModel 从 content 的 ```json 代码块 / 纯 JSON 解析 tool call，
 *     执行并回填，最终答复落库。
 *  3) 非法 JSON：兜底解析失败 / 解析成功但 tool_calls 条目非法 → run 显式 failed，不静默当普通文本完成。
 *  4) 重复调用：同一工具同参连续第 4、5 次触发 E_TOOL_LOOP_DETECTED 工具消息，run 不崩且正常收尾。
 *  5) 轮次上限：桩持续请求工具 → max_turns 触发后 run 终态明确（E_RUN_LIMIT），无无限循环；
 *     模型响应超时：端点慢回包 → 配置的 timeoutMs 生效，run 明确失败 E_MODEL_TIMEOUT。
 *  6) 预算上限：桩持续请求工具 → 预算耗尽后 run 终态明确（E_BUDGET_EXHAUSTED），用量与 budget_usage 一致。
 *  7) 未授权工具：模型请求未 grant 的工具 → 回填 E_TOOL_NOT_GRANTED，run 继续并按契约结束，无副作用。
 *  8) 全程协议/密钥纪律：桩按严格 OpenAI 协议校验每条入站消息（违规即 400），密钥只出现在 Authorization。
 *  9) 超时真正 abort（§19.4-3）：端点慢回包 → 上层 E_MODEL_TIMEOUT 的同时底层连接被中止，
 *     桩观测到 client_aborted、不再投递应答，连接数归零；只 reject 不 abort 的旧实现会在此失败。
 * 10) 长跑不泄漏：连续 40 次真实请求（远超连接池默认规模）后，每次结束连接数归零、TCP 句柄回到基线；
 *     共用 Agent 且不 close 的旧实现会在此失败。
 *
 * 禁止 skip/xfail：任一断言失败即非零退出。
 * 运行：cd app && node --import tsx scripts/smoke-real-model.mjs
 *
 * 反空转：5c / 5d 两组断言都用“旧实现（只 reject 不 abort、共用 Agent 不 close）”复核过——
 * 退回旧实现时这两组会失败，恢复修复后通过。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appRoot = path.resolve(import.meta.dirname, '..');
const toUrl = (p) => pathToFileURL(path.join(appRoot, p)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-real-model-'));
/** 测试密钥：只允许出现在 Authorization 头，绝不进入 prompt / SQLite / trace。 */
const API_KEY = 'sk-stub-real-model-0987654321-secret';

const { startStubServer } = await import('./stub-openai-server.mjs');
const dbmod = await import(toUrl('packages/backend/src/data/db.ts'));
const { ensureTenant } = await import(toUrl('packages/backend/src/data/tenant.ts'));
const registry = await import(toUrl('packages/backend/src/tools/registry.ts'));
const loop = await import(toUrl('packages/backend/src/runtime/agent-loop.ts'));
const { OpenAiAgentModel, JsonFallbackAgentModel } = await import(
  toUrl('packages/backend/src/runtime/agent-model.ts')
);

let stub = null;
let passed = 0;
function ok(label, detail) {
  passed++;
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
}
function group(title) {
  console.log(`\n[${title}]`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sqlite = () => dbmod.getDb().sqlite;
const at = () => new Date().toISOString();

/** 轮询等待条件成立；超时抛错（detail 可为字符串或惰性求值函数）。 */
async function waitUntil(predicate, timeoutMs, detail) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  const text = typeof detail === 'function' ? detail() : detail;
  throw new Error(`等待条件超时（${timeoutMs}ms）：${text}`);
}

/** 轮询到数值稳定（连续两次相同）或超时，返回最后一次取值。 */
async function waitForStable(read, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = read();
  while (Date.now() < deadline) {
    await sleep(50);
    const next = read();
    if (next === last) return next;
    last = next;
  }
  return last;
}

/** 进程内仍存活的 TCP socket 句柄数：用于证明连续调用后没有句柄泄漏。 */
function tcpSocketCount() {
  return process.getActiveResourcesInfo().filter((name) => name === 'TCPSocketWrap').length;
}

try {
  /* ------------------------------ 真实依赖装配 ------------------------------ */
  dbmod.initDb(dataRoot);
  const stamp = Date.now();
  const tenant = `real-model-${stamp}`;
  const agentId = `agent_real_${stamp}`;
  ensureTenant(dataRoot, tenant);
  await registry.loadTools(path.join(appRoot, 'packages/backend/src/tools'));
  // 真实 Agent 记录（不是内置员工，避免依赖 provisionTenant 的固定 id）。
  sqlite().prepare(`
    INSERT INTO agents (id, tenant_id, name, name_key, role, status, autonomy, memory_scope,
                        created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'tester', 'active', 'low', 'agent', 'smoke-real-model', ?, ?)
  `).run(agentId, tenant, `真实端点员工${stamp}`, `realmodel${stamp}`, at(), at());
  // 只授权两个低风险只读工具：whoami / tool_search。create_agent 故意不授权。
  const grant = sqlite().prepare(`
    INSERT INTO tool_grants (tenant_id, agent_id, tool_name, allowed, approval_required,
                             rate_limit_per_minute, conditions, created_at, updated_at)
    VALUES (?, ?, ?, 1, NULL, 1000, '{}', ?, ?)
  `);
  for (const name of ['whoami', 'tool_search']) grant.run(tenant, agentId, name, at(), at());

  stub = await startStubServer({ apiKey: API_KEY });

  /* --------------------------------- 辅助 --------------------------------- */

  /** 真实 RemoteModelConfig：指向桩的 /<scenario>/chat/completions。 */
  const remoteConfig = (scenario, overrides = {}) => ({
    endpoint: stub.endpoint(scenario),
    apiKey: API_KEY,
    model: 'stub-tool-model-v1',
    timeoutMs: 15_000,
    maxOutputTokens: 1024,
    temperature: 0,
    jsonMode: true,
    maxRetries: 0,
    endpointHost: '127.0.0.1',
    ...overrides,
  });
  const openAiModel = (scenario, overrides) => new OpenAiAgentModel(remoteConfig(scenario, overrides));
  const fallbackModel = (scenario) => new JsonFallbackAgentModel(new OpenAiAgentModel(remoteConfig(scenario)));

  const getRun = (runId) => sqlite().prepare('SELECT * FROM agent_runs WHERE id=?').get(runId);
  const getState = (runId) => JSON.parse(String(getRun(runId).state));

  async function waitForRun(runId, predicate, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    let last = getRun(runId);
    while (Date.now() < deadline) {
      last = getRun(runId);
      if (last && predicate(last)) return last;
      await sleep(15);
    }
    throw new Error(`run ${runId} 未在 ${timeoutMs}ms 内到达期望状态：${JSON.stringify(last)?.slice(0, 800)}`);
  }
  const TERMINAL = ['completed', 'failed', 'canceled', 'waiting', 'waiting_approval'];
  const start = (scenarioModel, input, extra = {}) => loop.startAgentRun({
    tenantId: tenant, agentId, input, model: scenarioModel, maxTurns: 6, budget: 100_000, ...extra,
  });

  const toolEnvelopes = (state) => state.messages
    .filter((m) => m.role === 'tool')
    .map((m) => JSON.parse(String(m.content)));
  const traceRows = (runId, tool) => sqlite().prepare(
    'SELECT tool, ok, agent_id, run_id FROM traces WHERE tenant_id=? AND run_id=? AND tool=?',
  ).all(tenant, runId, tool);
  const usageSum = (runId) => sqlite().prepare(
    'SELECT COALESCE(SUM(cost),0) AS n, COUNT(*) AS rows FROM budget_usage WHERE tenant_id=? AND run_id=?',
  ).get(tenant, runId);
  const callRows = (runId) => sqlite().prepare(
    'SELECT tool_name, status, attempts FROM agent_run_calls WHERE run_id=? ORDER BY turn ASC, rowid ASC',
  ).all(runId);
  const eventRows = (kind, runId) => sqlite().prepare(
    'SELECT payload FROM platform_events WHERE tenant_id=? AND kind=? AND payload LIKE ?',
  ).all(tenant, kind, `%${runId}%`);
  function assertProtocolClean(scenario) {
    const violations = stub.scenario(scenario)?.violations ?? [];
    assert.deepEqual(violations, [], `${scenario}: 桩收到不符合严格 OpenAI 协议的请求 → ${JSON.stringify(violations)}`);
  }
  /**
   * 失败终态必须保留真实进度：已有工具调用的 run 不允许把 turn/messages
   * 回退到进入 executeRun 时的起始快照。
   */
  function assertFailureState(row) {
    const state = JSON.parse(String(row.state));
    assert.equal(state.status, 'failed', '失败 run 的 state.status 必须与行状态一致（不得残留 running）');
    const calls = Number(sqlite().prepare('SELECT COUNT(*) AS n FROM agent_run_calls WHERE run_id=?').get(row.id).n);
    if (calls > 0) {
      assert.ok(Number(row.turn) > 0, `失败 run 有 ${calls} 次工具调用，turn 不得回退到 0`);
      assert.equal(Number(state.turn), Number(row.turn), 'state.turn 必须与行 turn 一致');
      assert.ok(Array.isArray(state.messages) && state.messages.length > 1,
        `失败 run 有 ${calls} 次工具调用，state.messages 不得只剩首条输入`);
    }
  }
  function assertRequests(scenario, expectedCount) {
    const reqs = stub.requestsFor(scenario);
    assert.equal(reqs.length, expectedCount,
      `${scenario}: 模型请求次数应为 ${expectedCount}，实际 ${reqs.length}`);
    for (const req of reqs) {
      assert.equal(req.method, 'POST', `${scenario}: 必须是 POST`);
      assert.equal(req.authorization, `Bearer ${API_KEY}`, `${scenario}: 密钥只允许走 Authorization 头`);
      assert.equal(req.api_key_in_body, false, `${scenario}: 密钥不得出现在请求体`);
      assert.match(String(req.content_type), /application\/json/, `${scenario}: content-type 必须是 JSON`);
    }
    return reqs;
  }

  /* ====================================================================== *
   * 1. 多步原生 tool_calls（TR-5.1）
   * ====================================================================== */
  group('1. 多步原生 tool_calls：whoami → tool_search 经真实 invoke 执行并回填');
  {
    const scenario = 'native_multistep';
    stub.script(scenario, [
      { tool_calls: [{ name: 'whoami', arguments: {} }] },
      { tool_calls: [{ name: 'tool_search', arguments: { keyword: 'whoami' } }] },
      { content: '身份与工具清单已确认' },
    ], { usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } });

    const queued = await start(openAiModel(scenario), '确认身份与可用工具');
    const row = await waitForRun(queued.run_id, (r) => TERMINAL.includes(r.status));
    const state = getState(queued.run_id);

    assert.equal(row.status, 'completed', `run 应 completed：${JSON.stringify(row).slice(0, 600)}`);
    assert.equal(state.status, 'completed');
    assert.equal(state.final_content, '身份与工具清单已确认', '最终答复必须落库到 result/state.final_content');
    assert.equal(row.result, '身份与工具清单已确认');
    assert.equal(Number(row.turn), 3, '两轮工具 + 一轮最终答复 = 3 个模型回合');
    assert.ok(row.finished_at, 'completed 必须写 finished_at');

    // 模型声明的 tool_calls 与工具回填一一对应，且协议顺序合法。
    const assistants = state.messages.filter((m) => m.role === 'assistant' && m.tool_calls?.length);
    assert.equal(assistants.length, 2);
    const declaredIds = assistants.flatMap((m) => m.tool_calls.map((c) => c.id));
    const toolMessages = state.messages.filter((m) => m.role === 'tool');
    assert.deepEqual(toolMessages.map((m) => m.tool_call_id), declaredIds, '每条 tool_calls 都要用同一 id 回填');

    const envelopes = toolEnvelopes(state);
    assert.equal(envelopes.length, 2);
    assert.equal(envelopes[0].ok, true, `whoami 结果应成功：${JSON.stringify(envelopes[0]).slice(0, 300)}`);
    assert.equal(envelopes[0].output.agent_id, agentId, 'whoami 走真实 invoke，绑定真实 Agent 身份');
    assert.equal(envelopes[0].output.tenant_id, tenant);
    assert.equal(envelopes[1].ok, true, `tool_search 结果应成功：${JSON.stringify(envelopes[1]).slice(0, 300)}`);
    assert.ok(envelopes[1].output.tools.some((t) => t.name === 'whoami'), 'tool_search 返回已授权工具目录');
    assert.ok(!envelopes[1].output.tools.some((t) => t.name === 'create_agent'), '未授权工具不出现在工具目录');
    ok('两轮 tool_calls → 真实 invoke 执行 → tool 消息逐条回填 → 最终答复落库');

    // trace 绑定 run/agent（真实写库）
    for (const tool of ['whoami', 'tool_search']) {
      const rows = traceRows(queued.run_id, tool);
      assert.equal(rows.length, 1, `${tool} 应恰好一条 trace`);
      assert.equal(rows[0].ok, 1, `${tool} trace 应为成功`);
      assert.equal(rows[0].agent_id, agentId);
      assert.equal(rows[0].run_id, queued.run_id);
    }
    ok('工具 trace 落在真实 traces 表并绑定 agent/run');

    // 逐步 checkpoint：每次真实调用一条 agent_run_calls
    const calls = callRows(queued.run_id);
    assert.deepEqual(calls.map((c) => c.tool_name), ['whoami', 'tool_search']);
    assert.ok(calls.every((c) => c.status === 'succeeded'), JSON.stringify(calls));
    ok('逐步 checkpoint：agent_run_calls 两次调用均为 succeeded');

    // usage → budget_usage，并累加到 run.used_budget
    const usage = usageSum(queued.run_id);
    assert.equal(usage.rows, 3, '每个模型回合一条模型用量记录');
    assert.equal(usage.n, 54, '3 回合 × 18 token');
    assert.equal(Number(row.used_budget), 54);
    const usageDetail = sqlite().prepare(
      "SELECT detail FROM budget_usage WHERE tenant_id=? AND run_id=? AND kind='model_tokens' LIMIT 1",
    ).get(tenant, queued.run_id);
    assert.equal(JSON.parse(usageDetail.detail).total_tokens, 18);
    ok('usage 写入 budget_usage（kind=model_tokens）并累加 used_budget');

    assert.ok(eventRows('agent.run.completed', queued.run_id).length === 1, '完成事件应恰好一条');

    // 桩侧收到的请求：工具清单、tool_choice、结果回填、真实 HTTP 协议
    const reqs = assertRequests(scenario, 3);
    const firstBody = reqs[0].body;
    assert.equal(firstBody.model, 'stub-tool-model-v1');
    assert.equal(firstBody.tool_choice, 'auto');
    const sentToolNames = firstBody.tools.map((t) => t.function.name).sort();
    assert.deepEqual(sentToolNames, ['tool_search', 'whoami'], '只把已授权工具清单发给模型');
    assert.ok(firstBody.tools.every((t) => t.type === 'function' && t.function.parameters), '工具定义含 draft-07 parameters');
    assert.deepEqual(firstBody.messages, [{ role: 'user', content: '确认身份与可用工具' }], '首轮只带用户输入');
    const firstCallId = reqs[0].response.tool_call_ids[0];
    const secondMessages = reqs[1].body.messages;
    const backfill = secondMessages.filter((m) => m.role === 'tool');
    assert.equal(backfill.length, 1, '第二回合必须携带工具结果回填');
    assert.equal(backfill[0].tool_call_id, firstCallId);
    assert.equal(JSON.parse(backfill[0].content).output.agent_id, agentId, '回填的是真实工具输出');
    assert.ok(secondMessages.some((m) => m.role === 'assistant' && m.tool_calls?.some((c) => c.id === firstCallId)));
    const thirdMessages = reqs[2].body.messages;
    assert.equal(thirdMessages.filter((m) => m.role === 'tool').length, 2, '第三回合已回填两条工具结果');
    assertProtocolClean(scenario);
    ok('桩按严格 OpenAI 协议收到 3 个请求：授权工具清单 + 两次真实结果回填，零协议违规');
  }

  /* ====================================================================== *
   * 2. 严格 JSON 兜底（不支持原生 tool_calls 的端点）
   * ====================================================================== */
  group('2. 严格 JSON 兜底：从 content 的 code fence / 纯 JSON 解析 tool call');
  {
    const scenario = 'json_fallback';
    stub.script(scenario, [
      // 第一次用 ```json 代码块包住（真实小模型常见输出形态）
      { content: '```json\n{"content":null,"tool_calls":[{"name":"whoami","arguments":{}}]}\n```' },
      { content: '{"content":"兜底 JSON 已确认身份","tool_calls":[]}' },
    ], { usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } });

    const queued = await start(fallbackModel(scenario), '用严格 JSON 兜底确认身份');
    const row = await waitForRun(queued.run_id, (r) => TERMINAL.includes(r.status));
    const state = getState(queued.run_id);

    assert.equal(row.status, 'completed', `run 应 completed：${JSON.stringify(row).slice(0, 600)}`);
    assert.equal(state.final_content, '兜底 JSON 已确认身份', '兜底解析出的 content 才是最终答复');
    assert.equal(Number(row.turn), 2);

    const envelopes = toolEnvelopes(state);
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].ok, true, JSON.stringify(envelopes[0]).slice(0, 300));
    assert.equal(envelopes[0].output.agent_id, agentId, '兜底 tool call 同样走真实 invoke');
    const fallbackCalls = state.messages.filter((m) => m.role === 'assistant' && m.tool_calls?.length);
    assert.equal(fallbackCalls.length, 1);
    assert.match(fallbackCalls[0].tool_calls[0].id, /^fallback_/, '兜底 tool_call 由模型网关合成 id');

    const reqs = assertRequests(scenario, 2);
    assert.equal(reqs[0].body.tools, undefined, '兜底模式不向不支持 tool_calls 的端点发 tools 声明');
    assert.equal(reqs[0].body.messages[0].role, 'system');
    assert.match(String(reqs[0].body.messages[0].content), /只输出一个 JSON 对象/, '兜底必须注入严格 JSON 指令');
    assert.equal(reqs[0].body.messages[1].role, 'user');
    const secondBackfill = reqs[1].body.messages.filter((m) => m.role === 'tool');
    assert.equal(secondBackfill.length, 1, '兜底第二回合同样回填工具结果');
    assert.equal(JSON.parse(secondBackfill[0].content).output.agent_id, agentId);
    assertProtocolClean(scenario);
    assert.equal(traceRows(queued.run_id, 'whoami').length, 1, '兜底调用也写真实 trace');
    ok('```json 代码块 + 纯 JSON 两种形态均被解析 → 真实 invoke → 回填 → 最终答复落库');

    // 兜底 second turn 的 assistant 消息不应把原始 JSON 文本当成最终答复
    assert.equal(String(state.messages.at(-1).content), '兜底 JSON 已确认身份');
  }

  /* ====================================================================== *
   * 3. 非法 JSON：明确失败，不得静默当普通文本完成（TR-5.2）
   * ====================================================================== */
  group('3. 非法 JSON：兜底解析失败必须显式失败');
  {
    const scenario = 'json_invalid';
    stub.script(scenario, [
      { content: '抱歉，我无法输出 JSON。这里只有一段普通文本：{ 不是合法 JSON' },
    ]);
    const queued = await start(fallbackModel(scenario), '触发兜底非法 JSON');
    const row = await waitForRun(queued.run_id, (r) => TERMINAL.includes(r.status));
    const state = getState(queued.run_id);

    assert.equal(row.status, 'failed', `非法 JSON 必须让 run failed，不得静默 completed：${JSON.stringify(row).slice(0, 600)}`);
    assert.match(String(row.error), /^E_TOOL_CALL_JSON_INVALID:/, `错误码应可读：${row.error}`);
    assert.ok(row.finished_at, 'failed 必须写 finished_at');
    assert.equal(row.result, null, '不得写入任何“最终答复”结果');
    assert.equal(state.status, 'failed');
    assert.equal(Number(row.turn), 0, '解析失败发生在模型回合收尾前，轮次不推进');
    const failedEvents = eventRows('agent.run.failed', queued.run_id);
    assert.equal(failedEvents.length, 1);
    assert.equal(JSON.parse(failedEvents[0].payload).error, 'E_TOOL_CALL_JSON_INVALID');
    assert.equal(
      sqlite().prepare('SELECT COUNT(*) AS n FROM traces WHERE tenant_id=? AND run_id=?').get(tenant, queued.run_id).n,
      0, '解析失败不应产生任何工具 trace（没有工具被执行）',
    );
    assertRequests(scenario, 1);
    assertProtocolClean(scenario);
    ok('兜底非 JSON 文本 → run failed E_TOOL_CALL_JSON_INVALID + 事件 + 无工具执行、无假完成');

    const scenario2 = 'json_invalid_entry';
    stub.script(scenario2, [
      { content: '{"content":null,"tool_calls":[{"arguments":{"any":1}}]}' },
    ]);
    const queued2 = await start(fallbackModel(scenario2), '触发兜底非法 tool_calls 条目');
    const row2 = await waitForRun(queued2.run_id, (r) => TERMINAL.includes(r.status));
    assert.equal(row2.status, 'failed', JSON.stringify(row2).slice(0, 600));
    assert.match(String(row2.error), /^E_TOOL_CALL_INVALID:/, `错误码应可读：${row2.error}`);
    assert.equal(row2.result, null);
    assertRequests(scenario2, 1);
    ok('JSON 可解析但 tool_calls[].name 缺失 → run failed E_TOOL_CALL_INVALID（不静默丢弃调用）');

    // 原生 tool_calls 路径的“非法 JSON”：端点 200 但响应体不是 JSON。
    const scenario3 = 'native_bad_json';
    stub.script(scenario3, [{ raw: { status: 200, body: 'choices: 这不是 JSON' } }]);
    const queued3 = await start(openAiModel(scenario3), '触发端点非法 JSON 响应');
    const row3 = await waitForRun(queued3.run_id, (r) => TERMINAL.includes(r.status));
    assert.equal(row3.status, 'failed', JSON.stringify(row3).slice(0, 600));
    assert.match(String(row3.error), /^E_MODEL_INVALID_JSON:/, `错误码应可读：${row3.error}`);
    assert.equal(row3.result, null, '端点坏响应不得被当成最终答复');
    assertRequests(scenario3, 1);
    ok('原生路径端点返回非 JSON → run failed E_MODEL_INVALID_JSON（不静默完成）');

    // 负向对照：证明桩的严格协议校验不是空转——伪造 tool_call_id 的请求必须被 400 拒绝。
    const probeScenario = stub.scenario('protocol_probe')
      ?? stub.script('protocol_probe', [{ content: '不应被送达' }]);
    const probeRes = await fetch(stub.endpoint('protocol_probe'), {
      method: 'POST',
      headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'stub-tool-model-v1',
        messages: [
          { role: 'user', content: '探针' },
          { role: 'tool', tool_call_id: 'approval_fake_id', content: '{"ok":true}' },
        ],
      }),
    });
    assert.equal(probeRes.status, 400, '桩必须像真端点一样拒绝伪造的 role:tool 回填');
    const probeBody = await probeRes.json();
    assert.equal(probeBody.error.code, 'E_STUB_PROTOCOL_VIOLATION');
    assert.equal(probeScenario.violations.length, 1);
    assert.match(String(probeScenario.violations[0].problems.join(' ')), /tool_call_id approval_fake_id/);
    ok('负向对照：伪造 tool_call_id 的请求被桩 400 拒绝并记入 violations（严格校验真实生效）');
  }

  /* ====================================================================== *
   * 4. 重复调用：连续第 4 次起拦截，run 不崩（与既有 loop 语义一致）
   * ====================================================================== */
  group('4. 重复调用：同工具同参连续 4 次触发 E_TOOL_LOOP_DETECTED');
  {
    const scenario = 'repeat_loop';
    const sameCall = { tool_calls: [{ name: 'whoami', arguments: {} }] };
    stub.script(scenario, [
      sameCall, sameCall, sameCall, sameCall, sameCall,
      { content: '重复调用已收尾' },
    ]);
    const queued = await start(openAiModel(scenario), '连续重复调用同一工具');
    const row = await waitForRun(queued.run_id, (r) => TERMINAL.includes(r.status));
    const state = getState(queued.run_id);

    assert.equal(row.status, 'completed', `循环检测不得把整轮打成 failed：${JSON.stringify(row).slice(0, 600)}`);
    assert.equal(state.final_content, '重复调用已收尾', '被拦后模型仍能收尾完成');
    const envelopes = toolEnvelopes(state);
    const blocked = envelopes.filter((e) => e?.error?.code === 'E_TOOL_LOOP_DETECTED');
    assert.equal(blocked.length, 2, `第 4、5 次应各回填一条循环错误：${JSON.stringify(envelopes).slice(0, 800)}`);
    assert.equal(envelopes.filter((e) => e?.ok === true).length, 3, '前 3 次真实执行');
    assert.equal(traceRows(queued.run_id, 'whoami').length, 3, '被拦的调用不产生 trace（未真正执行）');
    assert.equal(
      sqlite().prepare('SELECT COUNT(*) AS n FROM traces WHERE run_id=? AND error LIKE ?')
        .get(queued.run_id, '%E_TOOL_LOOP_DETECTED%').n,
      0, '循环错误只回填给模型，不算工具执行失败 trace',
    );
    assert.equal(
      sqlite().prepare("SELECT COUNT(*) AS n FROM agent_runs WHERE state LIKE '%E_TOAL_LOOP_DETECTED%'").get().n,
      0, '错误码拼写必须是 E_TOOL_LOOP_DETECTED',
    );
    assertRequests(scenario, 6);
    assertProtocolClean(scenario);
    ok('连续重复第 4/5 次以 E_TOOL_LOOP_DETECTED 工具消息回填，run 继续并正常完成');
  }

  /* ====================================================================== *
   * 5. 轮次上限
   * ====================================================================== */
  group('5. 轮次上限：桩持续请求工具 → max_turns 触发、终态明确');
  {
    const scenario = 'turn_limit';
    stub.script(scenario, [{ tool_calls: [{ name: 'whoami', arguments: {} }] }], { repeat: true });
    const queued = await start(openAiModel(scenario), '无限请求工具（轮次上限）', { maxTurns: 3, budget: 100_000 });
    const row = await waitForRun(queued.run_id, (r) => TERMINAL.includes(r.status));

    assert.equal(row.status, 'failed', `轮次耗尽必须显式 failed：${JSON.stringify(row).slice(0, 600)}`);
    assert.match(String(row.error), /^E_RUN_LIMIT:/, `错误码应可读：${row.error}`);
    assert.equal(Number(row.max_turns), 3);
    assert.ok(row.finished_at, 'failed 必须写 finished_at');
    // 无无限循环：恰好 max_turns 次模型请求，且每轮都真实执行了一次工具。
    assertRequests(scenario, 3);
    assertProtocolClean(scenario);
    const calls = callRows(queued.run_id);
    assert.equal(calls.length, 3, `三轮各执行一次工具：${JSON.stringify(calls)}`);
    assert.ok(calls.every((c) => c.status === 'succeeded'));
    assert.equal(traceRows(queued.run_id, 'whoami').length, 3);
    assertFailureState(row);
    ok('max_turns=3 时 run 只调 3 次模型、执行 3 次工具即停（E_RUN_LIMIT），无无限循环');
  }

  /* ====================================================================== *
   * 5b. 模型响应超时（TR-5.2 超时按契约停止）
   * ====================================================================== */
  group('5b. 模型响应超时：配置的 timeoutMs 生效，run 明确失败且不等端点回完');
  {
    const scenario = 'model_timeout';
    stub.script(scenario, [{ content: '太慢的答复', delay_ms: 900 }]);
    const startedAt = Date.now();
    const queued = await start(openAiModel(scenario, { timeoutMs: 120 }), '触发模型超时');
    const row = await waitForRun(queued.run_id, (r) => TERMINAL.includes(r.status));
    const elapsed = Date.now() - startedAt;

    assert.equal(row.status, 'failed', `超时必须显式 failed：${JSON.stringify(row).slice(0, 600)}`);
    assert.match(String(row.error), /^E_MODEL_TIMEOUT:/, `错误码应可读：${row.error}`);
    assert.equal(row.result, null, '超时不得被当成最终答复');
    assert.ok(elapsed < 900, `必须早于端点实际回包时间（900ms）就终止，实际 ${elapsed}ms`);
    assert.equal(
      sqlite().prepare('SELECT COUNT(*) AS n FROM traces WHERE tenant_id=? AND run_id=?').get(tenant, queued.run_id).n,
      0, '超时前没有任何工具被执行',
    );
    const timeoutEvents = eventRows('agent.run.failed', queued.run_id);
    assert.equal(timeoutEvents.length, 1);
    assert.equal(JSON.parse(timeoutEvents[0].payload).error, 'E_MODEL_TIMEOUT');
    assertRequests(scenario, 1);
    assertFailureState(row);
    ok(`端点 900ms 才回包、超时配 120ms → ${elapsed}ms 即 failed E_MODEL_TIMEOUT，无工具执行`);
  }

  /* ====================================================================== *
   * 5c. 超时真正 abort 底层连接（§19.4-3：超时只 reject 不够）
   * ====================================================================== */
  group('5c. 超时真正 abort：超时后底层请求被中止，桩观测到连接断掉');
  {
    const scenario = 'timeout_abort_probe';
    // 端点 1200ms 才回包，模型超时配 120ms：必须在这之前中止底层请求。
    stub.script(scenario, [{ content: '迟到的答复', delay_ms: 1200 }]);
    const startedAt = Date.now();
    const queued = await start(openAiModel(scenario, { timeoutMs: 120 }), '触发超时并断言底层请求被中止');
    const row = await waitForRun(queued.run_id, (r) => TERMINAL.includes(r.status));
    const failedAt = Date.now();
    assert.equal(row.status, 'failed', `超时必须显式 failed：${JSON.stringify(row).slice(0, 600)}`);
    assert.match(String(row.error), /^E_MODEL_TIMEOUT:/, `错误码应可读：${row.error}`);

    const reqs = stub.requestsFor(scenario);
    assert.equal(reqs.length, 1, `超时场景只应发出一次请求，实际 ${reqs.length}`);
    const rec = reqs[0];
    await waitUntil(() => rec.client_aborted === true, 3_000,
      () => `桩没有观测到客户端断连——底层请求仍在跑（client_aborted=${rec.client_aborted}, response_sent=${rec.response_sent}）`);
    assert.equal(rec.response_sent, false, '超时后不应还能把应答写回客户端');
    // 上层已因超时失败，底层连接必须几乎同时断掉；只 reject 不 abort 时它会拖到端点自己超时。
    const abortBudgetMs = (failedAt - startedAt) + 300;
    assert.ok(rec.aborted_after_ms !== null && rec.aborted_after_ms <= abortBudgetMs,
      `底层连接必须随上层超时一起终止（预算 ${abortBudgetMs}ms，端点原定 1200ms 才回包），实际 ${rec.aborted_after_ms}ms`);
    await waitUntil(() => stub.openConnections() === 0, 3_000,
      () => `超时后仍有 ${stub.openConnections()} 条连接未关闭`);
    ok(`超时 ${rec.aborted_after_ms}ms 时桩观测到客户端断连（上层超时后 ${abortBudgetMs - 300}ms 内），`
      + '超时后连接数归零、应答未再投递');
  }

  /* ====================================================================== *
   * 5d. 长跑不泄漏：远超连接池规模的连续调用后 connection / 句柄回到基线
   * ====================================================================== */
  group('5d. 长跑不泄漏：连续 40 次真实请求后连接与句柄回到基线');
  {
    const scenario = 'leak_probe';
    stub.script(scenario, [{ content: '稳定的答复' }], { repeat: true });
    const model = openAiModel(scenario, { timeoutMs: 5_000 });
    const N = 40;
    const baseline = tcpSocketCount();
    for (let i = 0; i < N; i++) {
      const res = await model.complete([{ role: 'user', content: `第 ${i + 1} 次调用` }], []);
      assert.equal(res.message.content, '稳定的答复', `第 ${i + 1} 次调用应成功`);
      // 每次请求结束都要求服务端连接回到 0：dispatcher 必须在成功路径也被释放。
      await waitUntil(() => stub.openConnections() === 0, 2_000,
        () => `第 ${i + 1} 次调用结束后仍有 ${stub.openConnections()} 条连接未关闭（socket 泄漏）`);
    }
    assertRequests(scenario, N);
    const afterSockets = await waitForStable(() => tcpSocketCount(), 2_000);
    assert.ok(afterSockets <= baseline + 1,
      `连续 ${N} 次调用后 TCP 句柄不得增长：baseline=${baseline}, after=${afterSockets}`);
    ok(`${N} 次连续真实调用（远超连接池默认规模）后：每次结束连接数归零，`
      + `TCP 句柄 ${baseline} → ${afterSockets}`);
  }

  /* ====================================================================== *
   * 6. 预算上限
   * ====================================================================== */
  group('6. 预算上限：桩持续请求工具 → 预算耗尽、用量与 budget_usage 一致');
  {
    const scenario = 'budget_limit';
    const usage = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 };
    stub.script(scenario, [{ tool_calls: [{ name: 'whoami', arguments: {} }] }], { repeat: true, usage });
    const queued = await start(openAiModel(scenario), '无限请求工具（预算上限）', { maxTurns: 8, budget: 12 });
    const row = await waitForRun(queued.run_id, (r) => TERMINAL.includes(r.status));

    assert.equal(row.status, 'failed', `预算耗尽必须显式 failed：${JSON.stringify(row).slice(0, 600)}`);
    assert.match(String(row.error), /^E_BUDGET_EXHAUSTED:/, `错误码应可读：${row.error}`);
    assert.equal(Number(row.budget), 12);
    assert.equal(Number(row.used_budget), 15, '3 回合 × 5 token 后越线即停');
    assert.equal(usageSum(queued.run_id).n, 15, 'budget_usage 与 run.used_budget 一致');
    assert.equal(usageSum(queued.run_id).rows, 3);
    assert.ok(row.finished_at);
    assertRequests(scenario, 3);
    assertProtocolClean(scenario);
    assert.equal(callRows(queued.run_id).length, 3, '预算内每轮都真实执行了一次工具');
    assertFailureState(row);
    ok('budget=12 时跑到 15 token 便停（E_BUDGET_EXHAUSTED），用量账实一致');
  }

  /* ====================================================================== *
   * 7. 未授权工具
   * ====================================================================== */
  group('7. 未授权工具：回填 E_TOOL_NOT_GRANTED、run 继续、无副作用');
  {
    const scenario = 'ungranted';
    const newName = `未授权员工${Date.now()}`;
    stub.script(scenario, [
      { tool_calls: [{ name: 'create_agent', arguments: { name: newName, role: '测试岗位' } }] },
      { content: '未授权工具已按契约拒绝' },
    ]);
    const queued = await start(openAiModel(scenario), '尝试调用未授权工具');
    const row = await waitForRun(queued.run_id, (r) => TERMINAL.includes(r.status));
    const state = getState(queued.run_id);

    assert.equal(row.status, 'completed', `未授权工具不应打崩 run：${JSON.stringify(row).slice(0, 600)}`);
    assert.equal(state.final_content, '未授权工具已按契约拒绝');
    assert.equal(Number(row.turn), 2, '拒绝后 run 继续到下一模型回合');
    const envelopes = toolEnvelopes(state);
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].ok, false);
    assert.equal(envelopes[0].error.code, 'E_TOOL_NOT_GRANTED', JSON.stringify(envelopes[0]).slice(0, 400));
    assert.match(String(envelopes[0].error.message), new RegExp(agentId), '错误信息指明是哪个 Agent 未被授权');

    const deniedTrace = traceRows(queued.run_id, 'create_agent');
    assert.equal(deniedTrace.length, 1, '被拒绝的调用同样留一条失败 trace');
    assert.equal(deniedTrace[0].ok, 0);
    assert.equal(
      sqlite().prepare('SELECT COUNT(*) AS n FROM agents WHERE tenant_id=? AND name=?').get(tenant, newName).n,
      0, '未授权工具不得产生业务副作用',
    );
    const reqs = assertRequests(scenario, 2);
    assert.ok(!reqs[0].body.tools.some((t) => t.function.name === 'create_agent'), '未授权工具对模型不可见');
    const backfill = reqs[1].body.messages.filter((m) => m.role === 'tool');
    assert.equal(JSON.parse(backfill[0].content).error.code, 'E_TOOL_NOT_GRANTED', '拒绝原因回填给模型');
    assertProtocolClean(scenario);
    ok('未授权 create_agent → E_TOOL_NOT_GRANTED 回填、失败 trace、无新 Agent、run 按契约完成');
  }

  /* ====================================================================== *
   * 8. 密钥纪律（AC-2 相邻回归）
   * ====================================================================== */
  group('8. 密钥纪律：只出现在 Authorization 头');
  {
    assert.ok(stub.requests.length >= 17, `共应产生至少 17 个模型请求，实际 ${stub.requests.length}`);
    assert.equal(stub.requests.every((r) => r.authorization === `Bearer ${API_KEY}`), true);
    assert.equal(stub.requests.every((r) => r.api_key_in_body === false), true, '任何请求体都不得出现密钥');
    const leaked = ['agent_runs'].map((table) => sqlite().prepare(
      `SELECT COUNT(*) AS n FROM ${table} WHERE state LIKE ? OR input LIKE ? OR error LIKE ?`,
    ).get(`%${API_KEY}%`, `%${API_KEY}%`, `%${API_KEY}%`).n)
      .concat([sqlite().prepare('SELECT COUNT(*) AS n FROM traces WHERE input LIKE ? OR output LIKE ? OR error LIKE ?')
        .get(`%${API_KEY}%`, `%${API_KEY}%`, `%${API_KEY}%`).n]);
    assert.deepEqual(leaked, [0, 0], `密钥不得写入 SQLite：${JSON.stringify(leaked)}`);
    ok(`密钥只走 Authorization 头；${stub.requests.length} 次请求与 SQLite 均无密钥泄漏`);
  }

  console.log(`\n[smoke-real-model] ${passed} 组场景全部通过；dataRoot=${dataRoot}`);
} catch (err) {
  console.error('\n[smoke-real-model] FAILED:', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
} finally {
  try { loop.setAgentModelFactory(null); } catch { /* ignore */ }
  try { if (stub) await stub.close(); } catch { /* ignore */ }
  try { dbmod.closeDb(); } catch { /* ignore */ }
  if (!process.exitCode) {
    try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* OS 兜底清理 */ }
  }
}
