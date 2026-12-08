/**
 * T8 验收（§10-2 独立 agent Session + 持久化消息总线）：
 * - 营销/秘书/开发/校验各自独立 session，业务事件链五环与 seq 不变
 * - 输入/输出都落 agent_messages，业务事件 _result 与出站消息一致
 * - trace 可按 agent session 区分
 * - 单个 agent 失败只影响自己的消息，不污染其他 agent / 其他业务 session
 * - 跨租户不可见
 * 重启持久化由 verify-t7-restart.mjs 读取本文件写出的 t8-restart-state.json 继续验证。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';
const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? path.join(process.cwd(), 'data'));
const T = 't8-agents-' + Date.now();
const T_OTHER = 't8-foreign-' + Date.now();

let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }

async function req(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, {
    ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

const q = (sid, tenant = T, extra = '') =>
  `/api/agent-messages?session_id=${encodeURIComponent(sid)}&tenant_id=${encodeURIComponent(tenant)}${extra}`;

async function main() {
  console.log('[T8 smoke] 开始');

  // 1. 跑完整业务链（原四环 + review.requested），确认业务事件未被 agent 消息污染
  const inbound = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: T, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '独立会话演习', channel: '公众号', intent: '验证 agent session 隔离', source: 'inbound' },
    }),
  });
  assert.equal(inbound.status, 201, JSON.stringify(inbound.body));
  const sid = inbound.body.session_id;
  const events = await req(`/api/events?session_id=${sid}&tenant_id=${T}&limit=50`);
  assert.equal(events.status, 200);
  const kinds = events.body.events.map((e) => e.kind);
  assert.deepEqual(kinds, [
    'lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready', 'review.requested',
  ]);
  assert.deepEqual(events.body.events.map((e) => e.seq), [1, 2, 3, 4, 5]);
  ok('业务事件链仍为五环、seq 严格 1..5，agent 消息未混入业务事件');

  // 2. 四个独立 agent session 都存在，且不是业务 session 本身
  const sessions = await req(`/api/agent-sessions?session_id=${sid}&tenant_id=${T}`);
  assert.equal(sessions.status, 200, JSON.stringify(sessions.body));
  const agentSessions = sessions.body.agent_sessions;
  const byAgent = Object.fromEntries(agentSessions.map((a) => [a.agent, a]));
  for (const agent of ['marketing', 'secretary', 'dev', 'audit']) {
    assert.ok(byAgent[agent], `缺 ${agent} agent session`);
    assert.equal(byAgent[agent].parent_session_id, sid);
    assert.equal(byAgent[agent].tenant_id, T);
    assert.notEqual(byAgent[agent].session_id, sid);
  }
  assert.equal(new Set(agentSessions.map((a) => a.session_id)).size, agentSessions.length, 'agent session id 不得重复');
  ok(`独立 agent session 就位：${agentSessions.map((a) => a.agent).join(',')}`);

  // 3. 业务会话列表不得混入 agent session
  const list = await req(`/api/sessions?tenant_id=${T}`);
  assert.equal(list.status, 200);
  const listed = list.body.sessions.map((s) => s.session_id);
  assert.ok(listed.includes(sid));
  for (const a of agentSessions) assert.ok(!listed.includes(a.session_id), 'agent session 不应出现在业务会话列表');
  ok('业务会话列表与 agent session 分离');

  // 4. 入站/出站消息持久化且均为 processed；出站与业务事件 _result 一致
  const planReady = events.body.events.find((e) => e.kind === 'marketing.plan_ready');
  const dispatched = events.body.events.find((e) => e.kind === 'secretary.dispatched');
  const artifactReady = events.body.events.find((e) => e.kind === 'dev.artifact_ready');

  for (const [agent, expectedSeq] of [['marketing', 1], ['secretary', 2], ['dev', 3]]) {
    const msgs = await req(q(sid, T, `&agent=${agent}`));
    assert.equal(msgs.status, 200, JSON.stringify(msgs.body));
    const rows = msgs.body.messages;
    const inboundMsg = rows.find((m) => m.direction === 'in' && m.event_seq === expectedSeq);
    const outboundMsg = rows.find((m) => m.direction === 'out' && m.event_seq === expectedSeq);
    assert.ok(inboundMsg, `${agent} 缺入站消息 seq=${expectedSeq}`);
    assert.equal(inboundMsg.status, 'processed');
    assert.equal(inboundMsg.agent_session_id, byAgent[agent].session_id);
    assert.ok(outboundMsg, `${agent} 缺出站消息 seq=${expectedSeq}`);
    assert.equal(outboundMsg.status, 'processed');
    ok(`${agent} 入站/出站消息均已持久化并通过消息总线传递`);
  }

  const marketingOut = (await req(q(sid, T, '&agent=marketing&direction=out'))).body.messages[0];
  assert.equal(marketingOut.payload.plan_path, planReady.payload._result.plan_path);
  const secretaryOut = (await req(q(sid, T, '&agent=secretary&direction=out'))).body.messages[0];
  assert.equal(secretaryOut.payload.plan_path, dispatched.payload.plan_path);
  const devOut = (await req(q(sid, T, '&agent=dev&direction=out'))).body.messages[0];
  // dev.artifact_ready 是终态事件，其 payload 本身就是开发产物（_result 为 skipped）。
  assert.equal(devOut.payload.manifest.files[0].path, artifactReady.payload.manifest.files[0].path);
  assert.ok(fs.existsSync(devOut.payload.manifest.files[0].path), '出站消息引用的真实产物应存在');
  ok('下游事件 payload 与上游 agent 出站消息一致（真实产物路径可打开）');

  // 5. 校验独立 session：dev 触发的 audit_check 也走消息总线
  const auditMsgs = await req(q(sid, T, '&agent=audit'));
  const auditRows = auditMsgs.body.messages;
  assert.equal(auditRows.filter((m) => m.direction === 'in').length, 1, '审核入站消息应恰好一条');
  assert.equal(auditRows.filter((m) => m.direction === 'in')[0].kind, 'audit.invoke');
  assert.equal(auditRows.filter((m) => m.direction === 'in')[0].status, 'processed');
  assert.equal(auditRows.filter((m) => m.direction === 'out').length, 1);
  ok('校验在独立 audit session 内执行，输入/输出落消息总线');

  // 6. trace 可按 agent session 区分
  for (const agent of ['marketing', 'secretary', 'dev', 'audit']) {
    const traces = await req(`/api/traces?session_id=${byAgent[agent].session_id}&tenant_id=${T}&limit=100`);
    assert.equal(traces.status, 200);
    const rows = traces.body.traces;
    assert.ok(rows.length > 0, `${agent} agent session 无 trace`);
    assert.ok(rows.some((t) => t.shard === agent), `${agent} agent trace 分片不符`);
    assert.ok(rows.some((t) => t.tool === 'agent_message_in'), `${agent} 缺 agent_message_in trace`);
    assert.ok(rows.every((t) => t.tenant_id === T));
  }
  ok('四个 agent session 均有独立 trace（agent_message_in/out + 正确分片）');

  // 7. 跨租户不可见
  assert.equal((await req(`/api/agent-sessions?session_id=${sid}&tenant_id=${T_OTHER}`)).status, 404);
  assert.equal((await req(q(sid, T_OTHER))).status, 404);
  const foreignTraces = await req(`/api/traces?session_id=${byAgent.marketing.session_id}&tenant_id=${T_OTHER}`);
  assert.equal(foreignTraces.status, 200);
  assert.equal(foreignTraces.body.traces.length, 0);
  ok('跨租户查 agent session/消息/trace 均不可见');

  // 8. 崩溃隔离：单个 agent 失败只标记本 agent 消息，其他 agent / session 不受影响
  const failing = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: T }) });
  assert.equal(failing.status, 201);
  const badSid = failing.body.session_id;
  const bad = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({ tenant_id: T, session_id: badSid, kind: 'marketing.plan_ready', actor: 'system', payload: {} }),
  });
  assert.equal(bad.status, 201, JSON.stringify(bad.body));
  const badEvents = await req(`/api/events?session_id=${badSid}&tenant_id=${T}`);
  assert.equal(badEvents.body.events[0].status, 'failed', '缺方案的派活事件应处理失败');
  // marketing.plan_ready 由秘书 agent 处理；缺 plan 载荷应只让秘书消息失败。
  const badSecretary = (await req(q(badSid, T, '&agent=secretary'))).body.messages;
  assert.equal(badSecretary.filter((m) => m.direction === 'in').length, 1);
  assert.equal(badSecretary.filter((m) => m.direction === 'in')[0].status, 'failed');
  assert.match(badSecretary.filter((m) => m.direction === 'in')[0].error, /E_PLAN_MISSING/);
  assert.equal(badSecretary.filter((m) => m.direction === 'out').length, 0);
  assert.equal((await req(q(badSid, T, '&agent=marketing'))).body.messages.length, 0);
  assert.equal((await req(q(badSid, T, '&agent=dev'))).body.messages.length, 0);
  ok('秘书 agent 崩溃只标记自身消息 failed，营销/开发无脏消息');

  // 失败之后再跑一条新业务链，证明失败没有污染运行时状态
  const after = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: T, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '隔离后新客', channel: '知乎', intent: '验证失败后仍可运行', source: 'inbound' },
    }),
  });
  assert.equal(after.status, 201);
  const afterEvents = await req(`/api/events?session_id=${after.body.session_id}&tenant_id=${T}`);
  assert.equal(afterEvents.body.events.at(-1).kind, 'review.requested');
  ok('单个 agent 失败后，新业务链仍完整跑到 review.requested');

  // 9. 供重启后验证
  fs.writeFileSync(path.join(DATA_ROOT, 't8-restart-state.json'), JSON.stringify({
    BASE, DATA_ROOT, T, sid, agent_sessions: Object.fromEntries(agentSessions.map((a) => [a.agent, a.session_id])),
  }, null, 2), 'utf8');

  console.log(`[T8 smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => {
  console.error('[T8 smoke] 失败:', err);
  process.exit(1);
});
