/**
 * T2 验收（演习语义：数据可假，每环真实走一遍）
 * 验收点：双向触发 → seq 严格递增 → 落库可查 → trace 串联 → drain 重放 → 跨租户隔离
 *        → 并发 drain / 自动处理×drain 只执行一次 handler → 失败后可重放
 *        → agent/memory 会话拒绝业务事件注入
 *        → listByKind 在 >10000 条历史后仍返回完整类型序列、租户隔离
 * 文件类断言按 OPC_DATA_DIR（默认 process.cwd()/data）读取，与 smoke-t7 一致：
 * 后端用自定义 dataRoot 启动时，本脚本必须带同一个 OPC_DATA_DIR。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';
const RUN = Date.now();
const TENANT = 't2-smoke-' + RUN;
const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? path.join(process.cwd(), 'data'));
// 子进程直接调 trigger 公共接口（listByKind 不是 HTTP 路由），cwd 必须在 app 根才能解析 tsx 与 workspace
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function req(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function events(sessionId, tenantId) {
  const r = await req(`/api/events?session_id=${sessionId}&tenant_id=${tenantId}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.events;
}

async function sessionTraces(sessionId, tenantId) {
  const r = await req(`/api/traces?session_id=${sessionId}&tenant_id=${tenantId}&limit=200`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.traces;
}

/** 每个 seq 被 processor 执行了几次：重复执行会写第二条 event_processed trace */
function handlerRuns(traceRows) {
  const runs = {};
  for (const t of traceRows) {
    if (t.tool !== 'event_processed') continue;
    const seq = Number(t.input?.seq);
    runs[seq] = (runs[seq] ?? 0) + 1;
  }
  return runs;
}

/** 不变量：每个已落库事件恰好执行一次 handler（没执行也算违例） */
function assertEachEventRunsOnce(sessionEvents, traceRows, label) {
  const runs = handlerRuns(traceRows);
  for (const e of sessionEvents) {
    assert.equal(runs[e.seq] ?? 0, 1,
      `${label} · seq=${e.seq}（${e.kind}）handler 执行 ${runs[e.seq] ?? 0} 次，必须恰好 1 次`);
  }
}

/** 不变量：已处理事件存下的结果必须还是处理时写入的那份，不能被陈旧快照改成 skipped */
function assertResultsIntact(sessionEvents, traceRows, label) {
  const lastOk = new Map();
  for (const t of traceRows) {
    if (t.tool !== 'event_processed' || !t.ok) continue;
    lastOk.set(Number(t.input?.seq), t.output);
  }
  for (const e of sessionEvents) {
    if (!lastOk.has(e.seq)) continue;
    assert.deepEqual(e.payload?._result, lastOk.get(e.seq),
      `${label} · seq=${e.seq}（${e.kind}）的结果与处理 trace 不一致，疑被陈旧快照覆盖`);
  }
}

