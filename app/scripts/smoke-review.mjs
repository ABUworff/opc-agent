/**
 * 复核可重放与绑定验收（M9）。
 *
 * 自起隔离后端（临时 dataRoot + 随机端口），跑真实 HTTP 部门链；崩溃窗口用
 * 「停进程 → 直接改 SQLite（模拟文件/记录/事件之间的中断）→ 重启 → resume」复现，
 * 不依赖测试专用的生产代码分支。
 *
 * 覆盖：
 *  1. 基线：五环协议不变，dev/audit checkpoint 与 review 使用同一 item_key 来源
 *  2. 崩溃窗口 A：复核文件已写、reviews 记录未落 → 重放必须恢复记录，不重复写文件
 *  3. 崩溃窗口 B：记录/checkpoint 已落、review.requested 未入队 → 重放恰好补一条
 *  4. 崩溃窗口 C：review.requested 已入队、dev.artifact_ready 未标 processed → 重放不得重复投递
 *  5. 批准后重放 / 打回后重放：checkpoint 与 session 状态不得回退，不重复决定/投递
 *  6. 跨 session 伪造 dev.artifact_ready：manifest 不属于当前 session/tenant 或路径越界必须失败且零 review
 *  7. audit 重放：runInAgentSession 对已 processed 入站复用出站，不重复审核记录
 *  8. item_key 一致：非连续 task_index 下 review 仍绑定 dispatch 事件的 dev checkpoint
 *  9. 同批同内容不同路径：按 path+hash+派活唯一绑定，0/多候选 fail-closed，崩溃重放可恢复
 * 10. >10000 条历史后重放：去重走 listByKind，不受固定窗口截断，review.requested 仍恰好一条
 *
 * 每个场景独立执行；任一断言失败都会在汇总后以非零退出，禁止 skip/xfail。
 *
 * 运行：node scripts/smoke-review.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const node = process.execPath;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-review-'));
const tempDirs = [DATA_DIR];
const cleanupTempDirs = () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
};
const { startStubServer } = await import('./stub-openai-server.mjs');
const RUN = Date.now();
const T = `review-smoke-${RUN}`;
const T_OTHER = `review-smoke-other-${RUN}`;

let passed = 0;
const failures = [];
async function scenario(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.error(`  ✗ ${name}\n${err?.stack ?? String(err)}`);
  }
}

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

async function req(base, pathname, init = {}) {
  const res = await fetch(`${base}${pathname}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

async function waitHealth(base, child, logRef, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`后端提前退出：\n${logRef.text.slice(-4000)}`);
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (r.status === 200) return;
    } catch { /* 继续等 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`等待健康检查超时：\n${logRef.text.slice(-4000)}`);
}

async function startBackend(port, extraEnv = {}, dataDir = DATA_DIR) {
  const logRef = { text: '' };
  const child = spawn(node, ['--import', 'tsx', path.join(appRoot, 'packages/backend/src/index.ts')], {
    cwd: appRoot,
    env: {
      ...process.env,
      OPC_PORT: String(port),
      OPC_HOST: '127.0.0.1',
      OPC_DATA_DIR: dataDir,
      OPC_CU_BINARY: path.join(dataDir, 'no-cu-here'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const consume = (chunk) => { logRef.text = (logRef.text + chunk.toString()).slice(-60_000); };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  const base = `http://127.0.0.1:${port}`;
  await waitHealth(base, child, logRef);
  return { base, child, logRef, port };
}

async function stopBackend(srv) {
  if (srv.child.exitCode !== null) return;
  const exited = new Promise((resolve) => srv.child.once('exit', resolve));
  if (process.platform === 'win32') {
    spawn('taskkill.exe', ['/PID', String(srv.child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else srv.child.kill('SIGKILL');
  await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
  await new Promise((r) => setTimeout(r, 400));
}

/** 停后端 → 改库模拟崩溃窗口 → 重启同一端口。mutate 在独立连接里同步执行。 */
async function crashThenRestart(ctx, mutate) {
  await stopBackend(ctx.srv);
  const db = new Database(path.join(ctx.dataDir, 'opc-agent.db'));
  try {
    db.pragma('busy_timeout = 5000');
    mutate(db);
  } finally {
    db.close();
  }
  ctx.srv = await startBackend(ctx.srv.port, ctx.env ?? {}, ctx.dataDir);
  ctx.base = ctx.srv.base;
}

