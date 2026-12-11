/** CU 权限/急停真实回归：临时 SQLite + 统一 invoke + 真实工具。 */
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
const { loadTools } = await import(toUrl('packages/backend/src/tools/registry.ts'));
const { invokeByName } = await import(toUrl('packages/backend/src/tools/invoke.ts'));
const { setSessionPermission, setStopped, isStopped } = await import(toUrl('packages/backend/src/tools/tools/cu-policy.ts'));
const { resetCuAdapter } = await import(toUrl('packages/backend/src/tools/tools/cu-adapter.ts'));
const { decideApproval } = await import(toUrl('packages/backend/src/approvals/approval-service.ts'));
initDb(dataRoot);
const tenant = `cu-${Date.now()}`; ensureTenant(dataRoot, tenant);
await loadTools(path.join(appRoot, 'packages/backend/src/tools'));
getDb().sqlite.prepare(`INSERT INTO tool_grants (tenant_id,agent_id,tool_name,allowed,created_at,updated_at)
  VALUES (?,?,?,1,?,?)`).run(tenant, `agent_dev_${tenant}`, 'cu', new Date().toISOString(), new Date().toISOString());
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

  // screenshot 属于只读 op（不进审批），但 mock 依然不能伪造截图。
  const shot = await cu('screenshot');
  assert.equal(shot.ok, false, `mock 截图不得成功：${JSON.stringify(shot.output).slice(0, 300)}`);
  assert.equal(shot.error.code, 'E_CU_UNAVAILABLE');
  assert.equal(shot.output, null, 'mock 截图不得返回 imagePath');
  ok('mock screenshot 显式 E_CU_UNAVAILABLE，不返回假 imagePath');

  // 同一审批不能被重复兑换成第二次执行（审批只覆盖一次动作）。
  const approvedOnce = await approveAndRun('click', { target: 'APPROVAL-REPLAY' });
  assert.equal(approvedOnce.result.error.code, 'E_CU_UNAVAILABLE');
  const replay = await invokeByName('cu', { op: 'click', target: 'APPROVAL-REPLAY' }, {
    ...base, actor: agent, agentId: `agent_dev_${tenant}`, trustedInternal: false, approvalId: approvedOnce.approvalId,
  });
  assert.equal(replay.ok, false, '同一审批不得再执行一次');
  assert.equal(replay.error.code, 'E_APPROVAL_INVALID', `审批重放应被拒绝：${JSON.stringify(replay.error)}`);
  ok('同一审批不能被重放执行第二次（E_APPROVAL_INVALID）');

  setStopped({ tenantId: tenant, sessionId: sid, stopped: true, reason: 'test', actor: { type: 'owner', id: 'owner' } });
  assert.equal(isStopped(tenant, sid), true);
  r = await cu('observe'); assert.equal(r.ok, false); assert.equal(r.error.code, 'E_STOPPED'); ok('会话急停优先拦截所有 CU 操作');
  closeDb(); initDb(dataRoot);
  assert.equal(isStopped(tenant, sid), true); ok('急停状态重启后仍保持');
  setStopped({ tenantId: tenant, sessionId: sid, stopped: false, actor: { type: 'owner', id: 'owner' } });
  resetCuAdapter();
  r = await cu('observe'); assert.equal(r.ok, true); ok('显式恢复后 readonly 观察可用');
  const audit = getDb().sqlite.prepare("SELECT COUNT(*) n FROM audit_log WHERE tenant_id=? AND action IN ('cu.estop','cu.resume','cu.permission_changed')").get(tenant);
  assert.ok(audit.n >= 3); ok('权限与急停均写审计');
  console.log(`\n[smoke-cu-policy] ${passed} passed`);
} finally {
  closeDb();
}
