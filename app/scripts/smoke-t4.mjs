/**
 * T4 验收（演习语义：数据可假，每环真实走一遍）
 * 前置：后端已启动（OPC_URL 可覆盖，默认 4317）
 * 覆盖：6 个基础工具 × 正向/失败/幂等(写类) + 契约 + trace 串联 + trace 失败语义 +
 *       错误归类（声明内错误码）+ pwsh 输出超限 + CU 不支持 op/StaleRef + 跨租户隔离 + meta-test
 * 硬规矩：禁 skip / 禁 xfail（不允许“条件通过”，每个断言都必须无条件执行）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';
const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? path.join(process.cwd(), 'data'));
const TENANT = 't4-smoke-' + Date.now();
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

/** 建 session 并调用工具 */
async function makeSession() {
  const r = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: TENANT }) });
  assert.equal(r.status, 201);
  return r.body.session_id;
}
async function invoke(tool, input, sid) {
  return req('/api/tools/invoke', {
    method: 'POST',
    body: JSON.stringify({ tool, input, session_id: sid, tenant_id: TENANT }),
  });
}

/** 本 session 的 trace 视图（后端按 at,id 升序返回） */
async function tracesOf(sid) {
  const r = await req(`/api/traces?session_id=${sid}&tenant_id=${TENANT}&limit=500`);
  assert.equal(r.status, 200);
  return r.body.traces;
}
async function traceRows(sid, tool) {
  return (await tracesOf(sid)).filter((t) => t.tool === tool);
}
async function traceCount(sid, tool) {
  return (await traceRows(sid, tool)).length;
}

/**
 * 失败调用必须“恰好”新增一条 ok:false trace：error 以归类错误码开头、output 为 null。
 * 历史缺陷：拒绝路径零 trace；输出契约校验失败却留下 ok:true。
 */
async function expectFailTrace(sid, tool, code, beforeCount, label) {
  const rows = await traceRows(sid, tool);
  assert.equal(rows.length, beforeCount + 1,
    `${label}：失败调用应恰好新增 1 条 ${tool} trace，实际新增 ${rows.length - beforeCount}`);
  const rec = rows.at(-1);
  assert.equal(rec.ok, false, `${label}：失败调用不得留下 ok:true trace`);
  assert.equal(rec.output, null, `${label}：失败 trace 的 output 必须为 null`);
  assert.ok(String(rec.error ?? '').startsWith(code),
    `${label}：trace.error 应以 ${code} 开头，实际 ${rec.error}`);
  ok(`${label}：唯一 ok:false trace（${code}）`);
  return rec;
}

/**
 * 进程内执行器 probe：输出契约/敏感输出/身份伪造/tool_search 注册表真值
 * 只走真实 invoke + 真实 Ajv + 真实 SQLite trace；合成工具仅作为“实现缺陷探针”，
 * 因为现行工具不应天然违反自己的输出契约。
 */