async function events(base, sid, tenant = T) {
  const r = await req(base, `/api/events?session_id=${encodeURIComponent(sid)}&tenant_id=${encodeURIComponent(tenant)}&limit=100`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.events;
}
async function reviews(base, sid, tenant = T) {
  const r = await req(base, `/api/reviews?session_id=${encodeURIComponent(sid)}&tenant_id=${encodeURIComponent(tenant)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
async function resume(base, sid, tenant = T) {
  return req(base, `/api/sessions/${encodeURIComponent(sid)}/resume`, {
    method: 'POST', body: JSON.stringify({ tenant_id: tenant }),
  });
}
async function sessionsOf(base, sid, tenant = T) {
  const r = await req(base, `/api/agent-sessions?session_id=${encodeURIComponent(sid)}&tenant_id=${encodeURIComponent(tenant)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return Object.fromEntries(r.body.agent_sessions.map((a) => [a.agent, a.session_id]));
}
async function messages(base, sid, agent, tenant = T) {
  const r = await req(base, `/api/agent-messages?session_id=${encodeURIComponent(sid)}&tenant_id=${encodeURIComponent(tenant)}&agent=${agent}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.messages;
}
async function auditRecords(base, sid, tenant = T) {
  const r = await req(base, `/api/audit?session_id=${encodeURIComponent(sid)}&tenant_id=${encodeURIComponent(tenant)}&latest=0`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.records;
}
async function traces(base, agentSessionId, tenant = T) {
  const r = await req(base, `/api/traces?session_id=${encodeURIComponent(agentSessionId)}&tenant_id=${encodeURIComponent(tenant)}&limit=200`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.traces;
}
async function createSession(base, tenant = T) {
  const r = await req(base, '/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: tenant }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.session_id;
}
async function runChain(base, tenant = T) {
  const inbound = await req(base, '/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: tenant, kind: 'lead.inbound', actor: 'customer',
      payload: { name: '复核重放演习', channel: '小红书', intent: '验证复核崩溃窗口', source: 'inbound' },
    }),
  });
  assert.equal(inbound.status, 201, JSON.stringify(inbound.body));
  const sid = inbound.body.session_id;
  const evs = await events(base, sid, tenant);
  assert.deepEqual(evs.map((e) => e.kind), [
    'lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready', 'review.requested',
  ], JSON.stringify(evs.map((e) => [e.kind, e.status])));
  assert.ok(evs.every((e) => e.status === 'processed'), JSON.stringify(evs.map((e) => [e.kind, e.status])));
  return { sid, evs };
}
const hashFile = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** 子进程走 trigger 公共接口（listByKind 不是 HTTP 路由），cwd 必须在 app 根以解析 tsx/workspace。 */
function runProbe(code, env) {
  const result = spawnSync(node, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: appRoot,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, `探针失败: ${result.error?.message ?? ''} ${result.stderr || result.stdout}`);
  return JSON.parse(String(result.stdout).trim().split('\n').at(-1));
}

/** review 的 item_key 必须与 dev 写入 checkpoint 同源，而不是复核事件自己的 seq。 */
function assertReviewBoundToDevCheckpoint(review, checkpoints) {
  const dev = checkpoints.find((c) => c.step === 'dev' && c.item_key === review.item_key);
  assert.ok(dev, `review item_key ${review.item_key} 在 dev checkpoint 中不存在：${JSON.stringify(checkpoints.map((c) => `${c.step}:${c.item_key}:${c.status}`))}`);
  assert.equal(dev.status, 'written');
  assert.equal(dev.content_sha256, review.content_sha256, 'review 与 dev checkpoint 的内容哈希必须一致');
}

const pendingEvent = (db, sid, type) => db.prepare('UPDATE events SET status = ? WHERE session_id = ? AND tenant_id = ? AND type = ?')
  .run('pending', sid, T, type).changes;
const failEvent = (db, sid, type) => db.prepare('UPDATE events SET status = ? WHERE session_id = ? AND tenant_id = ? AND type = ?')
  .run('failed', sid, T, type).changes;
const deleteEvents = (db, sid, type) => db.prepare('DELETE FROM events WHERE session_id = ? AND tenant_id = ? AND type = ?')
  .run(sid, T, type).changes;

function originalError(event) {
  return String(event?.payload?._result?.error ?? '');
}

async function main() {
  console.log(`[M9 smoke] 开始 dataRoot=${DATA_DIR}`);
  const ctx = { srv: await startBackend(await freePort()), base: null, dataDir: DATA_DIR, env: {} };
  ctx.base = ctx.srv.base;

  // ---------- 1. 基线：五环不变 + item_key 同源 ----------
  await scenario('五环协议不变；review.item_key 与 dev checkpoint 同源；review.requested 一条', async () => {
    const chain = await runChain(ctx.base);
    const data = await reviews(ctx.base, chain.sid);
    assert.equal(data.reviews.length, 1);
    const review = data.reviews[0];
    assert.equal(review.status, 'pending');
    assert.ok(fs.existsSync(review.review_path));
    assert.equal(hashFile(review.artifact_path), review.content_sha256);
    assertReviewBoundToDevCheckpoint(review, data.checkpoints);
    const requested = chain.evs.filter((e) => e.kind === 'review.requested');
    assert.equal(requested.length, 1);
    assert.equal(requested[0].payload.dispatch_seq, 4);
  });

  // ---------- 2. 崩溃窗口 A：复核文件已写、reviews 记录未落 ----------
  await scenario('崩溃窗口 A（文件已写/记录未落）重放恢复同一条记录，文件不被改写，review.requested 仍一条', async () => {
    const { sid } = await runChain(ctx.base);
    const before = (await reviews(ctx.base, sid)).reviews[0];
    const reviewBytes = fs.readFileSync(before.review_path);
    await crashThenRestart(ctx, (db) => {
      db.prepare('DELETE FROM reviews WHERE session_id = ? AND tenant_id = ?').run(sid, T);
      db.prepare("DELETE FROM workflow_checkpoints WHERE session_id = ? AND tenant_id = ? AND step = 'review'").run(sid, T);
      deleteEvents(db, sid, 'review.requested');
      assert.equal(pendingEvent(db, sid, 'dev.artifact_ready'), 1);
    });
    const resumed = await resume(ctx.base, sid);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const evs = await events(ctx.base, sid);
    const artifactReady = evs.find((e) => e.kind === 'dev.artifact_ready');
    assert.equal(artifactReady.status, 'processed', `重放失败：${originalError(artifactReady)}`);
    const after = await reviews(ctx.base, sid);
    assert.equal(after.reviews.length, 1, '必须从既有复核文件恢复记录，而不是重建第二份');
    const recovered = after.reviews[0];
    assert.equal(recovered.item_key, before.item_key);
    assert.equal(recovered.status, 'pending');
    assert.equal(recovered.content_sha256, before.content_sha256);
    assert.ok(fs.readFileSync(recovered.review_path).equals(reviewBytes), '恢复不得改写已存在的复核文件');
    assert.ok(after.checkpoints.some((c) => c.step === 'review' && c.status === 'review_requested'));
    assert.equal(evs.filter((e) => e.kind === 'review.requested').length, 1);
  });

  // ---------- 3. 崩溃窗口 B：记录/checkpoint 已落、review.requested 未入队 ----------
  await scenario('崩溃窗口 B（记录已落/事件未入队）重放恰好补投一条 review.requested', async () => {
    const { sid } = await runChain(ctx.base);
    const beforeCount = (await reviews(ctx.base, sid)).reviews.length;
    await crashThenRestart(ctx, (db) => {
      deleteEvents(db, sid, 'review.requested');
      assert.equal(pendingEvent(db, sid, 'dev.artifact_ready'), 1);
    });
    const resumed = await resume(ctx.base, sid);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const evs = await events(ctx.base, sid);
    assert.equal(evs.find((e) => e.kind === 'dev.artifact_ready').status, 'processed');
    assert.equal(evs.filter((e) => e.kind === 'review.requested').length, 1, '必须恰好补投一条 review.requested');
    assert.equal((await reviews(ctx.base, sid)).reviews.length, beforeCount, '重放不得新增复核记录版本');
  });

  // ---------- 4. 崩溃窗口 C：review.requested 已入队、dev 事件未标 processed ----------
  await scenario('崩溃窗口 C（事件已入队/上游未提交）重放不重复投递 review.requested', async () => {
    const { sid } = await runChain(ctx.base);
    const beforeCount = (await reviews(ctx.base, sid)).reviews.length;
    await crashThenRestart(ctx, (db) => {
      assert.equal(pendingEvent(db, sid, 'dev.artifact_ready'), 1);
    });
    const resumed = await resume(ctx.base, sid);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const evs = await events(ctx.base, sid);
    assert.equal(evs.find((e) => e.kind === 'dev.artifact_ready').status, 'processed');
    assert.equal(evs.filter((e) => e.kind === 'review.requested').length, 1, '不得重复投递 review.requested');
    assert.equal((await reviews(ctx.base, sid)).reviews.length, beforeCount);
  });

  // ---------- 5a. 批准后重放 ----------
  await scenario('批准后重放：事件可提交、状态保持 approved，checkpoint 不回退，无重复投递/决定', async () => {
    const { sid } = await runChain(ctx.base);
    const item = (await reviews(ctx.base, sid)).reviews[0];
    const decided = await req(ctx.base, '/api/reviews/decide', {
      method: 'POST', body: JSON.stringify({ session_id: sid, tenant_id: T, item_key: item.item_key, decision: 'approved' }),
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    const sessionBefore = (await req(ctx.base, `/api/sessions/${sid}?tenant_id=${T}`)).body.status;
    await crashThenRestart(ctx, (db) => {
      assert.equal(pendingEvent(db, sid, 'dev.artifact_ready'), 1);
    });
    const resumed = await resume(ctx.base, sid);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const evs = await events(ctx.base, sid);
    const ready = evs.find((e) => e.kind === 'dev.artifact_ready');
    assert.equal(ready.status, 'processed', `批准后重放不得失败：${originalError(ready)}`);
    const after = await reviews(ctx.base, sid);
    assert.equal(after.reviews[0].status, 'approved', '不得把已批准回退为 pending');
    assert.equal(after.checkpoints.find((c) => c.step === 'review').status, 'approved', '批准状态不得回退为 review_requested');
    const sessionAfter = (await req(ctx.base, `/api/sessions/${sid}?tenant_id=${T}`)).body.status;
    assert.equal(sessionAfter, sessionBefore);
    assert.equal(evs.filter((e) => e.kind === 'review.requested').length, 1);
    assert.equal(evs.filter((e) => e.actor === 'reviewer' && e.payload.item_key === item.item_key).length, 1);
    assert.equal(after.reviews.length, 1);
  });

  // ---------- 5b. 打回后重放 ----------
  await scenario('打回后重放（含上游 dev 事件）：checkpoint 保持 rejected、session 保持 failed，无重复投递/决定', async () => {
    const { sid } = await runChain(ctx.base);
    const item = (await reviews(ctx.base, sid)).reviews[0];
    const decided = await req(ctx.base, '/api/reviews/decide', {
      method: 'POST',
      body: JSON.stringify({ session_id: sid, tenant_id: T, item_key: item.item_key, decision: 'rejected', reason: '内容需要重写' }),
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    await crashThenRestart(ctx, (db) => {
      assert.equal(pendingEvent(db, sid, 'dev.artifact_ready'), 1);
      assert.equal(pendingEvent(db, sid, 'secretary.dispatched'), 1);
    });
    const resumed = await resume(ctx.base, sid);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const evs = await events(ctx.base, sid);
    for (const kind of ['secretary.dispatched', 'dev.artifact_ready']) {
      const event = evs.find((e) => e.kind === kind);
      assert.equal(event.status, 'processed', `${kind} 打回后重放不得失败：${originalError(event)}`);
    }
    const after = await reviews(ctx.base, sid);
    assert.equal(after.reviews[0].status, 'rejected');
    assert.equal(after.checkpoints.find((c) => c.step === 'review').status, 'rejected', '打回 checkpoint 不得回退为 review_requested');
    assert.ok(!after.checkpoints.some((c) => c.step === 'review' && c.status === 'review_requested'));
    const sessionStatus = (await req(ctx.base, `/api/sessions/${sid}?tenant_id=${T}`)).body.status;
    assert.equal(sessionStatus, 'failed', '打回后 session 不得回退为 awaiting_review');
    assert.equal(evs.filter((e) => e.kind === 'review.requested').length, 1);
    assert.equal(evs.filter((e) => e.actor === 'reviewer' && e.payload.item_key === item.item_key).length, 1);
  });

  // ---------- 6. 跨 session 伪造 dev.artifact_ready ----------
  await scenario('伪造 dev.artifact_ready（跨 session/自称 session/跨租户）全部失败且零 review，受害 session 不受影响', async () => {
    const victim = await runChain(ctx.base);
    const victimArtifact = (await reviews(ctx.base, victim.sid)).reviews[0].artifact_path;
    const victimBytes = fs.statSync(victimArtifact).size;
    const manifest = (overrides) => ({
      session_id: victim.sid, tenant_id: T, task_index: 1, created_at: new Date().toISOString(),
      files: [{ path: victimArtifact, type: 'write_content', bytes: victimBytes }],
      ...overrides,
    });
    const inject = async (sid, tenant, payload) => req(ctx.base, '/api/events', {
      method: 'POST',
      body: JSON.stringify({ tenant_id: tenant, session_id: sid, kind: 'dev.artifact_ready', actor: 'system', payload }),
    });

    const forgedA = await createSession(ctx.base);
    const a = await inject(forgedA, T, { manifest: manifest({ session_id: victim.sid }) });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    let evs = await events(ctx.base, forgedA);
    let ready = evs.find((e) => e.kind === 'dev.artifact_ready');
    assert.equal(ready.status, 'failed', '伪造 manifest 必须失败');
    assert.match(originalError(ready), /E_REVIEW_(MANIFEST|ITEM_KEY|ARTIFACT|PATH)/);
    assert.equal((await reviews(ctx.base, forgedA)).reviews.length, 0, '跨 session 伪造不得产生复核记录');
    assert.equal(evs.some((e) => e.kind === 'review.requested'), false);

    const forgedB = await createSession(ctx.base);
    const b = await inject(forgedB, T, { manifest: manifest({ session_id: forgedB }) });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    evs = await events(ctx.base, forgedB);
    ready = evs.find((e) => e.kind === 'dev.artifact_ready');
    assert.equal(ready.status, 'failed', '跨 session 路径必须失败');
    assert.equal((await reviews(ctx.base, forgedB)).reviews.length, 0);

    const forgedC = await createSession(ctx.base, T_OTHER);
    const c = await inject(forgedC, T_OTHER, { manifest: manifest({ session_id: forgedC, tenant_id: T_OTHER }) });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const cEvents = await events(ctx.base, forgedC, T_OTHER);
    assert.equal(cEvents.find((e) => e.kind === 'dev.artifact_ready').status, 'failed');
    assert.equal((await reviews(ctx.base, forgedC, T_OTHER)).reviews.length, 0);

    const victimAfter = await reviews(ctx.base, victim.sid);
    assert.equal(victimAfter.reviews.length, 1, '伪造事件不得改动受害 session 的复核记录');
    assert.equal(victimAfter.reviews[0].status, 'pending');
  });

  // ---------- 7. audit 重放：复用出站 ----------
  await scenario('audit 重放：已 processed 入站复用出站，审核记录不增，dev 重跑仍只产一份产物/复核/事件', async () => {
    const { sid } = await runChain(ctx.base);
    const auditSession = (await sessionsOf(ctx.base, sid)).audit;
    const auditOutBefore = (await messages(ctx.base, sid, 'audit')).filter((m) => m.direction === 'out');
    assert.equal(auditOutBefore.length, 1);
    const auditOutId = auditOutBefore[0].id;
    const recordsBefore = (await auditRecords(ctx.base, sid)).length;
    assert.ok(recordsBefore >= 1);

    await crashThenRestart(ctx, (db) => {
      // 窗口：audit 出站已写、入站状态未提交；dev 出站缺失（模拟 dev 重跑）
      db.prepare("UPDATE agent_messages SET status='pending' WHERE tenant_id=? AND business_session_id=? AND agent='audit' AND direction='in'").run(T, sid);
      db.prepare("DELETE FROM agent_messages WHERE tenant_id=? AND business_session_id=? AND agent='dev' AND direction='out' AND event_seq=3").run(T, sid);
      db.prepare("UPDATE agent_messages SET status='failed' WHERE tenant_id=? AND business_session_id=? AND agent='dev' AND direction='in' AND event_seq=3").run(T, sid);
      assert.equal(pendingEvent(db, sid, 'secretary.dispatched'), 1);
      // dev.artifact_ready 置 failed 而不是 processed：drain 才会真正重跑派活，
      // 否则会被“已有成功后继”逻辑跳过，测不到 audit 出站复用。
      assert.equal(failEvent(db, sid, 'dev.artifact_ready'), 1);
    });
    const resumed = await resume(ctx.base, sid);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const evs = await events(ctx.base, sid);
    const dispatched = evs.find((e) => e.kind === 'secretary.dispatched');
    assert.equal(dispatched.status, 'processed', JSON.stringify(originalError(dispatched)));

    const auditMsgs = await messages(ctx.base, sid, 'audit');
    const auditOutAfter = auditMsgs.filter((m) => m.direction === 'out');
    assert.equal(auditOutAfter.length, 1);
    assert.equal(auditOutAfter[0].id, auditOutId, '复用出站消息，不得写入新的 audit 出站');
    assert.equal(auditMsgs.filter((m) => m.direction === 'in')[0].status, 'processed');
    assert.equal((await auditRecords(ctx.base, sid)).length, recordsBefore, '已 processed 的审核入站不得重复执行 audit_check 追加记录');
    const auditTraces = await traces(ctx.base, auditSession);
    assert.ok(auditTraces.some((t) => t.tool === 'agent_message_replay'), 'audit session 应记录 agent_message_replay trace');
    assert.equal(evs.filter((e) => e.kind === 'dev.artifact_ready').length, 1);
    assert.equal(evs.filter((e) => e.kind === 'review.requested').length, 1);
    assert.equal((await reviews(ctx.base, sid)).reviews.length, 1);
    assert.equal((await messages(ctx.base, sid, 'dev')).filter((m) => m.direction === 'out').length, 1);
  });

  // ---------- 8. item_key 一致性：非连续 task_index ----------
  await scenario('非连续 task_index：dev/audit checkpoint 与 review 的 item_key 全部同源（dispatch seq），review.requested 一条', async () => {
    const chain = await runChain(ctx.base);
    const planReady = chain.evs.find((e) => e.kind === 'marketing.plan_ready');
    const plan = planReady.payload.plan;
    const planPath = planReady.payload.plan_path;
    assert.ok(plan && planPath);
    const tasks = [
      { task_index: 2, type: 'write_content', title: '二号交付物', spec: '按方案产出第二份内容', layout: { items_per_file: 1, format: 'md' } },
      { task_index: 5, type: 'write_content', title: '五号交付物', spec: '按方案产出第五份内容', layout: { items_per_file: 1, format: 'md' } },
    ];
    const injected = await req(ctx.base, '/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: T, session_id: chain.sid, kind: 'secretary.dispatched', actor: 'system',
        payload: { tasks, plan, plan_path: planPath },
      }),
    });
    assert.equal(injected.status, 201, JSON.stringify(injected.body));
    const dispatchSeq = injected.body.seq;
    const evs = await events(ctx.base, chain.sid);
    const readyEvents = evs.filter((e) => e.kind === 'dev.artifact_ready');
    assert.equal(readyEvents.length, 2, JSON.stringify(readyEvents.map((e) => [e.seq, e.status, originalError(e)])));
    assert.equal(readyEvents[1].status, 'processed', originalError(readyEvents[1]));
    const reviewSeq = readyEvents[1].seq;
    const data = await reviews(ctx.base, chain.sid);
    const batch = data.reviews.filter((r) => r.item_key.startsWith(`seq${dispatchSeq}-`));
    assert.equal(batch.length, 2, `非连续 task_index 的复核记录应绑定 dispatch seq${dispatchSeq}：${JSON.stringify(data.reviews.map((r) => r.item_key))}`);
    assert.deepEqual(batch.map((r) => r.item_key).sort(), [`seq${dispatchSeq}-task2-v1`, `seq${dispatchSeq}-task5-v1`]);
    for (const review of batch) assertReviewBoundToDevCheckpoint(review, data.checkpoints);
    const requested = evs.filter((e) => e.kind === 'review.requested' && e.payload.dispatch_seq === reviewSeq);
    assert.equal(requested.length, 1);
    assert.deepEqual(requested[0].payload.reviews.map((r) => r.item_key).sort(), batch.map((r) => r.item_key).sort());
  });

  // ---------- 9. 同批同内容不同路径：绑定唯一性 + 崩溃重放 + fail-closed ----------
  await scenario('同批同内容不同路径：按 path+hash+派活唯一绑定、独立复核；崩溃重放恢复；0/多候选 fail-closed', async () => {
    const stub = await startStubServer();
    const modelDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-review-model-'));
    tempDirs.push(modelDataDir);
    const modelEnv = {
      OPC_MODEL_BASE_URL: stub.base_url,
      OPC_MODEL_API_KEY: 'test-key',
      OPC_MODEL_NAME: 'stub-model',
      OPC_MODEL_CONTENT_EGRESS_ACK: '1',
      OPC_MODEL_MAX_RETRIES: '0',
    };
    const modelCtx = {
      srv: await startBackend(await freePort(), modelEnv, modelDataDir),
      base: null, dataDir: modelDataDir, env: modelEnv,
    };
    modelCtx.base = modelCtx.srv.base;
    try {
      const chain = await runChain(modelCtx.base);
      const planReady = chain.evs.find((e) => e.kind === 'marketing.plan_ready');
      const plan = planReady.payload.plan;
      const planPath = planReady.payload.plan_path;
      const tasks = [2, 5].map((taskIndex) => ({
        task_index: taskIndex, type: 'write_content', title: `交付物 ${taskIndex}`, spec: '按方案产出内容',
        layout: { items_per_file: 1, format: 'md' },
      }));
      const injected = await req(modelCtx.base, '/api/events', {
        method: 'POST',
        body: JSON.stringify({
          tenant_id: T, session_id: chain.sid, kind: 'secretary.dispatched', actor: 'system',
          payload: { tasks, plan, plan_path: planPath },
        }),
      });
      assert.equal(injected.status, 201, JSON.stringify(injected.body));
      const dispatchSeq = injected.body.seq;
      const evs = await events(modelCtx.base, chain.sid);
      const ready = evs.filter((e) => e.kind === 'dev.artifact_ready').at(-1);
      assert.equal(ready.status, 'processed', `同批同内容复核创建失败：${originalError(ready)}`);
      const reviewSeq = ready.seq;
      const data = await reviews(modelCtx.base, chain.sid);
      const batch = data.reviews.filter((r) => r.item_key.startsWith(`seq${dispatchSeq}-`));
      assert.equal(batch.length, 2, JSON.stringify(data.reviews.map((r) => r.item_key)));
      assert.deepEqual(batch.map((r) => r.item_key).sort(), [`seq${dispatchSeq}-task2-v1`, `seq${dispatchSeq}-task5-v1`]);
      assert.equal(new Set(batch.map((r) => r.content_sha256)).size, 1, '桩模型应让同批产物内容相同');
      assert.notEqual(batch[0].artifact_path, batch[1].artifact_path, '同批产物路径必须不同');
      for (const review of batch) assertReviewBoundToDevCheckpoint(review, data.checkpoints);
      const reviewBytes = new Map(batch.map((r) => [r.item_key, fs.readFileSync(r.review_path)]));

      // 崩溃重放：两条记录/复核 checkpoint/review.requested 丢失，dev 事件回到 pending
      await crashThenRestart(modelCtx, (db) => {
        for (const review of batch) {
          db.prepare('DELETE FROM reviews WHERE session_id=? AND tenant_id=? AND item_key=?').run(chain.sid, T, review.item_key);
          db.prepare("DELETE FROM workflow_checkpoints WHERE session_id=? AND tenant_id=? AND step='review' AND item_key=?").run(chain.sid, T, review.item_key);
        }
        const requestedRows = db.prepare("SELECT id, payload FROM events WHERE session_id=? AND tenant_id=? AND type='review.requested'").all(chain.sid, T);
        for (const row of requestedRows) {
          let payload = {};
          try { payload = JSON.parse(row.payload); } catch { /* ignore corrupt row */ }
          if (Number(payload.dispatch_seq) === reviewSeq) db.prepare('DELETE FROM events WHERE id=?').run(row.id);
        }
        db.prepare("UPDATE events SET status='pending' WHERE session_id=? AND tenant_id=? AND seq=?").run(chain.sid, T, reviewSeq);
      });
      const resumed = await resume(modelCtx.base, chain.sid);
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      const evsAfter = await events(modelCtx.base, chain.sid);
      const readyAfter = evsAfter.find((e) => e.seq === reviewSeq);
      assert.equal(readyAfter.status, 'processed', originalError(readyAfter));
      const after = await reviews(modelCtx.base, chain.sid);
      const recovered = after.reviews.filter((r) => r.item_key.startsWith(`seq${dispatchSeq}-`));
      assert.deepEqual(recovered.map((r) => r.item_key).sort(), batch.map((r) => r.item_key).sort());
      for (const review of recovered) {
        assert.equal(review.content_sha256, batch.find((b) => b.item_key === review.item_key).content_sha256);
        assert.ok(fs.readFileSync(review.review_path).equals(reviewBytes.get(review.item_key)), '重放不得改写复核文件');
      }
      assert.equal(evsAfter.filter((e) => e.kind === 'review.requested' && e.payload.dispatch_seq === reviewSeq).length, 1);

      // 0 候选：路径合法但本 session 没有该产物的 dev 写入证据
      const ghostPath = path.join(path.dirname(batch[0].artifact_path), 'artifact-ghost-task9.md');
      fs.copyFileSync(batch[0].artifact_path, ghostPath);
      const ghost = await req(modelCtx.base, '/api/events', {
        method: 'POST',
        body: JSON.stringify({
          tenant_id: T, session_id: chain.sid, kind: 'dev.artifact_ready', actor: 'system',
          payload: {
            manifest: {
              session_id: chain.sid, tenant_id: T, task_index: 1, created_at: new Date().toISOString(),
              files: [{ path: ghostPath, type: 'write_content', bytes: fs.statSync(ghostPath).size }],
            },
          },
        }),
      });
      assert.equal(ghost.status, 201, JSON.stringify(ghost.body));
      const ghostEvent = (await events(modelCtx.base, chain.sid)).filter((e) => e.kind === 'dev.artifact_ready').at(-1);
      assert.equal(ghostEvent.status, 'failed', '无 dev 写入证据的产物必须失败');
      assert.match(originalError(ghostEvent), /E_REVIEW_ITEM_KEY_UNBOUND/);
      assert.equal((await reviews(modelCtx.base, chain.sid)).reviews.length, after.reviews.length, '0 候选不得新增复核记录');

      // 多候选：再插一条同路径同内容、不同 item_key 的 dev checkpoint → 必须 fail-closed
      await crashThenRestart(modelCtx, (db) => {
        const source = db.prepare("SELECT detail FROM workflow_checkpoints WHERE session_id=? AND tenant_id=? AND step='dev' AND item_key=?")
          .get(chain.sid, T, batch[0].item_key);
        assert.ok(source, '需要一条 dev 写入 checkpoint 作为复制源');
        db.prepare(`INSERT INTO workflow_checkpoints (session_id, tenant_id, step, item_key, status, content_sha256, detail, at)
          SELECT session_id, tenant_id, step, ?, status, content_sha256, detail, at FROM workflow_checkpoints
          WHERE session_id=? AND tenant_id=? AND step='dev' AND item_key=?`)
          .run(`seq${dispatchSeq}-task8-v1`, chain.sid, T, batch[0].item_key);
        db.prepare("UPDATE events SET status='pending' WHERE session_id=? AND tenant_id=? AND seq=?").run(chain.sid, T, reviewSeq);
      });
      const ambiguousResume = await resume(modelCtx.base, chain.sid);
      assert.equal(ambiguousResume.status, 200, JSON.stringify(ambiguousResume.body));
      const ambiguousEvent = (await events(modelCtx.base, chain.sid)).find((e) => e.seq === reviewSeq);
      assert.equal(ambiguousEvent.status, 'failed', '多候选必须失败');
      assert.match(originalError(ambiguousEvent), /E_REVIEW_ITEM_KEY_AMBIGUOUS/);
      assert.equal((await reviews(modelCtx.base, chain.sid)).reviews.length, after.reviews.length, '多候选不得新增/覆盖复核记录');
    } finally {
      await stopBackend(modelCtx.srv);
      await stub.close();
    }
  });

  // ---------- 10. >10000 条历史后重放：listByKind 穿透固定窗口 ----------
  await scenario('>10000 条历史后重放：review.requested 仍恰好一条（listByKind 不受固定窗口截断）', async () => {
    const FILLER = 10050;
    const sid = await createSession(ctx.base);
    const probeEnv = { M9_DATA_ROOT: ctx.dataDir, M9_SESSION: sid, M9_TENANT: T };

    // 用真实队列入队堆历史（不手写 events 行）；auto_process=false，模拟长会话里待提交的历史。
    runProbe(String.raw`
import { initDb } from './packages/backend/src/data/db.ts';
import { eventQueue } from './packages/backend/src/trigger/queue.ts';
initDb(process.env.M9_DATA_ROOT);
const session = process.env.M9_SESSION;
const tenant = process.env.M9_TENANT;
for (let i = 0; i < Number(process.env.M9_FILLER); i++) {
  await eventQueue.enqueue({ tenant_id: tenant, session_id: session, kind: 'health.ping', actor: 'system', payload: { i } }, session, false);
}
console.log(JSON.stringify({ filled: eventQueue.listByKind(session, tenant, 'health.ping').length }));
`, { ...probeEnv, M9_FILLER: String(FILLER) });

    // 在 10050 条历史之后跑真实五环：review.requested 落在 seq>10000 的尾部
    const inbound = await req(ctx.base, '/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: T, session_id: sid, kind: 'lead.inbound', actor: 'customer',
        payload: { name: '长历史复核演习', channel: '公众号', intent: '验证长历史重放去重', source: 'inbound' },
      }),
    });
    assert.equal(inbound.status, 201, JSON.stringify(inbound.body));
    const leadSeq = inbound.body.seq;
    assert.ok(leadSeq > 10000, `链路起点 seq 应超过 10000，实际 ${leadSeq}`);
    const devSeq = leadSeq + 3;
    const reviewSeq = leadSeq + 4;

    const probeCode = String.raw`
import { initDb } from './packages/backend/src/data/db.ts';
import { eventQueue } from './packages/backend/src/trigger/queue.ts';
initDb(process.env.M9_DATA_ROOT);
const session = process.env.M9_SESSION;
const tenant = process.env.M9_TENANT;
const reviews = eventQueue.listByKind(session, tenant, 'review.requested');
const windowed = eventQueue.list(session, tenant, 10000);
console.log(JSON.stringify({
  reviews: reviews.map((e) => e.seq),
  reviewDispatch: reviews.map((e) => e.payload?.dispatch_seq ?? null),
  windowedCount: windowed.length,
  windowedHasReview: windowed.some((e) => reviews.some((r) => r.seq === e.seq)),
  devStatuses: eventQueue.listByKind(session, tenant, 'dev.artifact_ready').map((e) => e.status),
}));
`;
    const before = runProbe(probeCode, probeEnv);
    assert.deepEqual(before.reviews, [reviewSeq], `长历史链路应只产生一条 review.requested：${JSON.stringify(before)}`);
    assert.deepEqual(before.reviewDispatch, [devSeq]);
    assert.deepEqual(before.devStatuses, ['processed']);
    assert.equal(before.windowedCount, 10000, 'list 的固定窗口语义保持不变');
    assert.equal(before.windowedHasReview, false, '固定 10000 窗口确实看不到尾部 review.requested（旧实现会造成重复投递）');

    // 崩溃重放：历史标为已处理（长会话正常状态），只把 dev.artifact_ready 回到 pending
    await crashThenRestart(ctx, (db) => {
      db.prepare("UPDATE events SET status='processed' WHERE session_id=? AND tenant_id=? AND type='health.ping'").run(sid, T);
      db.prepare("UPDATE events SET status='pending' WHERE session_id=? AND tenant_id=? AND seq=?").run(sid, T, devSeq);
    });
    const resumed = await resume(ctx.base, sid);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.resumed_events, 1, '只应重放被中断的 dev.artifact_ready，不重跑历史');

    const after = runProbe(probeCode, probeEnv);
    assert.deepEqual(after.reviews, [reviewSeq], `长历史重放后 review.requested 必须仍恰好一条，实际 ${JSON.stringify(after.reviews)}`);
    assert.deepEqual(after.reviewDispatch, [devSeq]);
    assert.deepEqual(after.devStatuses, ['processed']);
    assert.equal(after.windowedHasReview, false);
    assert.equal((await reviews(ctx.base, sid)).reviews.length, 1, '复核记录也不得因重放新增版本');
  });

  await stopBackend(ctx.srv);
  cleanupTempDirs();
  if (failures.length) {
    console.error(`[M9 smoke] 失败 ${failures.length} 项，通过 ${passed} 项：${failures.map((f) => f.name).join(' | ')}`);
    process.exit(1);
  }
  console.log(`[M9 smoke] 全部通过（${passed} 项）`);
}

main().catch(async (err) => {
  console.error('[M9 smoke] 运行失败:', err);
  cleanupTempDirs();
  process.exit(1);
});
