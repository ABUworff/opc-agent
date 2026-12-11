/** 等待/心跳关键状态机真实回归；使用临时 SQLite 与确定性时间，不真实等待 5 分钟。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const appRoot = path.resolve(import.meta.dirname, '..');
// 活跃时段断言使用“本地时区”语义；固定进程时区，避免不同机器上的期望值漂移。
// （纯函数还支持注入 utcOffsetMinutes 做完全确定的跨时区断言。）
process.env.TZ = 'Asia/Shanghai';
const toUrl = (p) => pathToFileURL(path.join(appRoot, p)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-wait-hb-'));
const { initDb, closeDb, getDb } = await import(toUrl('packages/backend/src/data/db.ts'));
const { ensureTenant } = await import(toUrl('packages/backend/src/data/tenant.ts'));
const { createSession } = await import(toUrl('packages/backend/src/session/session.ts'));
const wait = await import(toUrl('packages/backend/src/runtime/wait-service.ts'));
const hb = await import(toUrl('packages/backend/src/runtime/heartbeat-service.ts'));
const registryMod = await import(toUrl('packages/backend/src/tools/registry.ts'));
const invokeMod = await import(toUrl('packages/backend/src/tools/invoke.ts'));
initDb(dataRoot);
const tenant = `wh-${Date.now()}`; ensureTenant(dataRoot, tenant);
const agent = `agent_dev_${tenant}`;
const sid = createSession(tenant).session_id;
let passed = 0; const ok = (m) => { passed++; console.log(`  ✓ ${m}`); };
const now = Date.parse('2026-12-09T10:00:00.000Z');
try {
  const created = wait.createWait({ tenantId: tenant, agentId: agent, sessionId: sid, kind: 'event', condition: { task_id: 't1' }, timeoutMs: 60_000, now });
  assert.equal(created.status, 'waiting');
  const again = wait.createWait({ tenantId: tenant, agentId: agent, sessionId: sid, kind: 'event', condition: { task_id: 't1' }, timeoutMs: 60_000, idempotencyKey: 'same', now });
  assert.ok(again.wait_id);
  const resolved = await wait.resolveMatchingEvent(tenant, 'event', { task_id: 't1' }, { ok: true });
  assert.ok(resolved.resolved >= 1, JSON.stringify(resolved));
  const first = await wait.resolveWait(tenant, created.wait_id, 'completed', { ok: true }, created.resume_token);
  assert.equal(first.changed, false); ok('事件匹配后等待终态唯一，重复 resolve 不覆盖');
  const timeout = wait.createWait({ tenantId: tenant, sessionId: sid, kind: 'sleep', condition: {}, timeoutMs: 1000, now });
  const expired = await wait.expireWaits(now + 2000);
  assert.ok(expired.expired >= 1, JSON.stringify(expired));
  const got = wait.getWait(tenant, timeout.wait_id); assert.equal(got.status, 'timeout'); ok('到期扫描将等待持久化为 timeout');
  const canceled = wait.createWait({ tenantId: tenant, sessionId: sid, kind: 'event', condition: { x: 1 }, timeoutMs: 60_000, now });
  await wait.cancelWait(tenant, canceled.wait_id, { type: 'owner', id: 'owner' });
  assert.equal(wait.getWait(tenant, canceled.wait_id).status, 'canceled'); ok('owner 可取消等待且状态持久化');
  assert.throws(() => wait.getWait('other-tenant', canceled.wait_id), /E_WAIT_NOT_FOUND/); ok('跨租户读取等待被拒绝');

  // 生产路径：等待/问答工具必须经统一 invoke 返回，且不能被自身 resume_token 的敏感扫描拦掉。
  await registryMod.loadTools(path.join(appRoot, 'packages/backend/src/tools'));
  const invokeCtx = {
    sessionId: sid, tenantId: tenant, tenantDir: path.join(dataRoot, 'tenants', tenant),
    trustedInternal: true, maxRetries: 0, backoffMs: 0,
  };
  const createdByInvoke = await invokeMod.invokeByName('wait_for_event', { event_kind: 'smoke.wait' }, invokeCtx);
  assert.equal(createdByInvoke.ok, true, JSON.stringify(createdByInvoke));
  assert.equal(createdByInvoke.output.status, 'waiting');
  assert.ok(createdByInvoke.output.resume_token, 'invoke 输出必须包含 resume_token');
  const polledByInvoke = await invokeMod.invokeByName('wait_for_event', {
    event_kind: 'smoke.wait', resume_token: createdByInvoke.output.resume_token,
  }, invokeCtx);
  assert.equal(polledByInvoke.ok, true, JSON.stringify(polledByInvoke));
  assert.equal(polledByInvoke.output.status, 'waiting');
  const asked = await invokeMod.invokeByName('owner_ask', { question: 'smoke：老板答复路径是否可达？' }, invokeCtx);
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(asked.output.status, 'waiting');
  assert.ok(asked.output.resume_token, 'owner_ask 必须返回 resume_token');
  ok('等待/问答工具经统一 invoke 返回 waiting + resume_token（不再被敏感扫描阻断）');

  const registered = hb.registerHeartbeat({ tenantId: tenant, agentId: agent, intervalMin: 5, action: '检查任务', now, maxRuns: 1 });
  assert.equal(registered.runs, 0);
  let triggers = 0;
  const tick1 = await hb.tickHeartbeats(now + 5 * 60_000, async () => { triggers++; });
  assert.ok(tick1.results.some((r) => r.outcome === 'triggered'), JSON.stringify(tick1));
  assert.equal(triggers, 1);
  await hb.tickHeartbeats(now + 5 * 60_000, async () => { triggers++; });
  assert.equal(triggers, 1); ok('到期心跳触发一次，重复 tick/claim 不重入');
  assert.equal(hb.getHeartbeat(tenant, registered.id).enabled, false); ok('max_runs 达到后当次触发即停用心跳');

  const quiet = hb.registerHeartbeat({ tenantId: tenant, agentId: agent, intervalMin: 5, action: '勿扰测试', quietHours: ['00:00-23:59'], now, nextRunAt: now + 5 * 60_000 });
  const qtick = await hb.tickHeartbeats(now + 5 * 60_000, async () => { triggers++; });
  assert.ok(qtick.results.some((r) => r.heartbeat_id === quiet.id && r.outcome === 'skipped'), JSON.stringify(qtick));
  assert.equal(hb.getHeartbeat(tenant, quiet.id).runs, 0); ok('免打扰时段跳过且不增加 runs');
  hb.cancelHeartbeat(tenant, quiet.id, { type: 'owner', id: 'owner' });

  const ownHb = hb.registerHeartbeat({ tenantId: tenant, agentId: agent, intervalMin: 5, action: 'Agent 自停', now });
  const ownCanceled = hb.cancelHeartbeat(tenant, ownHb.id, {
    type: 'agent', id: agent, agent_id: agent, session_id: sid,
  });
  assert.equal(ownCanceled.changed, true, JSON.stringify(ownCanceled));
  assert.equal(hb.getHeartbeat(tenant, ownHb.id).enabled, false);
  ok('Agent 可停用自己的心跳（agents.session_id 为空时不再恒 E_HEARTBEAT_NOT_FOUND）');

  // ---------- 本地时区语义（Task 7 / AC-9 / TR-7.2）----------
  const TZ_CN = 8 * 60;
  const TZ_NY = -5 * 60;
  const at = (iso) => new Date(iso);
  const activeDay = ['09:00-18:00'];
  const night = ['22:00-06:00'];

  // 默认语义 = 本地时间（getHours/getMinutes），不是 UTC
  assert.equal(hb.minuteOfDay(new Date(2026, 11, 9, 8, 59)), 8 * 60 + 59);
  assert.equal(hb.minuteOfDay(new Date(2026, 11, 9, 18, 0)), 18 * 60);
  assert.equal(hb.minuteOfDay(new Date(2026, 11, 9, 12, 34)), 12 * 60 + 34);
  assert.equal(hb.localUtcOffsetMinutes(new Date(2026, 11, 9, 12, 0)), -new Date(2026, 11, 9, 12, 0).getTimezoneOffset());
  assert.equal(hb.isHeartbeatAllowedAt(activeDay, [], new Date(2026, 11, 9, 8, 59)).reason, 'inactive_hours');
  assert.equal(hb.isHeartbeatAllowedAt(activeDay, [], new Date(2026, 11, 9, 9, 0)).allowed, true);
  assert.equal(hb.isHeartbeatAllowedAt(activeDay, [], new Date(2026, 11, 9, 17, 59)).allowed, true);
  assert.equal(hb.isHeartbeatAllowedAt(activeDay, [], new Date(2026, 11, 9, 18, 0)).reason, 'inactive_hours');
  ok('活跃时段按本地时间解释：本地 08:59/18:00 拒绝、09:00/17:59 允许');

  // 注入固定偏移 → 与机器时区无关：UTC+8 与 UTC-5 在同一时刻给出相同边界结论
  const boundaries = [
    ['2026-12-09T00:59:00.000Z', TZ_CN, 8 * 60 + 59, false],
    ['2026-12-09T01:00:00.000Z', TZ_CN, 9 * 60, true],
    ['2026-12-09T09:59:00.000Z', TZ_CN, 17 * 60 + 59, true],
    ['2026-12-09T10:00:00.000Z', TZ_CN, 18 * 60, false],
    ['2026-12-09T13:59:00.000Z', TZ_NY, 8 * 60 + 59, false],
    ['2026-12-09T14:00:00.000Z', TZ_NY, 9 * 60, true],
    ['2026-12-09T22:59:00.000Z', TZ_NY, 17 * 60 + 59, true],
    ['2026-12-09T23:00:00.000Z', TZ_NY, 18 * 60, false],
  ];
  for (const [iso, offset, minute, allowed] of boundaries) {
    assert.equal(hb.minuteOfDay(at(iso), offset), minute, `${iso}@${offset} 分钟数`);
    const state = hb.isHeartbeatAllowedAt(activeDay, [], at(iso), offset);
    assert.equal(state.minute, minute, `${iso}@${offset} 判定分钟数`);
    assert.equal(state.allowed, allowed, `${iso}@${offset} 应${allowed ? '允许' : '拒绝'}`);
    if (!allowed) assert.equal(state.reason, 'inactive_hours');
  }
  ok('09:00-18:00 在固定偏移 UTC+8/UTC-5 下 08:59、09:00、17:59、18:00 边界一致（不依赖机器时区）');

  // 跨午夜 22:00-06:00
  for (const [iso, allowed] of [
    ['2026-12-09T13:59:00.000Z', false],
    ['2026-12-09T14:00:00.000Z', true],
    ['2026-12-09T16:00:00.000Z', true],
    ['2026-12-09T21:59:00.000Z', true],
    ['2026-12-09T22:00:00.000Z', false],
  ]) {
    assert.equal(hb.isHeartbeatAllowedAt(night, [], at(iso), TZ_CN).allowed, allowed, `跨午夜窗口在 ${iso} 判定错误`);
  }
  assert.equal(
    hb.nextAllowedTime(Date.parse('2026-12-09T13:59:00.000Z'), hb.parseWindows(night), [], TZ_CN),
    Date.parse('2026-12-09T14:00:00.000Z'),
  );
  ok('跨午夜 22:00-06:00：21:59 拒绝、22:00/00:00/05:59 允许、06:00 拒绝，nextAllowedTime 落在下一允许分钟');

  // quiet_hours 优先于 active_hours（含完全重叠）
  const inQuiet = hb.isHeartbeatAllowedAt(activeDay, ['12:00-14:00'], at('2026-12-09T04:00:00.000Z'), TZ_CN);
  assert.equal(inQuiet.allowed, false);
  assert.equal(inQuiet.reason, 'quiet_hours');
  assert.equal(hb.isHeartbeatAllowedAt(activeDay, ['12:00-14:00'], at('2026-12-09T05:59:00.000Z'), TZ_CN).reason, 'quiet_hours');
  assert.equal(hb.isHeartbeatAllowedAt(activeDay, ['12:00-14:00'], at('2026-12-09T06:00:00.000Z'), TZ_CN).allowed, true);
  const fullOverlap = hb.isHeartbeatAllowedAt(activeDay, ['09:00-18:00'], at('2026-12-09T02:00:00.000Z'), TZ_CN);
  assert.equal(fullOverlap.allowed, false);
  assert.equal(fullOverlap.reason, 'quiet_hours');
  ok('quiet_hours 与 active_hours 重叠时免打扰优先，重叠结束后恢复允许');

  // tick 级本地边界：08:59 跳过 → 09:00 触发 → 17:59 触发 → 18:00 跳过
  const dayHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '本地 09-18 时段',
    activeHours: activeDay, now, nextRunAt: '2026-12-09T00:55:00.000Z',
  });
  const early = await hb.tickHeartbeats('2026-12-09T00:59:00.000Z', async () => { triggers++; }, { utcOffsetMinutes: TZ_CN });
  const earlyResult = early.results.find((r) => r.heartbeat_id === dayHb.id);
  assert.equal(earlyResult.outcome, 'skipped', JSON.stringify(earlyResult));
  assert.equal(earlyResult.reason, 'inactive_hours');
  assert.equal(hb.getHeartbeat(tenant, dayHb.id).runs, 0);
  assert.equal(hb.getHeartbeat(tenant, dayHb.id).next_run_at, '2026-12-09T01:00:00.000Z');
  const opened = await hb.tickHeartbeats('2026-12-09T01:00:00.000Z', async () => { triggers++; }, { utcOffsetMinutes: TZ_CN });
  assert.ok(opened.results.some((r) => r.heartbeat_id === dayHb.id && r.outcome === 'triggered'), JSON.stringify(opened));
  const setNext = (id, iso) => getDb().sqlite.prepare('UPDATE heartbeats SET next_run_at = ? WHERE id = ?').run(iso, id);
  setNext(dayHb.id, '2026-12-09T09:59:00.000Z');
  const lateTick = await hb.tickHeartbeats('2026-12-09T09:59:00.000Z', async () => { triggers++; }, { utcOffsetMinutes: TZ_CN });
  assert.ok(lateTick.results.some((r) => r.heartbeat_id === dayHb.id && r.outcome === 'triggered'), JSON.stringify(lateTick));
  setNext(dayHb.id, '2026-12-09T10:00:00.000Z');
  const closedTick = await hb.tickHeartbeats('2026-12-09T10:00:00.000Z', async () => { triggers++; }, { utcOffsetMinutes: TZ_CN });
  assert.equal(closedTick.results.find((r) => r.heartbeat_id === dayHb.id).outcome, 'skipped');
  assert.equal(hb.getHeartbeat(tenant, dayHb.id).runs, 2);
  hb.cancelHeartbeat(tenant, dayHb.id, { type: 'owner', id: 'owner' });
  ok('tick 级本地边界：08:59 跳过并把 next_run_at 落到本地 09:00，09:00/17:59 触发，18:00 跳过');

  // tick 级跨午夜
  const nightHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '夜间 22-06 时段',
    activeHours: night, now, nextRunAt: '2026-12-09T13:55:00.000Z',
  });
  const nightSkip = await hb.tickHeartbeats('2026-12-09T13:59:00.000Z', async () => { triggers++; }, { utcOffsetMinutes: TZ_CN });
  assert.equal(nightSkip.results.find((r) => r.heartbeat_id === nightHb.id).outcome, 'skipped');
  assert.equal(hb.getHeartbeat(tenant, nightHb.id).next_run_at, '2026-12-09T14:00:00.000Z');
  const nightRun = await hb.tickHeartbeats('2026-12-09T14:00:00.000Z', async () => { triggers++; }, { utcOffsetMinutes: TZ_CN });
  assert.ok(nightRun.results.some((r) => r.heartbeat_id === nightHb.id && r.outcome === 'triggered'), JSON.stringify(nightRun));
  hb.cancelHeartbeat(tenant, nightHb.id, { type: 'owner', id: 'owner' });
  ok('tick 级跨午夜：21:59 跳过并把 next_run_at 推到 22:00，22:00 真实触发');

  // ---------- 心跳预算只统计“自身触发的运行” ----------
  const budgetHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '预算心跳',
    now, nextRunAt: '2026-12-09T10:05:00.000Z', budget: 0.5,
  });
  const sqliteDb = getDb().sqlite;
  const insertRun = sqliteDb.prepare(`
    INSERT INTO agent_runs (id, tenant_id, agent_id, session_id, status, input, state, turn, max_turns, created_at, updated_at)
    VALUES (?, ?, ?, 'sess-smoke', 'completed', ?, '{}', 1, 8, ?, ?)
  `);
  const insertUsage = sqliteDb.prepare(`
    INSERT INTO budget_usage (tenant_id, agent_id, run_id, session_id, kind, units, cost, detail, at)
    VALUES (?, ?, ?, NULL, 'model_tokens', 100, ?, '{}', ?)
  `);
  // ① 该 Agent 的其他任务历史用量（与心跳无关）
  insertRun.run('run_other_task', tenant, agent, JSON.stringify({ kind: 'agent', prompt: '别的任务' }),
    '2026-12-09T09:00:00.000Z', '2026-12-09T09:00:00.000Z');
  insertUsage.run(tenant, agent, 'run_other_task', 500, '2026-12-09T09:01:00.000Z');
  // ② 另一个心跳触发的用量
  insertRun.run('run_other_hb', tenant, agent, JSON.stringify({ kind: 'heartbeat', heartbeat_id: 'hb_somebody_else' }),
    '2026-12-09T09:10:00.000Z', '2026-12-09T09:10:00.000Z');
  insertUsage.run(tenant, agent, 'run_other_hb', 200, '2026-12-09T09:11:00.000Z');
  // ③ 属于本心跳但早于 heartbeat.created_at 的历史用量
  insertRun.run('run_before_created', tenant, agent, JSON.stringify({ kind: 'heartbeat', heartbeat_id: budgetHb.id }),
    '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  insertUsage.run(tenant, agent, 'run_before_created', 100, '2026-12-01T00:00:00.000Z');
  const ownCost0 = hb.heartbeatBudgetCost({
    tenantId: tenant, heartbeatId: budgetHb.id, agentId: agent,
    since: hb.getHeartbeat(tenant, budgetHb.id).created_at,
  });
  assert.equal(ownCost0, 0);
  const budgetOkTick = await hb.tickHeartbeats('2026-12-09T10:05:00.000Z', async () => { triggers++; });
  const budgetOkResult = budgetOkTick.results.find((r) => r.heartbeat_id === budgetHb.id);
  assert.equal(budgetOkResult.outcome, 'triggered', JSON.stringify(budgetOkResult));
  assert.equal(hb.getHeartbeat(tenant, budgetHb.id).enabled, true);
  ok('其它任务/其它心跳/心跳出现前的历史用量均不计入，预算充足时照常触发（不再被历史账单误停）');

  // ④ 本心跳自身用量超预算 → E_BUDGET_EXHAUSTED 停用，且只写一次
  insertRun.run('run_own_1', tenant, agent, JSON.stringify({ kind: 'heartbeat', heartbeat_id: budgetHb.id }),
    '2026-12-09T10:06:00.000Z', '2026-12-09T10:06:00.000Z');
  insertUsage.run(tenant, agent, 'run_own_1', 0.6, '2026-12-09T10:06:00.000Z');
  const ownCost = hb.heartbeatBudgetCost({
    tenantId: tenant, heartbeatId: budgetHb.id, agentId: agent,
    since: hb.getHeartbeat(tenant, budgetHb.id).created_at,
  });
  assert.ok(Math.abs(ownCost - 0.6) < 1e-9, `自身用量应只有 0.6，实际 ${ownCost}`);
  const exhaustedTick = await hb.tickHeartbeats('2026-12-09T10:10:00.000Z', async () => { triggers++; });
  const exhaustedResult = exhaustedTick.results.find((r) => r.heartbeat_id === budgetHb.id);
  assert.equal(exhaustedResult.outcome, 'disabled', JSON.stringify(exhaustedResult));
  assert.equal(exhaustedResult.reason, 'E_BUDGET_EXHAUSTED');
  assert.equal(hb.getHeartbeat(tenant, budgetHb.id).enabled, false);
  const disabledAuditCount = () => Number(sqliteDb.prepare(`
    SELECT COUNT(*) AS n FROM audit_log
    WHERE tenant_id = ? AND action = 'heartbeat.disabled' AND entity_id = ?
  `).get(tenant, budgetHb.id).n);
  assert.equal(disabledAuditCount(), 1);
  await hb.tickHeartbeats('2026-12-09T10:20:00.000Z', async () => { triggers++; });
  await hb.tickHeartbeats('2026-12-09T10:30:00.000Z', async () => { triggers++; });
  assert.equal(disabledAuditCount(), 1);
  assert.equal(hb.getHeartbeat(tenant, budgetHb.id).enabled, false);
  ok('该心跳自身用量超预算才停用（E_BUDGET_EXHAUSTED），后续 tick 不再重复写停用审计');

  // ---------- 心跳崩溃 claim 回收（可靠性第二批 A）----------
  const CLAIM_TTL = hb.HEARTBEAT_CLAIM_TTL_MS;
  const claimAudits = () => sqliteDb.prepare(`
    SELECT * FROM audit_log
    WHERE tenant_id = ? AND action = 'heartbeat.claim_recovered'
    ORDER BY id ASC
  `).all(tenant);
  const claimEvents = () => sqliteDb.prepare(`
    SELECT * FROM platform_events
    WHERE tenant_id = ? AND kind = 'heartbeat.claim_recovered'
    ORDER BY id ASC
  `).all(tenant);

  // ① 模拟进程在 tick 中崩溃：trigger 永不 resolve，tick 既不成功也不失败，
  //    claim 原样留在库里（真实崩溃时进程被杀，同样不会走到任何清理分支）。
  const crashBase = Date.parse('2026-12-09T12:00:00.000Z');
  const crashHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '崩溃 claim 回收冒烟',
    now: crashBase, nextRunAt: crashBase,
  });
  let crashTriggerCalls = 0;
  hb.tickHeartbeats(crashBase, () => { crashTriggerCalls++; return new Promise(() => {}); },
    { holder: 'holder-crash', triggerTimeoutMs: 0 }); // 故意不 await 且关闭超时：这一次 tick 永远不会结束（进程崩溃的等价形态）
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(crashTriggerCalls, 1, '崩溃前该周期的 trigger 应已调用一次');
  const claimedHb = hb.getHeartbeat(tenant, crashHb.id);
  assert.ok(claimedHb.claim, '崩溃后 claim 必须持久化在库里');
  assert.equal(claimedHb.claim.holder, 'holder-crash', 'claim 必须带持有者标识');
  assert.equal(claimedHb.claim.expires_at, new Date(crashBase + CLAIM_TTL).toISOString(), 'claim 必须带过期时间');
  assert.equal(claimedHb.claim.cycle_at, new Date(crashBase).toISOString(), 'claim 必须记下被消费的周期');
  assert.equal(claimedHb.claim.phase, 'triggered', '触发已开始，阶段必须落库为 triggered');
  assert.equal(claimedHb.claim.token, undefined, '对外 claim 视图不得带执行令牌（否则触发输出敏感扫描）');
  assert.equal(claimedHb.runs, 0, '崩溃的 tick 没有写 runs');
  // claim 必须能从工具契约看到（draft-07 输出校验同时验证 schema 已声明该字段）
  const listWithClaim = await invokeMod.invokeByName('heartbeat_list', { limit: 50 }, {
    sessionId: sid, tenantId: tenant, tenantDir: path.join(dataRoot, 'tenants', tenant),
    trustedInternal: true, agentId: agent, maxRetries: 0,
  });
  assert.equal(listWithClaim.ok, true, JSON.stringify(listWithClaim).slice(0, 400));
  const listedClaim = listWithClaim.output.heartbeats.find((h) => h.id === crashHb.id)?.claim;
  assert.equal(listedClaim.holder, 'holder-crash');
  assert.equal(listedClaim.phase, 'triggered');
  assert.equal(listedClaim.expires_at, new Date(crashBase + CLAIM_TTL).toISOString());
  ok(`崩溃 tick 留下持久化 claim：holder=${claimedHb.claim.holder}、expires_at 与周期/阶段齐全，并经 heartbeat_list 输出契约可见`);

  // ② 未过期：第二个 tick 仍然 busy，不能被误回收；busy 分支必须真的写审计与事件（每个 claim 一次）
  let postCrashCalls = 0;
  const busyTick = await hb.tickHeartbeats(crashBase + CLAIM_TTL - 1000,
    () => { postCrashCalls++; }, { holder: 'holder-next' });
  const busyResult = busyTick.results.find((r) => r.heartbeat_id === crashHb.id);
  assert.equal(busyResult.outcome, 'busy', JSON.stringify(busyResult));
  assert.equal(busyResult.reason, 'claim_active');
  assert.equal(busyResult.claim.holder, 'holder-crash');
  assert.equal(busyTick.recovered, 0, '未过期不得回收');
  assert.equal(postCrashCalls, 0, '未过期 claim 不得触发');
  const busyAudits = () => sqliteDb.prepare(`
    SELECT * FROM audit_log WHERE tenant_id = ? AND entity_id = ? AND action = 'heartbeat.claim_busy' ORDER BY id ASC
  `).all(tenant, crashHb.id);
  const busyEvents = () => sqliteDb.prepare(`
    SELECT * FROM platform_events WHERE tenant_id = ? AND kind = 'heartbeat.claim_busy' ORDER BY id ASC
  `).all(tenant);
  assert.equal(busyAudits().length, 1, 'busy 分支必须写审计（修复前是零痕迹的死代码）');
  assert.equal(busyEvents().length, 1, 'busy 分支必须写平台事件');
  const busyDetail = JSON.parse(busyAudits()[0].detail);
  assert.equal(busyDetail.claim_holder, 'holder-crash');
  assert.equal(busyDetail.observed_by, 'holder-next');
  assert.equal(busyDetail.claim_expires_at, claimedHb.claim.expires_at);
  const busyAgain = await hb.tickHeartbeats(crashBase + CLAIM_TTL - 500,
    () => { postCrashCalls++; }, { holder: 'holder-next' });
  assert.equal(busyAgain.results.find((r) => r.heartbeat_id === crashHb.id).outcome, 'busy');
  assert.equal(busyAudits().length, 1, '同一 claim 令牌的 busy 只记一次，避免 30s 一条噪声');
  assert.equal(busyEvents().length, 1, '同一 claim 令牌的 busy 事件只发一次');
  const untouched = hb.getHeartbeat(tenant, crashHb.id);
  assert.equal(untouched.claim.holder, 'holder-crash', '未过期 claim 的持有者不得被改写');
  assert.equal(untouched.claim.expires_at, claimedHb.claim.expires_at, '未过期 claim 的过期时间不得被改写');
  assert.equal(untouched.claim.cycle_at, claimedHb.claim.cycle_at, '未过期 claim 的周期不得被改写');
  assert.equal(claimAudits().length, 0, '未过期不得写回收审计');
  ok('未过期 claim：第二个 tick 仍返回 busy（写一次 claim_busy 审计与事件），持有者/过期时间/周期不变且不写回收审计');

  // ③ 到期：下一个 tick 回收 → 写审计 → 同一周期只触发一次
  const expireAt = crashBase + CLAIM_TTL + 1000;
  const reclaimTick = await hb.tickHeartbeats(expireAt, () => { postCrashCalls++; }, { holder: 'holder-next' });
  const reclaimResult = reclaimTick.results.find((r) => r.heartbeat_id === crashHb.id);
  assert.equal(reclaimResult.outcome, 'recovered', JSON.stringify(reclaimResult));
  assert.equal(reclaimResult.reason, 'stale_claim_recovered');
  assert.equal(reclaimTick.recovered, 1);
  assert.equal(postCrashCalls, 0, '已触发过的周期回收后不得再触发一次');
  assert.equal(crashTriggerCalls, 1, '同一周期总共只能触发一次');
  const audits = claimAudits();
  assert.equal(audits.length, 1, '一次回收只写一条审计');
  const auditDetail = JSON.parse(audits[0].detail);
  assert.equal(audits[0].entity_type, 'heartbeat');
  assert.equal(audits[0].entity_id, crashHb.id);
  assert.equal(audits[0].actor_id, 'heartbeat-recovery:holder-next', '审计必须能看出是谁回收的');
  assert.equal(auditDetail.reclaimed_by, 'holder-next');
  assert.equal(auditDetail.previous_holder, 'holder-crash', '审计必须记录原持有者');
  assert.equal(auditDetail.claim_ttl_ms, CLAIM_TTL, '审计必须记录超时时长');
  assert.equal(auditDetail.expired_for_ms, 1000);
  assert.equal(auditDetail.claim_expires_at, new Date(crashBase + CLAIM_TTL).toISOString());
  assert.equal(auditDetail.cycle_at, new Date(crashBase).toISOString());
  assert.equal(auditDetail.previous_phase, 'triggered');
  assert.equal(auditDetail.retriggered, false);
  assert.equal(claimEvents().length, 1, '回收同时发一条 platform event');
  const recoveredHb = hb.getHeartbeat(tenant, crashHb.id);
  assert.equal(recoveredHb.claim, undefined, '回收后 claim 列必须清空');
  assert.equal(recoveredHb.runs, 1, '已触发过的周期按已消费记账 runs+1');
  assert.equal(recoveredHb.next_run_at, new Date(expireAt + 5 * 60_000).toISOString());
  const afterReclaim = await hb.tickHeartbeats(expireAt + 1000, () => { postCrashCalls++; }, { holder: 'holder-next' });
  assert.equal(afterReclaim.results.some((r) => r.heartbeat_id === crashHb.id), false, '回收后该周期不再到期');
  assert.equal(crashTriggerCalls, 1);
  ok('到期 claim 被下一个 tick 回收：审计含回收者/原持有者/超时时长/周期/阶段，runs+1，同一周期只触发一次');
  hb.cancelHeartbeat(tenant, crashHb.id, { type: 'owner', id: 'owner' });

  // ④ 崩溃发生在触发之前（phase='started'）：回收后允许补跑一次，且只一次
  const startedBase = Date.parse('2026-12-09T13:00:00.000Z');
  const startedHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '触发前崩溃冒烟',
    now: startedBase, nextRunAt: startedBase,
  });
  sqliteDb.prepare(`
    UPDATE heartbeats SET claim_holder = ?, claim_token = ?, claim_expires_at = ?,
      claim_cycle_at = ?, claim_phase = 'started' WHERE id = ?
  `).run('holder-crash-started', 'claim_started_probe',
    new Date(startedBase + CLAIM_TTL).toISOString(), new Date(startedBase).toISOString(), startedHb.id);
  let startedCalls = 0;
  const retryTick = await hb.tickHeartbeats(startedBase + CLAIM_TTL + 1000,
    () => { startedCalls++; }, { holder: 'holder-next' });
  assert.equal(retryTick.results.find((r) => r.heartbeat_id === startedHb.id).outcome, 'triggered',
    JSON.stringify(retryTick.results));
  assert.equal(startedCalls, 1, '触发前崩溃的周期允许补跑一次');
  const startedAudit = claimAudits().filter((row) => row.entity_id === startedHb.id);
  assert.equal(startedAudit.length, 1);
  assert.equal(JSON.parse(startedAudit[0].detail).retriggered, true);
  assert.equal(JSON.parse(startedAudit[0].detail).previous_phase, 'started');
  await hb.tickHeartbeats(startedBase + CLAIM_TTL + 2000, () => { startedCalls++; }, { holder: 'holder-next' });
  assert.equal(startedCalls, 1, '补跑后同一周期不得再次触发');
  hb.cancelHeartbeat(tenant, startedHb.id, { type: 'owner', id: 'owner' });
  ok('触发前崩溃（phase=started）的周期回收后补跑恰好一次，之后同周期不再触发');

  // ⑤ 旧库兼容 + ① claim 解析（字符串里带 ISO 冒号）：未过期 → busy
  //    修复前 parseClaim 用 indexOf(':') 切在 `2026-12-09T14`，Date.parse 得 NaN，
  //    claim 恒为 null → busy 分支是死代码。这里先用未过期的旧格式 claim 证明解析真的生效。
  const legacyBase = Date.parse('2026-12-09T14:00:00.000Z');
  const legacyHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '旧库 claim 兼容冒烟',
    now: legacyBase, nextRunAt: legacyBase,
  });
  const legacyClaimString = `E_HEARTBEAT_RUNNING:${new Date(legacyBase + CLAIM_TTL).toISOString()}:claim_legacy_probe`;
  sqliteDb.prepare('UPDATE heartbeats SET last_error = ? WHERE id = ?').run(legacyClaimString, legacyHb.id);
  let legacyCalls = 0;
  const legacyBusyTick = await hb.tickHeartbeats(legacyBase + 1000,
    () => { legacyCalls++; }, { holder: 'holder-next' });
  const legacyBusy = legacyBusyTick.results.find((r) => r.heartbeat_id === legacyHb.id);
  assert.equal(legacyBusy.outcome, 'busy', JSON.stringify(legacyBusy));
  assert.equal(legacyBusy.reason, 'claim_active');
  assert.equal(legacyCalls, 0, '未过期旧格式 claim 不得触发');
  const legacyView = hb.getHeartbeat(tenant, legacyHb.id);
  assert.equal(legacyView.claim.holder, 'legacy:last_error', 'ISO 冒号必须切对，否则 claim 视图为空');
  assert.equal(legacyView.claim.expires_at, new Date(legacyBase + CLAIM_TTL).toISOString());
  assert.equal(legacyView.claim.legacy, true);
  ok('旧格式 claim 串里的 ISO 冒号解析正确：未过期 → busy（修复前 indexOf 切错，此分支是死代码）');

  // ⑤b 同一个旧格式 claim 到期后按已触发回收，不重跑且清掉旧标记
  const legacyTick = await hb.tickHeartbeats(legacyBase + CLAIM_TTL + 1000,
    () => { legacyCalls++; }, { holder: 'holder-next' });
  assert.equal(legacyTick.results.find((r) => r.heartbeat_id === legacyHb.id).outcome, 'recovered',
    JSON.stringify(legacyTick.results));
  assert.equal(legacyCalls, 0, '旧库 claim 没有阶段信息时按已触发处理，不重跑');
  const legacyAfter = hb.getHeartbeat(tenant, legacyHb.id);
  assert.equal(legacyAfter.last_error, null, '旧 marker 必须被清掉，不能留成假错误');
  assert.equal(JSON.parse(claimAudits().filter((row) => row.entity_id === legacyHb.id)[0].detail).legacy_claim, true);
  hb.cancelHeartbeat(tenant, legacyHb.id, { type: 'owner', id: 'owner' });
  ok('旧库把 claim 编码在 last_error 时按已触发回收：不重跑、清掉旧标记、审计带 legacy_claim');

  // ⑥ 挂起的 trigger 必须超时，且不能拖住同批其它心跳（修复前 schedulerTick 会永久卡住）
  assert.ok(hb.HEARTBEAT_TRIGGER_TIMEOUT_MS < hb.HEARTBEAT_CLAIM_TTL_MS,
    'trigger 超时必须早于 claim 过期，否则挂住的 tick 会先于回收卡死调度');
  const hangBase = Date.parse('2026-12-09T16:00:00.000Z');
  const hangHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '挂起 trigger 冒烟',
    now: hangBase, nextRunAt: hangBase,
  });
  const peerHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '同批其它心跳',
    now: hangBase, nextRunAt: hangBase,
  });
  let hangCalls = 0;
  let peerCalls = 0;
  const hangStartedAt = Date.now();
  const hangTick = await hb.tickHeartbeats(hangBase, ({ heartbeat }) => {
    if (heartbeat.id === hangHb.id) { hangCalls += 1; return new Promise(() => {}); }
    peerCalls += 1;
  }, { holder: 'holder-timeout', triggerTimeoutMs: 50 });
  const hangElapsed = Date.now() - hangStartedAt;
  const hangResult = hangTick.results.find((r) => r.heartbeat_id === hangHb.id);
  const peerResult = hangTick.results.find((r) => r.heartbeat_id === peerHb.id);
  assert.equal(hangCalls, 1);
  assert.equal(hangResult.outcome, 'failed', JSON.stringify(hangResult));
  assert.equal(hangResult.reason, 'E_HEARTBEAT_TRIGGER_TIMEOUT');
  assert.match(hangResult.error, /^E_HEARTBEAT_TRIGGER_TIMEOUT:/);
  assert.equal(peerResult.outcome, 'triggered', `同批其它心跳必须照常触发：${JSON.stringify(peerResult)}`);
  assert.equal(peerCalls, 1, '挂起的 trigger 不能吞掉同批其它心跳');
  assert.ok(hangElapsed < 3000, `超时后 tick 必须尽快返回，实际 ${hangElapsed}ms`);
  const hangRow = hb.getHeartbeat(tenant, hangHb.id);
  assert.equal(hangRow.claim, undefined, '超时后必须释放 claim，不能留成永久 busy');
  assert.ok(Date.parse(hangRow.next_run_at) > hangBase, '超时也要把 next 推到下一周期');
  const timeoutAudits = sqliteDb.prepare(`
    SELECT * FROM audit_log WHERE tenant_id = ? AND entity_id = ? AND action = 'heartbeat.trigger_timeout'
  `).all(tenant, hangHb.id);
  assert.equal(timeoutAudits.length, 1, 'trigger 超时必须写独立审计（heartbeat.trigger_timeout）');
  assert.equal(JSON.parse(timeoutAudits[0].detail).error, 'E_HEARTBEAT_TRIGGER_TIMEOUT');
  const timeoutEvents = sqliteDb.prepare(`
    SELECT * FROM platform_events WHERE tenant_id = ? AND kind = 'heartbeat.failed' AND payload LIKE ?
  `).all(tenant, `%${hangHb.id}%`);
  assert.ok(timeoutEvents.some((e) => JSON.parse(e.payload).error === 'E_HEARTBEAT_TRIGGER_TIMEOUT'),
    '超时必须发 heartbeat.failed 事件并带 E_HEARTBEAT_TRIGGER_TIMEOUT');
  hb.cancelHeartbeat(tenant, hangHb.id, { type: 'owner', id: 'owner' });
  hb.cancelHeartbeat(tenant, peerHb.id, { type: 'owner', id: 'owner' });
  ok('挂起的 trigger 在 50ms 判超时：释放 claim、写 trigger_timeout 审计与事件、同批其它心跳照常触发');

  // ⑥b 调度器级：挂住的 tick 不再静默（跳过有计数 + 日志），加上超时后调度器能自愈
  const schedDue = Date.now();
  const schedStuck = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '调度器挂起冒烟',
    now: schedDue, nextRunAt: schedDue - 1000,
  });
  const warns = [];
  const originalWarn = console.warn;
  let state1;
  let stateSettled;
  try {
    console.warn = (...args) => { warns.push(args.map(String).join(' ')); };
    hb.setHeartbeatTrigger(() => new Promise(() => {}));
    // 超时 2.5s > 间隔 1s：tick 会在飞行中被下一次间隔撞上，从而验证「跳过有计数 + 有日志」。
    // 超时取 2.5s 而不是默认 5min，是为了让挂住的 tick 在脚本内结束、不留下悬挂定时器。
    hb.startHeartbeatScheduler({ intervalMs: 1000, triggerTimeoutMs: 2500 });
    await new Promise((resolve) => setTimeout(resolve, 2400));
    state1 = hb.getHeartbeatSchedulerState();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    stateSettled = hb.getHeartbeatSchedulerState();
  } finally {
    hb.stopHeartbeatScheduler();
    hb.setHeartbeatTrigger(null);
    console.warn = originalWarn;
  }
  assert.equal(state1.running, true);
  assert.equal(state1.tick_in_flight, true, 'trigger 挂住时 tick 应仍在飞行中');
  assert.ok(state1.in_flight_ms >= 900, `飞行时长应可观测，实际 ${state1.in_flight_ms}ms`);
  assert.ok(state1.skipped_ticks >= 1, '被跳过的 tick 必须计数（修复前是静默 return）');
  assert.ok(warns.some((w) => w.includes('previous tick still running')),
    `调度跳过必须打日志，实际日志：${JSON.stringify(warns.slice(0, 3))}`);
  assert.equal(stateSettled.tick_in_flight, false, 'trigger 超时后 tick 必须结束');
  hb.cancelHeartbeat(tenant, schedStuck.id, { type: 'owner', id: 'owner' });
  ok('调度器：挂住的 tick 有 in_flight/skipped 计数与告警日志，超时后自行结束（不再静默停摆）');

  // ⑥c 同一条路径加上超时后调度器自愈：挂起的 trigger 不会永久卡住后续 tick
  const healDue = Date.now();
  const healHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '调度器自愈冒烟',
    now: healDue, nextRunAt: healDue - 1000,
  });
  const skipsBefore = hb.getHeartbeatSchedulerState().skipped_ticks;
  hb.setHeartbeatTrigger(() => new Promise(() => {}));
  try {
    hb.startHeartbeatScheduler({ intervalMs: 1000, triggerTimeoutMs: 100 });
    await new Promise((resolve) => setTimeout(resolve, 1700));
  } finally {
    const state2 = hb.getHeartbeatSchedulerState();
    hb.stopHeartbeatScheduler();
    hb.setHeartbeatTrigger(null);
    assert.equal(state2.tick_in_flight, false,
      'trigger 超时后 tick 必须结束，调度器不能被一个挂起的 trigger 永久卡住');
    assert.equal(state2.skipped_ticks, skipsBefore, '有超时保护时不应出现「上一 tick 还没结束」的跳过');
  }
  const healRow = hb.getHeartbeat(tenant, healHb.id);
  assert.equal(healRow.claim, undefined, '超时后 claim 必须已释放');
  const healAudit = sqliteDb.prepare(`
    SELECT * FROM audit_log WHERE tenant_id = ? AND entity_id = ? AND action = 'heartbeat.trigger_timeout'
  `).all(tenant, healHb.id);
  assert.equal(healAudit.length, 1, '调度器路径同样要写 trigger_timeout 审计');
  hb.cancelHeartbeat(tenant, healHb.id, { type: 'owner', id: 'owner' });
  ok('调度器：trigger 超时后 tick 正常结束并释放 claim，后续 tick 不再被阻塞');

  // ---------- 工具层：输出显式标注本地时区，且通过 draft-07 输出校验 ----------
  const regInvoke = await invokeMod.invokeByName('heartbeat_register', {
    interval_min: 5, action: 'invoke 注册冒烟', active_hours: ['09:00-18:00'], budget: 0.2,
  }, { ...invokeCtx, agentId: agent });
  assert.equal(regInvoke.ok, true, JSON.stringify(regInvoke).slice(0, 400));
  assert.equal(regInvoke.output.time_zone, 'local');
  assert.deepEqual(regInvoke.output.active_hours, ['09:00-18:00']);
  const listInvoke = await invokeMod.invokeByName('heartbeat_list', { limit: 20 }, { ...invokeCtx, agentId: agent });
  assert.equal(listInvoke.ok, true, JSON.stringify(listInvoke).slice(0, 400));
  assert.ok(listInvoke.output.heartbeats.length >= 1);
  assert.ok(listInvoke.output.heartbeats.every((h) => h.time_zone === 'local'));
  assert.ok(listInvoke.output.items.every((h) => h.time_zone === 'local'));
  hb.cancelHeartbeat(tenant, listInvoke.output.heartbeats.find((h) => h.id === regInvoke.output.heartbeat_id).id,
    { type: 'owner', id: 'owner' });
  ok('heartbeat_register/list 经统一 invoke 通过输出契约，time_zone 恒为 local');

  // ⑦ claim 持久化：重启（关掉并重开 SQLite）后 claim 仍在，且仍能被识别为别人的过期认领
  const restartBase = Date.parse('2026-12-09T15:00:00.000Z');
  const restartHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '重启后 claim 仍在冒烟',
    now: restartBase, nextRunAt: restartBase,
  });
  let restartCrashCalls = 0;
  hb.tickHeartbeats(restartBase, () => { restartCrashCalls++; return new Promise(() => {}); },
    { holder: 'holder-before-restart', triggerTimeoutMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const beforeRestartClaim = hb.getHeartbeat(tenant, restartHb.id).claim;
  assert.equal(beforeRestartClaim.holder, 'holder-before-restart');

  closeDb(); initDb(dataRoot);
  assert.equal(hb.getHeartbeat(tenant, registered.id).runs, 1);
  const afterRestartClaim = hb.getHeartbeat(tenant, restartHb.id).claim;
  assert.ok(afterRestartClaim, 'claim 必须持久化：重启后仍在库里');
  assert.equal(afterRestartClaim.holder, 'holder-before-restart');
  assert.equal(afterRestartClaim.cycle_at, beforeRestartClaim.cycle_at);
  assert.equal(afterRestartClaim.expires_at, beforeRestartClaim.expires_at);
  assert.equal(afterRestartClaim.phase, 'triggered');
  assert.equal(wait.getWait(tenant, canceled.wait_id).status, 'canceled');
  ok('重启后等待与心跳次数/状态保持；崩溃 claim 的持有者/过期时间/阶段同样持久化');

  // ⑧ 真实崩溃 → 真实重启：子进程在 trigger 里 process.exit(1)，另一个新进程执行启动恢复。
  //    这一条只能用真子进程证明：崩溃循环的形态是「启动瞬间重跑同一周期 → 再崩 → 再重启」。
  const crashRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-hb-crash-'));
  try {
    const crashTenant = `hb-crash-${Date.now()}`;
    const crashAgent = `agent_hb_crash_${Date.now()}`;
    const crashOutFile = path.join(crashRoot, 'crash.json');
    const recoverOutFile = path.join(crashRoot, 'recover.json');
    const childScript = path.join(appRoot, 'scripts', 'heartbeat-crash-child.mjs');
    const runChild = (mode, outFile) => spawnSync(
      process.execPath,
      ['--import', 'tsx', childScript, mode, crashRoot, crashTenant, crashAgent, outFile],
      { cwd: appRoot, encoding: 'utf8' },
    );

    const crashRun = runChild('crash', crashOutFile);
    assert.equal(crashRun.status, 1,
      `子进程必须在 trigger 里崩掉（exit 1），实际 status=${crashRun.status} stderr=${(crashRun.stderr ?? '').slice(0, 400)}`);
    const crashInfo = JSON.parse(fs.readFileSync(crashOutFile, 'utf8'));
    assert.match(crashInfo.heartbeat_id, /^hb_/);
    assert.equal(crashInfo.holder.startsWith(`${crashInfo.pid}@`), true,
      'claim 持有者必须带崩溃进程标识（pid@主机#启动时刻）');
    assert.ok(fs.existsSync(crashOutFile));

    const recoverRun = runChild('recover', recoverOutFile);
    assert.equal(recoverRun.status, 0, `重启恢复进程应正常结束：${(recoverRun.stderr ?? '').slice(0, 600)}`);
    const rec = JSON.parse(fs.readFileSync(recoverOutFile, 'utf8'));
    assert.equal(rec.before.claim_holder, crashInfo.holder, '崩溃进程写下的 claim 必须持久化到重启之后');
    assert.equal(rec.before.claim_phase, 'triggered');
    assert.equal(rec.before.next_run_at, crashInfo.next_run_at, '崩溃不应改写 next_run_at');
    assert.equal(rec.recovery.recovered, 1, '重启应回收到这条崩溃 claim');
    assert.equal(rec.recovery.dropped_cycles, 1);
    assert.equal(rec.recovery.advanced_next, 1, '被中断周期必须把 next 推到未来');
    assert.equal(rec.recovery.tick.triggered, 0, '重启不能在启动瞬间重跑被中断的周期');
    assert.equal(rec.trigger_calls, 0, '启动恢复不得触发任何心跳（否则就是崩溃循环）');
    assert.equal(rec.recovery.due, 0, '恢复后该心跳不再到期');
    assert.ok(Date.parse(rec.after.next_run_at) > Date.parse(rec.recovered_at),
      `next_run_at 必须落在恢复时刻之后：${rec.after.next_run_at} vs ${rec.recovered_at}`);
    assert.equal(rec.after.claim_token, null, '恢复后 claim 列必须清空');
    assert.equal(rec.after.runs, 1, '崩溃前已触发过的周期按已消费记账');
    assert.equal(rec.audits.length, 1, '一次重启只写一条回收审计');
    const crashAudit = JSON.parse(rec.audits[0].detail);
    assert.equal(rec.audits[0].actor_id, 'heartbeat-recovery:holder-restart');
    assert.equal(crashAudit.previous_holder, crashInfo.holder, '审计必须记录崩溃进程作为原持有者');
    assert.equal(crashAudit.startup_recovery, true);
    assert.equal(crashAudit.retriggered, false);
    assert.equal(crashAudit.claim_ttl_ms, hb.HEARTBEAT_CLAIM_TTL_MS);
    assert.equal(crashAudit.expired_for_ms, 60_000);
    assert.equal(rec.events.length, 1, '回收同时发一条 platform event');
    assert.equal(rec.second.recovered, 0, '重复恢复不得重复回收或重复写审计');
    ok('真实子进程 process.exit(1) 崩溃后重启：claim 持久化、next 推后、启动不触发（无崩溃循环）、审计含原持有者');
  } finally {
    try { fs.rmSync(crashRoot, { recursive: true, force: true }); } catch { /* OS 兜底 */ }
  }
  hb.stopHeartbeatScheduler(); wait.stopWaitExpiryScheduler();
  console.log(`\n[smoke-wait-heartbeat] ${passed} passed`);
} finally {
  closeDb();
  // crashRoot 已在其内层 finally 清理；这里补主 dataRoot（必须在 closeDb 之后，SQLite 句柄未释放时删目录会失败）。
  try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录清理由 OS 兜底 */ }
}
