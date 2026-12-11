/**
 * CU 权限/急停真实回归：临时 SQLite + 统一 invoke + 真实工具。
 *
 * 覆盖（§19.4-4 CU 截图审批）：权限四级 × 审批门 × 急停 × 执行器来源。
 * - screenshot 按敏感 op 处理：未审批即 E_APPROVAL_REQUIRED，批准后只执行一次，重放被拒；
 * - readonly 下即使 owner 批准也 E_PERMISSION_DENIED（与 click/type 同一套权限判定）；
 * - mock adapter 下批准后仍 E_CU_UNAVAILABLE，绝不返回假截图；
 * - 急停优先：已批准的截图在急停期间被 E_STOPPED 拦截，且不消耗审批（恢复后可执行一次）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const appRoot = path.resolve(import.meta.dirname, '..');
const toUrl = (p) => pathToFileURL(path.join(appRoot, p)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-cu-policy-'));
const { initDb, closeDb, getDb } = await import(toUrl('packages/backend/src/data/db.ts'));
const { ensureTenant } = await import(toUrl('packages/backend/src/data/tenant.ts'));
const { loadTools, getTool } = await import(toUrl('packages/backend/src/tools/registry.ts'));
const { invokeByName } = await import(toUrl('packages/backend/src/tools/invoke.ts'));
const { setSessionPermission, setStopped, isStopped } = await import(toUrl('packages/backend/src/tools/tools/cu-policy.ts'));
const { resetCuAdapter, setCuAdapter } = await import(toUrl('packages/backend/src/tools/tools/cu-adapter.ts'));
const { decideApproval } = await import(toUrl('packages/backend/src/approvals/approval-service.ts'));
initDb(dataRoot);
const tenant = `cu-${Date.now()}`; ensureTenant(dataRoot, tenant);
await loadTools(path.join(appRoot, 'packages/backend/src/tools'));
const grantCu = getDb().sqlite.prepare(`INSERT INTO tool_grants (tenant_id,agent_id,tool_name,allowed,created_at,updated_at)
  VALUES (?,?,?,1,?,?)`);
grantCu.run(tenant, `agent_dev_${tenant}`, 'cu', new Date().toISOString(), new Date().toISOString());
/** 第二个 Agent 不写 cu_permissions，拿到默认 readonly（自主 Agent 的默认级别）。 */
const readonlyAgentId = `agent_ro_${tenant}`;
grantCu.run(tenant, readonlyAgentId, 'cu', new Date().toISOString(), new Date().toISOString());
getDb().sqlite.prepare(`INSERT OR IGNORE INTO agents
  (id,tenant_id,name,name_key,role,autonomy,status,memory_scope,created_by,created_at,updated_at)
  VALUES (?,?,?,?,?,?,'active','agent','smoke-cu-policy',?,?)`)
  .run(readonlyAgentId, tenant, '只读员工', `readonly${Date.now()}`, 'tester', 'low',
    new Date().toISOString(), new Date().toISOString());
