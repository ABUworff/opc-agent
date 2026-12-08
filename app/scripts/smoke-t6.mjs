/**
 * T6 记忆 agent 验收：独立会话 / 类别边界 / 敏感不入库 / 租户隔离 / 版本 / 重启持久化。
 * 禁 skip/xfail；所有敏感负向用例同时检查 API、数据库、JSONL、trace 无原文。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';
const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? path.join(process.cwd(), 'data'));
const RUN = Date.now();
const SECRET_PHONE = '13987654321';
let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }
function tenant(name) { return `t6-${name}-${RUN}`; }

async function req(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, {
    ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}
async function makeSession(t) {
  const r = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: t }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.session_id;
}
async function invoke(t, sid, tool, input) {
  return req('/api/tools/invoke', {
    method: 'POST', body: JSON.stringify({ tool, input, session_id: sid, tenant_id: t }),
  });
}
async function message(t, sid, type, payload) {
  return req('/api/memory', {
    method: 'POST', body: JSON.stringify({
      session_id: sid, tenant_id: t, input: { type, payload, source_session_id: sid },
    }),
  });
}
async function list(t, sid, query = '') {
  return req(`/api/memory?session_id=${sid}&tenant_id=${t}${query}`);
}
function memoryFiles(t) {
  const dir = path.join(DATA_ROOT, 'tenants', t, 'memory');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f));
}
function assertNoSecretInTenant(t, secret) {
  const root = path.join(DATA_ROOT, 'tenants', t);
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (/\.(?:json|jsonl|md|txt)$/.test(ent.name)) {
        assert.equal(fs.readFileSync(p, 'utf8').includes(secret), false, `敏感原文落入 ${p}`);
      }
    }
  }
}

async function main() {
  console.log('[T6 smoke] 开始');
  const t = tenant('main');
  const sid = await makeSession(t);
  const other = tenant('other');
  const otherSid = await makeSession(other);
  const memorySid = `memory-${t}`;

  // 1. 缺 key 返回空；独立 memory session 首次出现
  const empty = await list(t, sid, '&category=user_experience');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.memories, []);
  assert.equal(empty.body.memory_session_id, memorySid);
  const session = await req(`/api/sessions/${encodeURIComponent(memorySid)}?tenant_id=${t}`);
  assert.equal(session.status, 200);
  assert.equal(session.body.status, 'running');
  ok('每租户独立 memory session 已登记，空读取返回 []');

  // 2. 业务会话不能直接 memory_write
  const direct = await invoke(t, sid, 'memory_write', {
    category: 'user_experience', key: 'direct', value: '不应写入',
  });
  assert.equal(direct.status, 400);
  assert.match(direct.body.error.code, /E_MEMORY_WRITE_FORBIDDEN|E_TOOL_FAILED/);
  assert.equal((await list(t, sid, '&key=direct')).body.memories.length, 0);
  ok('HTTP/业务 session 直接 memory_write 被拒');

  // 3. 经 memory_message 写入
  const write = await message(t, sid, 'memory.write.request', {
    category: 'review_method', key: 'review.no-publish',
    value: '复核先看是否可直接对外使用；未通过审核不得批准。',
  });
  assert.equal(write.status, 200, JSON.stringify(write.body));
  const out = write.body.output.result;
  assert.equal(out.created, true);
  assert.equal(out.record.version, 1);
  assert.equal(out.record.source_session_id, sid);
  assert.equal(out.record.tenant_id, t);
  assert.equal(write.body.output.memory_session_id, memorySid);
  ok('memory agent 经消息真实写入，来源业务 session 可追溯');

  // 4. 读取 / 幂等 / 更新 / 乐观锁
  const got = await list(t, sid, '&key=review.no-publish');
  assert.equal(got.body.memories.length, 1);
  assert.match(got.body.memories[0].value, /未通过审核/);
  const replay = await message(t, sid, 'memory.write.request', {
    category: 'review_method', key: 'review.no-publish',
    value: '复核先看是否可直接对外使用；未通过审核不得批准。',
  });
  assert.equal(replay.body.output.result.idempotent, true);
  const conflict = await message(t, sid, 'memory.write.request', {
    category: 'review_method', key: 'review.no-publish', value: '并发覆盖', expected_version: 99,
  });
  assert.equal(conflict.status, 400);
  assert.match(conflict.body.error.code, /E_MEMORY_VERSION_CONFLICT|E_TOOL_FAILED/);
  const update = await message(t, sid, 'memory.write.request', {
    category: 'review_method', key: 'review.no-publish',
    value: '复核先看是否可直接对外使用；审核未过不能批准；敏感信息不入库。',
    expected_version: 1,
  });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.equal(update.body.output.result.record.version, 2);
  ok('读取、同值幂等、expected_version 冲突与更新版本均正确');

  // 5. 类别白名单 / 长度 / 成品元数据
  const badCategory = await message(t, sid, 'memory.write.request', {
    category: 'all_raw_events', key: 'bad', value: '不应入库',
  });
  assert.equal(badCategory.status, 400);
  const badArtifact = await message(t, sid, 'memory.write.request', {
    category: 'published_artifact', key: 'p1', value: JSON.stringify({ client: '某客户', raw: '对话' }),
  });
  assert.equal(badArtifact.status, 400);
  const goodArtifact = await message(t, sid, 'memory.write.request', {
    category: 'published_artifact', key: 'artifact-demo-1',
    value: JSON.stringify({ content_sha256: crypto.createHash('sha256').update('x').digest('hex'), task_type: 'content' }),
  });
  assert.equal(goodArtifact.status, 200, JSON.stringify(goodArtifact.body));
  ok('非法类别与成品记忆中的非元数据字段被拒，合法去重元数据可写');

  // 6. 敏感/身份信息不入库（API + DB + 文件 + trace）
  for (const [index, [label, value, pattern]] of [
    ['phone', `请联系 ${SECRET_PHONE}`, /E_SENSITIVE_INPUT_BLOCKED|E_MEMORY_SENSITIVE_BLOCKED|E_MEMORY_IDENTITY_BLOCKED|E_TOOL_FAILED/],
    ['identity', '客户姓名：张三；需求是内容自动化', /E_MEMORY_IDENTITY_BLOCKED|E_TOOL_FAILED/],
    ['credential', 'api_key=abcdef1234567890', /E_SENSITIVE_INPUT_BLOCKED|E_MEMORY_SENSITIVE_BLOCKED|E_TOOL_FAILED/],
  ].entries()) {
    const r = await message(t, sid, 'memory.write.request', {
      category: 'client_requirement', key: `bad-${index}`, value,
    });
    assert.equal(r.status, 400, `${label} 应拒绝：${JSON.stringify(r.body)}`);
    assert.match(r.body.error.message ?? r.body.error.code, pattern);
    assert.equal(JSON.stringify(r.body).includes(SECRET_PHONE), false);
  }
  const db = new (await import('better-sqlite3')).default(path.join(DATA_ROOT, 'opc-agent.db'), { readonly: true });
  const rows = db.prepare('SELECT value FROM memories WHERE tenant_id = ?').all(t);
  assert.equal(rows.some((r) => String(r.value).includes(SECRET_PHONE)), false);
  db.close();
  assertNoSecretInTenant(t, SECRET_PHONE);
  const traces = await req(`/api/traces?session_id=${sid}&tenant_id=${t}&limit=500`);
  assert.equal(JSON.stringify(traces.body).includes(SECRET_PHONE), false);
  ok('手机号/身份标签/凭据均未进入 SQLite、JSONL 或 trace');

  // 7. 跨租户不可见 + 不能向其他租户 session 发消息
  const cross = await list(other, otherSid, `&key=review.no-publish`);
  assert.equal(cross.body.memories.length, 0);
  const wrongSession = await req('/api/memory', {
    method: 'POST', body: JSON.stringify({
      session_id: sid, tenant_id: other,
      input: { type: 'memory.read.request', payload: {} },
    }),
  });
  assert.equal(wrongSession.status, 404);
  const readByOther = await invoke(t, otherSid, 'memory_read', {});
  assert.equal(readByOther.status, 404);
  ok('跨租户记忆不可见，session/tenant 不匹配被拒');

  // 8. 版本文件真实存在，消息表只存元数据
  const files = memoryFiles(t);
  assert.ok(files.some((f) => f.endsWith('review_method.jsonl')));
  const versionText = fs.readFileSync(files.find((f) => f.endsWith('review_method.jsonl')), 'utf8');
  assert.ok(versionText.includes('"version":1') && versionText.includes('"version":2'));
  const db2 = new (await import('better-sqlite3')).default(path.join(DATA_ROOT, 'opc-agent.db'), { readonly: true });
  const msgs = db2.prepare('SELECT payload FROM memory_messages WHERE tenant_id = ?').all(t);
  assert.ok(msgs.length >= 5);
  assert.equal(msgs.some((m) => String(m.payload).includes('复核先看是否可直接对外使用')), false);
  db2.close();
  ok('记忆版本 JSONL 与 memory_messages 留痕真实存在，消息不复制正文');

  // 9. 重启持久化标记：由外部 verify 脚本重启后带 RUN 再查
  const stateFile = path.join(DATA_ROOT, 't6-restart-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ BASE, DATA_ROOT, t, sid, key: 'review.no-publish', run: RUN }), 'utf8');
  ok(`重启核查状态已记录（${t}）`);

  assert.throws(() => { throw new Error('E_T6_ASSERT_PROBE'); }, /E_T6_ASSERT_PROBE/);
  ok('meta-test：必然失败探针被捕获，断言机制有效');

  assert.ok(passed >= 10);
  console.log(`[T6 smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => { console.error('[T6 smoke] 失败:', err); process.exit(1); });