function runExecutorProbe() {
  const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-t4-exec-probe-'));
  const toUrl = (...segments) => pathToFileURL(path.join(appRoot, ...segments)).href;
  const toolsDir = path.join(appRoot, 'packages/backend/src/tools');
  const probeFile = path.join(probeDir, 'exec-probe.mjs');
  const source = `
const path = await import('node:path');
const fs = await import('node:fs');
const { initDb, getDb, closeDb } = await import(${JSON.stringify(toUrl('packages/backend/src/data/db.ts'))});
const { loadTools, getTool } = await import(${JSON.stringify(toUrl('packages/backend/src/tools/registry.ts'))});
const { invokeTool, invokeByName } = await import(${JSON.stringify(toUrl('packages/backend/src/tools/invoke.ts'))});
const { queryTraces } = await import(${JSON.stringify(toUrl('packages/backend/src/trace/tracer.ts'))});

const dataDir = process.env.OPC_PROBE_DATA_DIR;
initDb(dataDir);
await loadTools(${JSON.stringify(toolsDir)});

const tenant = 'probe-tenant-' + Date.now();
const sid = 'probe-session-' + Date.now();
const opts = {
  sessionId: sid, tenantId: tenant, tenantDir: path.join(dataDir, 'tenants', tenant),
  shard: 'tools', maxRetries: 0, backoffMs: 0,
  // 进程内探针属于内部固定工作流；生产默认已改为 trustedInternal=false。
  trustedInternal: true,
};
const schema = (required, properties) => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object', required, properties, additionalProperties: false,
});
const base = {
  shard: 'tools', tier: 'specific', description: 'executor probe',
  inputSchema: schema([], {}),
  errors: [{ code: 'E_PROBE', meaning: 'probe' }], retryable: false,
};
const result = {};

result.registered = ['read', 'write', 'glob', 'grep', 'pwsh', 'cu', 'session_create', 'trace_write']
  .filter((name) => getTool(name)?.name === name);

// 0) tool_search 正向能力（进程内真实调用，替代原先经 HTTP 的注册检查）
const search = await invokeByName('tool_search', { keyword: '' }, opts);
result.toolSearch = search.ok
  ? search.output.tools.map((t) => ({ name: t.name, shard: t.shard, retryable: t.retryable }))
  : null;

// 1) 工具缺失
const missing = await invokeByName('definitely_missing_tool', {}, opts);
result.missing = missing.ok ? null : missing.error.code;

// 2) 身份不一致（真实系统工具；HTTP 已不暴露，从内部调用路径验证）
const sendTool = getTool('send_message');
const forgedSession = await invokeTool(sendTool,
  { session_id: 'forged-session', tenant_id: tenant, type: 'probe', payload: {} }, opts);
const forgedTenant = await invokeTool(sendTool,
  { session_id: sid, tenant_id: 'forged-tenant', type: 'probe', payload: {} }, opts);
result.forgedSession = forgedSession.ok ? null : forgedSession.error.code;
result.forgedTenant = forgedTenant.ok ? null : forgedTenant.error.code;

// 3) 输出契约失败：探针工具返回不符合 outputSchema 的对象
const badOutput = await invokeTool({
  ...base, name: 'probe_bad_output',
  outputSchema: schema(['value'], { value: { type: 'integer' } }),
  run: async () => ({ unexpected: true }),
}, {}, opts);
result.badOutput = badOutput.ok ? null : badOutput.error.code;

// 4) 敏感输出：非正文类工具回显手机号必须失败关闭，trace 不留原文
const secret = await invokeTool({
  ...base, name: 'probe_echo_secret',
  outputSchema: schema(['content'], { content: { type: 'string' } }),
  run: async () => ({ content: '13800138000' }),
}, {}, opts);
result.secretOutput = secret.ok ? null : secret.error.code;

// 5) 成功路径
const good = await invokeTool({
  ...base, name: 'probe_ok',
  outputSchema: schema(['value'], { value: { type: 'integer' } }),
  run: async () => ({ value: 7 }),
}, {}, opts);
result.good = good.ok ? good.output.value : null;

// 本次 probe 的 trace（失败语义断言用）
const rows = queryTraces(sid, tenant, 500);
result.traces = rows.map((t) => ({
  tool: t.tool, shard: t.shard, ok: t.ok, error: t.error, input: t.input, output: t.output,
}));
result.leak = JSON.stringify(rows).includes('13800138000');

// 6) session_create 真实回归（非合成工具）：输出契约、写类不重试、敏感入参、执行失败、单条 trace
const sessionTool = getTool('session_create');
result.sessionCreateSchema = {
  additionalProperties: sessionTool.outputSchema.additionalProperties,
  retryable: sessionTool.retryable,
};

// 6a) 成功：走统一 invoke，trace 唯一且挂到新 session
const created = await invokeTool(sessionTool, { tenant_id: tenant }, { ...opts, sessionId: 'bootstrap' });
result.sessionCreate = created.ok ? { ...created.output } : null;
if (created.ok) {
  result.sessionCreateOutcome = queryTraces(created.output.session_id, tenant, 50)
    .filter((t) => t.tool === 'session_create')
    .map((t) => ({ ok: t.ok, error: t.error, session_id: t.session_id }));
}

// bootstrap/bootstrap 是敏感入参拒绝的唯一 trace 归属（正文与元数据都不含原文）
const bootstrapBucket = () => queryTraces('bootstrap', 'bootstrap', 500)
  .filter((t) => t.tool === 'session_create');
const bucketCount = () => bootstrapBucket().length;

// 6b) 敏感入参（managed）：phone tenant 必须在建租户前被拦，trace 元数据也挂 bootstrap/bootstrap
const PHONE_TENANT = '13800138000';
const beforePhoneBucket = bucketCount();
const phoneResult = await invokeTool(sessionTool, { tenant_id: PHONE_TENANT }, { ...opts, sessionId: 'bootstrap' });
result.sessionCreatePhone = phoneResult.ok ? null : phoneResult.error.code;
result.phoneTenantSessions = getDb().sqlite
  .prepare('SELECT COUNT(*) AS c FROM sessions WHERE tenant_id = ?').get(PHONE_TENANT).c;
result.phoneTenantDir = fs.existsSync(path.join(dataDir, 'tenants', PHONE_TENANT));
result.phoneBucketDelta = bucketCount() - beforePhoneBucket;
result.phoneTenantTraces = queryTraces('bootstrap', PHONE_TENANT, 50).length;

// 6c) 执行失败：非法 tenant 由真实实现抛出已声明错误码
// （session_create 的 tenant_id 就是调用上下文租户，必须与 opts.tenantId 一致才走到 run）
const INVALID_TENANT = 'bad tenant!';
const invalidResult = await invokeTool(sessionTool, { tenant_id: INVALID_TENANT }, {
  ...opts, sessionId: 'bootstrap', tenantId: INVALID_TENANT,
});
result.sessionCreateInvalid = invalidResult.ok ? null : invalidResult.error.code;
result.invalidTenantSessions = getDb().sqlite
  .prepare('SELECT COUNT(*) AS c FROM sessions WHERE tenant_id = ?').get(INVALID_TENANT).c;
result.bootstrapInvalidTraces = queryTraces('bootstrap', INVALID_TENANT, 50)
  .filter((t) => t.tool === 'session_create')
  .map((t) => ({ ok: t.ok, error: t.error }));

// 6d) legacy 兼容路径：旧 API 直接 tool.run（ctx 无 managedByInvoke）只自写一条 trace
const LEGACY_TENANT = tenant + '-legacy';
const legacyCtx = {
  sessionId: 'bootstrap', tenantId: LEGACY_TENANT,
  tenantDir: path.join(dataDir, 'tenants', LEGACY_TENANT), emit: () => {},
};
const legacySession = await sessionTool.run({ tenant_id: LEGACY_TENANT }, legacyCtx);
result.legacy = { session_id: legacySession.session_id };
result.legacyOutcome = queryTraces(legacySession.session_id, LEGACY_TENANT, 50)
  .filter((t) => t.tool === 'session_create')
  .map((t) => ({ ok: t.ok, error: t.error, session_id: t.session_id }));
result.legacyBootstrap = queryTraces('bootstrap', LEGACY_TENANT, 50)
  .filter((t) => t.tool === 'session_create').length;

// 6e) legacy 失败：自写失败 trace 也必须带可归类错误码
const LEGACY_BAD = 'bad legacy!';
let legacyThrown = null;
try {
  await sessionTool.run({ tenant_id: LEGACY_BAD }, {
    sessionId: 'bootstrap', tenantId: LEGACY_BAD,
    tenantDir: path.join(dataDir, 'tenants', LEGACY_BAD), emit: () => {},
  });
} catch (err) { legacyThrown = err instanceof Error ? err.message : String(err); }
result.legacyThrown = legacyThrown;
result.legacyFailure = queryTraces('bootstrap', LEGACY_BAD, 50)
  .filter((t) => t.tool === 'session_create')
  .map((t) => ({ ok: t.ok, error: t.error }));

// 6f) legacy 直调 phone tenant：必须在 ensureTenant 之前被拦，0 session/0 目录/唯一 ok:false trace
const LEGACY_PHONE = '13900139000';
const beforeLegacyPhoneBucket = bucketCount();
let legacyPhoneThrown = null;
try {
  await sessionTool.run({ tenant_id: LEGACY_PHONE }, {
    sessionId: 'bootstrap', tenantId: LEGACY_PHONE,
    tenantDir: path.join(dataDir, 'tenants', LEGACY_PHONE), emit: () => {},
  });
} catch (err) { legacyPhoneThrown = err instanceof Error ? err.message : String(err); }
result.legacyPhoneThrown = legacyPhoneThrown;
result.legacyPhoneSessions = getDb().sqlite
  .prepare('SELECT COUNT(*) AS c FROM sessions WHERE tenant_id = ?').get(LEGACY_PHONE).c;
result.legacyPhoneDir = fs.existsSync(path.join(dataDir, 'tenants', LEGACY_PHONE));
result.legacyPhoneTraces = bootstrapBucket().slice(beforeLegacyPhoneBucket)
  .map((t) => ({ ok: t.ok, error: t.error, tenant_id: t.tenant_id, input: t.input }));

// 6g) managed 且 input.tenant_id === opts.tenantId === 手机号：trace 元数据也必须脱敏
const MANAGED_PHONE = '13600136000';
const beforeManagedPhoneBucket = bucketCount();
const managedPhone = await invokeTool(sessionTool, { tenant_id: MANAGED_PHONE }, {
  ...opts, sessionId: 'bootstrap', tenantId: MANAGED_PHONE,
});
result.managedPhone = managedPhone.ok ? null : managedPhone.error.code;
result.managedPhoneSessions = getDb().sqlite
  .prepare('SELECT COUNT(*) AS c FROM sessions WHERE tenant_id = ?').get(MANAGED_PHONE).c;
result.managedPhoneDir = fs.existsSync(path.join(dataDir, 'tenants', MANAGED_PHONE));
result.managedPhoneDelta = bucketCount() - beforeManagedPhoneBucket;
const rawRow = getDb().sqlite.prepare(
  "SELECT * FROM traces WHERE session_id = 'bootstrap' AND tenant_id = 'bootstrap' AND tool = 'session_create' ORDER BY id DESC LIMIT 1",
).get();
result.managedPhoneRow = rawRow ? {
  session_id: rawRow.session_id, tenant_id: rawRow.tenant_id, tool: rawRow.tool,
  ok: rawRow.ok, input: rawRow.input, output: rawRow.output, error: rawRow.error,
} : null;
result.managedPhoneJsonl = fs.readFileSync(path.join(dataDir, 'traces', 'bootstrap.jsonl'), 'utf8');

// 敏感入参拒绝共 3 条（managed phone / legacy phone / managed tenant=phone），全部 ok:false 且无原文
result.bootstrapBucket = bootstrapBucket().map((t) => ({
  ok: t.ok, error: t.error, session_id: t.session_id, tenant_id: t.tenant_id, input: t.input,
}));
result.sessionCreateLeak = ['13800138000', '13900139000', '13600136000']
  .some((phone) => JSON.stringify([
    ...result.bootstrapBucket,
    ...(result.sessionCreateOutcome ?? []),
  ]).includes(phone));

closeDb();
console.log('__PROBE__' + JSON.stringify(result));
`;
  fs.writeFileSync(probeFile, source, 'utf8');
  const r = spawnSync(process.execPath, ['--import', 'tsx', probeFile], {
    cwd: appRoot,
    env: { ...process.env, OPC_PROBE_DATA_DIR: probeDir },
    encoding: 'utf8',
  });
  const line = String(r.stdout ?? '').split(/\r?\n/).find((l) => l.startsWith('__PROBE__'));
  fs.rmSync(probeDir, { recursive: true, force: true });
  assert.equal(r.status, 0, `executor probe 进程失败（${r.status}）：${r.stderr || r.stdout}`);
  assert.ok(line, `executor probe 未输出结果：${r.stdout}\n${r.stderr}`);
  return JSON.parse(line.slice('__PROBE__'.length));
}