let passed = 0; const ok = (m) => { passed++; console.log(`  ✓ ${m}`); };
const sid = `cu-session-${Date.now()}`;
const base = { sessionId: sid, tenantId: tenant, tenantDir: path.join(dataRoot, 'tenants', tenant), maxRetries: 0, backoffMs: 0 };
const agent = { type: 'agent', id: `agent_dev_${tenant}`, agent_id: `agent_dev_${tenant}` };
async function cu(op, extra = {}) {
  return invokeByName('cu', { op, ...extra }, { ...base, actor: agent, agentId: `agent_dev_${tenant}`, trustedInternal: false });
}
/** owner 批准挂起的审批，再带 approvalId 重放同一动作（真实审批中心，不是假批准）。 */
async function approveAndRun(op, extra = {}) {
  const pending = await cu(op, extra);
  assert.equal(pending.ok, false, `首次 ${op} 必须进入审批：${JSON.stringify(pending.output).slice(0, 200)}`);
  assert.equal(pending.error.code, 'E_APPROVAL_REQUIRED');
  const approvalId = /(approval_[0-9A-Za-z-]+)/.exec(pending.error.message ?? '')?.[1];
  assert.ok(approvalId, `E_APPROVAL_REQUIRED 必须带 approval id：${pending.error.message}`);
  decideApproval(tenant, approvalId, { type: 'owner', id: 'owner' }, 'approved', 'smoke 批准 CU 写操作');
  const result = await invokeByName('cu', { op, ...extra }, {
    ...base, actor: agent, agentId: `agent_dev_${tenant}`, trustedInternal: false, approvalId,
  });
  return { approvalId, result };
}
try {
  resetCuAdapter();
  let r = await cu('observe');
  if (!r.ok) console.error(r.error);
  assert.equal(r.ok, true); ok('自主 Agent 默认 readonly 可观察');
  // mock 下的观察结果必须自带执行器来源与演习标记，不能被上层当成真机结果。
  assert.equal(r.output.adapter, 'mock', `observe 输出必须标注 adapter=mock：${JSON.stringify(r.output).slice(0, 200)}`);
  assert.equal(r.output.dry_run, true);
  assert.equal(r.output.result.dry_run, true);
  assert.equal(r.output.imagePath, undefined, 'mock observe 不得携带假截图路径');
  ok('mock observe 明确 adapter=mock + dry_run=true，无假 imagePath');
  r = await cu('click', { target: 'OK' });
  assert.equal(r.ok, false); assert.equal(r.error.code, 'E_APPROVAL_REQUIRED'); ok('点击先进入高风险审批而非直接执行');
  setSessionPermission({ tenantId: tenant, sessionId: sid, agentId: `agent_dev_${tenant}`, permission: 'manual', actor: { type: 'owner', id: 'owner' } });
  r = await cu('click', { target: 'OK', permission: 'auto' });
  assert.equal(r.ok, false); assert.equal(r.error.code, 'E_APPROVAL_REQUIRED'); ok('请求 auto 不能越过 manual 授予');

  // 批准后的 mock 写操作必须仍然失败：mock 没有真实执行器，写类 op 显式 E_CU_UNAVAILABLE。
  for (const [op, extra] of [['click', { target: 'OK' }], ['type', { target: 'hello' }], ['key', { target: 'ENTER' }]]) {
    const approved = await approveAndRun(op, extra);
    assert.equal(approved.result.ok, false, `批准后 mock ${op} 不得成功：${JSON.stringify(approved.result.output).slice(0, 300)}`);
    assert.equal(approved.result.error.code, 'E_CU_UNAVAILABLE', `${op} 应显式 E_CU_UNAVAILABLE：${JSON.stringify(approved.result.error)}`);
    assert.equal(approved.result.output, null, `${op} 失败不得返回任何“已应用”结果`);
    assert.doesNotMatch(String(approved.result.error.message), /\/mock\/screenshot\.png/, `${op} 不得出现假截图路径`);
  }
  ok('批准后的 mock 写操作（click/type/key）显式 E_CU_UNAVAILABLE，无假成功/假截图');

  // screenshot 是敏感 op：与 click/type 同一套审批门（截整屏会暴露桌面全部内容，不可逆）。
  const cuTool = getTool('cu');
  assert.equal(cuTool.risk, 'high', 'cu 必须声明 risk=high');
  assert.equal(cuTool.needsApproval({ op: 'screenshot' }), true, 'screenshot 必须进入审批门');
  assert.equal(cuTool.needsApproval({ op: 'observe' }), false, 'observe 属只读 op，不应被审批门拦住');
  ok('screenshot 声明为敏感操作（risk=high 且 needsApproval=true），observe 仍免审批');

  const shotPending = await cu('screenshot');
  assert.equal(shotPending.ok, false, `未审批截图必须被拒：${JSON.stringify(shotPending.output).slice(0, 300)}`);
  assert.equal(shotPending.error.code, 'E_APPROVAL_REQUIRED');
  assert.equal(shotPending.output, null, '未审批截图不得返回任何结果/图片路径');
  ok('未审批截图被拒（E_APPROVAL_REQUIRED），不执行、不返回图片');

  // 批准后 mock 仍然不能伪造截图：绝不返回假图。
  const shotMock = await approveAndRun('screenshot');
  assert.equal(shotMock.result.ok, false, `批准后 mock 截图不得成功：${JSON.stringify(shotMock.result.output).slice(0, 300)}`);
  assert.equal(shotMock.result.error.code, 'E_CU_UNAVAILABLE', `mock 截图应显式 E_CU_UNAVAILABLE：${JSON.stringify(shotMock.result.error)}`);
  assert.equal(shotMock.result.output, null, 'mock 截图不得返回 imagePath');
  ok('批准后 mock screenshot 仍显式 E_CU_UNAVAILABLE，不返回假图');

  // 同一审批不能被重复兑换成第二次执行（审批只覆盖一次动作）。
  const approvedOnce = await approveAndRun('click', { target: 'APPROVAL-REPLAY' });
  assert.equal(approvedOnce.result.error.code, 'E_CU_UNAVAILABLE');
  const replay = await invokeByName('cu', { op: 'click', target: 'APPROVAL-REPLAY' }, {
    ...base, actor: agent, agentId: `agent_dev_${tenant}`, trustedInternal: false, approvalId: approvedOnce.approvalId,
  });
  assert.equal(replay.ok, false, '同一审批不得再执行一次');
  assert.equal(replay.error.code, 'E_APPROVAL_INVALID', `审批重放应被拒绝：${JSON.stringify(replay.error)}`);
  ok('同一审批不能被重放执行第二次（E_APPROVAL_INVALID）');

  // readonly（自主 Agent 默认）下即使是 owner 批准的截图也必须被权限层拒绝，与 click/type 一致。
  const roAgent = { type: 'agent', id: readonlyAgentId, agent_id: readonlyAgentId };
  const roCall = (extra = {}) => invokeByName('cu', { op: 'screenshot', ...extra }, { ...base, actor: roAgent, agentId: readonlyAgentId, trustedInternal: false });
  const roPending = await roCall();
  assert.equal(roPending.ok, false);
  assert.equal(roPending.error.code, 'E_APPROVAL_REQUIRED');
  const roApprovalId = /(approval_[0-9A-Za-z-]+)/.exec(roPending.error.message ?? '')?.[1];
  decideApproval(tenant, roApprovalId, { type: 'owner', id: 'owner' }, 'approved', 'smoke 批准 readonly Agent 截图');
  const roApproved = await invokeByName('cu', { op: 'screenshot' }, {
    ...base, actor: roAgent, agentId: readonlyAgentId, trustedInternal: false, approvalId: roApprovalId,
  });
  assert.equal(roApproved.ok, false, `readonly 权限不得截屏：${JSON.stringify(roApproved.output).slice(0, 300)}`);
  assert.equal(roApproved.error.code, 'E_PERMISSION_DENIED', `readonly 截图应 E_PERMISSION_DENIED：${JSON.stringify(roApproved.error)}`);
  assert.equal(roApproved.output, null);
  ok('readonly 权限下截图即 owner 批准也被拒（E_PERMISSION_DENIED，与 click/type 同一套权限判定）');

  // 审批门独立于权限级别：即使授予 auto，非只读 op 仍要先批准（与 click 现状一致）。
  setSessionPermission({ tenantId: tenant, sessionId: sid, agentId: `agent_dev_${tenant}`, permission: 'auto', actor: { type: 'owner', id: 'owner' } });
  const autoNoApproval = await cu('screenshot', { permission: 'auto' });
  assert.equal(autoNoApproval.ok, false);
  assert.equal(autoNoApproval.error.code, 'E_APPROVAL_REQUIRED', 'auto 权限不能跳过审批门');
  ok('CU 权限 auto 仍不能跳过截图审批门（审批门与权限级别正交）');
  setSessionPermission({ tenantId: tenant, sessionId: sid, agentId: `agent_dev_${tenant}`, permission: 'manual', actor: { type: 'owner', id: 'owner' } });

  // 只执行一次：注入一个「真实执行器」形态的 adapter，证明批准后恰好执行一次、重放不再产生副作用。
  const executions = [];
  const fakeCu = {
    name: 'relay-mcp',
    async execute(req) {
      executions.push(req.op);
      return {
        result: { bytes: 64 }, window: req.expectedWindow ?? 'stub-cu-window',
        imagePath: '/tmp/opc-cu-shot-once.png', adapter: 'relay-mcp', dryRun: false,
      };
    },
    stop() {}, isStopped() { return false; }, reset() {},
  };
  setCuAdapter(fakeCu);
  const shotOnce = await approveAndRun('screenshot');
  assert.equal(shotOnce.result.ok, true, `批准后截图应执行成功：${JSON.stringify(shotOnce.result.error ?? shotOnce.result.output).slice(0, 300)}`);
  assert.equal(shotOnce.result.output.adapter, 'relay-mcp');
  assert.equal(shotOnce.result.output.imagePath, '/tmp/opc-cu-shot-once.png');
  assert.deepEqual(executions, ['screenshot'], `批准后只允许执行一次，实际 ${JSON.stringify(executions)}`);
  const shotReplay = await invokeByName('cu', { op: 'screenshot' }, {
    ...base, actor: agent, agentId: `agent_dev_${tenant}`, trustedInternal: false, approvalId: shotOnce.approvalId,
  });
  assert.equal(shotReplay.ok, false, '截图审批不得被重放');
  assert.equal(shotReplay.error.code, 'E_APPROVAL_INVALID', `截图审批重放应被拒绝：${JSON.stringify(shotReplay.error)}`);
  assert.equal(shotReplay.output, null);
  assert.deepEqual(executions, ['screenshot'], `重放不得再次调用执行器，实际 ${JSON.stringify(executions)}`);
  ok('owner 批准后截图恰好执行一次（执行器调用 1 次），重复重放被拒且不再执行（E_APPROVAL_INVALID）');

  // 急停优先：已批准的截图在急停期间也不得执行，且不消耗审批。
  const stopShotPending = await cu('screenshot');
  assert.equal(stopShotPending.error.code, 'E_APPROVAL_REQUIRED');
  const stopShotApprovalId = /(approval_[0-9A-Za-z-]+)/.exec(stopShotPending.error.message ?? '')?.[1];
  decideApproval(tenant, stopShotApprovalId, { type: 'owner', id: 'owner' }, 'approved', 'smoke 急停前批准截图');
  setStopped({ tenantId: tenant, sessionId: sid, stopped: true, reason: 'test', actor: { type: 'owner', id: 'owner' } });
  const stoppedApproved = await invokeByName('cu', { op: 'screenshot' }, {
    ...base, actor: agent, agentId: `agent_dev_${tenant}`, trustedInternal: false, approvalId: stopShotApprovalId,
  });
  assert.equal(stoppedApproved.ok, false);
  assert.equal(stoppedApproved.error.code, 'E_STOPPED', `急停必须优先于已批准截图：${JSON.stringify(stoppedApproved.error)}`);
  assert.equal(stoppedApproved.output, null);
  assert.deepEqual(executions, ['screenshot'], `急停期间执行器不得被再次调用，实际 ${JSON.stringify(executions)}`);
  ok('急停优先：已批准的截图在急停期间被 E_STOPPED 拦截，执行器零新增调用');

  assert.equal(isStopped(tenant, sid), true);
  r = await cu('observe'); assert.equal(r.ok, false); assert.equal(r.error.code, 'E_STOPPED'); ok('会话急停优先拦截所有 CU 操作');
  closeDb(); initDb(dataRoot);
  assert.equal(isStopped(tenant, sid), true); ok('急停状态重启后仍保持');
  setStopped({ tenantId: tenant, sessionId: sid, stopped: false, actor: { type: 'owner', id: 'owner' } });
  // 急停期间那次执行属前置条件失败，审批被释放而不是消耗：恢复后同一审批可执行一次。
  const resumedShot = await invokeByName('cu', { op: 'screenshot' }, {
    ...base, actor: agent, agentId: `agent_dev_${tenant}`, trustedInternal: false, approvalId: stopShotApprovalId,
  });
  assert.equal(resumedShot.ok, true, `恢复后同一审批应可执行一次：${JSON.stringify(resumedShot.error ?? resumedShot.output).slice(0, 300)}`);
  assert.deepEqual(executions, ['screenshot', 'screenshot'], `恢复后只再执行一次，实际 ${JSON.stringify(executions)}`);
  ok('急停不消耗审批：显式恢复后同一审批只执行一次（执行器累计 2 次，含恢复前那 1 次）');
  resetCuAdapter();
  r = await cu('observe'); assert.equal(r.ok, true); ok('显式恢复后 readonly 观察可用');
  const audit = getDb().sqlite.prepare("SELECT COUNT(*) n FROM audit_log WHERE tenant_id=? AND action IN ('cu.estop','cu.resume','cu.permission_changed')").get(tenant);
  assert.ok(audit.n >= 3); ok('权限与急停均写审计');
  console.log(`\n[smoke-cu-policy] ${passed} passed`);
} finally {
  closeDb();
  try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录清理由 OS 兜底 */ }
}