async function main() {
  console.log('[T2 smoke] 开始');

  // 1. 被动来客：无 session_id 自动建 session
  const inbound = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TENANT,
      kind: 'lead.inbound',
      actor: 'customer',
      auto_process: false,
      payload: { name: '李老板', channel: '小红书', intent: '测试被动来客', source: 'inbound' },
    }),
  });
  assert.equal(inbound.status, 201);
  const sid = inbound.body.session_id;
  assert.equal(inbound.body.seq, 1);
  assert.equal(inbound.body.actor, 'customer');
  assert.equal(inbound.body.kind, 'lead.inbound');
  assert.ok(sid);
  ok(`被动来客入队 · session=${sid} seq=1`);

  // 2. 主动找：同一 session，seq 应递增到 2
  const outreach = await req('/api/trigger/outreach', {
    method: 'POST',
    body: JSON.stringify({ tenant_id: TENANT, session_id: sid, index: 1, auto_process: false }),
  });
  assert.equal(outreach.status, 201);
  assert.equal(outreach.body.seq, 2);
  assert.equal(outreach.body.kind, 'lead.outreach');
  assert.ok(outreach.body.lead);
  ok(`主动找入队 · seq=2 · 线索=${outreach.body.lead.name}`);

  // 3. 再注入一条部门链事件，seq=3
  const chain = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TENANT, session_id: sid,
      kind: 'marketing.started', actor: 'system', auto_process: false,
      payload: { from: 'trigger', note: '演习：营销部接客' },
    }),
  });
  assert.equal(chain.status, 201);
  assert.equal(chain.body.seq, 3);
  ok('seq 在 session 内严格递增（1→2→3）');

  // 4. 事件落库可查，顺序与 seq 一致
  const list = await req(`/api/events?session_id=${sid}&tenant_id=${TENANT}`);
  assert.equal(list.status, 200);
  assert.equal(list.body.events.length, 3);
  assert.deepEqual(list.body.events.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(list.body.events.map((e) => e.kind), ['lead.inbound', 'lead.outreach', 'marketing.started']);
  ok('事件落库可查 · 3 条按 seq 排序');

  // 5. trace 串联：入队事件必须留 trigger 分片 trace
  const traces = await req(`/api/traces?session_id=${sid}&tenant_id=${TENANT}&limit=200`);
  assert.equal(traces.status, 200);
  const enqTraces = traces.body.traces.filter((t) => t.tool === 'event_enqueue');
  assert.ok(enqTraces.length >= 3, `应有 ≥3 条 event_enqueue trace，实际 ${enqTraces.length}`);
  assert.ok(enqTraces.every((t) => t.shard === 'trigger' && t.ok === true));
  ok(`trace 串联 · ${enqTraces.length} 条 trigger 入队 trace（session→shard→tool 齐全）`);

  // 6. drain 重放：auto_process=false 入队的 3 条 pending 事件被 drain 真实处理
  const drain = await req('/api/events/drain', {
    method: 'POST',
    body: JSON.stringify({ session_id: sid, tenant_id: TENANT }),
  });
  assert.equal(drain.status, 200);
  assert.ok(drain.body.drained >= 3, `drain 应处理 ≥3 条 pending，实际 ${drain.body.drained}`);
  ok(`drain 重放 pending 事件 · 处理 ${drain.body.drained} 条`);

  // 7. 跨租户隔离：其他 tenant 查不到该 session 事件
  const wrong = await req(`/api/events?session_id=${sid}&tenant_id=other-tenant`);
  assert.equal(wrong.status, 200);
  assert.equal(wrong.body.events.length, 0);
  ok('跨租户查事件被隔离');

  // 8. schema 拒绝非法 kind（draft-07 枚举约束）
  const bad = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TENANT, kind: 'not.a.real.kind', actor: 'customer', payload: {},
    }),
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'E_SCHEMA_INVALID');
  ok('draft-07 拒绝非法事件类型');

  // 9. 未知路由返回 404（验证路由匹配修复）
  const notFound = await req('/api/nonexistent');
  assert.equal(notFound.status, 404);
  ok('未知路由返回 404（不误落到 session 详情）');

  // ---------- 10. 并发 drain 同一批 pending：同一事件 handler 只能执行一次 ----------
  const TQ = `t2-queue-${RUN}`;
  const seed = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TQ, kind: 'lead.inbound', actor: 'customer', auto_process: false,
      payload: { name: '并发来客', channel: '小红书', intent: '验证并发 drain', source: 'inbound' },
    }),
  });
  assert.equal(seed.status, 201);
  const sidQ = seed.body.session_id;
  assert.equal(seed.body.seq, 1);

  // 4 个 drain 同时扫到同一条 pending：没有处理占位时同一 handler 会被重复执行。
  const bursts = await Promise.all([...Array(4)].map(() => req('/api/events/drain', {
    method: 'POST', body: JSON.stringify({ session_id: sidQ, tenant_id: TQ }),
  })));
  for (const b of bursts) assert.equal(b.status, 200, JSON.stringify(b.body));
  const drainedTotal = bursts.reduce((n, b) => n + Number(b.body.drained ?? 0), 0);
  assert.equal(drainedTotal, 1, `1 条 pending 只处理一次，合计应为 1，实际 ${drainedTotal}`);

  const evsQ = await events(sidQ, TQ);
  assert.deepEqual(evsQ.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(evsQ.map((e) => e.kind), [
    'lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready', 'review.requested',
  ], '并发 drain 不得派生出重复业务链');
  assert.ok(evsQ.every((e) => e.status === 'processed'), '并发 drain 后不应残留 pending/failed');
  const tracesQ = await sessionTraces(sidQ, TQ);
  assertEachEventRunsOnce(evsQ, tracesQ, '并发 drain');
  assertResultsIntact(evsQ, tracesQ, '并发 drain');
  ok('并发 drain 同一批 pending：handler 只执行一次，无重复链、无残留、结果不被覆盖');

  // ---------- 11. 入队自动处理与 drain 并发：同一事件只跑一次 handler ----------
  const TL = `t2-live-${RUN}`;
  const liveSession = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: TL }) });
  assert.equal(liveSession.status, 201);
  const sidL = liveSession.body.session_id;
  // 自动处理（auto_process=true）与 drain 撞在同一 session 上。
  const liveEnqueue = req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TL, session_id: sidL, kind: 'lead.inbound', actor: 'customer', auto_process: true,
      payload: { name: '自动处理演习', channel: '即刻', intent: '验证自动处理与 drain 并发', source: 'inbound' },
    }),
  });
  await sleep(2);
  const liveBursts = await Promise.all([...Array(3)].map(() => req('/api/events/drain', {
    method: 'POST', body: JSON.stringify({ session_id: sidL, tenant_id: TL }),
  })));
  const liveRes = await liveEnqueue;
  assert.equal(liveRes.status, 201, JSON.stringify(liveRes.body));
  for (const b of liveBursts) assert.equal(b.status, 200, JSON.stringify(b.body));
  const liveDrained = liveBursts.reduce((n, b) => n + Number(b.body.drained ?? 0), 0);
  assert.equal(liveDrained, 0, `自动处理中的事件不应被 drain 再执行一次，实际 ${liveDrained}`);

  const evsL = await events(sidL, TL);
  assert.deepEqual(evsL.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(evsL.map((e) => e.kind), [
    'lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready', 'review.requested',
  ]);
  assert.ok(evsL.every((e) => e.status === 'processed'));
  const tracesL = await sessionTraces(sidL, TL);
  assertEachEventRunsOnce(evsL, tracesL, '自动处理×drain');
  assertResultsIntact(evsL, tracesL, '自动处理×drain');
  ok('入队自动处理与 drain 并发：同一事件 handler 只执行一次，五环不重复');

  // ---------- 12. 失败后可重放：只补跑失败环，不重跑营销/秘书 ----------
  const TF = `t2-replay-${RUN}`;
  const auditDir = path.join(DATA_ROOT, 'tenants', TF, 'audit');
  fs.mkdirSync(auditDir, { recursive: true });
  const ruleFile = path.join(auditDir, 'experience-rules.md');
  fs.writeFileSync(ruleFile, '[T2-NO] 禁止词：重放失败\n', 'utf8');
  const failSeed = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TF, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '重放演习', channel: '小红书', intent: '重放失败', source: 'inbound' },
    }),
  });
  assert.equal(failSeed.status, 201);
  const sidF = failSeed.body.session_id;
  let evsF = await events(sidF, TF);
  assert.equal(evsF.find((e) => e.kind === 'secretary.dispatched')?.status, 'failed',
    `开发环应因审核规则失败：${JSON.stringify(evsF.map((e) => [e.kind, e.status]))}`);
  assert.equal(evsF.some((e) => e.kind === 'dev.artifact_ready'), false);

  // 修复外部条件（运维/用户纠正审核规则）后重放。
  fs.writeFileSync(ruleFile, '# 已修复\n', 'utf8');
  const replay = await req('/api/events/drain', {
    method: 'POST', body: JSON.stringify({ session_id: sidF, tenant_id: TF }),
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.drained, 1, `只补跑失败的开发环，实际 ${replay.body.drained}`);

  evsF = await events(sidF, TF);
  assert.deepEqual(evsF.map((e) => e.kind), [
    'lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready', 'review.requested',
  ]);
  assert.deepEqual(evsF.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.ok(evsF.every((e) => e.status === 'processed'));
  assert.equal(evsF.filter((e) => e.kind === 'marketing.plan_ready').length, 1, '重放不得重复营销方案');
  assert.equal(evsF.filter((e) => e.kind === 'secretary.dispatched').length, 1, '重放不得重复派活');
  assert.equal(evsF.filter((e) => e.kind === 'dev.artifact_ready').length, 1);
  assert.equal(evsF.filter((e) => e.kind === 'review.requested').length, 1);

  const runsF = handlerRuns(await sessionTraces(sidF, TF));
  assert.equal(runsF[1], 1, `营销 handler 执行 ${runsF[1]} 次`);
  assert.equal(runsF[2], 1, `秘书 handler 执行 ${runsF[2]} 次`);
  assert.equal(runsF[3], 2, `开发 handler = 失败 1 次 + 重放成功 1 次，实际 ${runsF[3]} 次`);
  assert.equal(runsF[4], 1, `重放后产物就绪 handler 执行 ${runsF[4]} 次`);
  assert.equal(runsF[5], 1, `复核请求 handler 执行 ${runsF[5]} 次`);

  const replayAgain = await req('/api/events/drain', {
    method: 'POST', body: JSON.stringify({ session_id: sidF, tenant_id: TF }),
  });
  assert.equal(replayAgain.body.drained, 0, '没有 pending/failed 时 drain 幂等');
  ok('失败后可重放：只补跑失败环，营销/秘书/产物/复核都不重跑');

  // ---------- 13. 业务事件只能落在业务 session：agent/memory 会话注入明确失败 ----------
  const TT = `t2-target-${RUN}`;
  const targetSeed = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TT, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '越界注入演习', channel: '小红书', intent: '验证嵌套五环被拒绝', source: 'inbound' },
    }),
  });
  assert.equal(targetSeed.status, 201);
  const sidT = targetSeed.body.session_id;

  const agentList = await req(`/api/agent-sessions?session_id=${sidT}&tenant_id=${TT}`);
  assert.equal(agentList.status, 200, JSON.stringify(agentList.body));
  const agentSessions = agentList.body.agent_sessions;
  assert.ok(agentSessions.length >= 1, '五环跑完后应存在独立 agent session');
  const agentSid = agentSessions[0].session_id;
  const agentSessionRow = await req(`/api/sessions/${agentSid}?tenant_id=${TT}`);
  assert.equal(agentSessionRow.body.kind, 'agent');

  for (const autoProcess of [true, false]) {
    const injected = await req('/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: TT, session_id: agentSid, kind: 'lead.inbound', actor: 'customer',
        auto_process: autoProcess,
        payload: { name: '嵌套来客', channel: '小红书', intent: '嵌套五环', source: 'inbound' },
      }),
    });
    assert.ok(injected.status >= 400, `agent session 注入必须失败，实际 ${injected.status} ${JSON.stringify(injected.body)}`);
    assert.equal(injected.body.error?.code, 'E_SESSION_NOT_EVENT_TARGET');
  }
  assert.equal((await events(agentSid, TT)).length, 0, 'agent session 不得落任何业务事件');
  const agentTraces = await sessionTraces(agentSid, TT);
  assert.equal(agentTraces.filter((t) => t.tool === 'event_enqueue').length, 0, '拒绝注入不得写入队 trace');
  const nestedAgents = await req(`/api/agent-sessions?session_id=${agentSid}&tenant_id=${TT}`);
  assert.equal(nestedAgents.body.agent_sessions.length, 0, 'agent session 下不得派生嵌套 agent session');

  const agentDrain = await req('/api/events/drain', {
    method: 'POST', body: JSON.stringify({ session_id: agentSid, tenant_id: TT }),
  });
  assert.ok(agentDrain.status >= 400, `agent session 重放必须失败，实际 ${agentDrain.status}`);
  assert.equal(agentDrain.body.error?.code, 'E_SESSION_NOT_EVENT_TARGET');

  const memRead = await req(`/api/memory?session_id=${sidT}&tenant_id=${TT}`);
  assert.equal(memRead.status, 200, JSON.stringify(memRead.body));
  const memSid = `memory-${TT}`;
  const memInject = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TT, session_id: memSid, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '记忆越界', channel: '小红书', intent: '嵌套五环', source: 'inbound' },
    }),
  });
  assert.ok(memInject.status >= 400, `memory session 注入必须失败，实际 ${memInject.status}`);
  assert.equal(memInject.body.error?.code, 'E_SESSION_NOT_EVENT_TARGET');
  assert.equal((await events(memSid, TT)).length, 0, 'memory session 不得落任何业务事件');

  const evsT = await events(sidT, TT);
  assert.deepEqual(evsT.map((e) => e.kind), [
    'lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready', 'review.requested',
  ], '越界注入不得给业务 session 追加事件');
  assertEachEventRunsOnce(evsT, await sessionTraces(sidT, TT), '越界注入后');
  ok('agent/memory session 注入业务事件明确失败（含 auto_process=false），零事件/零 trace/无嵌套链');

  // ---------- 14. listByKind：>10000 条历史后仍返回完整类型序列，且强制租户隔离 ----------
  // 背景：复核曾用 list(...,10000) 做全链去重，长会话的尾部 review.requested 被固定窗口截断，
  // 导致重复投递。trigger 作为 events 所有者提供无窗口的类型查询，本段用真实入队的历史验证。
  const TK = `t2-kind-${RUN}`;
  const FOREIGN_TENANT = `${TK}-foreign`;
  const FILLER = 10050;
  const kindSession = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: TK }) });
  assert.equal(kindSession.status, 201, JSON.stringify(kindSession.body));
  const sidK = kindSession.body.session_id;

  // seq=1：链路上早已存在的复核事件（HTTP 入队，真实路径）
  const oldReview = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TK, session_id: sidK, kind: 'review.requested', actor: 'system', auto_process: false,
      payload: { marker: 'old-review-request' },
    }),
  });
  assert.equal(oldReview.status, 201, JSON.stringify(oldReview.body));
  assert.equal(oldReview.body.seq, 1);

  // 子进程：走 eventQueue.enqueue 直接堆 10050 条其他类型历史 + 尾部一条同类事件，再查接口。
  // 用真实队列入队（seq 分配/落库/trace），不手写 events 行冒充历史。
  const kindProbe = String.raw`
import { initDb, getDb } from './packages/backend/src/data/db.ts';
import { eventQueue } from './packages/backend/src/trigger/queue.ts';

const sess = process.env.T2_KIND_SESSION;
const tenant = process.env.T2_KIND_TENANT;
const foreign = process.env.T2_KIND_FOREIGN;
const filler = Number(process.env.T2_KIND_FILLER);
initDb(process.env.T2_KIND_DATA_ROOT);

for (let i = 0; i < filler; i++) {
  await eventQueue.enqueue({
    tenant_id: tenant, session_id: sess, kind: 'health.ping', actor: 'system', payload: { i },
  }, sess, false);
}
// 尾部同类事件：seq 已超过 10000，旧 list(...,10000) 的固定窗口看不到
const tail = await eventQueue.enqueue({
  tenant_id: tenant, session_id: sess, kind: 'review.requested', actor: 'system',
  payload: { marker: 'tail-after-10k' },
}, sess, false);

// 同 session 下伪造一条外租户事件：租户过滤必须排除它，而不是靠“session 不存在”碰巧为空
const db = getDb().sqlite;
db.prepare('INSERT INTO events (session_id, tenant_id, type, payload, at, seq, actor, status) VALUES (?,?,?,?,?,?,?,?)')
  .run(sess, foreign, 'review.requested', JSON.stringify({ marker: 'foreign-tenant' }), new Date().toISOString(), 1, 'system', 'pending');

const reviews = eventQueue.listByKind(sess, tenant, 'review.requested');
const pings = eventQueue.listByKind(sess, tenant, 'health.ping');
const foreignRows = eventQueue.listByKind(sess, foreign, 'review.requested');
const windowed = eventQueue.list(sess, tenant, 10000);
let missingFilter = false;
try {
  eventQueue.listByKind('', tenant, 'review.requested');
} catch (err) {
  missingFilter = String(err instanceof Error ? err.message : err).startsWith('E_MISSING_FILTER');
}
db.prepare('DELETE FROM events WHERE session_id = ? AND tenant_id = ?').run(sess, foreign);

console.log(JSON.stringify({
  tailSeq: tail.seq,
  reviewSeqs: reviews.map((e) => e.seq),
  reviewKinds: [...new Set(reviews.map((e) => e.kind))],
  reviewCount: reviews.length,
  pingCount: pings.length,
  foreignCount: foreignRows.length,
  foreignMarkers: foreignRows.map((e) => e.payload?.marker),
  ownForeignLeak: reviews.some((e) => e.payload?.marker === 'foreign-tenant'),
  windowedCount: windowed.length,
  windowedHasOld: windowed.some((e) => e.seq === 1),
  windowedHasTail: windowed.some((e) => e.seq === tail.seq),
  oldMarker: reviews.find((e) => e.seq === 1)?.payload?.marker,
  tailMarker: reviews.find((e) => e.seq === tail.seq)?.payload?.marker,
  missingFilter,
}));
`;
  const probe = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', kindProbe], {
    cwd: APP_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      T2_KIND_SESSION: sidK,
      T2_KIND_TENANT: TK,
      T2_KIND_FOREIGN: FOREIGN_TENANT,
      T2_KIND_FILLER: String(FILLER),
      T2_KIND_DATA_ROOT: DATA_ROOT,
    },
  });
  assert.equal(probe.status, 0, `listByKind 子进程失败: ${probe.error?.message ?? ''} ${probe.stderr || probe.stdout}`);
  const kind = JSON.parse(probe.stdout.trim().split('\n').at(-1));

  assert.equal(kind.tailSeq, FILLER + 2, `尾部事件 seq 应为 ${FILLER + 2}，实际 ${kind.tailSeq}`);
  assert.deepEqual(kind.reviewSeqs, [1, FILLER + 2], `listByKind 应返回首尾两条同类事件，实际 ${JSON.stringify(kind.reviewSeqs)}`);
  assert.deepEqual(kind.reviewKinds, ['review.requested'], 'listByKind 不得混入其他 kind');
  assert.equal(kind.reviewCount, 2);
  assert.equal(kind.pingCount, FILLER, `health.ping 应查到全部 ${FILLER} 条，实际 ${kind.pingCount}`);
  assert.equal(kind.oldMarker, 'old-review-request');
  assert.equal(kind.tailMarker, 'tail-after-10k');
  assert.equal(kind.foreignCount, 1, '外租户同 session 的事件只能在该租户下查到');
  assert.deepEqual(kind.foreignMarkers, ['foreign-tenant']);
  assert.equal(kind.ownForeignLeak, false, '本租户查询不得捞到外租户事件');
  assert.equal(kind.missingFilter, true, 'listByKind 必须拒绝缺失 session/tenant 的查询');
  // 对照旧能力：固定 10000 窗口能看到开头，但看不到 seq 10001 之后的尾部事件——
  // 这正是复核改用 listByKind 的原因；list 自身默认限制与语义保持不变。
  assert.equal(kind.windowedCount, 10000, 'list 的 10000 limit 语义保持不变');
  assert.equal(kind.windowedHasOld, true);
  assert.equal(kind.windowedHasTail, false, '固定窗口不应看到历史之后的新事件（旧实现的缺陷场景）');
  ok(`listByKind 穿透 ${FILLER} 条历史：首尾同类事件完整返回，租户隔离、不混 kind，且不依赖固定窗口`);

  console.log(`[T2 smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => {
  console.error('[T2 smoke] 失败:', err);
  process.exit(1);
});
