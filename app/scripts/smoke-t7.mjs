/**
 * T7 闭环验收：checkpoint / 中断续跑 / 防重复产物 / 人工复核 / 绝对路径 / 不自动发布。
 * 重启持久化由 verify-t7-restart.mjs 在后端重启后使用本文件写出的状态继续验证。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';
const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? path.join(process.cwd(), 'data'));
const RUN = Date.now();
const T = `t7-close-${RUN}`;
let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }
const tenantRoot = path.join(DATA_ROOT, 'tenants', T);

async function req(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, {
    ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text(); let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}
async function createSession() {
  const r = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: T }) });
  assert.equal(r.status, 201); return r.body.session_id;
}
async function invoke(sid, tool, input, tenant = T) {
  return req('/api/tools/invoke', {
    method: 'POST', body: JSON.stringify({ tool, input, session_id: sid, tenant_id: tenant }),
  });
}
async function events(sid, tenant = T) {
  const r = await req(`/api/events?session_id=${sid}&tenant_id=${tenant}`);
  assert.equal(r.status, 200); return r.body.events;
}
async function reviews(sid) {
  const r = await req(`/api/reviews?session_id=${sid}&tenant_id=${T}`);
  assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body;
}
function countFiles(dir, re) {
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir, { recursive: true }).filter((f) => re.test(path.basename(String(f)))).length;
}
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

async function main() {
  console.log('[T7 smoke] 开始');

  // ---------- 1. 正常链 → 待复核 ----------
  const inbound = await req('/api/events', {
    method: 'POST', body: JSON.stringify({
      tenant_id: T, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '闭环演习', channel: '小红书', intent: '验证复核与续跑', source: 'inbound' },
    }),
  });
  assert.equal(inbound.status, 201, JSON.stringify(inbound.body));
  const sid = inbound.body.session_id;
  let evs = await events(sid);
  assert.deepEqual(evs.map((e) => e.kind).slice(0, 4), [
    'lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready',
  ]);
  assert.equal(evs[4].kind, 'review.requested');
  assert.ok(evs.every((e) => e.status === 'processed'));
  ok('完整链真实跑到 review.requested，原四环顺序不变');

  const reviewData = await reviews(sid);
  assert.ok(reviewData.reviews.length >= 1);
  const review = reviewData.reviews[0];
  assert.equal(review.status, 'pending');
  assert.ok(path.isAbsolute(review.review_path) && fs.existsSync(review.review_path));
  assert.ok(path.isAbsolute(review.artifact_path) && fs.existsSync(review.artifact_path));
  assert.equal(sha(fs.readFileSync(review.artifact_path)), review.content_sha256);
  assert.equal(sha(fs.readFileSync(review.review_path).toString().split('## 产物正文（只读副本）')[1].split('\n').slice(2).join('\n').trim() + '\n'), review.content_sha256);
  assert.ok(reviewData.checkpoints.some((c) => c.status === 'written'));
  assert.ok(reviewData.checkpoints.some((c) => c.status === 'review_requested'));
  const session = await req(`/api/sessions/${sid}?tenant_id=${T}`);
  assert.equal(session.body.status, 'awaiting_review');
  ok('复核文件/正式产物绝对路径可打开、哈希一致，checkpoint 与 awaiting_review 状态就位');

  // ---------- 2. 打回必须有理由；敏感理由拒绝；批准幂等状态 ----------
  const noReason = await req('/api/reviews/decide', {
    method: 'POST', body: JSON.stringify({ session_id: sid, tenant_id: T, item_key: review.item_key, decision: 'rejected', reason: '   ' }),
  });
  assert.equal(noReason.status, 400);
  const sensitive = await req('/api/reviews/decide', {
    method: 'POST', body: JSON.stringify({ session_id: sid, tenant_id: T, item_key: review.item_key, decision: 'rejected', reason: '打我电话 13912345678' }),
  });
  assert.equal(sensitive.status, 400);
  const rejected = await req('/api/reviews/decide', {
    method: 'POST', body: JSON.stringify({
      session_id: sid, tenant_id: T, item_key: review.item_key,
      decision: 'rejected', reason: '开头缺少具体场景，下次先引用本会话需求。',
    }),
  });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.review.status, 'rejected');
  assert.equal(rejected.body.publish_allowed, false);
  const second = await req('/api/reviews/decide', {
    method: 'POST', body: JSON.stringify({ session_id: sid, tenant_id: T, item_key: review.item_key, decision: 'approved' }),
  });
  assert.equal(second.status, 400);
  const memory = await req(`/api/memory?session_id=${sid}&tenant_id=${T}&category=review_method`);
  assert.ok(memory.body.memories.some((m) => m.key === `review-${review.item_key}`));
  const afterReject = await events(sid);
  assert.ok(afterReject.some((e) => e.actor === 'reviewer' && e.payload.review_decision === 'rejected'));
  ok('打回理由必填且过敏感检查，决定落事件/记忆；重复决定被拒，批准不等于发布');

  // 跨租户不能决定/查询
  const other = `t7-other-${RUN}`;
  const otherSession = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: other }) });
  const cross = await req('/api/reviews/decide', {
    method: 'POST', body: JSON.stringify({ session_id: sid, tenant_id: other, item_key: review.item_key, decision: 'approved' }),
  });
  assert.equal(cross.status, 404);
  assert.ok(otherSession.body.session_id);
  ok('跨租户查询/决定复核被拒');

  // ---------- 3. 中断：只入队，不处理 ----------
  const pending = await req('/api/events', {
    method: 'POST', body: JSON.stringify({
      tenant_id: T, kind: 'lead.inbound', actor: 'customer', auto_process: false,
      payload: { name: '中断演习', channel: '即刻', intent: '从事件 checkpoint 恢复', source: 'inbound' },
    }),
  });
  assert.equal(pending.status, 201);
  const sid2 = pending.body.session_id;
  assert.equal((await events(sid2))[0].status, 'pending');
  let resumed = await req(`/api/sessions/${sid2}/resume`, { method: 'POST', body: JSON.stringify({ tenant_id: T }) });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.ok(resumed.body.resumed_events >= 1);
  assert.equal(resumed.body.status, 'awaiting_review');
  const planCount = countFiles(path.join(tenantRoot, 'plans', sid2), /^plan-seq1\.md$/);
  const artifactCount = countFiles(path.join(tenantRoot, 'artifacts', sid2), /^artifact-seq3-task1\.md$/);
  assert.equal(planCount, 1); assert.equal(artifactCount, 1);

  // 重复 resume：没有 pending/failed，不应新增事件或文件
  const beforeEvents = (await events(sid2)).length;
  resumed = await req(`/api/sessions/${sid2}/resume`, { method: 'POST', body: JSON.stringify({ tenant_id: T }) });
  assert.equal(resumed.body.resumed_events, 0);
  assert.equal((await events(sid2)).length, beforeEvents);
  assert.equal(countFiles(path.join(tenantRoot, 'plans', sid2), /^plan-seq1\.md$/), 1);
  assert.equal(countFiles(path.join(tenantRoot, 'artifacts', sid2), /^artifact-seq3-task1\.md$/), 1);
  ok('pending 中断可恢复；重复 resume 不重复生成方案/产物/事件');

  // ---------- 4. failed 开发事件重放：无成功后继才补跑，不重复派活 ----------
  // 用独立 session 制造一次审核拒绝，再把规则修复后 drain。
  const tFail = `t7-recover-${RUN}`;
  const failRoot = path.join(DATA_ROOT, 'tenants', tFail);
  fs.mkdirSync(path.join(failRoot, 'audit'), { recursive: true });
  fs.writeFileSync(path.join(failRoot, 'audit', 'experience-rules.md'), '[EXP-NO] 禁止词：恢复失败\n', 'utf8');
  const failInbound = await req('/api/events', {
    method: 'POST', body: JSON.stringify({
      tenant_id: tFail, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '恢复演习', channel: '小红书', intent: '恢复失败', source: 'inbound' },
    }),
  });
  assert.equal(failInbound.status, 201);
  const sid3 = failInbound.body.session_id;
  let evs3 = await events(sid3, tFail);
  assert.equal(evs3.find((e) => e.kind === 'secretary.dispatched').status, 'failed');
  assert.equal(evs3.some((e) => e.kind === 'dev.artifact_ready'), false);
  // 修复规则（模拟用户/运维纠正外部条件），再恢复。
  fs.writeFileSync(path.join(failRoot, 'audit', 'experience-rules.md'), '# 已修复\n', 'utf8');
  const recovered = await req(`/api/sessions/${sid3}/resume`, { method: 'POST', body: JSON.stringify({ tenant_id: tFail }) });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  evs3 = await events(sid3, tFail);
  assert.equal(evs3.filter((e) => e.kind === 'secretary.dispatched').length, 1, '不得重复秘书派活');
  assert.equal(evs3.filter((e) => e.kind === 'marketing.plan_ready').length, 1, '不得重复营销方案');
  assert.ok(evs3.some((e) => e.kind === 'dev.artifact_ready' && e.status === 'processed'));
  assert.ok(evs3.some((e) => e.kind === 'review.requested'));
  const recoveredAgain = await req(`/api/sessions/${sid3}/resume`, { method: 'POST', body: JSON.stringify({ tenant_id: tFail }) });
  assert.equal(recoveredAgain.body.resumed_events, 0);
  ok('审核失败修复后只补失败开发环，营销/秘书不重跑，产物与复核只生成一次');

  // ---------- 4.5 系统工具身份不可伪造 ----------
  const forged = await invoke(sid2, 'checkpoint_write', {
    session_id: sid, tenant_id: T, checkpoint: 'forged',
  });
  assert.equal(forged.status, 400);
  // checkpoint_write 已不再对 HTTP 暴露，必须是 E_TOOL_NOT_EXPOSED（而不是被工具内部拦下）
  assert.equal(forged.body.error.code, 'E_TOOL_NOT_EXPOSED');
  const unchanged = await reviews(sid2);
  assert.ok(unchanged.checkpoints.every((c) => c.session_id === sid2));
  ok('checkpoint_write 不能在 sid2 上下文伪造 sid 的记录');

  // 内部系统/记忆/审核工具一律不从 HTTP 借道 invoke，防止伪造 trace/checkpoint/消息
  const internalTools = [
    ['trace_write', { session_id: sid2, tenant_id: T, shard: 'system', tool: 'forged', tier: 'system', input: {}, output: {}, latency_ms: 0, ok: true }],
    ['send_message', { to: 'dev', type: 'forged', payload: {} }],
    ['memory_write', { category: 'user_experience', key: 'forged', value: '不应写入' }],
    ['memory_read', {}],
    ['audit_check', {}],
    ['tool_search', { keyword: '' }],
  ];
  for (const [internalTool, internalInput] of internalTools) {
    const blocked = await invoke(sid2, internalTool, internalInput);
    assert.equal(blocked.status, 400, `${internalTool} 应被拒绝: ${JSON.stringify(blocked.body)}`);
    assert.equal(blocked.body.error.code, 'E_TOOL_NOT_EXPOSED');
  }
  const t7Traces = await req(`/api/traces?session_id=${sid2}&tenant_id=${T}&limit=200`);
  assert.equal(t7Traces.status, 200);
  assert.equal(t7Traces.body.traces.some((x) => x.tool === 'forged'), false, '不得写入伪造 trace');
  const afterInternal = await reviews(sid2);
  assert.equal(afterInternal.checkpoints.some((c) => c.item_key === 'forged'), false);
  const forgedMemory = await req(`/api/memory?session_id=${sid2}&tenant_id=${T}&key=forged`);
  assert.equal(forgedMemory.body.memories.length, 0);
  ok('trace_write/send_message/memory_*/audit_check/tool_search 不对 HTTP 暴露，无伪造内部状态');

  // ---------- 4.55 E_SESSION_NOT_EVENT_TARGET 的 HTTP 状态映射 ----------
  // 该错误由 trigger 分片（M8）在事件目标不是业务会话时抛出；routes 必须映射成 400（不是 500）。
  // 直接对 handleRequest 注入该错误，覆盖“任何路径抛出都必须 400”的映射契约；
  // 端到端的目标校验行为由 M8 的 smoke-t2 覆盖。
  {
    const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-t7-http-map-'));
    const probeFile = path.join(probeDir, 'http-map-probe.mjs');
    const routesUrl = pathToFileURL(path.join(appRoot, 'packages/backend/src/api/routes.ts')).href;
    fs.writeFileSync(probeFile, `
const { handleRequest } = await import(${JSON.stringify(routesUrl)});
const res = {
  status: 0, headers: null, body: null,
  writeHead(status, headers) { this.status = status; this.headers = headers; },
  end(payload) { this.body = payload; },
};
const req = {
  method: 'POST',
  url: '/api/events',
  [Symbol.asyncIterator]() {
    return {
      next: async () => {
        throw new Error('E_SESSION_NOT_EVENT_TARGET: 目标 session 不是业务会话（kind=agent），禁止入队业务事件');
      },
    };
  },
};
await handleRequest(req, res, { version: 'probe' });
process.stdout.write('__PROBE__' + JSON.stringify({ status: res.status, body: JSON.parse(res.body) }));
`, 'utf8');
    const probe = spawnSync(process.execPath, ['--import', 'tsx', probeFile], {
      cwd: appRoot, encoding: 'utf8',
    });
    fs.rmSync(probeDir, { recursive: true, force: true });
    assert.equal(probe.status, 0, `HTTP 映射探针失败：${probe.stderr || probe.stdout}`);
    const line = String(probe.stdout ?? '').split(/\r?\n/).find((l) => l.startsWith('__PROBE__'));
    assert.ok(line, `HTTP 映射探针未输出结果：${probe.stdout}\n${probe.stderr}`);
    const mapped = JSON.parse(line.slice('__PROBE__'.length));
    assert.equal(mapped.status, 400);
    assert.equal(mapped.body.error.code, 'E_SESSION_NOT_EVENT_TARGET');
    ok('E_SESSION_NOT_EVENT_TARGET 映射为 HTTP 400，不落 500');
  }

  // ---------- 4.6 并发决定：原子抢占，不能双写事件/记忆 ----------
  const raceInbound = await req('/api/events', {
    method: 'POST', body: JSON.stringify({
      tenant_id: T, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '并发复核演习', channel: '小红书', intent: '验证并发决定原子性', source: 'inbound' },
    }),
  });
  assert.equal(raceInbound.status, 201, JSON.stringify(raceInbound.body));
  const sidRace = raceInbound.body.session_id;
  const raceData = await reviews(sidRace);
  const raceReview = raceData.reviews.find((r) => r.status === 'pending');
  assert.ok(raceReview, '并发测试需要 pending review');
  const [approveRace, rejectRace] = await Promise.all([
    req('/api/reviews/decide', {
      method: 'POST', body: JSON.stringify({
        session_id: sidRace, tenant_id: T, item_key: raceReview.item_key,
        decision: 'approved', reason: '并发批准',
      }),
    }),
    req('/api/reviews/decide', {
      method: 'POST', body: JSON.stringify({
        session_id: sidRace, tenant_id: T, item_key: raceReview.item_key,
        decision: 'rejected', reason: '并发打回理由',
      }),
    }),
  ]);
  const statuses = [approveRace.status, rejectRace.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 400], JSON.stringify({ approveRace, rejectRace }));
  const winner = approveRace.status === 200 ? 'approved' : 'rejected';
  const loser = approveRace.status === 200 ? rejectRace : approveRace;
  assert.match(loser.body.error.code, /E_REVIEW_ALREADY_DECIDED|E_REVIEW_DECISION_CONFLICT/);
  const raceAfter = await reviews(sidRace);
  assert.equal(raceAfter.reviews[0].status, winner);
  const raceEvents = (await events(sidRace)).filter((e) => e.actor === 'reviewer'
    && e.payload.item_key === raceReview.item_key && e.payload.review_decision);
  assert.equal(raceEvents.length, 1, '只能有一个决定事件');
  assert.equal(raceEvents[0].payload.review_decision, winner);
  const raceMemoryKey = `review-${raceReview.item_key}`;
  const raceMemory = await req(`/api/memory?session_id=${sidRace}&tenant_id=${T}`);
  const raceRecords = raceMemory.body.memories.filter((m) => m.key === raceMemoryKey
    && m.source_session_id === sidRace);
  // 批准写 decision_reason，打回写 review_method；同一 key 只允许胜者一个类别。
  assert.equal(raceRecords.length, 1, `并发决定不得双写记忆: ${JSON.stringify(raceRecords)}`);
  assert.equal(raceRecords[0].category, winner === 'approved' ? 'decision_reason' : 'review_method');
  ok('并发批准/打回恰好一个成功，败者被拒，决定事件与记忆均只写一次');

  // ---------- 4.7 决定已生效但记忆写入失败：必须明确 memory_warning ----------
  // invokeByName 不抛异常，ok:false 曾被静默忽略；用故障注入（把版本留痕文件占成目录）
  // 让 memory agent 真实写失败，断言决定仍成功、但响应显式带 memory_warning。
  const tMemWarn = `t7-memwarn-${RUN}`;
  const memWarnInbound = await req('/api/events', {
    method: 'POST', body: JSON.stringify({
      tenant_id: tMemWarn, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '记忆降级演习', channel: '小红书', intent: '验证 memory_warning', source: 'inbound' },
    }),
  });
  assert.equal(memWarnInbound.status, 201, JSON.stringify(memWarnInbound.body));
  const sidMemWarn = memWarnInbound.body.session_id;
  const memWarnData = await req(`/api/reviews?session_id=${sidMemWarn}&tenant_id=${tMemWarn}`);
  assert.equal(memWarnData.status, 200, JSON.stringify(memWarnData.body));
  const memWarnReview = memWarnData.body.reviews.find((r) => r.status === 'pending');
  assert.ok(memWarnReview, '记忆降级测试需要 pending review');
  const memWarnDir = path.join(DATA_ROOT, 'tenants', tMemWarn, 'memory');
  fs.mkdirSync(memWarnDir, { recursive: true });
  const memWarnBlock = path.join(memWarnDir, 'decision_reason.jsonl');
  fs.mkdirSync(memWarnBlock, { recursive: true });
  const memWarn = await req('/api/reviews/decide', {
    method: 'POST', body: JSON.stringify({
      session_id: sidMemWarn, tenant_id: tMemWarn, item_key: memWarnReview.item_key,
      decision: 'approved', reason: '批准；记忆写入应降级报告而不是静默成功。',
    }),
  });
  assert.equal(memWarn.status, 200, JSON.stringify(memWarn.body));
  assert.equal(memWarn.body.review.status, 'approved');
  assert.equal(memWarn.body.publish_allowed, false);
  assert.equal(typeof memWarn.body.memory_warning, 'string');
  assert.ok(memWarn.body.memory_warning.length > 0, 'memory_warning 不能为空');
  assert.match(memWarn.body.memory_warning, /E_TOOL_FAILED|EISDIR|EPERM|EACCES/);
  fs.rmSync(memWarnBlock, { recursive: true, force: true });
  ok('记忆写入失败时决定仍生效，但响应明确返回 memory_warning');

  // ---------- 5. 通用 write 重启幂等的前置状态 ----------
  const idemFile = path.join(tenantRoot, 'tools', 'restart-idem.md');
  const w1 = await invoke(sid2, 'write', { path: idemFile, content: 'persist me', mode: 'create' });
  assert.equal(w1.status, 200, JSON.stringify(w1.body));
  assert.equal(w1.body.output.created, true);
  const state = { BASE, DATA_ROOT, T, sid, sid2, sid3, sidRace, raceWinner: winner, tFail, idemFile, run: RUN };
  fs.writeFileSync(path.join(DATA_ROOT, 't7-restart-state.json'), JSON.stringify(state), 'utf8');
  ok('已记录重启核查状态与 write 幂等台账样本');

  assert.throws(() => { throw new Error('E_T7_ASSERT_PROBE'); }, /E_T7_ASSERT_PROBE/);
  ok('meta-test：必然失败探针有效');
  console.log(`[T7 smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => { console.error('[T7 smoke] 失败:', err); process.exit(1); });
