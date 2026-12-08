/** 后端重启后执行：读取 data/t7-restart-state.json，验证 T7 持久化与 write 幂等。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? path.join(process.cwd(), 'data'));
const stateFile = path.join(DATA_ROOT, 't7-restart-state.json');
assert.ok(fs.existsSync(stateFile), '缺少 t7-restart-state.json；先运行 smoke-t7');
const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const BASE = s.BASE ?? 'http://127.0.0.1:4317';

async function req(pathname, init) {
  const r = await fetch(`${BASE}${pathname}`, {
    ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  return { status: r.status, body: await r.json() };
}

const w = await req('/api/tools/invoke', {
  method: 'POST', body: JSON.stringify({
    tool: 'write', session_id: s.sid2, tenant_id: s.T,
    input: { path: s.idemFile, content: 'persist me', mode: 'create' },
  }),
});
assert.equal(w.status, 200, JSON.stringify(w.body));
assert.equal(w.body.output.idempotent, true, '重启后应从 SQLite 命中 write 幂等');

const reviews = await req(`/api/reviews?session_id=${s.sid}&tenant_id=${s.T}`);
assert.equal(reviews.status, 200);
assert.equal(reviews.body.reviews[0].status, 'rejected');
assert.ok(reviews.body.checkpoints.some((c) => c.status === 'rejected'));

const artifacts = await req(`/api/artifacts?session_id=${s.sid}&tenant_id=${s.T}`);
assert.equal(artifacts.status, 200);
const recoveredFile = artifacts.body.result.manifest.files[0];
assert.equal(recoveredFile.missing, false, '重启恢复清单必须明确标记文件未丢失');
assert.equal(fs.existsSync(recoveredFile.path), true);
assert.equal(recoveredFile.bytes, fs.statSync(recoveredFile.path).size);

const audit = await req(`/api/audit?session_id=${s.sid2}&tenant_id=${s.T}`);
assert.equal(audit.status, 200);
assert.equal(audit.body.records.at(-1).conclusion.passed, true);

const resume = await req(`/api/sessions/${s.sid2}/resume`, {
  method: 'POST', body: JSON.stringify({ tenant_id: s.T }),
});
assert.equal(resume.status, 200);
assert.equal(resume.body.resumed_events, 0);
assert.equal(resume.body.status, 'awaiting_review');

const session = await req(`/api/sessions/${s.sid3}?tenant_id=${s.tFail}`);
assert.equal(session.status, 200);
assert.ok(session.body.checkpoint.includes('review_requested'));

if (s.sidRace) {
  const race = await req(`/api/reviews?session_id=${s.sidRace}&tenant_id=${s.T}`);
  assert.equal(race.status, 200);
  assert.equal(race.body.reviews[0].status, s.raceWinner);
  const raceEvents = (await req(`/api/events?session_id=${s.sidRace}&tenant_id=${s.T}`)).body.events
    .filter((e) => e.actor === 'reviewer' && e.payload.review_decision);
  assert.equal(raceEvents.length, 1);
}

// T8：独立 agent session 与持久化消息总线也必须跨重启可用。
const t8File = path.join(DATA_ROOT, 't8-restart-state.json');
if (fs.existsSync(t8File)) {
  const s8 = JSON.parse(fs.readFileSync(t8File, 'utf8'));
  const t8Sessions = await req(`/api/agent-sessions?session_id=${s8.sid}&tenant_id=${s8.T}`);
  assert.equal(t8Sessions.status, 200, JSON.stringify(t8Sessions.body));
  const agents = t8Sessions.body.agent_sessions.map((a) => a.agent);
  for (const agent of ['marketing', 'secretary', 'dev', 'audit']) {
    assert.ok(agents.includes(agent), `重启后缺 ${agent} agent session`);
    assert.equal(
      t8Sessions.body.agent_sessions.find((a) => a.agent === agent).session_id,
      s8.agent_sessions[agent],
      `${agent} agent session id 重启后必须稳定`,
    );
    const msgs = await req(`/api/agent-messages?session_id=${s8.sid}&tenant_id=${s8.T}&agent=${agent}`);
    assert.equal(msgs.status, 200);
    assert.ok(msgs.body.messages.some((m) => m.direction === 'in' && m.status === 'processed'),
      `重启后 ${agent} 入站消息应仍为 processed`);
    assert.ok(msgs.body.messages.some((m) => m.direction === 'out' && m.status === 'processed'),
      `重启后 ${agent} 出站消息应保留`);
  }
  const t8Traces = await req(`/api/traces?session_id=${s8.agent_sessions.dev}&tenant_id=${s8.T}`);
  assert.equal(t8Traces.status, 200);
  assert.ok(t8Traces.body.traces.some((t) => t.tool === 'agent_message_out'), '重启后 agent trace 应可查');
  console.log('T8 restart persistence OK: agent sessions/messages/traces all durable');
  fs.unlinkSync(t8File);
}

console.log('T7 restart persistence OK: write idempotent, reviews/checkpoints/audit/resume/concurrent-decision all durable');
fs.unlinkSync(stateFile);
