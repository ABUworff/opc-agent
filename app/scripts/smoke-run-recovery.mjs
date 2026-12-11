/**
 * AC-5 / AC-6 / TR-5.2 / TR-7.1 可靠性 smoke：run 崩溃恢复、审批续跑持久化、工具循环协议。
 *
 * 真实依赖：better-sqlite3 临时 dataRoot、真实 initDb/ensureTenant、真实 tools registry + invoke、
 * 真实 approvals / wait-service、真实 startAgentRun + 确定性 AgentModel（只替代模型决策，不 mock 业务副作用）。
 * 禁止 skip/xfail：任一断言失败即非零退出。
 *
 * 覆盖：
 * 1) running/queued 崩溃态 → E_RUN_INTERRUPTED；canceling → canceled；waiting 无等待 → E_RUN_WAIT_MISSING
 * 2) waiting + 已终结且已投递等待 → 续跑且只一次；waiting + 未投递等待 → 保持
 * 3) waiting_approval 的 pending / approved / rejected / expired 四分支
 * 4) 旧版 role:'tool' + approval_* 假 tool_call_id 的持久化状态被修复，模型侧不再看到非法协议
 * 5) 重复 tool_call.id（同一回合/跨回合）不因 UNIQUE 打崩 run；崩溃残留调用回填 E_TOOL_CALL_DUPLICATED
 * 6) 循环检测按“连续重复”计数，用工具消息回填后继续，不把整轮打成 failed
 * 7) activeRuns 中的 run 不被误恢复；E_RUN_ALREADY_ACTIVE 不算失败
 * 8) 调度器兜底 fire-and-forget 丢失的审批续跑，且不重复执行
 * 9) closeDb/initDb 后 recoverRuns 仍生效
 *
 * 运行：cd app && node --import tsx scripts/smoke-run-recovery.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appRoot = path.resolve(import.meta.dirname, '..');
const toUrl = (p) => pathToFileURL(path.join(appRoot, p)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-run-recovery-'));

const dbmod = await import(toUrl('packages/backend/src/data/db.ts'));
const tenantMod = await import(toUrl('packages/backend/src/data/tenant.ts'));
const registry = await import(toUrl('packages/backend/src/tools/registry.ts'));
const loop = await import(toUrl('packages/backend/src/runtime/agent-loop.ts'));
const waitService = await import(toUrl('packages/backend/src/runtime/wait-service.ts'));
const approvalService = await import(toUrl('packages/backend/src/approvals/approval-service.ts'));
const sessionMod = await import(toUrl('packages/backend/src/session/session.ts'));

dbmod.initDb(dataRoot);
const stamp = Date.now();
const tenant = `recovery-${stamp}`;
const agentId = `agent_recovery_${stamp}`;
const owner = { type: 'owner', id: 'owner-recovery-smoke' };
tenantMod.ensureTenant(dataRoot, tenant);
await registry.loadTools(path.join(appRoot, 'packages/backend/src/tools'));

let passed = 0;
function ok(label, detail) {
  passed++;
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sqlite = () => dbmod.getDb().sqlite;
const getRun = (id) => sqlite().prepare('SELECT * FROM agent_runs WHERE id=?').get(id);
const getState = (id) => JSON.parse(String(getRun(id).state));

async function waitForRun(runId, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = getRun(runId);
  while (Date.now() < deadline) {
    last = getRun(runId);
    if (last && predicate(last)) return last;
    await sleep(20);
  }
  throw new Error(`run ${runId} 未在 ${timeoutMs}ms 内到达期望状态：${JSON.stringify(last)}`);
}

/* ---------------- 造数/模型辅助（工具与副作用保持真实） ---------------- */

