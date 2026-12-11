/**
 * AC-8 / TR-7.1 等待事件桥真实回归（runtime/wait-bridge.ts）。
 *
 * 覆盖缺口：waits 能持久化/超时/取消/恢复，但平台事件此前没有订阅者把它们交给
 * `resolveMatchingEvent`，于是 wait_for_task / wait_for_agent / wait_for_event 只能等超时。
 *
 * 全部使用真实实现：临时 dataRoot、真实 better-sqlite3、真实 initDb/ensureTenant/createSession、
 * 真实 wait-service、真实 tasks service（task.completed / task.canceled / task.updated 由生产代码发出），
 * agent.run.* 事件按 agent-loop 的真实 payload 形状用真实 emitPlatformEvent 发出。
 * 不加载 registry、不 mock 任何等待逻辑、不 skip/xfail；任何场景失败最终非零退出。
 *
 * 运行：cd ./app\app && node --import tsx scripts/smoke-wait-bridge.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appRoot = path.resolve(import.meta.dirname, '..');
const toUrl = (p) => pathToFileURL(path.join(appRoot, p)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-wait-bridge-'));

const { initDb, closeDb, getDb } = await import(toUrl('packages/backend/src/data/db.ts'));
const { ensureTenant } = await import(toUrl('packages/backend/src/data/tenant.ts'));
const { createSession } = await import(toUrl('packages/backend/src/session/session.ts'));
const { emitPlatformEvent } = await import(toUrl('packages/backend/src/data/platform-repository.ts'));
const wait = await import(toUrl('packages/backend/src/runtime/wait-service.ts'));
const bridge = await import(toUrl('packages/backend/src/runtime/wait-bridge.ts'));
const tasks = await import(toUrl('packages/backend/src/tasks/service.ts'));

initDb(dataRoot);

const RUN = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const tenant = `wb-${RUN}`;
const otherTenant = `wb-other-${RUN}`;
ensureTenant(dataRoot, tenant);
ensureTenant(dataRoot, otherTenant);
const sid = createSession(tenant).session_id;
const otherSid = createSession(otherTenant).session_id;

const agentA = `agent_bridge_a_${RUN}`;
const agentB = `agent_bridge_b_${RUN}`;
const runA1 = `run_a1_${RUN}`;
const runA2 = `run_a2_${RUN}`;
const runA3 = `run_a3_${RUN}`;
const runOther = `run_other_${RUN}`;

const sqlite = () => getDb().sqlite;
const iso = () => new Date().toISOString();

function insertAgent(id, name) {
  const at = iso();
  sqlite().prepare(`
    INSERT INTO agents (id, tenant_id, name, name_key, role, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'developer', 'active', ?, ?)
  `).run(id, tenant, name, name.toLowerCase(), at, at);
}
function insertRun(id, agentId, runStatus, targetTenant = tenant, targetSession = sid) {
  const at = iso();
  sqlite().prepare(`
    INSERT INTO agent_runs
      (id, tenant_id, agent_id, session_id, status, input, state, turn, max_turns, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '{}', '{}', 0, 4, ?, ?)
  `).run(id, targetTenant, agentId, targetSession, runStatus, at, at);
}

insertAgent(agentA, `桥接 A ${RUN}`);
insertAgent(agentB, `桥接 B ${RUN}`);
insertRun(runA1, agentA, 'completed');
insertRun(runA2, agentA, 'failed');
insertRun(runA3, agentB, 'canceled');
insertRun(runOther, agentA, 'completed', otherTenant, otherSid);

let passed = 0;
const failures = [];
/** 关键等待的期望终态；最后统一断言“状态正确 + 恰好投递一次”。 */
const expectations = [];
const ok = (label) => { passed++; console.log(`  ✓ ${label}`); };
const group = async (name, fn) => {
  console.log(`\n[${name}]`);
  try {
    await fn();
  } catch (err) {
    failures.push({ name, err });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof Error && err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
  }
};

