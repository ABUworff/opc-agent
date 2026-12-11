/**
 * Task 4 通用审批中心 smoke（禁止 skip/xfail）。
 *
 * 进程内使用临时 dataRoot、真实 better-sqlite3、真实 registry/Ajv/invoke：
 * - 高风险工具经 invoke 挂起且原工具零副作用；requestToolApproval 幂等、脱敏、审计/事件落库
 * - owner 批准、执行 claim 原子抢占一次、completed 后重复 claim 返回原结果
 * - rejected / expired / 重复决定 / 不同决定 / Agent 自批 / 跨租户 / hash 篡改
 * - request_approval 与 approval_status 真实注册、draft-07 输入输出、Agent 自身可见/他人不可见
 * - 关闭并重开 SQLite 后审批与执行结果仍可恢复，重复 claim 不重复产生副作用
 *
 * 运行：npm run smoke:approvals（app 目录）
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const moduleUrl = (relative) => pathToFileURL(path.join(appRoot, relative)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-approvals-smoke-'));
const tenantA = `approval-a-${Date.now()}`;
const tenantB = `approval-b-${Date.now()}`;
const agentA = `agent_approval_a_${Date.now()}`;
const agentB = `agent_approval_b_${Date.now()}`;
const sessionA = `approval-session-a-${Date.now()}`;
const runA = `approval-run-a-${Date.now()}`;
const owner = { type: 'owner', id: 'owner-smoke' };
const admin = { type: 'admin', id: 'admin-smoke' };
const actorA = { type: 'agent', id: agentA, agent_id: agentA, session_id: sessionA };

let passed = 0;
function ok(label) {
  passed++;
  console.log(`  ✓ ${label}`);
}
async function rejectsCode(fn, code, label) {
  let thrown;
  try { await fn(); } catch (err) { thrown = err; }
  assert.ok(thrown, `${label}：应抛出 ${code}，实际未抛错`);
  assert.equal(thrown.code ?? String(thrown.message).split(':')[0], code,
    `${label}：期望 ${code}，实际 ${thrown.code ?? thrown.message}`);
  ok(label);
  return thrown;
}
function expectInvokeError(result, code, label) {
  assert.equal(result.ok, false, `${label}：invoke 应失败`);
  assert.equal(result.error.code, code, `${label}：${JSON.stringify(result.error)}`);
  ok(label);
  return result;
}

const db = await import(moduleUrl('packages/backend/src/data/db.ts'));
const tenant = await import(moduleUrl('packages/backend/src/data/tenant.ts'));
const registry = await import(moduleUrl('packages/backend/src/tools/registry.ts'));
const invokeModule = await import(moduleUrl('packages/backend/src/tools/invoke.ts'));
const service = await import(moduleUrl('packages/backend/src/approvals/approval-service.ts'));
const repository = await import(moduleUrl('packages/backend/src/data/platform-repository.ts'));

db.initDb(dataRoot);
tenant.ensureTenant(dataRoot, tenantA);
tenant.ensureTenant(dataRoot, tenantB);
const now = new Date().toISOString();
const insertAgent = db.getDb().sqlite.prepare(`
  INSERT INTO agents (id, tenant_id, name, name_key, role, status, autonomy, memory_scope,
                      created_by, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'tester', 'active', 'low', 'agent', 'smoke', ?, ?)
`);
insertAgent.run(agentA, tenantA, '审批测试 A', 'approval_a', now, now);
insertAgent.run(agentB, tenantA, '审批测试 B', 'approval_b', now, now);
const grant = db.getDb().sqlite.prepare(`
  INSERT INTO tool_grants (tenant_id, agent_id, tool_name, allowed, approval_required,
                           rate_limit_per_minute, conditions, created_at, updated_at)
  VALUES (?, ?, ?, 1, ?, 1000, '{}', ?, ?)
`);
grant.run(tenantA, agentA, 'danger_probe', null, now, now);
grant.run(tenantA, agentA, 'request_approval', 0, now, now);
grant.run(tenantA, agentA, 'approval_status', 0, now, now);
grant.run(tenantA, agentB, 'approval_status', 0, now, now);

await registry.loadTools(path.join(appRoot, 'packages/backend/src/tools'));
assert.ok(registry.getTool('request_approval'));
assert.ok(registry.getTool('approval_status'));

const schema = (properties, required) => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object', properties, required, additionalProperties: false,
});
let sideEffects = 0;
const dangerTool = {
  name: 'danger_probe',
  shard: 'tools',
  tier: 'specific',
  family: 'smoke',
  description: '仅用于验证高风险审批不执行原动作的合成探针',
  inputSchema: schema({
    command: { type: 'string' },
    nested: { type: 'object' },
  }, ['command', 'nested']),
  outputSchema: schema({ executed: { type: 'boolean' } }, ['executed']),
  errors: [],
  retryable: false,
  risk: 'high',
  sideEffects: 'execution',
  idempotent: false,
  approval: 'required',
  rateLimit: { per_minute: 1000, concurrency: 10 },
  timeoutMs: 5000,
  run: async () => { sideEffects++; return { executed: true }; },
};
const baseOpts = {
  sessionId: sessionA,
  tenantId: tenantA,
  tenantDir: path.join(dataRoot, 'tenants', tenantA),
  actor: actorA,
  agentId: agentA,
  runId: runA,
  trustedInternal: false,
  maxRetries: 0,
  backoffMs: 0,
};
const input = { command: 'deploy --prod', nested: { z: 2, a: 1 } };
const canonicalInput = { nested: { a: 1, z: 2 }, command: 'deploy --prod' };

// 1. invoke 高风险路径：登记、不执行、返回 E_APPROVAL_REQUIRED。
const deferred = await invokeModule.invokeTool(dangerTool, input, baseOpts);
expectInvokeError(deferred, 'E_APPROVAL_REQUIRED', '高风险工具经真实 invoke 挂起且未执行');
assert.equal(sideEffects, 0);
const approvalId = deferred.error.message.match(/审批 (approval_[^\s]+)/)?.[1];
assert.ok(approvalId, 'E_APPROVAL_REQUIRED 应携带 approval_id');
let approval = service.getApproval(tenantA, approvalId);
assert.equal(approval.status, 'pending');
assert.equal(approval.action, 'danger_probe');
assert.equal(approval.agent_id, agentA);
assert.equal(approval.session_id, sessionA);
assert.equal(approval.run_id, runA);
assert.equal(approval.risk, 'high');
assert.equal(approval.execution_status, 'not_started');
assert.equal(approval.action_hash, service.approvalActionHash('danger_probe', input));
assert.equal(approval.action_hash, service.approvalActionHash('danger_probe', canonicalInput),
  '对象键顺序不影响动作哈希');
assert.ok(approval.expires_at);
ok('审批绑定 tool+规范化 input+session/run/agent，默认 30 分钟 TTL');

const auditRows = () => db.getDb().sqlite.prepare(`
  SELECT * FROM audit_log WHERE tenant_id = ? AND entity_type = 'approval' AND entity_id = ?
  ORDER BY id ASC
`).all(tenantA, approvalId);
const eventRows = () => db.getDb().sqlite.prepare(`
  SELECT * FROM platform_events WHERE tenant_id = ? AND kind LIKE 'approval.%'
  ORDER BY id ASC
`).all(tenantA);
assert.ok(auditRows().some((r) => r.action === 'approval.requested'));
assert.ok(eventRows().some((r) => r.kind === 'approval.requested'));
ok('requested 同时写 audit_log 与 platform_events');

// 2. 同 run 同动作幂等；不同 run 不串审批；不同 input 不串审批。
const deferredAgain = await invokeModule.invokeTool(dangerTool, {
  nested: { a: 1, z: 2 }, command: 'deploy --prod',
}, baseOpts);
expectInvokeError(deferredAgain, 'E_APPROVAL_REQUIRED', '规范化同动作重复请求仍返回待审批');
assert.match(deferredAgain.error.message, new RegExp(approvalId));
assert.equal(service.listApprovals(tenantA, { action: 'danger_probe' }).total, 1);
ok('同 tenant+agent+run+规范化 input 幂等复用 pending');

const otherRun = await invokeModule.invokeTool(dangerTool, input, { ...baseOpts, runId: `${runA}-other` });
const otherRunId = otherRun.ok ? null : otherRun.error.message.match(/approval_[^\s]+/)?.[0];
assert.ok(otherRunId && otherRunId !== approvalId);
const changedInput = await invokeModule.invokeTool(dangerTool,
  { ...input, command: 'deploy --staging' }, baseOpts);
const changedId = changedInput.ok ? null : changedInput.error.message.match(/approval_[^\s]+/)?.[0];
assert.ok(changedId && changedId !== approvalId && changedId !== otherRunId);
assert.equal(sideEffects, 0);
ok('不同 run 或不同输入生成独立审批，避免串动作');

// 3. 敏感 payload 脱敏，哈希仍绑定原始输入；密钥不进入审批/审计/事件。
const secretInput = {
  command: 'curl',
  nested: { api_key: 'sk-approval-secret-value-1234567890', note: 'plain' },
};
const secretDeferred = await invokeModule.invokeTool(dangerTool, secretInput, {
  ...baseOpts, runId: `${runA}-secret`,
});
const secretId = secretDeferred.ok ? null : secretDeferred.error.message.match(/approval_[^\s]+/)?.[0];
const secretApproval = service.getApproval(tenantA, secretId);
assert.equal(secretApproval.payload.nested.api_key, '[REDACTED:SECRET_FIELD]');
assert.equal(secretApproval.action_hash, service.approvalActionHash('danger_probe', secretInput));
const allStored = JSON.stringify({
  approval: secretApproval,
  audit: db.getDb().sqlite.prepare('SELECT * FROM audit_log WHERE tenant_id = ?').all(tenantA),
  events: eventRows(),
});
assert.equal(allStored.includes('sk-approval-secret-value-1234567890'), false);
ok('payload 脱敏且 action_hash 绑定原始动作，密钥不进入审批/审计/事件');

// 4. Agent 不得自批；跨租户不可读/不可决定。
await rejectsCode(
  () => service.decideApproval(tenantA, approvalId, actorA, 'approved'),
  'E_APPROVAL_FORBIDDEN', 'Agent 自批被拒绝',
);
await rejectsCode(
  () => service.getApproval(tenantB, approvalId),
  'E_APPROVAL_NOT_FOUND', '跨租户读取统一返回不存在',
);
await rejectsCode(
  () => service.decideApproval(tenantB, approvalId, owner, 'approved'),
  'E_APPROVAL_NOT_FOUND', '跨租户决定被拒绝',
);
assert.equal(service.getApproval(tenantA, approvalId).status, 'pending');

// 5. hash 篡改拒绝决定；正确 hash 后 owner 批准。
await rejectsCode(
  () => service.decideApproval(tenantA, approvalId, owner, 'approved', null, crypto.createHash('sha256').update('tampered').digest('hex')),
  'E_APPROVAL_HASH_MISMATCH', 'expectedHash 被篡改时不能批准',
);
const decided = service.decideApproval(tenantA, approvalId, owner, 'approved', '同意发布', approval.action_hash);
assert.equal(decided.status, 'approved');
assert.equal(decided.decided_by, owner.id);
assert.equal(decided.decision_reason, '同意发布');
assert.ok(decided.decided_at);
const auditAfterDecision = auditRows().filter((r) => r.action === 'approval.approved');
assert.equal(auditAfterDecision.length, 1);
assert.equal(auditAfterDecision[0].actor_id, owner.id);
assert.ok(eventRows().some((r) => r.kind === 'approval.decided'));
ok('owner 按 expectedHash 批准，决定者/时间/理由/摘要写入审计与事件');

// 6. 重复决定：相同结果 noop；不同结果 E_APPROVAL_DECIDED。
const repeated = service.decideApproval(tenantA, approvalId, owner, 'approved', '重复批准');
assert.equal(repeated.noop, true);
assert.equal(auditRows().filter((r) => r.action === 'approval.approved').length, 1);
await rejectsCode(
  () => service.decideApproval(tenantA, approvalId, admin, 'rejected', '改变决定'),
  'E_APPROVAL_DECIDED', '批准后不能改为拒绝',
);
ok('相同重复决定幂等 noop，不同决定返回 E_APPROVAL_DECIDED');

// 7. claim 原子一次；running busy；completed duplicate 返回结果。
const claimed = service.claimApprovalExecution(tenantA, approvalId, approval.action_hash);
assert.equal(claimed.duplicate, false);
assert.equal(claimed.execution_status, 'running');
assert.equal(claimed.approval.payload.command, 'deploy --prod');
assert.equal(claimed.approval.session_id, sessionA);
assert.equal(claimed.approval.run_id, runA);
await rejectsCode(
  () => service.claimApprovalExecution(tenantA, approvalId, approval.action_hash),
  'E_APPROVAL_EXECUTION_BUSY', 'running 时第二个执行者不能认领',
);
await rejectsCode(
  () => service.claimApprovalExecution(tenantA, approvalId, '0'.repeat(64)),
  'E_APPROVAL_HASH_MISMATCH', '执行认领时 action_hash 篡改被拒绝',
);
const completed = service.completeApprovalExecution(tenantA, approvalId, approval.action_hash, {
  executed: true, side_effect_count: 1,
});
assert.equal(completed.execution_status, 'completed');
assert.deepEqual(completed.execution_result, { executed: true, side_effect_count: 1 });
const duplicateClaim = service.claimApprovalExecution(tenantA, approvalId, approval.action_hash);
assert.equal(duplicateClaim.duplicate, true);
assert.deepEqual(duplicateClaim.result, { executed: true, side_effect_count: 1 });
assert.equal(sideEffects, 0, '本测试不直接执行 dangerTool；副作用计数由恢复器模拟');
ok('claim 仅成功一次，completed 后重复 claim 返回 duplicate+result');

// 8. 真实 invoke 携带 approvalId 恢复：同一审批重复 invoke 不绕过 policy 的 completed 检查。
//    invoke 自身负责 claim → run → complete，调用方不再预认领。
const resumeOpts = { ...baseOpts, approvalId };
const resumed = await invokeModule.invokeTool(dangerTool, input, resumeOpts);
expectInvokeError(resumed, 'E_APPROVAL_INVALID', 'completed 审批不能再次经 invoke 执行');
assert.equal(sideEffects, 0);
ok('已完成审批被策略拒绝再次执行，避免重复副作用');

// 8b. 另一个 pending 审批走完整恢复：approve → invoke(approvalId) → 只执行一次。
const executable = service.getApproval(tenantA, otherRunId);
service.decideApproval(tenantA, otherRunId, owner, 'approved', '允许执行', executable.action_hash);
const actualResume = await invokeModule.invokeTool(dangerTool, input, {
  ...baseOpts, runId: `${runA}-other`, approvalId: otherRunId,
});
assert.equal(actualResume.ok, true, JSON.stringify(actualResume));
assert.deepEqual(actualResume.output, { executed: true });
assert.equal(sideEffects, 1);
const actualCompleted = service.getApproval(tenantA, otherRunId);
assert.equal(actualCompleted.execution_status, 'completed');
const actualDuplicate = service.claimApprovalExecution(tenantA, otherRunId, executable.action_hash);
assert.equal(actualDuplicate.duplicate, true);
assert.deepEqual(actualDuplicate.result, { executed: true });
const secondActualResume = await invokeModule.invokeTool(dangerTool, input, {
  ...baseOpts, runId: `${runA}-other`, approvalId: otherRunId,
});
expectInvokeError(secondActualResume, 'E_APPROVAL_INVALID', '恢复完成后再次 invoke 被拒绝');
assert.equal(sideEffects, 1);
ok('approve→claim→真实 invoke 只产生一次副作用，completed 后重复恢复返回原结果');

// 8c. 并发恢复同一审批：只允许一个执行者，副作用恰好一次（TR-4.2）。
const raceInput = { command: 'deploy --race', nested: { a: 1 } };
const raceRunId = `${runA}-race`;
const racePending = await invokeModule.invokeTool(dangerTool, raceInput, { ...baseOpts, runId: raceRunId });
const raceApprovalId = racePending.error.message.match(/(approval_[A-Za-z0-9_-]+)/)?.[1];
assert.ok(raceApprovalId, `未取到并发审批 id：${racePending.error.message}`);
service.decideApproval(tenantA, raceApprovalId, owner, 'approved', '并发执行');
const [race1, race2] = await Promise.all([
  invokeModule.invokeTool(dangerTool, raceInput, { ...baseOpts, runId: raceRunId, approvalId: raceApprovalId }),
  invokeModule.invokeTool(dangerTool, raceInput, { ...baseOpts, runId: raceRunId, approvalId: raceApprovalId }),
]);
assert.equal([race1, race2].filter((r) => r.ok).length, 1, `并发恢复应恰好一次成功：${JSON.stringify([race1, race2])}`);
assert.equal([race1, race2].filter((r) => !r.ok && r.error.code === 'E_APPROVAL_EXECUTION_BUSY').length, 1,
  `并发恢复另一路应 E_APPROVAL_EXECUTION_BUSY：${JSON.stringify([race1, race2])}`);
assert.equal(sideEffects, 2, '并发恢复总副作用应为 1（加上前一段共 2）');
ok('并发恢复同一审批只执行一次，另一路 E_APPROVAL_EXECUTION_BUSY');

// 8d. 审批不能跨 session 兑换。
const bindInput = { command: 'deploy --bind', nested: { a: 1 } };
const bindRunId = `${runA}-bind`;
const bindPending = await invokeModule.invokeTool(dangerTool, bindInput, { ...baseOpts, runId: bindRunId });
const bindApprovalId = bindPending.error.message.match(/(approval_[A-Za-z0-9_-]+)/)?.[1];
assert.ok(bindApprovalId, `未取到绑定审批 id：${bindPending.error.message}`);
service.decideApproval(tenantA, bindApprovalId, owner, 'approved', '会话绑定测试');
const crossSession = await invokeModule.invokeTool(dangerTool, bindInput, {
  ...baseOpts, sessionId: `${sessionA}-other`, runId: bindRunId, approvalId: bindApprovalId,
});
expectInvokeError(crossSession, 'E_APPROVAL_INVALID', '审批不能跨 session 兑换');

// 8e. 缺省 trustedInternal 默认拒绝：省略 actor/agentId 不再自动获得内部权限。
const anonymous = await invokeModule.invokeTool(dangerTool, input, {
  sessionId: sessionA, tenantId: tenantA, tenantDir: path.join(dataRoot, 'tenants', tenantA), maxRetries: 0,
});
expectInvokeError(anonymous, 'E_AGENT_IDENTITY_REQUIRED', '省略 actor 的调用默认拒绝');

// 9. rejected 分支与重复决定。
const rejectedId = changedId;
service.decideApproval(tenantA, rejectedId, admin, 'rejected', '暂不执行');
const rejectedAgain = service.decideApproval(tenantA, rejectedId, admin, 'rejected');
assert.equal(rejectedAgain.noop, true);
await rejectsCode(
  () => service.claimApprovalExecution(tenantA, rejectedId, service.getApproval(tenantA, rejectedId).action_hash),
  'E_APPROVAL_NOT_APPROVED', 'rejected 审批不能认领执行',
);
const rejectAudit = db.getDb().sqlite.prepare(`
  SELECT COUNT(*) AS n FROM audit_log
  WHERE tenant_id = ? AND entity_id = ? AND action = 'approval.rejected' AND actor_id = ?
`).get(tenantA, rejectedId, admin.id);
assert.equal(rejectAudit.n, 1);
ok('rejected 状态、重复拒绝 noop、禁止执行与审计均正确');

// 10. 过期：短 TTL 真实等待 + expireApprovals 扫描 + 过期后决定/认领。
const expiring = service.requestManualApproval({
  tenantId: tenantA,
  agentId: agentA,
  sessionId: sessionA,
  runId: `${runA}-expiry`,
  actor: actorA,
  action: 'dangerous.expire',
  summary: '等待过期的动作',
  payload: { value: 1 },
  risk: 'high',
  expiresInMs: 1000,
});
await new Promise((resolve) => setTimeout(resolve, 1100));
const expiredList = service.listApprovals(tenantA, { status: 'expired', action: 'dangerous.expire' });
assert.ok(expiredList.total >= 1);
const expired = service.getApproval(tenantA, expiring.approval_id);
assert.equal(expired.status, 'expired');
assert.equal(expired.decided_by, 'system:expiry');
await rejectsCode(
  () => service.decideApproval(tenantA, expiring.approval_id, owner, 'approved'),
  'E_APPROVAL_EXPIRED', '过期后不能再批准',
);
await rejectsCode(
  () => service.claimApprovalExecution(tenantA, expiring.approval_id, expired.action_hash),
  'E_APPROVAL_EXPIRED', '过期后不能认领执行',
);
const secondSweep = service.expireApprovals(tenantA);
assert.equal(secondSweep.approval_ids.includes(expiring.approval_id), false);
ok('TTL 到期自动标记 expired，重复扫描不重复写审计/事件，决定与执行均拒绝');

// 11. request_approval 工具真实 invoke；approval_status 只能查自己或 owner/admin。
const toolOpts = { ...baseOpts, runId: `${runA}-tools` };
const requestedViaTool = await invokeModule.invokeByName('request_approval', {
  action: 'deploy.prod',
  summary: '请求发布生产环境',
  payload: { version: '1.2.3', api_key: 'sk-tool-secret-value-1234567890' },
  risk: 'high',
  expires_in_ms: 60_000,
}, toolOpts);
assert.equal(requestedViaTool.ok, true, JSON.stringify(requestedViaTool));
assert.equal(requestedViaTool.output.status, 'pending');
assert.match(requestedViaTool.output.approval_id, /^approval_/);
const toolApprovalId = requestedViaTool.output.approval_id;
const statusOwn = await invokeModule.invokeByName('approval_status',
  { approval_id: toolApprovalId }, toolOpts);
assert.equal(statusOwn.ok, true, JSON.stringify(statusOwn));
assert.equal(statusOwn.output.approval_id, toolApprovalId);
assert.equal(statusOwn.output.status, 'pending');
assert.equal(Object.hasOwn(statusOwn.output.payload, 'api_key'), false,
  '查询视图必须移除敏感字段，避免 invoke 输出扫描失败');
const statusOther = await invokeModule.invokeByName('approval_status',
  { approval_id: toolApprovalId }, { ...baseOpts, actor: { ...actorA, id: agentB, agent_id: agentB }, agentId: agentB });
expectInvokeError(statusOther, 'E_APPROVAL_NOT_FOUND', '其他 Agent 查询审批被拒绝且不泄漏存在性');
const statusOwner = await invokeModule.invokeByName('approval_status',
  { approval_id: toolApprovalId }, { ...baseOpts, actor: owner, agentId: null, trustedInternal: false });
assert.equal(statusOwner.ok, true, JSON.stringify(statusOwner));
assert.equal(statusOwner.output.approval_id, toolApprovalId);
ok('两个真实工具经 invoke/draft-07 正常工作，Agent 仅能查本人审批，owner 可查本租户');

// 12. 列表分页与跨租户过滤。
const listA = service.listApprovals(tenantA, { limit: 5, offset: 0 });
assert.equal(listA.items.length, 5);
assert.ok(listA.total >= 6, `当前租户审批总数 ${listA.total}`);
assert.ok(listA.approvals.every((a) => a.tenant_id === tenantA));
const listB = service.listApprovals(tenantB);
assert.equal(listB.total, 0);
ok('list/get 强制 tenant 过滤，分页 total/items 正确');

// 13. 关闭并重开真实 SQLite：记录、执行结果、审计与事件仍在；重复恢复返回 duplicate。
const beforeRestart = service.getApproval(tenantA, approvalId);
db.closeDb();
db.initDb(dataRoot);
const afterRestart = service.getApproval(tenantA, approvalId);
assert.equal(afterRestart.status, 'approved');
assert.equal(afterRestart.execution_status, 'completed');
assert.deepEqual(afterRestart.execution_result, beforeRestart.execution_result);
const afterRestartClaim = service.claimApprovalExecution(tenantA, approvalId, afterRestart.action_hash);
assert.equal(afterRestartClaim.duplicate, true);
assert.deepEqual(afterRestartClaim.result, { executed: true, side_effect_count: 1 });
assert.equal(service.getApproval(tenantA, toolApprovalId).status, 'pending');
assert.ok(db.getDb().sqlite.prepare(`
  SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id = ? AND entity_id = ?
`).get(tenantA, approvalId).n >= 4);
ok('重启后审批/结果/审计持久化，重复 claim 仍幂等且不执行副作用');

// 14. 失败执行终态与 hash 绑定。
const failedRequest = service.requestManualApproval({
  tenantId: tenantA, agentId: agentA, sessionId: sessionA, runId: `${runA}-failure`,
  actor: actorA, action: 'danger.fail', summary: '执行失败探针', payload: { x: 1 }, risk: 'high',
});
const failedHash = failedRequest.action_key ? service.getApproval(tenantA, failedRequest.approval_id).action_hash : '';
service.decideApproval(tenantA, failedRequest.approval_id, owner, 'approved');
service.claimApprovalExecution(tenantA, failedRequest.approval_id, failedHash);
const failed = service.failApprovalExecution(tenantA, failedRequest.approval_id, failedHash, 'E_TOOL_FAILED: disk full');
assert.equal(failed.execution_status, 'failed');
assert.equal(failed.execution_result.error, 'E_TOOL_FAILED: disk full');
await rejectsCode(
  () => service.claimApprovalExecution(tenantA, failedRequest.approval_id, failedHash),
  'E_APPROVAL_EXECUTION_FAILED', 'failed 终态不允许自动重放',
);
ok('failApprovalExecution 保存脱敏失败结果并阻止重复执行');

console.log(`\n[approvals] ${passed} 项断言场景全部通过；dataRoot=${dataRoot}`);
db.closeDb();
try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录清理由 OS 兜底 */ }