const at = () => new Date().toISOString();
function insertAgent(id, name) {
  sqlite().prepare(`
    INSERT INTO agents (id, tenant_id, name, name_key, role, status, autonomy, memory_scope,
                        created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'tester', 'active', 'low', 'agent', 'smoke', ?, ?)
  `).run(id, tenant, name, name.toLowerCase(), at(), at());
}
function grantAll(names) {
  const stmt = sqlite().prepare(`
    INSERT INTO tool_grants (tenant_id, agent_id, tool_name, allowed, approval_required,
                             rate_limit_per_minute, conditions, created_at, updated_at)
    VALUES (?, ?, ?, 1, NULL, 1000, '{}', ?, ?)
  `);
  for (const name of names) stmt.run(tenant, agentId, name, at(), at());
}
function insertRunRow(input) {
  const sessionId = input.sessionId ?? sessionMod.createSession(tenant).session_id;
  const state = {
    run_id: input.id, status: input.status, turn: input.turn ?? 0,
    messages: input.messages ?? [{ role: 'user', content: '造数运行' }],
    ...(input.pendingApprovals ? { pending_approvals: input.pendingApprovals } : {}),
  };
  sqlite().prepare(`
    INSERT INTO agent_runs (id,tenant_id,agent_id,session_id,status,input,state,turn,max_turns,budget,
                            created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(input.id, tenant, agentId, sessionId, input.status, JSON.stringify({ seeded: true }),
    JSON.stringify(state), state.turn, input.maxTurns ?? 6, 1000, at(), at());
  return { runId: input.id, sessionId };
}
function insertRunCall(runId, idempotencyKey, status, toolName = 'whoami') {
  sqlite().prepare(`
    INSERT INTO agent_run_calls (id,tenant_id,run_id,turn,tool_name,args_hash,idempotency_key,status,started_at)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(`call_row_${Math.random().toString(36).slice(2)}`, tenant, runId, 1, toolName, 'seeded-hash',
    idempotencyKey, status, at());
}
function insertApprovalRow(input) {
  sqlite().prepare(`
    INSERT INTO approvals (id,tenant_id,agent_id,session_id,run_id,action,action_key,action_hash,
                           summary,payload,risk,status,requested_at,expires_at,execution_status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(input.id, tenant, agentId, input.sessionId ?? null, input.runId, input.action,
    `seed-key-${input.id}`, input.actionHash ?? 'seed-hash', '造数审批', '{}', 'high',
    input.status ?? 'pending', at(), input.expiresAt ?? new Date(Date.now() + 30 * 60_000).toISOString(),
    input.executionStatus ?? 'not_started');
}

/** 严格 OpenAI 协议校验：role:'tool' 只能回应真实声明的 tool_call.id，且必须被完整回填。 */
function assertProtocol(messages, label) {
  const declared = new Map();
  const answered = new Map();
  for (const msg of messages) {
    assert.ok(msg && typeof msg === 'object', `${label}: 非法消息 ${JSON.stringify(msg)}`);
    assert.ok(['system', 'user', 'assistant', 'tool'].includes(msg.role), `${label}: 非法 role ${msg.role}`);
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) declared.set(call.id, (declared.get(call.id) ?? 0) + 1);
    }
    if (msg.role === 'tool') {
      assert.ok(msg.tool_call_id, `${label}: tool 消息缺少 tool_call_id`);
      assert.equal(String(msg.tool_call_id).startsWith('approval_'), false,
        `${label}: 出现 role:'tool' + 假 tool_call_id ${msg.tool_call_id}`);
      assert.ok(declared.has(msg.tool_call_id),
        `${label}: tool_call_id ${msg.tool_call_id} 不是任何 assistant tool_call 的真实 id`);
      answered.set(msg.tool_call_id, (answered.get(msg.tool_call_id) ?? 0) + 1);
    }
  }
  for (const [id, count] of declared) {
    assert.ok((answered.get(id) ?? 0) >= count,
      `${label}: tool_call ${id} 未被工具消息回填（严格端点会 400）`);
  }
}

const usage = () => ({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
const toolCall = (id, name, args) => ({
  id, type: 'function',
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) },
});
const assistantCalls = (...calls) => ({
  message: { role: 'assistant', content: null, tool_calls: calls }, usage: usage(),
});
const final = (text) => ({ message: { role: 'assistant', content: text, tool_calls: [] }, usage: usage() });

function scriptedModel(label, turns) {
  const calls = [];
  return {
    identity: `deterministic:${label}`,
    calls,
    async complete(messages) {
      assertProtocol(messages, label);
      calls.push(messages.map((m) => JSON.parse(JSON.stringify(m))));
      const turn = turns[calls.length - 1];
      return turn ?? final(`已完成：${label}`);
    },
  };
}

let recoveryModel = null;
loop.setAgentModelFactory(() => recoveryModel);

insertAgent(agentId, `恢复测试员工${stamp}`);
grantAll(['whoami', 'tool_search', 'wait_for_event', 'create_agent', 'write', 'org.manage']);

const runInput = (model, input = '恢复测试输入', extra = {}) => ({
  tenantId: tenant, agentId, input, model, maxTurns: 8, budget: 1000, ...extra,
});

try {
  /* ============================ 1. 不可续跑的崩溃态 ============================ */
  const crashed = insertRunRow({ id: `run_crashed_${stamp}`, status: 'running' });
  const queuedCrash = insertRunRow({ id: `run_queued_crash_${stamp}`, status: 'queued' });
  const canceling = insertRunRow({ id: `run_canceling_${stamp}`, status: 'canceling' });
  const noWait = insertRunRow({ id: `run_nowait_${stamp}`, status: 'waiting' });

  const first = await loop.recoverRuns();
  const entryOf = (summary, runId) => summary.runs.find((r) => r.run_id === runId);

  const crashedRow = getRun(crashed.runId);
  assert.equal(crashedRow.status, 'failed');
  assert.match(String(crashedRow.error), /^E_RUN_INTERRUPTED:/);
  assert.ok(crashedRow.finished_at, 'failed 必须写 finished_at');
  assert.equal(getState(crashed.runId).status, 'failed');
  assert.equal(entryOf(first, crashed.runId).code, 'E_RUN_INTERRUPTED');
  const crashAudit = sqlite().prepare(`
    SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id=? AND entity_type='agent_run' AND entity_id=?
      AND action='agent.run.interrupted'
  `).get(tenant, crashed.runId).n;
  assert.equal(crashAudit, 1);
  const crashEvent = sqlite().prepare(`
    SELECT payload FROM platform_events WHERE tenant_id=? AND kind='agent.run.failed' AND payload LIKE ?
  `).all(tenant, `%${crashed.runId}%`);
  assert.equal(crashEvent.length, 1);
  assert.equal(JSON.parse(crashEvent[0].payload).recovered, true);
  ok('running 崩溃态 → failed E_RUN_INTERRUPTED + audit + agent.run.failed 事件（不伪造 completed）');

  assert.equal(getRun(queuedCrash.runId).status, 'failed');
  assert.match(String(getRun(queuedCrash.runId).error), /^E_RUN_INTERRUPTED:/);
  ok('queued（入库后未开始执行）崩溃态同样显式 failed，不静默停留');

  assert.equal(getRun(canceling.runId).status, 'canceled');
  assert.equal(entryOf(first, canceling.runId).action, 'canceled');
  assert.ok(getRun(canceling.runId).finished_at);
  ok('canceling → canceled（保留已请求的取消语义）');

  assert.equal(getRun(noWait.runId).status, 'failed');
  assert.match(String(getRun(noWait.runId).error), /^E_RUN_WAIT_MISSING:/);
  assert.equal(entryOf(first, noWait.runId).code, 'E_RUN_WAIT_MISSING');
  ok('waiting 但没有任何等待记录 → failed E_RUN_WAIT_MISSING');

  /* ============================ 2. 幂等：重复 recoverRuns ============================ */
  const beforeAudit = sqlite().prepare('SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id=?').get(tenant).n;
  const beforeEvents = sqlite().prepare('SELECT COUNT(*) AS n FROM platform_events WHERE tenant_id=?').get(tenant).n;
  const second = await loop.recoverRuns();
  assert.equal(second.runs.some((r) => r.run_id === crashed.runId), false, '终态 run 不应再次被扫描');
  const afterAudit = sqlite().prepare('SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id=?').get(tenant).n;
  const afterEvents = sqlite().prepare('SELECT COUNT(*) AS n FROM platform_events WHERE tenant_id=?').get(tenant).n;
  assert.equal(afterAudit, beforeAudit, '重复 recoverRuns 不得重复写审计');
  assert.equal(afterEvents, beforeEvents, '重复 recoverRuns 不得重复发事件');
  assert.equal(getRun(crashed.runId).status, 'failed');
  ok('重复调用 recoverRuns 幂等：不重复写审计/事件/状态');

  /* ==================== 3. waiting + 已终结已投递等待 → 续跑一次 ==================== */
  const waitModel = scriptedModel('wait-create', [
    assistantCalls(toolCall('call-wait-1', 'wait_for_event', { event_kind: 'task.completed', timeout_ms: 60_000 })),
  ]);
  const waitRunQueued = await loop.startAgentRun(runInput(waitModel, '等待任务完成'));
  await waitForRun(waitRunQueued.run_id, (row) => row.status === 'waiting');
  const waitRow = sqlite().prepare('SELECT * FROM waits WHERE run_id=?').get(waitRunQueued.run_id);
  assert.ok(waitRow, 'wait_for_event 应创建持久化等待');
  assert.equal(waitRow.status, 'waiting');

  // 真实 resolveWait 只把等待置终态并把 attempts 置 1；这里模拟“投递成功后、run 状态落库前进程崩溃”。
  const off = waitService.onWaitResolved(async () => { /* 进程已崩溃：不再推进 run */ });
  const resolvedWait = await waitService.resolveWait(tenant, waitRow.id, 'event', {
    kind: 'task.completed', task_id: 'task-seeded-1',
  });
  off();
  assert.equal(resolvedWait.delivery, 'delivered');
  assert.equal(getRun(waitRunQueued.run_id).status, 'waiting');
  assert.equal(sqlite().prepare('SELECT attempts FROM waits WHERE id=?').get(waitRow.id).attempts, 1);

  recoveryModel = scriptedModel('wait-resume', [final('等待结果已处理')]);
  const waitRecovery = await loop.recoverRuns();
  const waitEntry = entryOf(waitRecovery, waitRunQueued.run_id);
  assert.equal(waitEntry.action, 'resumed_wait', JSON.stringify(waitEntry));
  await waitForRun(waitRunQueued.run_id, (row) => row.status === 'completed');
  assert.equal(recoveryModel.calls.length, 1, '等待恢复只能触发一次模型续跑');
  const resumeMessages = recoveryModel.calls[0];
  assert.ok(resumeMessages.some((m) => m.role === 'user' && String(m.content).includes(waitRow.id)),
    '恢复消息应携带 wait_id');
  assert.equal(getState(waitRunQueued.run_id).final_content, '等待结果已处理');

  const againAfterWait = await loop.recoverRuns();
  assert.equal(againAfterWait.runs.some((r) => r.run_id === waitRunQueued.run_id), false);
  assert.equal(recoveryModel.calls.length, 1, '重复 recoverRuns 不得再次续跑');
  assert.equal(sqlite().prepare('SELECT attempts FROM waits WHERE id=?').get(waitRow.id).attempts, 1);
  ok('waiting + 已终结 attempts=1 等待 → 续跑恰好一次，重复扫描不再触发');

  /* ==================== 4. waiting + 未投递等待 → 保持（不抢 wait-service 的投递） ==================== */
  const undeliveredWaitRun = insertRunRow({ id: `run_undelivered_${stamp}`, status: 'waiting' });
  sqlite().prepare(`
    INSERT INTO waits (id,tenant_id,agent_id,session_id,run_id,kind,condition_json,status,timeout_at,
                       resume_token,created_at,attempts,result,resolved_at)
    VALUES (?,?,?,?,?,'event','{}','event',?,?,?,0,? ,?)
  `).run(`wait_undelivered_${stamp}`, tenant, agentId, undeliveredWaitRun.sessionId, undeliveredWaitRun.runId,
    new Date().toISOString(), `wrt_${stamp}_undelivered`, at(), '{"ok":true}', at());
  recoveryModel = scriptedModel('undelivered', [final('不应被调用')]);
  const undeliveredSummary = await loop.recoverRuns();
  assert.equal(entryOf(undeliveredSummary, undeliveredWaitRun.runId).action, 'kept');
  assert.equal(entryOf(undeliveredSummary, undeliveredWaitRun.runId).code, 'E_WAIT_PENDING_DELIVERY');
  assert.equal(getRun(undeliveredWaitRun.runId).status, 'waiting');
  assert.equal(recoveryModel.calls.length, 0);
  // 清理：把它标成已投递，避免后续扫描反复停留在 kept。
  sqlite().prepare('UPDATE waits SET attempts=1 WHERE id=?').run(`wait_undelivered_${stamp}`);
  recoveryModel = scriptedModel('undelivered-2', [final('未投递等待被重投后续跑')]);
  const undeliveredSecond = await loop.recoverRuns();
  assert.equal(entryOf(undeliveredSecond, undeliveredWaitRun.runId).action, 'resumed_wait');
  assert.equal(getRun(undeliveredWaitRun.runId).status, 'completed');
  ok('waiting + 未投递等待 → 先保持（交 wait-service 重投），投递后再续跑');

  /* ============ 4b. 无模型时不假成功：续跑显式 failed E_MODEL_NOT_CONFIGURED ============ */
  const noModelRun = insertRunRow({ id: `run_no_model_${stamp}`, status: 'waiting' });
  sqlite().prepare(`
    INSERT INTO waits (id,tenant_id,agent_id,session_id,run_id,kind,condition_json,status,timeout_at,
                       resume_token,created_at,attempts,result,resolved_at)
    VALUES (?,?,?,?,?,'task','{}','completed',?,?,?,1,? ,?)
  `).run(`wait_no_model_${stamp}`, tenant, agentId, noModelRun.sessionId, noModelRun.runId,
    new Date().toISOString(), `wrt_${stamp}_nomodel`, at(), '{"ok":true}', at());
  loop.setAgentModelFactory(null);
  const noModelSummary = await loop.recoverRuns();
  const noModelEntry = entryOf(noModelSummary, noModelRun.runId);
  assert.equal(noModelEntry.action, 'failed', JSON.stringify(noModelEntry));
  assert.equal(noModelEntry.code, 'E_MODEL_NOT_CONFIGURED');
  assert.equal(getRun(noModelRun.runId).status, 'failed');
  assert.match(String(getRun(noModelRun.runId).error), /^E_MODEL_NOT_CONFIGURED:/);
  assert.ok(sqlite().prepare(
    "SELECT COUNT(*) AS n FROM platform_events WHERE tenant_id=? AND kind='agent.run.failed' AND payload LIKE ?",
  ).get(tenant, `%${noModelRun.runId}%`).n >= 1);
  loop.setAgentModelFactory(() => recoveryModel);
  ok('无模型可续跑时不假成功：显式 failed E_MODEL_NOT_CONFIGURED 并留下事件');

  /* ============================ 5. 审批挂起与四分支 ============================ */
  async function createWaitingApprovalRun(label, agentName) {
    const model = scriptedModel(`approval-${label}`, [
      assistantCalls(toolCall(`call-approval-${label}`, 'create_agent', { name: agentName, role: '测试岗位' })),
    ]);
    const queued = await loop.startAgentRun(runInput(model, `创建员工 ${agentName}`));
    await waitForRun(queued.run_id, (row) => row.status === 'waiting_approval');
    const approval = sqlite().prepare(`
      SELECT * FROM approvals WHERE run_id=? AND tenant_id=? ORDER BY requested_at DESC, rowid DESC LIMIT 1
    `).get(queued.run_id, tenant);
    assert.ok(approval, `${label}: 应生成审批记录`);
    assert.equal(approval.status, 'pending');
    assert.equal(approval.action, 'create_agent');
    return { runId: queued.run_id, approval, model };
  }
  const countAgentsNamed = (name) =>
    sqlite().prepare('SELECT COUNT(*) AS n FROM agents WHERE tenant_id=? AND name=?').get(tenant, name).n;

  // 5.1 pending → 保持
  const pendingCase = await createWaitingApprovalRun('pending', `待批员工${stamp}`);
  recoveryModel = scriptedModel('pending-keep', [final('不应被调用')]);
  const pendingSummary = await loop.recoverRuns();
  assert.equal(entryOf(pendingSummary, pendingCase.runId).action, 'kept');
  assert.equal(entryOf(pendingSummary, pendingCase.runId).code, 'E_APPROVAL_PENDING');
  assert.equal(getRun(pendingCase.runId).status, 'waiting_approval');
  assert.equal(recoveryModel.calls.length, 0);
  ok('waiting_approval + 审批 pending → 保持等待，不提前调模型');

  // 5.2 approved → 续跑，真实工具只执行一次
  const approvedCase = await createWaitingApprovalRun('approved', `已批员工${stamp}`);
  approvalService.decideApproval(tenant, approvedCase.approval.id, owner, 'approved', '同意创建');
  recoveryModel = scriptedModel('approved-resume', [
    assistantCalls(toolCall('call-approval-replay-approved', 'create_agent', { name: `已批员工${stamp}`, role: '测试岗位' })),
    final('员工已创建'),
  ]);
  const approvedSummary = await loop.recoverRuns();
  assert.equal(entryOf(approvedSummary, approvedCase.runId).action, 'resumed_approval');
  await waitForRun(approvedCase.runId, (row) => row.status === 'completed');
  assert.equal(countAgentsNamed(`已批员工${stamp}`), 1, '批准后动作应真实执行且只执行一次');
  assert.equal(approvalService.getApproval(tenant, approvedCase.approval.id).execution_status, 'completed');
  const approvedMessages = recoveryModel.calls[0];
  assert.ok(approvedMessages.some((m) => m.role === 'user' && String(m.content).includes(approvedCase.approval.id)),
    '审批恢复说明应以 user 角色携带 approval id');
  assert.ok(approvedMessages.some((m) => m.role === 'user' && String(m.content).includes('已获得老板批准')));
  assert.equal(recoveryModel.calls.length, 2);

  const approvedAgain = await loop.recoverRuns();
  assert.equal(approvedAgain.runs.some((r) => r.run_id === approvedCase.runId), false);
  assert.equal(countAgentsNamed(`已批员工${stamp}`), 1, '重复恢复不得重复产生副作用');
  ok('waiting_approval + approved → 续跑一次、真实 invoke 只执行一次，恢复消息为 user 角色');

  // 5.3 rejected → 以拒绝语义续跑，被拒动作不再执行
  const rejectedCase = await createWaitingApprovalRun('rejected', `被拒员工${stamp}`);
  approvalService.decideApproval(tenant, rejectedCase.approval.id, owner, 'rejected', '不允许扩编');
  recoveryModel = scriptedModel('rejected-resume', [
    assistantCalls(toolCall('call-approval-replay-rejected', 'create_agent', { name: `被拒员工${stamp}`, role: '测试岗位' })),
    final('已改用其他方式'),
  ]);
  const rejectedSummary = await loop.recoverRuns();
  assert.equal(entryOf(rejectedSummary, rejectedCase.runId).action, 'resumed_approval');
  assert.equal(entryOf(rejectedSummary, rejectedCase.runId).code, 'E_APPROVAL_REJECTED');
  await waitForRun(rejectedCase.runId, (row) => row.status === 'completed');
  assert.equal(countAgentsNamed(`被拒员工${stamp}`), 0, '被拒动作不得执行');
  const rejectedMessages = getState(rejectedCase.runId).messages.filter((m) => m.role === 'tool');
  const rejectedToolMessages = rejectedMessages
    .map((m) => JSON.parse(m.content))
    .filter((body) => body?.error?.code === 'E_APPROVAL_REJECTED');
  assert.ok(rejectedToolMessages.length >= 1, '被拒动作应回填 E_APPROVAL_REJECTED 工具消息');
  assert.ok(recoveryModel.calls[0].some((m) => m.role === 'user' && String(m.content).includes('已被拒绝')));
  ok('waiting_approval + rejected → 拒绝语义续跑，被拒工具不再执行（回填 E_APPROVAL_REJECTED）');

  // 5.4 expired → 以拒绝语义续跑并说明过期
  const expiredCase = await createWaitingApprovalRun('expired', `过期员工${stamp}`);
  sqlite().prepare('UPDATE approvals SET expires_at=? WHERE id=?')
    .run(new Date(Date.now() - 60_000).toISOString(), expiredCase.approval.id);
  const swept = approvalService.expireApprovals(tenant);
  assert.ok(swept.approval_ids.includes(expiredCase.approval.id));
  assert.equal(approvalService.getApproval(tenant, expiredCase.approval.id).status, 'expired');
  recoveryModel = scriptedModel('expired-resume', [
    assistantCalls(toolCall('call-approval-replay-expired', 'create_agent', { name: `过期员工${stamp}`, role: '测试岗位' })),
    final('审批过期，已另议'),
  ]);
  const expiredSummary = await loop.recoverRuns();
  assert.equal(entryOf(expiredSummary, expiredCase.runId).action, 'resumed_approval');
  assert.equal(entryOf(expiredSummary, expiredCase.runId).code, 'E_APPROVAL_EXPIRED');
  await waitForRun(expiredCase.runId, (row) => row.status === 'completed');
  assert.equal(countAgentsNamed(`过期员工${stamp}`), 0, '过期审批对应动作不得执行');
  assert.ok(recoveryModel.calls[0].some((m) => m.role === 'user' && String(m.content).includes('已过期')));
  ok('waiting_approval + expired → 拒绝语义续跑并说明原因，动作不执行');

  // 5.5 没有审批记录 → failed E_RUN_APPROVAL_MISSING
  const approvalMissing = insertRunRow({ id: `run_approval_missing_${stamp}`, status: 'waiting_approval' });
  const missingSummary = await loop.recoverRuns();
  assert.equal(getRun(approvalMissing.runId).status, 'failed');
  assert.match(String(getRun(approvalMissing.runId).error), /^E_RUN_APPROVAL_MISSING:/);
  assert.equal(entryOf(missingSummary, approvalMissing.runId).code, 'E_RUN_APPROVAL_MISSING');
  ok('waiting_approval 但没有任何审批记录 → failed E_RUN_APPROVAL_MISSING');

  /* ========= 6. 旧版 role:'tool' + approval_* 假 tool_call_id 的持久化状态被修复 ========= */
  const legacyRunId = `run_legacy_tool_${stamp}`;
  const legacyApprovalId = `approval_legacy_${stamp}`;
  const legacy = insertRunRow({
    id: legacyRunId,
    status: 'waiting_approval',
    turn: 1,
    pendingApprovals: [legacyApprovalId],
    messages: [
      { role: 'user', content: '查询并继续' },
      {
        role: 'assistant', content: null,
        tool_calls: [toolCall('call-legacy-1', 'whoami', {})],
      },
      { role: 'tool', tool_call_id: 'call-legacy-1', content: '{"ok":true,"output":{"agent_id":"x"}}' },
      // 旧版本写入的非法恢复消息：role:'tool' 却使用审批 id 作为 tool_call_id
      {
        role: 'tool', tool_call_id: legacyApprovalId,
        content: '审批已恢复，请使用 approval_status 查询结果后继续。',
      },
    ],
  });
  insertApprovalRow({
    id: legacyApprovalId, runId: legacyRunId, sessionId: legacy.sessionId,
    action: 'whoami', status: 'approved', executionStatus: 'completed',
  });
  recoveryModel = scriptedModel('legacy-protocol', [final('旧状态已修复并完成')]);
  const legacySummary = await loop.recoverRuns();
  assert.equal(entryOf(legacySummary, legacyRunId).action, 'resumed_approval');
  await waitForRun(legacyRunId, (row) => row.status === 'completed');
  const legacySeen = recoveryModel.calls[0];
  assert.equal(legacySeen.some((m) => m.role === 'tool' && m.tool_call_id === legacyApprovalId), false,
    '模型不得再看到 role:tool + approval_* 假 tool_call_id');
  assert.equal(legacySeen.some((m) => m.role === 'tool' && m.tool_call_id === 'call-legacy-1'), true,
    '真实 tool_call 的回填必须保留');
  const legacyStored = getState(legacyRunId).messages;
  assert.equal(legacyStored.some((m) => m.role === 'tool' && m.tool_call_id === legacyApprovalId), false,
    '非法协议消息不得再写入持久化状态');
  ok('旧版假 tool_call_id 恢复消息被修复：模型与持久化状态都不再出现非法 role:tool 回填');

  /* ==================== 7. 重复 tool_call.id 不打崩整轮 ==================== */
  const dupTarget = path.join(dataRoot, 'tenants', tenant, 'notes', 'dup.txt');
  const dupArgs = { path: dupTarget, content: 'A', mode: 'append' };
  const dupModel = scriptedModel('duplicate-ids', [
    // 同一 assistant 回合内出现两次相同 tool_call.id
    assistantCalls(toolCall('call-dup-1', 'write', dupArgs), toolCall('call-dup-1', 'write', dupArgs)),
    // 跨回合再次重复同一个 tool_call.id
    assistantCalls(toolCall('call-dup-1', 'write', dupArgs)),
    final('重复调用已处理'),
  ]);
  const dupQueued = await loop.startAgentRun(runInput(dupModel, '重复调用测试'));
  await waitForRun(dupQueued.run_id, (row) => row.status === 'completed');
  const dupState = getState(dupQueued.run_id);
  assert.equal(dupState.status, 'completed', JSON.stringify(dupState).slice(0, 500));
  const dupCalls = sqlite().prepare('SELECT * FROM agent_run_calls WHERE run_id=?').all(dupQueued.run_id);
  assert.equal(dupCalls.length, 1, `同一 tool_call.id 只允许一条调用记录：${JSON.stringify(dupCalls)}`);
  assert.equal(dupCalls[0].status, 'succeeded');
  const dupToolMessages = dupState.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
  assert.equal(dupToolMessages.length, 3);
  assert.equal(dupToolMessages[0].ok, true);
  assert.deepEqual(dupToolMessages[1].output, dupToolMessages[0].output, '重复调用应回填已存结果');
  assert.deepEqual(dupToolMessages[2].output, dupToolMessages[0].output, '跨回合重复调用同样回填已存结果');
  assert.equal(dupToolMessages[1].duplicate, true);
  assert.equal(dupToolMessages[2].duplicate, true);
  assert.equal(fs.readFileSync(dupTarget, 'utf8'), 'A', '工具只执行一次');
  ok('同一/跨回合重复 tool_call.id → UNIQUE 不冲突，回填已存结果，工具只执行一次');

  // 7.2 崩溃残留（status=running）的调用 → 回填 E_TOOL_CALL_DUPLICATED 并继续，不 failed
  const crashedCallRun = insertRunRow({ id: `run_crashed_call_${stamp}`, status: 'queued', turn: 0 });
  insertRunCall(crashedCallRun.runId, 'call-crashed-1', 'running');
  const crashedCallModel = scriptedModel('crashed-call', [
    assistantCalls(toolCall('call-crashed-1', 'whoami', {})),
    final('重复调用已跳过'),
  ]);
  const crashedCallState = await loop.executeRun(crashedCallRun.runId, crashedCallModel);
  assert.equal(crashedCallState.status, 'completed', JSON.stringify(crashedCallState).slice(0, 500));
  const dupErrorMessages = crashedCallState.messages
    .filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    .filter((body) => body?.error?.code === 'E_TOOL_CALL_DUPLICATED');
  assert.equal(dupErrorMessages.length, 1, JSON.stringify(crashedCallState.messages));
  assert.equal(
    sqlite().prepare("SELECT COUNT(*) AS n FROM traces WHERE run_id=? AND tool='whoami'").get(crashedCallRun.runId).n,
    0, '重复调用不应真正执行工具',
  );
  ok('崩溃残留的 tool_call（status=running）→ 回填 E_TOOL_CALL_DUPLICATED 后继续，不把整轮打成 failed');

  /* ==================== 8. 循环检测：连续重复 vs 整轮累计 ==================== */
  const loopModel = scriptedModel('loop-consecutive', [
    assistantCalls(toolCall('loop-1', 'whoami', {})),
    assistantCalls(toolCall('loop-2', 'whoami', {})),
    assistantCalls(toolCall('loop-3', 'whoami', {})),
    assistantCalls(toolCall('loop-4', 'whoami', {})),
    assistantCalls(toolCall('loop-5', 'whoami', {})),
    final('循环已收尾'),
  ]);
  const loopQueued = await loop.startAgentRun(runInput(loopModel, '连续重复测试'));
  await waitForRun(loopQueued.run_id, (row) => row.status === 'completed');
  const loopState = getState(loopQueued.run_id);
  const loopBlocked = loopState.messages
    .filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    .filter((body) => body?.error?.code === 'E_TOOL_LOOP_DETECTED');
  assert.equal(loopBlocked.length, 2, JSON.stringify(loopState.messages).slice(0, 800));
  assert.equal(
    sqlite().prepare("SELECT COUNT(*) AS n FROM traces WHERE run_id=? AND tool='whoami'").get(loopQueued.run_id).n,
    3, '连续重复第 4 次才拦截',
  );
  assert.equal(loopState.status, 'completed');
  assert.equal(
    loopState.messages.some((m) => m.role === 'tool' && String(m.content).includes('E_TOAL_LOOP_DETECTED')), false,
    '错误码拼写必须是 E_TOOL_LOOP_DETECTED',
  );
  ok('连续重复第 4 次起以 E_TOOL_LOOP_DETECTED 工具消息回填，run 继续并正常完成');

  const spreadModel = scriptedModel('loop-spread', [
    assistantCalls(toolCall('spread-1', 'whoami', {})),
    assistantCalls(toolCall('spread-2', 'whoami', {})),
    assistantCalls(toolCall('spread-3', 'whoami', {})),
    assistantCalls(toolCall('spread-4', 'tool_search', { keyword: 'whoami' })),
    assistantCalls(toolCall('spread-5', 'whoami', {})),
    assistantCalls(toolCall('spread-6', 'whoami', {})),
    final('分散重复正常完成'),
  ]);
  const spreadQueued = await loop.startAgentRun(runInput(spreadModel, '分散重复测试'));
  await waitForRun(spreadQueued.run_id, (row) => row.status === 'completed');
  const spreadState = getState(spreadQueued.run_id);
  assert.equal(
    spreadState.messages.some((m) => m.role === 'tool' && String(m.content).includes('E_TOOL_LOOP_DETECTED')), false,
    '整轮累计的重复不应被拦',
  );
  assert.equal(
    sqlite().prepare("SELECT COUNT(*) AS n FROM traces WHERE run_id=? AND tool='whoami'").get(spreadQueued.run_id).n,
    5,
  );
  ok('循环检测按“连续重复”计数：同一轮内分散的 5 次 whoami 不被误杀');

  /* ==================== 9. activeRuns 中的 run 不被误恢复 ==================== */
  let activeGateReached = false;
  let releaseActive;
  const activeGate = new Promise((resolve) => { releaseActive = resolve; });
  const activeModel = {
    identity: 'deterministic:active',
    async complete(messages) {
      assertProtocol(messages, 'active');
      activeGateReached = true;
      await activeGate;
      return final('活跃运行完成');
    },
  };
  const activeQueued = await loop.startAgentRun(runInput(activeModel, '活跃运行'));
  await waitForRun(activeQueued.run_id, (row) => row.status === 'running');
  while (!activeGateReached) await sleep(10);
  recoveryModel = scriptedModel('active-guard', [final('不应被调用')]);
  const activeSummary = await loop.recoverRuns();
  const activeEntry = entryOf(activeSummary, activeQueued.run_id);
  assert.ok(activeEntry, '活跃运行应出现在扫描结果中（并标记 skipped）');
  assert.equal(activeEntry.action, 'skipped');
  assert.equal(activeEntry.code, 'E_RUN_ALREADY_ACTIVE');
  assert.equal(getRun(activeQueued.run_id).status, 'running', '活跃运行不得被误判为崩溃');
  assert.equal(recoveryModel.calls.length, 0);
  ok('activeRuns 中的 run 被跳过，不被误恢复成 failed/resumed');

  // 9.2 E_RUN_ALREADY_ACTIVE 不算失败：扫描到 waiting 但执行者正在当前进程持有时跳过并留可查错误码。
  sqlite().prepare('UPDATE agent_runs SET status=? WHERE id=?').run('waiting', activeQueued.run_id);
  waitService.createWait({
    tenantId: tenant, agentId, sessionId: getRun(activeQueued.run_id).session_id,
    runId: activeQueued.run_id, kind: 'event', condition: { event_kind: 'active.probe' }, timeoutMs: 60_000,
  });
  sqlite().prepare("UPDATE waits SET status='event', attempts=1, resolved_at=? WHERE run_id=?")
    .run(at(), activeQueued.run_id);
  recoveryModel = scriptedModel('already-active', [final('不应被调用')]);
  const alreadyActive = await loop.recoverRuns();
  const alreadyActiveEntry = entryOf(alreadyActive, activeQueued.run_id);
  assert.equal(alreadyActiveEntry.action, 'skipped', JSON.stringify(alreadyActiveEntry));
  assert.equal(alreadyActiveEntry.code, 'E_RUN_ALREADY_ACTIVE');
  assert.equal(alreadyActive.errors, 0, 'E_RUN_ALREADY_ACTIVE 不计入失败');
  assert.equal(alreadyActive.failed, 0);
  assert.equal(recoveryModel.calls.length, 0);
  assert.equal(getRun(activeQueued.run_id).status, 'waiting', '跳过恢复不得改写活跃运行的状态');
  releaseActive();
  await waitForRun(activeQueued.run_id, (row) => row.status === 'completed');
  ok('E_RUN_ALREADY_ACTIVE 只记录跳过、不计错误，活跃运行随后自行完成（下一轮再试）');

  /* ==================== 10. 调度器兜底 fire-and-forget 丢失的审批续跑 ==================== */
  const lostCase = await createWaitingApprovalRun('scheduler', `调度员工${stamp}`);
  // 只做决定，不调用 resumeRunAfterApproval（等价于路由里 fire-and-forget 的续跑丢失）。
  approvalService.decideApproval(tenant, lostCase.approval.id, owner, 'approved', '同意（续跑丢失）');
  assert.equal(getRun(lostCase.runId).status, 'waiting_approval');
  recoveryModel = scriptedModel('scheduler-resume', [final('调度器兜底完成')]);
  const stop = loop.startRunRecoveryScheduler(100);
  await waitForRun(lostCase.runId, (row) => row.status === 'completed', 8000);
  assert.equal(countAgentsNamed(`调度员工${stamp}`), 0, '本用例仅验证续跑，不重复执行工具');
  const callsAfterTick = recoveryModel.calls.length;
  assert.equal(callsAfterTick, 1, '调度器只续跑一次');
  await sleep(350);
  assert.equal(recoveryModel.calls.length, callsAfterTick, '调度器重复 tick 不应重复续跑');
  stop();
  await sleep(150);
  ok('RunRecoveryScheduler 兜底丢失的审批续跑，且重复 tick 不重复执行');

  /* ==================== 11. closeDb/initDb 后 recoverRuns 仍生效 ==================== */
  const restartInterrupted = insertRunRow({ id: `run_restart_running_${stamp}`, status: 'running' });
  const restartApprovalCase = await createWaitingApprovalRun('restart', `重启员工${stamp}`);
  approvalService.decideApproval(tenant, restartApprovalCase.approval.id, owner, 'approved', '同意（重启前）');

  const restartWaitModel = scriptedModel('restart-wait-create', [
    assistantCalls(toolCall('call-restart-wait', 'wait_for_event', { event_kind: 'task.completed', timeout_ms: 60_000 })),
  ]);
  const restartWaitQueued = await loop.startAgentRun(runInput(restartWaitModel, '重启前等待'));
  await waitForRun(restartWaitQueued.run_id, (row) => row.status === 'waiting');
  const restartWaitRow = sqlite().prepare('SELECT * FROM waits WHERE run_id=?').get(restartWaitQueued.run_id);
  const offRestart = waitService.onWaitResolved(async () => { /* 崩溃：未推进 run */ });
  await waitService.resolveWait(tenant, restartWaitRow.id, 'event', { kind: 'task.completed' });
  offRestart();
  assert.equal(getRun(restartWaitQueued.run_id).status, 'waiting');

  waitService.stopWaitExpiryScheduler();
  dbmod.closeDb();
  dbmod.initDb(dataRoot);
  assert.equal(dbmod.getDb().dataRoot, dataRoot);

  recoveryModel = scriptedModel('restart-recovery', [final('重启后续跑完成')]);
  const restartSummary = await loop.recoverRuns();
  assert.equal(getRun(restartInterrupted.runId).status, 'failed');
  assert.match(String(getRun(restartInterrupted.runId).error), /^E_RUN_INTERRUPTED:/);
  assert.equal(entryOf(restartSummary, restartApprovalCase.runId).action, 'resumed_approval');
  await waitForRun(restartApprovalCase.runId, (row) => row.status === 'completed');
  assert.equal(entryOf(restartSummary, restartWaitQueued.run_id).action, 'resumed_wait');
  await waitForRun(restartWaitQueued.run_id, (row) => row.status === 'completed');
  ok('closeDb/initDb 后 recoverRuns 仍能恢复（running→failed、approved→续跑、已投递等待→续跑）');

  console.log(`\n[smoke-run-recovery] ${passed} 项断言场景全部通过；dataRoot=${dataRoot}`);
} catch (err) {
  console.error('\n[smoke-run-recovery] FAILED:', err instanceof Error ? err.stack ?? err.message : String(err));
  try { dbmod.closeDb(); } catch { /* 关闭失败不掩盖真实错误 */ }
  process.exitCode = 1;
} finally {
  try { loop.setAgentModelFactory(null); } catch { /* ignore */ }
  try { waitService.stopWaitExpiryScheduler(); } catch { /* ignore */ }
  try { dbmod.closeDb(); } catch { /* ignore */ }
  if (!process.exitCode) {
    try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录由 OS 兜底清理 */ }
  }
}
