/**
 * T1 验收脚本（演习语义：数据可假，每环真实走一遍）
 * 前置：后端已启动（OPC_URL 可覆盖）
 * 验收：health → 建 tenant+session → trace 落库可查 → 租户目录隔离 → 跨租户拒绝
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';
const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? path.join(process.cwd(), 'data'));
const TENANT = 'smoke-tenant-' + Date.now();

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
  console.log('[T1 smoke] 开始');

  // 1. health
  const health = await req('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.service, 'opc-agent-backend');
  ok(`health 200 · v${health.body.version}`);

  // 1b. CORS 预检回归：必须在唯一路由入口处理，不能双监听器写两次头
  //     （历史 bug：双 request 监听器 → ERR_HTTP_HEADERS_SENT 后端崩溃）
  for (let i = 0; i < 3; i++) {
    const pre = await fetch(`${BASE}/api/sessions`, {
      method: 'OPTIONS',
      headers: { origin: 'http://127.0.0.1:5273', 'access-control-request-method': 'POST' },
    });
    assert.equal(pre.status, 204);
  }
  ok('OPTIONS 预检 ×3 返回 204（无 ERR_HTTP_HEADERS_SENT）');

  const afterPre = await req('/api/health');
  assert.equal(afterPre.status, 200);
  ok('预检后后端仍存活');

  // 2. schema 拒绝多余字段（additionalProperties:false）
  const bad = await req('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ tenant_id: TENANT, injected: 'should-reject' }),
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'E_SCHEMA_INVALID');
  ok('draft-07 契约拒绝多余字段');

  // 2b. 非法 JSON 必须是调用方错误 400 E_BAD_JSON，不能落成 500 E_INTERNAL
  const badJson = await req('/api/sessions', { method: 'POST', body: '{ this is not json' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error.code, 'E_BAD_JSON');
  ok('非法 JSON 返回 400 E_BAD_JSON');

  // 3. 建 tenant + session
  const created = await req('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ tenant_id: TENANT }),
  });
  assert.equal(created.status, 201);
  const { session_id, tenant_id } = created.body;
  assert.ok(session_id && tenant_id === TENANT);
  ok(`session 创建 ${session_id}`);

  // 3b. session_create 走统一 invoke：一次请求只创建一个 session，不因重试重复创建
  const list = await req(`/api/sessions?tenant_id=${TENANT}`);
  assert.equal(list.status, 200);
  assert.equal(list.body.sessions.length, 1, `应只创建 1 个 session，实际 ${JSON.stringify(list.body.sessions)}`);
  assert.equal(list.body.sessions[0].session_id, session_id);
  ok('session_create 单次请求只创建一个 session（invoke 不重试建会话）');

  // 4. session 可查且强制带 tenant
  const got = await req(`/api/sessions/${session_id}?tenant_id=${TENANT}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.session_id, session_id);
  ok('session 按 tenant 查询成功');

  // 4b. 缺 tenant_id 不得退化成全局按 id 查（历史缺陷：可跨租户读取）
  const noTenant = await req(`/api/sessions/${session_id}`);
  assert.equal(noTenant.status, 400);
  assert.equal(noTenant.body.error.code, 'E_TENANT_ID_INVALID');
  assert.equal(noTenant.body.session_id, undefined);
  ok('session 详情缺 tenant_id 被拒绝，不泄漏 session');

  const wrongTenant = await req(`/api/sessions/${session_id}?tenant_id=other-tenant`);
  assert.equal(wrongTenant.status, 404);
  assert.equal(wrongTenant.body.session_id, undefined);
  ok('跨租户查询被拒绝');

  // 5. trace 落库可查（session_create 自身也留 trace）
  const traces = await req(`/api/traces?session_id=${session_id}&tenant_id=${TENANT}`);
  assert.equal(traces.status, 200);
  assert.ok(Array.isArray(traces.body.traces));
  assert.ok(traces.body.traces.length >= 1, 'session_create 应留 trace');
  const t = traces.body.traces[0];
  assert.equal(t.tool, 'session_create');
  assert.equal(t.shard, 'system');
  assert.equal(t.ok, true);
  ok(`trace 落库可查 · ${traces.body.traces.length} 条 · session→shard→tool 三件套齐全`);

  const missingFilter = await req('/api/traces?session_id=' + session_id);
  assert.equal(missingFilter.status, 400);
  ok('trace 缺 tenant_id 被拒绝');

  // 6. 双保险：物理目录隔离
  const tenantDir = path.join(DATA_ROOT, 'tenants', TENANT);
  for (const sub of ['artifacts', 'review', 'memory']) {
    assert.ok(fs.existsSync(path.join(tenantDir, sub)), `缺目录 ${sub}`);
  }
  ok('tenant_id 字段 + tenants/<id>/ 目录双隔离成立');

  // 7. 数据库五张表
  const Database = (await import('better-sqlite3')).default;
  const db = new Database(path.join(DATA_ROOT, 'opc-agent.db'), { readonly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const name of ['sessions', 'artifacts', 'events', 'traces', 'memories']) {
    assert.ok(tables.includes(name), `缺表 ${name}`);
  }
  db.close();
  ok('SQLite 五张表全部就位');

  console.log(`[T1 smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => {
  console.error('[T1 smoke] 失败:', err);
  process.exit(1);
});
