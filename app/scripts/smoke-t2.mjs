/**
 * T2 验收（演习语义：数据可假，每环真实走一遍）
 * 验收点：双向触发 → seq 严格递增 → 落库可查 → trace 串联 → drain 重放 → 跨租户隔离
 */
import assert from 'node:assert/strict';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';
const TENANT = 't2-smoke-' + Date.now();

let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }

async function req(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json();
  return { status: res.status, body };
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

  console.log(`[T2 smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => {
  console.error('[T2 smoke] 失败:', err);
  process.exit(1);
});