async function main() {
  console.log('[T4 smoke] 开始');

  // 工具注册真值由文末进程内 executor probe 直接读 registry 并真实调用 tool_search 验证；
  // HTTP 工具面是否收敛由 API 分片负责（M5 的 smoke-t7 覆盖），T4 不做跨分片断言，保证本分支可独立合并。
  const sid = await makeSession();

  // HTTP 建会话 phone tenant：legacy 路由也必须在建 session/目录之前拦住（不能只靠 invoke）
  const HTTP_PHONE_TENANT = '13700137000';
  const httpPhone = await req('/api/sessions', {
    method: 'POST', body: JSON.stringify({ tenant_id: HTTP_PHONE_TENANT }),
  });
  assert.equal(httpPhone.status, 400, JSON.stringify(httpPhone.body));
  assert.equal(httpPhone.body.error.code, 'E_SENSITIVE_INPUT_BLOCKED');
  assert.equal(String(httpPhone.body.error.message).includes(HTTP_PHONE_TENANT), false,
    '拒绝信息不得回显 phone 原文');
  const phoneSessions = await req(`/api/sessions?tenant_id=${HTTP_PHONE_TENANT}`);
  assert.equal(phoneSessions.body.sessions.length, 0, 'HTTP phone tenant 不得创建 session');
  assert.equal(fs.existsSync(path.join(DATA_ROOT, 'tenants', HTTP_PHONE_TENANT)), false,
    'HTTP phone tenant 不得创建目录');
  ok('HTTP 建会话：phone tenant 被 E_SENSITIVE_INPUT_BLOCKED 拒绝（0 session/0 目录）');

  // ========== write ==========
  const testFile = path.join(DATA_ROOT, 'tenants', TENANT, 'tools', 'note.md');
  const w1 = await invoke('write', { path: testFile, content: 'hello opc-agent\nline2\n', mode: 'create' }, sid);
  assert.equal(w1.status, 200, JSON.stringify(w1.body));
  assert.equal(w1.body.output.created, true);
  assert.ok(fs.existsSync(testFile), 'write 应真实落盘');
  ok(`write 正向：文件真实落盘 · ${w1.body.output.bytes} 字节`);

  // write 幂等：同内容重放，idempotent=true，不报错
  const w2 = await invoke('write', { path: testFile, content: 'hello opc-agent\nline2\n', mode: 'create' }, sid);
  assert.equal(w2.status, 200, JSON.stringify(w2.body));
  assert.equal(w2.body.output.idempotent, true, '同内容应命中幂等判重');
  ok('write 幂等：同 session+路径+内容 → 命中判重不重复写');

  // write 幂等冲突：同路径不同内容 → E_IDEMPOTENT_CONFLICT（并留唯一 ok:false trace）
  const beforeW3 = await traceCount(sid, 'write');
  const w3 = await invoke('write', { path: testFile, content: 'DIFFERENT', mode: 'overwrite' }, sid);
  assert.equal(w3.status, 400);
  assert.equal(w3.body.error.code, 'E_IDEMPOTENT_CONFLICT');
  await expectFailTrace(sid, 'write', 'E_IDEMPOTENT_CONFLICT', beforeW3, 'write 幂等冲突');

  // write create 已存在 → E_EXISTS（不同 session 避开幂等台账）
  const sid2 = await makeSession();
  const w4 = await invoke('write', { path: testFile, content: 'again', mode: 'create' }, sid2);
  assert.equal(w4.status, 400);
  assert.equal(w4.body.error.code, 'E_EXISTS');
  ok('write 失败：create 模式文件已存在 → E_EXISTS');

  // write 契约失败：多余字段 → E_SCHEMA_INVALID（拒绝路径必须留唯一 ok:false trace）
  const beforeW5 = await traceCount(sid, 'write');
  const w5 = await invoke('write', { path: testFile, content: 'x', injected: 'bad' }, sid);
  assert.equal(w5.status, 400);
  assert.equal(w5.body.error.code, 'E_SCHEMA_INVALID');
  await expectFailTrace(sid, 'write', 'E_SCHEMA_INVALID', beforeW5, 'write 入参契约拒绝');

  // write 路径逃逸：../../ 越界 → E_PATH_OUT_OF_SCOPE
  const w6 = await invoke('write', { path: path.join(DATA_ROOT, '..', 'escape.md'), content: 'x' }, sid);
  assert.equal(w6.status, 400);
  assert.equal(w6.body.error.code, 'E_PATH_OUT_OF_SCOPE');
  ok('write 路径逃逸：../ 越界被拒 → E_PATH_OUT_OF_SCOPE');

  // 错误归类：实现里会抛的码必须在 errors 声明内，不能落进 E_TOOL_FAILED
  const beforeArtifactGate = await traceCount(sid, 'write');
  const w7 = await invoke('write', {
    path: path.join(DATA_ROOT, 'tenants', TENANT, 'artifacts', 'bypass.md'), content: 'x',
  }, sid);
  assert.equal(w7.status, 400);
  assert.equal(w7.body.error.code, 'E_ARTIFACT_USE_WRITE_ARTIFACT');
  await expectFailTrace(sid, 'write', 'E_ARTIFACT_USE_WRITE_ARTIFACT', beforeArtifactGate, 'write 绕过正式产物门禁');

  const beforeAuditStore = await traceCount(sid, 'write');
  const w8 = await invoke('write', {
    path: path.join(DATA_ROOT, 'tenants', TENANT, 'audit', 'rules.md'), content: 'x',
  }, sid);
  assert.equal(w8.status, 400);
  assert.equal(w8.body.error.code, 'E_AUDIT_STORE_PROTECTED');
  await expectFailTrace(sid, 'write', 'E_AUDIT_STORE_PROTECTED', beforeAuditStore, 'write 篡改审核存储');

  // ========== read ==========
  const r1 = await invoke('read', { path: testFile }, sid);
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.ok(r1.body.output.content.includes('hello opc-agent'));
  assert.equal(r1.body.output.totalLines, 3);
  ok('read 正向：读到真实内容 + 行数正确');

  const r2 = await invoke('read', { path: testFile, offset: 1, limit: 1 }, sid);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.output.content, 'line2');
  assert.equal(r2.body.output.truncated, true);
  ok('read 行范围：offset/limit/truncated 正确');

  // T5 起文件工具限定当前租户目录；用租户内不存在路径继续验证 E_NOT_FOUND，
  // 租户外路径由专门的越界用例覆盖。只读工具重试 2 次，最终也只留一条失败 trace。
  const beforeR3 = await traceCount(sid, 'read');
  const r3 = await invoke('read', { path: path.join(DATA_ROOT, 'tenants', TENANT, 'not-exist.md') }, sid);
  assert.equal(r3.status, 400);
  assert.equal(r3.body.error.code, 'E_NOT_FOUND');
  await expectFailTrace(sid, 'read', 'E_NOT_FOUND', beforeR3, 'read 文件不存在');

  // 错误归类：路径越界必须是声明内的 E_PATH_OUT_OF_SCOPE，而不是 E_TOOL_FAILED
  const r4 = await invoke('read', { path: path.join(DATA_ROOT, '..', 'outside.md') }, sid);
  assert.equal(r4.status, 400);
  assert.equal(r4.body.error.code, 'E_PATH_OUT_OF_SCOPE');
  ok('read 越界：租户目录外路径 → E_PATH_OUT_OF_SCOPE');

  // ========== glob ==========
  const g1 = await invoke('glob', { pattern: '**/*.md', root: path.join(DATA_ROOT, 'tenants', TENANT) }, sid);
  assert.equal(g1.status, 200, JSON.stringify(g1.body));
  assert.ok(g1.body.output.files.some((f) => f.endsWith('note.md')), 'glob 应找到 note.md');
  ok(`glob 正向：找到 ${g1.body.output.files.length} 个 md 文件`);

  // 再写一个文件，确保目录内 >1 个 md，才能验证 truncated
  await invoke('write', { path: path.join(DATA_ROOT, 'tenants', TENANT, 'tools', 'note2.md'), content: 'second' }, sid);
  const g2 = await invoke('glob', { pattern: '**/*.md', root: path.join(DATA_ROOT, 'tenants', TENANT), maxResults: 1 }, sid);
  assert.equal(g2.status, 200);
  assert.equal(g2.body.output.files.length, 1);
  assert.equal(g2.body.output.truncated, true, '有 2+ 文件时 maxResults=1 应 truncated');
  ok('glob 结果上限：maxResults=1 且有多余结果 → truncated=true');

  // 错误归类：根目录越出当前租户必须落声明的 E_PATH_OUT_OF_SCOPE
  const g3 = await invoke('glob', { pattern: '**/*.md', root: DATA_ROOT }, sid);
  assert.equal(g3.status, 400);
  assert.equal(g3.body.error.code, 'E_PATH_OUT_OF_SCOPE');
  ok('glob 越界：根目录在租户外 → E_PATH_OUT_OF_SCOPE');

  // ========== grep ==========
  const gr1 = await invoke('grep', { pattern: 'hello', root: path.join(DATA_ROOT, 'tenants', TENANT), glob: '*.md' }, sid);
  assert.equal(gr1.status, 200, JSON.stringify(gr1.body));
  assert.ok(gr1.body.output.matches.length >= 1, 'grep 应匹配到 hello');
  assert.equal(gr1.body.output.matches[0].line, 1);
  ok(`grep 正向：正则匹配到 ${gr1.body.output.matches.length} 处`);

  const gr2 = await invoke('grep', { pattern: '[', root: path.join(DATA_ROOT, 'tenants', TENANT) }, sid);
  assert.equal(gr2.status, 400);
  assert.equal(gr2.body.error.code, 'E_BAD_REGEX');
  ok('grep 失败：非法正则 → E_BAD_REGEX');

  const gr3 = await invoke('grep', { pattern: 'hello', root: DATA_ROOT }, sid);
  assert.equal(gr3.status, 400);
  assert.equal(gr3.body.error.code, 'E_PATH_OUT_OF_SCOPE');
  ok('grep 越界：根目录在租户外 → E_PATH_OUT_OF_SCOPE');

  // ========== pwsh ==========
  const p1 = await invoke('pwsh', { command: 'node', args: ['--version'] }, sid);
  assert.equal(p1.status, 200, JSON.stringify(p1.body));
  assert.match(p1.body.output.stdout, /^v\d+/);
  assert.equal(p1.body.output.exitCode, 0);
  ok(`pwsh 正向：node --version → ${p1.body.output.stdout.trim()}`);

  const p2 = await invoke('pwsh', { command: 'rm -rf /', args: [] }, sid);
  assert.equal(p2.status, 400);
  assert.equal(p2.body.error.code, 'E_COMMAND_NOT_ALLOWED');
  ok('pwsh 失败：命令不在白名单 → E_COMMAND_NOT_ALLOWED');

  // 参数级授权：白名单命令 + 任意执行参数必须被拒，且错误码在声明内
  const p3 = await invoke('pwsh', { command: 'node', args: ['-e', 'process.exit(0)'] }, sid);
  assert.equal(p3.status, 400);
  assert.equal(p3.body.error.code, 'E_COMMAND_ARGS_NOT_ALLOWED');
  ok('pwsh 参数授权：node -e 任意执行入口 → E_COMMAND_ARGS_NOT_ALLOWED');

  // 输出上限：超过 maxOutputBytes 必须显式失败，不允许把截断内容当完整输出
  const beforeLimit = await traceCount(sid, 'pwsh');
  const p4 = await invoke('pwsh', { command: 'node', args: ['--version'], maxOutputBytes: 4 }, sid);
  assert.equal(p4.status, 400, JSON.stringify(p4.body));
  assert.equal(p4.body.error.code, 'E_OUTPUT_TOO_LARGE');
  assert.equal(p4.body.output, null, '输出超限不得返回被截断内容');
  assert.equal(JSON.stringify(p4.body).includes(p1.body.output.stdout.trim()), false, '失败响应不得夹带命令输出');
  await expectFailTrace(sid, 'pwsh', 'E_OUTPUT_TOO_LARGE', beforeLimit, 'pwsh 输出超限');

  // ========== cu（真实 relay-cu MCP stdio；MemoryBackend 假桌面）==========
  const c1 = await invoke('cu', { op: 'observe' }, sid);
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  assert.equal(c1.body.output.op, 'observe');
  assert.equal(c1.body.output.permission, 'manual');
  // 真实 adapter 返回 relay Observation：snapshotId + elements
  const obsResult = c1.body.output.result;
  assert.ok(obsResult && typeof obsResult === 'object', 'CU 应返回结构化 observation');
  const snapId = obsResult.snapshotId;
  assert.match(String(snapId), /^s\d+$/, `快照 id 应为 s{n}，实际 ${snapId}`);
  assert.ok(Array.isArray(obsResult.elements) && obsResult.elements.length > 0, '应返回元素树');
  ok(`cu 真实 MCP：observe → 快照 ${snapId} + ${obsResult.elements.length} 元素（MemoryBackend）`);

  // 窗口围栏：执行后用结果 window 校验（不预先 observe，避免推进快照）
  const cw = await invoke('cu', { op: 'observe', expectedWindow: 'Relay 演示' }, sid);
  assert.equal(cw.status, 200, JSON.stringify(cw.body));
  ok('cu 窗口围栏：expectedWindow 匹配 MemoryBackend 窗口');

  const cwBad = await invoke('cu', { op: 'observe', expectedWindow: '不存在的窗口' }, sid);
  assert.equal(cwBad.status, 400);
  assert.equal(cwBad.body.error.code, 'E_WINDOW_MISMATCH');
  ok('cu 窗口围栏：不匹配 → E_WINDOW_MISMATCH');

  // ref 点击必须真实可用：用“刚刚 observe 出的当前快照 ref”，不再用过期后降级坐标的条件通过
  const refObs = await invoke('cu', { op: 'observe' }, sid);
  assert.equal(refObs.status, 200, JSON.stringify(refObs.body));
  const refSnap = refObs.body.output.result.snapshotId;
  const clickRef = await invoke('cu', { op: 'click', target: `@${refSnap}:1` }, sid);
  assert.equal(clickRef.status, 200, JSON.stringify(clickRef.body));
  const advancedSnap = clickRef.body.output.result.snapshotId;
  assert.notEqual(advancedSnap, refSnap, '点击动作应产生新快照');
  ok(`cu ref 点击：@${refSnap}:1 成功 → 新快照 ${advancedSnap}`);

  // StaleRef 无条件用例：快照推进后旧 ref 必定被拒，且归到声明的 E_CU_STALE_REF
  const beforeStale = await traceCount(sid, 'cu');
  const stale = await invoke('cu', { op: 'click', target: `@${refSnap}:1` }, sid);
  assert.equal(stale.status, 400, JSON.stringify(stale.body));
  assert.equal(stale.body.error.code, 'E_CU_STALE_REF');
  assert.match(stale.body.error.message ?? '', /STALE_REF/);
  await expectFailTrace(sid, 'cu', 'E_CU_STALE_REF', beforeStale, 'cu StaleRef');

  // relay-cu 没有 window/clipboard：必须显式失败，不能映射成 observe 冒充成功
  for (const op of ['window', 'clipboard']) {
    const beforeUnsupported = await traceCount(sid, 'cu');
    const unsupported = await invoke('cu', { op }, sid);
    assert.equal(unsupported.status, 400, JSON.stringify(unsupported.body));
    assert.equal(unsupported.body.error.code, 'E_CU_OP_UNSUPPORTED');
    assert.equal(unsupported.body.output, null, `${op} 不得返回 observe 式假成功结果`);
    await expectFailTrace(sid, 'cu', 'E_CU_OP_UNSUPPORTED', beforeUnsupported, `cu 不支持 op=${op}`);
  }

  const c3 = await invoke('cu', { op: 'screenshot', windowMismatch: true }, sid);
  assert.equal(c3.status, 400);
  assert.equal(c3.body.error.code, 'E_SCHEMA_INVALID');
  ok('cu 契约：additionalProperties:false 拒绝未知字段');

  // ========== trace 串联 + 失败语义 ==========
  const traces = await tracesOf(sid);
  const t4traces = traces.filter((t) => t.shard === 'tools');
  assert.ok(t4traces.length >= 20, `工具 trace 应 ≥20 条，实际 ${t4traces.length}`);
  assert.ok(t4traces.every((t) => t.session_id === sid && t.tenant_id === TENANT));
  ok(`trace 串联：${t4traces.length} 条 tools trace，session/tenant 齐全`);

  for (const t of traces) {
    if (t.ok) {
      assert.equal(t.error, null, `ok:true trace 不得带 error（${t.tool}: ${t.error}）`);
    } else {
      assert.ok(String(t.error ?? '').length > 0, `ok:false trace 必须带 error（${t.tool}）`);
      assert.match(String(t.error), /^E_[A-Z0-9_]+/, `ok:false trace 的 error 必须以归类错误码开头（${t.tool}: ${t.error}）`);
    }
  }
  ok('trace 语义自洽：ok:true 无 error，ok:false 均以归类错误码开头');

  // ========== 执行器 probe：输出契约 / 敏感输出 / 身份一致性 / 注册表真值 ==========
  const probe = runExecutorProbe();
  for (const name of ['read', 'write', 'glob', 'grep', 'pwsh', 'cu', 'session_create', 'trace_write']) {
    assert.ok(probe.registered.includes(name), `${name} 应在注册表中，实际 ${probe.registered.join(',')}`);
  }
  ok(`注册表真值：${probe.registered.join(' / ')}`);

  // tool_search 正向能力（进程内真实调用）：必须能列出 6 个基础工具，且写类标记正确
  assert.ok(Array.isArray(probe.toolSearch), 'tool_search 进程内调用应成功');
  const searched = new Map(probe.toolSearch.map((t) => [t.name, t]));
  for (const name of ['read', 'write', 'glob', 'grep', 'pwsh', 'cu']) {
    assert.ok(searched.has(name), `tool_search 应列出 ${name}`);
    assert.equal(searched.get(name).shard, 'tools');
  }
  assert.equal(searched.get('session_create')?.retryable, false, 'session_create 在工具清单里必须是写类');
  ok('tool_search 正向（进程内）：6 个基础工具 + session_create 写类标记正确');

  const probeRows = (tool) => probe.traces.filter((t) => t.tool === tool);

  assert.equal(probe.missing, 'E_TOOL_MISSING');
  const missingTraces = probeRows('definitely_missing_tool');
  assert.equal(missingTraces.length, 1, '工具缺失也必须留且只留一条 trace');
  assert.equal(missingTraces[0].ok, false);
  assert.ok(String(missingTraces[0].error).startsWith('E_TOOL_MISSING'));
  ok('执行器 trace：工具缺失 → 唯一 ok:false trace（E_TOOL_MISSING）');

  assert.equal(probe.forgedSession, 'E_SESSION_MISMATCH');
  assert.equal(probe.forgedTenant, 'E_TENANT_MISMATCH');
  const sendTraces = probeRows('send_message');
  assert.equal(sendTraces.length, 2, `身份不一致应各留一条 trace，实际 ${sendTraces.length}`);
  assert.ok(sendTraces.every((t) => t.ok === false));
  assert.ok(sendTraces.some((t) => String(t.error).startsWith('E_SESSION_MISMATCH')));
  assert.ok(sendTraces.some((t) => String(t.error).startsWith('E_TENANT_MISMATCH')));
  ok('执行器 trace：伪造 session/tenant → 两条各自归类的 ok:false trace');

  assert.equal(probe.badOutput, 'E_OUTPUT_SCHEMA_INVALID');
  const badOutputTraces = probeRows('probe_bad_output');
  assert.equal(badOutputTraces.length, 1, '输出契约失败只能留一条 trace');
  assert.equal(badOutputTraces[0].ok, false, '输出契约失败不得留下 ok:true trace');
  assert.equal(badOutputTraces[0].output, null);
  assert.ok(String(badOutputTraces[0].error).startsWith('E_OUTPUT_SCHEMA_INVALID'));
  ok('执行器 trace：输出契约失败 → 唯一 ok:false trace（不再误留 ok:true）');

  assert.equal(probe.secretOutput, 'E_SENSITIVE_OUTPUT_BLOCKED');
  const secretTraces = probeRows('probe_echo_secret');
  assert.equal(secretTraces.length, 1);
  assert.equal(secretTraces[0].ok, false);
  assert.equal(probe.leak, false, 'trace 不得保存敏感原文');
  ok('执行器 trace：敏感输出被阻断，且 trace/SQLite 不含原文');

  assert.equal(probe.good, 7);
  const goodTraces = probeRows('probe_ok');
  assert.equal(goodTraces.length, 1);
  assert.equal(goodTraces[0].ok, true);
  assert.equal(goodTraces[0].error, null);
  ok('执行器 trace：成功路径只留一条 ok:true');

  // ---- session_create 真实回归（真实工具，不经 HTTP，覆盖敏感入参/执行失败/唯一 trace）----
  assert.equal(probe.sessionCreateSchema.additionalProperties, false, 'session_create 输出必须 additionalProperties:false');
  assert.equal(probe.sessionCreateSchema.retryable, false, 'session_create 是写类，retryable 必须 false');
  assert.ok(probe.sessionCreate, 'session_create 经统一 invoke 应成功（输出通过敏感扫描 + 输出契约）');
  assert.deepEqual(Object.keys(probe.sessionCreate).sort(),
    ['checkpoint', 'created_at', 'session_id', 'status', 'tenant_id', 'updated_at']);
  assert.equal(probe.sessionCreateOutcome.length, 1, '成功调用只留一条 session_create trace');
  assert.equal(probe.sessionCreateOutcome[0].ok, true);
  assert.equal(probe.sessionCreateOutcome[0].session_id, probe.sessionCreate.session_id,
    '成功 trace 必须挂到新建的 session_id');
  ok('session_create：输出契约收紧 + 写类不重试 + 成功 trace 挂新 session（唯一一条）');

  assert.equal(probe.sessionCreatePhone, 'E_SENSITIVE_INPUT_BLOCKED');
  assert.equal(probe.phoneTenantSessions, 0, 'phone tenant 不得创建 session');
  assert.equal(probe.phoneTenantDir, false, 'phone tenant 不得创建目录');
  assert.equal(probe.phoneBucketDelta, 1, 'managed 敏感入参应恰好新增一条 bootstrap trace');
  assert.equal(probe.phoneTenantTraces, 0, 'phone tenant 不得作为 trace 元数据落库');
  ok('session_create 敏感入参：phone tenant 在创建前被拦，trace 元数据不落原文');

  assert.equal(probe.sessionCreateInvalid, 'E_TENANT_ID_INVALID');
  assert.equal(probe.invalidTenantSessions, 0, '非法 tenant 不得创建 session');
  ok('session_create 执行失败：非法 tenant → E_TENANT_ID_INVALID，且不创建 session');

  assert.equal(probe.bootstrapBucket.length, 3,
    `敏感入参拒绝应恰好 3 条 bootstrap/bootstrap trace，实际 ${probe.bootstrapBucket.length}`);
  assert.ok(probe.bootstrapBucket.every((t) => t.ok === false), '敏感入参拒绝不得留 ok:true');
  assert.ok(probe.bootstrapBucket.every((t) => String(t.error).startsWith('E_SENSITIVE_INPUT_BLOCKED')));
  assert.ok(probe.bootstrapBucket.every((t) => t.session_id === 'bootstrap' && t.tenant_id === 'bootstrap'),
    '敏感 trace 的 session_id/tenant_id 必须统一挂 bootstrap');
  assert.equal(probe.bootstrapInvalidTraces.length, 1,
    `执行失败应恰好一条 trace，实际 ${probe.bootstrapInvalidTraces.length}`);
  assert.equal(probe.bootstrapInvalidTraces[0].ok, false);
  assert.ok(/^E_[A-Z0-9_]+/.test(String(probe.bootstrapInvalidTraces[0].error)),
    '执行失败 trace 的 error 必须以归类错误码开头');
  assert.ok(String(probe.bootstrapInvalidTraces[0].error).startsWith('E_TENANT_ID_INVALID'));
  assert.equal(probe.sessionCreateLeak, false, 'session_create trace 不得含敏感原文');
  ok('session_create trace 语义：执行前失败挂 bootstrap 且带归类码，成功挂新 session，无重复无原文');

  // legacy 兼容：旧 API 直接 tool.run（ctx 无 managedByInvoke）仍自写恰好一条 trace
  assert.equal(probe.legacyOutcome.length, 1, 'legacy 成功应恰好一条 session_create trace');
  assert.equal(probe.legacyOutcome[0].ok, true);
  assert.equal(probe.legacyOutcome[0].session_id, probe.legacy.session_id);
  assert.equal(probe.legacyBootstrap, 0, 'legacy 成功不应再写 bootstrap trace');
  ok('session_create legacy 兼容：直接 tool.run 自写一条成功 trace（旧 API 的 T1 契约保留）');

  assert.match(String(probe.legacyThrown), /^E_TENANT_ID_INVALID/, 'legacy 失败应抛出声明内错误码');
  assert.equal(probe.legacyFailure.length, 1, 'legacy 失败应恰好一条 trace');
  assert.equal(probe.legacyFailure[0].ok, false);
  assert.ok(String(probe.legacyFailure[0].error).startsWith('E_TENANT_ID_INVALID'),
    'legacy 失败 trace 的 error 必须以归类错误码开头');
  ok('session_create legacy 失败：自写 trace 带可归类 E_* 码');

  // legacy 直调 phone tenant：legacy 路径也必须前置拦截敏感入参（不能只靠 invoke）
  assert.ok(String(probe.legacyPhoneThrown).startsWith('E_SENSITIVE_INPUT_BLOCKED'),
    `legacy phone tenant 应被 E_SENSITIVE_INPUT_BLOCKED 拒绝，实际 ${probe.legacyPhoneThrown}`);
  assert.equal(String(probe.legacyPhoneThrown).includes('13900139000'), false, '错误信息不得回显 phone 原文');
  assert.equal(probe.legacyPhoneSessions, 0, 'legacy phone tenant 不得创建 session');
  assert.equal(probe.legacyPhoneDir, false, 'legacy phone tenant 不得创建目录');
  assert.equal(probe.legacyPhoneTraces.length, 1,
    `legacy 敏感入参应恰好一条 ok:false trace，实际 ${probe.legacyPhoneTraces.length}`);
  assert.equal(probe.legacyPhoneTraces[0].ok, false);
  assert.ok(String(probe.legacyPhoneTraces[0].error).startsWith('E_SENSITIVE_INPUT_BLOCKED'));
  assert.equal(probe.legacyPhoneTraces[0].tenant_id, 'bootstrap', '敏感 tenant 原文不得写进 trace');
  assert.equal(JSON.stringify(probe.legacyPhoneTraces).includes('13900139000'), false,
    'legacy 敏感入参 trace 不得含 phone 原文');
  ok('session_create legacy 敏感入参：phone tenant 在 ensureTenant 前被拦（0 session/0 目录/唯一 ok:false trace）');

  // managed 且 input.tenant_id === opts.tenantId === 手机号：trace 元数据也必须脱敏（SQLite + JSONL）
  assert.equal(probe.managedPhone, 'E_SENSITIVE_INPUT_BLOCKED');
  assert.equal(probe.managedPhoneSessions, 0, 'managed phone tenant 不得创建 session');
  assert.equal(probe.managedPhoneDir, false, 'managed phone tenant 不得创建目录');
  assert.equal(probe.managedPhoneDelta, 1, 'managed 敏感入参应恰好一条 ok:false trace');
  assert.ok(probe.managedPhoneRow, '应存在 managed 敏感入参的 trace 原始行');
  assert.equal(probe.managedPhoneRow.session_id, 'bootstrap');
  assert.equal(probe.managedPhoneRow.tenant_id, 'bootstrap',
    'input.tenant_id 与 opts.tenantId 同为手机号时，trace 元数据必须挂 bootstrap');
  assert.equal(probe.managedPhoneRow.ok, 0, '敏感入参拒绝不得写 ok:true 原始行');
  assert.equal(JSON.stringify(probe.managedPhoneRow).includes('13600136000'), false,
    'SQLite 原始行不得含手机号');
  assert.equal(probe.managedPhoneJsonl.includes('13600136000'), false,
    'traces/bootstrap.jsonl 不得含手机号原文');
  ok('session_create managed 敏感入参：trace 元数据挂 bootstrap/bootstrap，SQLite/JSONL 无手机号');

  // ========== 跨租户隔离 ==========
  const otherTenant = TENANT + '-other';
  const cross = await req('/api/tools/invoke', {
    method: 'POST',
    body: JSON.stringify({ tool: 'read', input: { path: testFile }, session_id: sid, tenant_id: otherTenant }),
  });
  assert.equal(cross.status, 404);
  assert.equal(cross.body.error.code, 'E_SESSION_NOT_FOUND');
  ok('跨租户调用工具被拒绝：E_SESSION_NOT_FOUND');

  // ========== meta-test：验证断言真实执行、未被绕过 ==========
  // 思路：不用源码文本扫描（会自我命中），而是构造一个"必然失败的探针"，
  // 确认 assert 真的会抛错——若测试框架有 skip/xfail 机制把断言吞掉，探针不会抛。
  let probeThrew = false;
  try { assert.equal(1, 2, 'meta-test 探针'); } catch { probeThrew = true; }
  assert.equal(probeThrew, true, 'meta-test 失败：断言被绕过（探针未抛错）');
  // 同时确认本轮所有 ok() 计数与已打印项一致（无静默跳过）
  assert.ok(passed >= 49, `meta-test：实际执行项 ${passed} < 预期 49，可能有跳过`);
  ok('meta-test：断言探针有效 + 全部用例真实执行');

  console.log(`[T4 smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => {
  console.error('[T4 smoke] 失败:', err);
  process.exit(1);
});
