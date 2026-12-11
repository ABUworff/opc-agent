/** 等待/心跳关键状态机真实回归；使用临时 SQLite 与确定性时间，不真实等待 5 分钟。 */
import assert from 'node:assert/strict';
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
    { holder: 'holder-crash' }); // 故意不 await：这一次 tick 永远不会结束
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

  // ② 未过期：第二个 tick 仍然 busy，不能被误回收
  let postCrashCalls = 0;
  const busyTick = await hb.tickHeartbeats(crashBase + CLAIM_TTL - 1000,
    () => { postCrashCalls++; }, { holder: 'holder-next' });
  const busyResult = busyTick.results.find((r) => r.heartbeat_id === crashHb.id);
  assert.equal(busyResult.outcome, 'busy', JSON.stringify(busyResult));
  assert.equal(busyResult.reason, 'claim_active');
  assert.equal(busyResult.claim.holder, 'holder-crash');
  assert.equal(busyTick.recovered, 0, '未过期不得回收');
  assert.equal(postCrashCalls, 0, '未过期 claim 不得触发');
  const untouched = hb.getHeartbeat(tenant, crashHb.id);
  assert.equal(untouched.claim.holder, 'holder-crash', '未过期 claim 的持有者不得被改写');
  assert.equal(untouched.claim.expires_at, claimedHb.claim.expires_at, '未过期 claim 的过期时间不得被改写');
  assert.equal(untouched.claim.cycle_at, claimedHb.claim.cycle_at, '未过期 claim 的周期不得被改写');
  assert.equal(claimAudits().length, 0, '未过期不得写回收审计');
  ok('未过期 claim：第二个 tick 仍返回 busy，持有者/过期时间/周期不变且不写回收审计');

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

  // ⑤ 旧库兼容：claim 编码在 last_error 里时按“已触发”回收，不重跑且清掉旧标记
  const legacyBase = Date.parse('2026-12-09T14:00:00.000Z');
  const legacyHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '旧库 claim 兼容冒烟',
    now: legacyBase, nextRunAt: legacyBase,
  });
  sqliteDb.prepare('UPDATE heartbeats SET last_error = ? WHERE id = ?')
    .run(`E_HEARTBEAT_RUNNING:${new Date(legacyBase + CLAIM_TTL).toISOString()}:claim_legacy_probe`, legacyHb.id);
  let legacyCalls = 0;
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

  // ⑥ claim 持久化：重启（关掉并重开 SQLite）后 claim 仍在，且仍能被识别为别人的过期认领
  const restartBase = Date.parse('2026-12-09T15:00:00.000Z');
  const restartHb = hb.registerHeartbeat({
    tenantId: tenant, agentId: agent, intervalMin: 5, action: '重启后 claim 仍在冒烟',
    now: restartBase, nextRunAt: restartBase,
  });
  let restartCrashCalls = 0;
  hb.tickHeartbeats(restartBase, () => { restartCrashCalls++; return new Promise(() => {}); },
    { holder: 'holder-before-restart' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const beforeRestartClaim = hb.getHeartbeat(tenant, restartHb.id).claim;
  assert.equal(beforeRestartClaim.holder, 'holder-before-restart');

  closeDb(); initDb(dataRoot);
  assert.equal(hb.getHeartbeat(tenant, registered.id).runs, 1);
  const afterRestartClaim = hb.getHeartbeat(tenant, restartHb.id).claim;
  assert.ok(afterRestartClaim, 'claim 必须持久化：重启后仍在库里');
  assert.equal(afterRestartClaim.holder, 'holder-before-restart');
  assert.equal(afterRestartClaim.token, beforeRestartClaim.token);
  assert.equal(afterRestartClaim.expires_at, beforeRestartClaim.expires_at);
  assert.equal(afterRestartClaim.phase, 'triggered');
  assert.equal(wait.getWait(tenant, canceled.wait_id).status, 'canceled');
  ok('重启后等待与心跳次数/状态保持；崩溃 claim 的持有者/过期时间/阶段同样持久化');
  hb.stopHeartbeatScheduler(); wait.stopWaitExpiryScheduler();
  console.log(`\n[smoke-wait-heartbeat] ${passed} passed`);
} finally { closeDb(); }