/** 真实等待条件成立；超时即失败（不是 skip）。 */
async function until(predicate, label, timeoutMs = 5_000) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`等待条件超时：${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** 让出若干个宏任务，用于“应当什么也不发生”的负向断言。 */
async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const taskCtx = { tenantId: tenant, actor: { type: 'owner', id: 'owner-bridge' }, trustedInternal: true };

const createEventWait = (condition, waitTenant = tenant, sessionId = sid) => wait.createWait({
  tenantId: waitTenant, sessionId, kind: 'event', condition, timeoutMs: 10 * 60_000,
});
const createTaskWait = (taskId) => wait.createWait({
  tenantId: tenant, sessionId: sid, kind: 'task', condition: { task_id: taskId }, timeoutMs: 10 * 60_000,
});
const createAgentWait = (condition, runId = null) => wait.createWait({
  tenantId: tenant, agentId: condition.agent_id, sessionId: sid, runId,
  kind: 'agent', condition, timeoutMs: 10 * 60_000,
});
const statusOf = (waitId, waitTenant = tenant) => wait.getWait(waitTenant, waitId).status;
const recordOf = (waitId) => wait.getWait(tenant, waitId);
const expectTerminal = (waitId, status) => expectations.push({ waitId, status });

// 记录每次 onWaitResolved 投递，用于断言“每个等待恰好一次”。
const deliveries = new Map();
const offDelivery = wait.onWaitResolved((waitId) => {
  deliveries.set(waitId, (deliveries.get(waitId) ?? 0) + 1);
});

// 屏障：桥接器按到达顺序串行处理，因此“屏障等待被唤醒”意味着此前的事件都已处理完。
let barrierSeq = 0;
async function drainBridge(waitTenant = tenant, sessionId = sid) {
  barrierSeq += 1;
  const seq = barrierSeq;
  const barrier = await wait.createWait({
    tenantId: waitTenant, sessionId, kind: 'event',
    condition: { event_kind: 'bridge.barrier', filter: { seq } },
    timeoutMs: 10 * 60_000,
  });
  emitPlatformEvent(waitTenant, 'bridge.barrier', { seq });
  await until(
    () => statusOf(barrier.wait_id, waitTenant) === 'event',
    `屏障事件 ${seq} 未被桥接器处理（桥接器可能已停止）`,
  );
}

const stoppers = [];
const startBridge = (options) => {
  const stop = bridge.startWaitEventBridge(options);
  stoppers.push(stop);
  return stop;
};
const stopAllBridges = () => {
  while (stoppers.length) stoppers.pop()();
};

try {
  // ---------------------------------------------------------------- event 等待
  await group('event 等待：event_kind + filter', async () => {
    const stop = startBridge();
    try {
      const matched = await createEventWait({ event_kind: 'signal.ready', filter: { order_id: 'o-1' } });
      const mismatched = await createEventWait({ event_kind: 'signal.ready', filter: { order_id: 'o-2' } });
      const otherKind = await createEventWait({ event_kind: 'signal.other' });

      emitPlatformEvent(tenant, 'signal.ready', { order_id: 'o-999' });
      await drainBridge();
      assert.equal(statusOf(mismatched.wait_id), 'waiting', '同 kind 不同 filter 不能唤醒');
      assert.equal(statusOf(matched.wait_id), 'waiting', '不匹配的 filter 不能唤醒');

      emitPlatformEvent(tenant, 'signal.ready', { order_id: 'o-1', note: 'payload' });
      await until(() => statusOf(matched.wait_id) !== 'waiting', 'event 等待未被唤醒');
      const record = recordOf(matched.wait_id);
      assert.equal(record.status, 'event');
      assert.deepEqual(record.result, { order_id: 'o-1', note: 'payload' });
      assert.equal(statusOf(otherKind.wait_id), 'waiting', '不同 event_kind 不能唤醒');
      expectTerminal(matched.wait_id, 'event');
      expectTerminal(mismatched.wait_id, 'waiting');
      expectTerminal(otherKind.wait_id, 'waiting');
      ok('event 等待按 event_kind + filter 精确唤醒，结果即事件 payload');
      ok('不匹配 filter / 不同 event_kind 的事件不唤醒');
    } finally {
      stop();
    }
  });

  // ---------------------------------------------------------------- task 等待
  await group('task 等待：真实 tasks service 事件', async () => {
    const stop = startBridge();
    try {
      const done = tasks.createTask(taskCtx, { title: `桥接完成 ${RUN}`, acceptance: '必须有验收' });
      const doneWait = createTaskWait(done.task_id);
      // tasks 服务的 result 列是 TEXT：传字符串，避免 better-sqlite3 绑定对象时报参数错。
      tasks.completeTask(taskCtx, {
        task_id: done.task_id, acceptance: '必须有验收', result: 'delivered=1',
      });
      await until(() => statusOf(doneWait.wait_id) !== 'waiting', 'task.completed 未唤醒等待');
      const doneRecord = recordOf(doneWait.wait_id);
      assert.equal(doneRecord.status, 'completed');
      assert.equal(doneRecord.result.task_id, done.task_id);
      assert.equal(doneRecord.result.status, 'done');
      expectTerminal(doneWait.wait_id, 'completed');
      ok('task.completed → 等待 status=completed，result 为真实 task 事件负载');

      const canceled = tasks.createTask(taskCtx, { title: `桥接取消 ${RUN}` });
      const canceledWait = createTaskWait(canceled.task_id);
      tasks.cancelTask(taskCtx, canceled.task_id);
      await until(() => statusOf(canceledWait.wait_id) !== 'waiting', 'task.canceled 未唤醒等待');
      const canceledRecord = recordOf(canceledWait.wait_id);
      assert.equal(canceledRecord.status, 'canceled');
      assert.equal(canceledRecord.result.status, 'canceled');
      expectTerminal(canceledWait.wait_id, 'canceled');
      ok('task.canceled → 等待 status=canceled（result 为取消事件负载）');

      const pending = tasks.createTask(taskCtx, { title: `桥接进行中 ${RUN}`, acceptance: '完成即可' });
      const pendingWait = createTaskWait(pending.task_id);
      const unrelated = tasks.createTask(taskCtx, { title: `桥接无关 ${RUN}`, acceptance: '完成即可' });
      tasks.updateTask(taskCtx, { task_id: pending.task_id, status: 'doing' });
      tasks.completeTask(taskCtx, { task_id: unrelated.task_id, acceptance: '完成即可' });
      await drainBridge();
      assert.equal(statusOf(pendingWait.wait_id), 'waiting', 'doing 状态或别的任务不能唤醒');
      tasks.completeTask(taskCtx, { task_id: pending.task_id, acceptance: '完成即可' });
      await until(() => statusOf(pendingWait.wait_id) === 'completed', '终态 task 未唤醒');
      expectTerminal(pendingWait.wait_id, 'completed');
      ok('非终态 task.updated 与其他任务的终态事件不唤醒等待');
    } finally {
      stop();
    }
  });

  // ---------------------------------------------------------------- agent 等待
  await group('agent 等待：agent.run.completed/failed/canceled', async () => {
    const stop = startBridge();
    try {
      const byAgent = await createAgentWait({ agent_id: agentA });
      emitPlatformEvent(tenant, 'agent.run.completed', { run_id: runA1, agent_id: agentA });
      await until(() => statusOf(byAgent.wait_id) !== 'waiting', 'agent.run.completed 未唤醒等待');
      const completedRecord = recordOf(byAgent.wait_id);
      assert.equal(completedRecord.status, 'completed');
      assert.equal(completedRecord.result.run_id, runA1);
      assert.equal(completedRecord.result.agent_id, agentA);
      expectTerminal(byAgent.wait_id, 'completed');
      ok('agent.run.completed → 等待 status=completed（只按 agent_id 匹配）');

      const byRun = await createAgentWait({ agent_id: agentA, run_id: runA2 }, runA2);
      // 同一 Agent 的另一个 run 完成不能唤醒 run_id 限定的等待。
      emitPlatformEvent(tenant, 'agent.run.completed', { run_id: runA1, agent_id: agentA });
      await drainBridge();
      assert.equal(statusOf(byRun.wait_id), 'waiting', 'run_id 不匹配不能唤醒');

      // 真实 agent-loop 的 failed payload 只有 run_id + error，没有 agent_id，桥接器需按 run 反查。
      emitPlatformEvent(tenant, 'agent.run.failed', { run_id: runA2, error: 'E_MODEL_UNAVAILABLE' });
      await until(() => statusOf(byRun.wait_id) !== 'waiting', 'agent.run.failed 未唤醒等待');
      const failedRecord = recordOf(byRun.wait_id);
      assert.equal(failedRecord.status, 'canceled', 'failed 按既有 resolutionStatus 归一为 canceled');
      assert.equal(failedRecord.result.status, 'failed');
      assert.equal(failedRecord.result.agent_id, agentA, '缺 agent_id 时按 run 反查补齐');
      expectTerminal(byRun.wait_id, 'canceled');
      ok('agent.run.failed → canceled（缺 agent_id 时按 run 反查），run_id 限定不误唤醒');

      const canceledWait = await createAgentWait({ agent_id: agentB, run_id: runA3 }, runA3);
      emitPlatformEvent(tenant, 'agent.run.canceled', { run_id: runA3, agent_id: agentB });
      await until(() => statusOf(canceledWait.wait_id) !== 'waiting', 'agent.run.canceled 未唤醒');
      assert.equal(statusOf(canceledWait.wait_id), 'canceled');
      expectTerminal(canceledWait.wait_id, 'canceled');
      ok('agent.run.canceled → 等待 status=canceled');
    } finally {
      stop();
    }
  });

  // ---------------------------------------------------------------- 幂等
  await group('重复事件与重复启动', async () => {
    const stop = startBridge();
    const second = startBridge({ replay: true });
    try {
      const dup = await createEventWait({ event_kind: 'signal.dup', filter: { n: 1 } });
      emitPlatformEvent(tenant, 'signal.dup', { n: 1, attempt: 'first' });
      await until(() => statusOf(dup.wait_id) !== 'waiting', 'signal.dup 未唤醒');
      emitPlatformEvent(tenant, 'signal.dup', { n: 1, attempt: 'second' });
      await drainBridge();
      const record = recordOf(dup.wait_id);
      assert.equal(record.status, 'event');
      assert.equal(record.result.attempt, 'first', '重复事件不得覆盖首个终态');
      assert.equal(deliveries.get(dup.wait_id), 1);
      expectTerminal(dup.wait_id, 'event');
      ok('重复事件只终结一次且不覆盖首个终态/结果');

      const dup2 = await createEventWait({ event_kind: 'signal.dup.start', filter: { n: 2 } });
      emitPlatformEvent(tenant, 'signal.dup.start', { n: 2, attempt: 'only' });
      await until(() => statusOf(dup2.wait_id) !== 'waiting', '双桥接未唤醒');
      await drainBridge();
      emitPlatformEvent(tenant, 'signal.dup.start', { n: 2, attempt: 'again' });
      await drainBridge();
      assert.equal(recordOf(dup2.wait_id).result.attempt, 'only');
      assert.equal(deliveries.get(dup2.wait_id), 1, '双桥接不得重复投递');
      expectTerminal(dup2.wait_id, 'event');
      ok('两个桥接并存（含 replay）时每个等待仍只投递一次');
    } finally {
      second();
      stop();
    }
  });

  // ---------------------------------------------------------------- 负向
  await group('无法解析的事件不唤醒、不抛异常', async () => {
    const stop = startBridge();
    try {
      const waiting = await createAgentWait({ agent_id: agentA });
      const eventWaiting = await createEventWait({ event_kind: 'signal.never' });
      // 真实 emit 也能出现缺业务主键/未知 run 的情况：桥接器必须只记录，不让事件总线抛。
      emitPlatformEvent(tenant, 'agent.run.completed', {});
      emitPlatformEvent(tenant, 'agent.run.failed', { run_id: `run_missing_${RUN}` });
      emitPlatformEvent(tenant, 'task.completed', {});
      emitPlatformEvent(tenant, 'task.updated', { status: 'doing' });
      await drainBridge();
      assert.equal(statusOf(waiting.wait_id), 'waiting');
      assert.equal(statusOf(eventWaiting.wait_id), 'waiting');
      ok('缺主键/未知 run 的事件保持 waiting 且 emitPlatformEvent 不抛');
      // eventWaiting 永远不会有匹配事件；该 agent 等待会在 replay 分组被 runA1 的完成事件补唤醒。
      expectTerminal(eventWaiting.wait_id, 'waiting');
    } finally {
      stop();
    }
  });

  // ---------------------------------------------------------------- 跨租户
  await group('租户隔离', async () => {
    const stop = startBridge();
    try {
      const scoped = await createEventWait({ event_kind: 'signal.tenant', filter: { tenant_marker: 'mine' } });
      emitPlatformEvent(otherTenant, 'signal.tenant', { tenant_marker: 'mine' });
      await drainBridge(otherTenant, otherSid);
      assert.equal(statusOf(scoped.wait_id), 'waiting', '其他租户的同名事件不能唤醒');
      emitPlatformEvent(tenant, 'signal.tenant', { tenant_marker: 'mine' });
      await until(() => statusOf(scoped.wait_id) === 'event', '本租户事件未唤醒');
      expectTerminal(scoped.wait_id, 'event');
      ok('同名事件只在自身租户内唤醒等待');
    } finally {
      stop();
    }
  });

  // ---------------------------------------------------------------- stop
  await group('stop 后不再处理', async () => {
    const stop = startBridge();
    try {
      const beforeStop = await createEventWait({ event_kind: 'signal.stop.a' });
      emitPlatformEvent(tenant, 'signal.stop.a', { n: 1 });
      await until(() => statusOf(beforeStop.wait_id) === 'event', 'stop 前事件未处理');
      stop();
      const afterStop = await createEventWait({ event_kind: 'signal.stop.b' });
      emitPlatformEvent(tenant, 'signal.stop.b', { n: 1 });
      await settle();
      assert.equal(statusOf(afterStop.wait_id), 'waiting', 'stop 之后不得再处理事件');
      expectTerminal(beforeStop.wait_id, 'event');
      ok('stop() 取消订阅并停止后续处理，等待保持 waiting');
    } finally {
      stop();
    }
  });

  // ---------------------------------------------------------------- replay
  await group('replay 补唤醒', async () => {
    stopAllBridges();
    // 1) stop 期间错过的事件
    const missedWhileStopped = await createEventWait({ event_kind: 'signal.replay.once' });
    emitPlatformEvent(tenant, 'signal.replay.once', { n: 1 });
    // 2) 完全没有桥接时任务已完成（真实 tasks service）
    const taskDone = tasks.createTask(taskCtx, { title: `replay 任务 ${RUN}`, acceptance: '完成即可' });
    const taskWait = createTaskWait(taskDone.task_id);
    tasks.completeTask(taskCtx, { task_id: taskDone.task_id, acceptance: '完成即可' });
    await settle();
    assert.equal(statusOf(missedWhileStopped.wait_id), 'waiting');
    assert.equal(statusOf(taskWait.wait_id), 'waiting');
    const stillWaiting = wait.listWaits(tenant, { status: 'waiting', kind: 'event' })
      .waits.find((row) => row.id === missedWhileStopped.wait_id);
    assert.ok(stillWaiting, 'stop 后错过的事件不得改变等待状态');
    ok('无桥接运行时事件只落库，等待保持 waiting');

    const stopReplay = startBridge({ replay: true });
    const stopReplayAgain = startBridge({ replay: true });
    try {
      await until(() => statusOf(missedWhileStopped.wait_id) === 'event', 'replay 未补唤醒事件等待');
      await until(() => statusOf(taskWait.wait_id) === 'completed', 'replay 未补唤醒任务等待');
      assert.equal(recordOf(taskWait.wait_id).result.task_id, taskDone.task_id);
      expectTerminal(missedWhileStopped.wait_id, 'event');
      expectTerminal(taskWait.wait_id, 'completed');
      ok('startWaitEventBridge({replay:true}) 按最早 waiting 等待之后回放并补唤醒');

      // 重复启动 + 重复回放不得重复投递。
      await drainBridge();
      await drainBridge();
      assert.equal(deliveries.get(missedWhileStopped.wait_id), 1);
      assert.equal(deliveries.get(taskWait.wait_id), 1);
      ok('重复启动/重复回放对已终结等待不重复投递');
    } finally {
      stopReplayAgain();
      stopReplay();
    }
  });

  // ---------------------------------------------------------------- 投递计数
  await group('onWaitResolved 与终态唯一性', async () => {
    stopAllBridges();
    const rows = sqlite().prepare('SELECT id, status, attempts FROM waits WHERE tenant_id = ?')
      .all(tenant);
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const { waitId, status } of expectations) {
      const row = byId.get(waitId);
      assert.ok(row, `期望的等待不存在：${waitId}`);
      assert.equal(row.status, status, `等待 ${waitId} 终态应为 ${status}`);
      if (status === 'waiting') {
        assert.equal(deliveries.get(waitId), undefined, `未匹配等待 ${waitId} 不应投递`);
      } else {
        assert.equal(deliveries.get(waitId), 1, `等待 ${waitId}(${status}) 必须恰好投递一次`);
        assert.equal(Number(row.attempts), 1, `等待 ${waitId} attempts 应为 1`);
      }
    }
    for (const [waitId, count] of deliveries) {
      assert.equal(count, 1, `等待 ${waitId} 被投递 ${count} 次`);
    }
    const resolvedCount = rows.filter((row) => row.status !== 'waiting').length;
    assert.ok(resolvedCount >= 14, `已终结等待过少：${resolvedCount}`);
    ok(`onWaitResolved 对 ${expectations.length} 条关键等待与全部 ${rows.length} 条记录均恰好投递一次`);
  });

  console.log(`\n[smoke-wait-bridge] ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    throw new Error(`${failures.length} 组失败：${failures.map((f) => f.name).join(', ')}`);
  }
} catch (err) {
  console.error(`\n[smoke-wait-bridge] 失败：${err instanceof Error ? err.stack : String(err)}`);
  process.exitCode = 1;
} finally {
  stopAllBridges();
  offDelivery();
  wait.stopWaitExpiryScheduler();
  closeDb();
  fs.rmSync(dataRoot, { recursive: true, force: true });
}
if (failures.length > 0) process.exitCode = 1;
