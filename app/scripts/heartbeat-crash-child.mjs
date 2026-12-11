/**
 * 心跳崩溃/重启子进程（由 scripts/smoke-wait-heartbeat.mjs 调用，不要单独跑）。
 *
 * mode=crash   : 注册一个到期心跳 → tick 里 process.exit(1)（真实崩溃：不走任何清理分支，
 *                claim 与 next_run_at 原样留在库里，和进程被 kill 一样）
 * mode=recover : 新进程打开同一 dataRoot（= 重启）→ recoverHeartbeats → 把前后状态写进 JSON
 *
 * 用独立进程而不是 mock，是因为要证明「重启后不会在启动瞬间重跑同一周期」这条只能在
 * 真实进程级崩溃 + 真实重启里观察到。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, dataRoot, tenantId, agentId, outFile] = process.argv.slice(2);
if (!mode || !dataRoot || !tenantId || !agentId || !outFile) {
  console.error('usage: heartbeat-crash-child.mjs <crash|recover> <dataRoot> <tenant> <agent> <outFile>');
  process.exit(64);
}
const appRoot = path.resolve(import.meta.dirname, '..');
const toUrl = (rel) => pathToFileURL(path.join(appRoot, rel)).href;
const writeOut = (payload) => fs.writeFileSync(outFile, JSON.stringify(payload, null, 2));

const { initDb, closeDb, getDb } = await import(toUrl('packages/backend/src/data/db.ts'));
const { ensureTenant } = await import(toUrl('packages/backend/src/data/tenant.ts'));
const hb = await import(toUrl('packages/backend/src/runtime/heartbeat-service.ts'));

initDb(dataRoot);
ensureTenant(dataRoot, tenantId);
const createdAt = new Date().toISOString();
getDb().sqlite.prepare(`
  INSERT OR IGNORE INTO agents
    (id, tenant_id, name, name_key, role, status, autonomy, memory_scope, created_by, created_at, updated_at)
  VALUES (?, ?, '崩溃子进程 Agent', ?, 'tester', 'active', 'low', 'agent', 'smoke', ?, ?)
`).run(agentId, tenantId, `crash_${agentId}`, createdAt, createdAt);

const row = (heartbeatId) => getDb().sqlite.prepare(
  'SELECT * FROM heartbeats WHERE id = ? AND tenant_id = ?',
).get(heartbeatId, tenantId);
const audits = (heartbeatId, action) => getDb().sqlite.prepare(`
  SELECT actor_type, actor_id, action, entity_id, summary, detail, created_at FROM audit_log
  WHERE tenant_id = ? AND entity_id = ? AND action = ?
  ORDER BY id ASC
`).all(tenantId, heartbeatId, action);
const events = (kind) => getDb().sqlite.prepare(`
  SELECT kind, payload FROM platform_events WHERE tenant_id = ? AND kind = ? ORDER BY id ASC
`).all(tenantId, kind);

const heartbeatIdFrom = () => String(
  getDb().sqlite.prepare('SELECT id FROM heartbeats WHERE tenant_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(tenantId)?.id ?? '',
);

if (mode === 'crash') {
  const registered = hb.registerHeartbeat({
    tenantId, agentId, intervalMin: 5, action: '崩溃子进程心跳',
    now: Date.now(), nextRunAt: Date.now() - 1000,
  });
  writeOut({
    heartbeat_id: registered.id,
    pid: process.pid,
    holder: hb.heartbeatHolderId(),
    next_run_at: registered.next_run_at,
  });
  // trigger 里直接结束进程：claim 已落库（phase=triggered），后续不会执行任何清理代码。
  await hb.tickHeartbeats(Date.now(), () => { process.exit(1); });
  writeOut({ unexpected: 'tick 返回了，但本应崩溃' });
  process.exit(3);
}

if (mode === 'recover') {
  const heartbeatId = heartbeatIdFrom();
  let triggerCalls = 0;
  hb.setHeartbeatTrigger(() => { triggerCalls += 1; });
  const before = row(heartbeatId);
  // 「重启发生在 claim 已过期之后」：用注入的 now（claim 过期 +60s）模拟，不必真的等 10 分钟。
  // 真实崩溃后进程立刻重启时 claim 还有效，会走 busy；崩溃循环的风险恰好在 claim 过期后的那次重启。
  const nowMs = before?.claim_expires_at
    ? Date.parse(before.claim_expires_at) + 60_000
    : Date.now();
  const recoveredAt = new Date(nowMs).toISOString();
  const recovery = await hb.recoverHeartbeats(recoveredAt, 'holder-restart', { triggerTimeoutMs: 1000 });
  const after = row(heartbeatId);
  const second = await hb.recoverHeartbeats(recoveredAt, 'holder-restart', { triggerTimeoutMs: 1000 });
  writeOut({
    heartbeat_id: heartbeatId,
    recovered_at: recoveredAt,
    before,
    after,
    recovery: {
      recovered: recovery.recovered,
      stale_claims: recovery.stale_claims,
      dropped_cycles: recovery.dropped_cycles,
      advanced_next: recovery.advanced_next,
      due: recovery.due,
      ticked: recovery.ticked,
      tick: recovery.tick
        ? {
          due: recovery.tick.due,
          triggered: recovery.tick.triggered,
          recovered: recovery.tick.recovered,
          busy: recovery.tick.busy,
          failed: recovery.tick.failed,
        }
        : null,
    },
    second: { recovered: second.recovered, dropped_cycles: second.dropped_cycles },
    trigger_calls: triggerCalls,
    audits: audits(heartbeatId, 'heartbeat.claim_recovered'),
    events: events('heartbeat.claim_recovered'),
    scheduler: hb.getHeartbeatSchedulerState(),
  });
  hb.stopHeartbeatScheduler();
  closeDb();
  process.exit(0);
}

console.error(`unknown mode: ${mode}`);
process.exit(64);
