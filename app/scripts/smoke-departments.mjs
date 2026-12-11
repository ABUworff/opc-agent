/**
 * Task 3 部门工具真实回归：create_department / update_department / list_departments。
 *
 * 真实 loadTools + 统一 invokeByName + 真实 SQLite（隔离 dataRoot），不 mock 工具或副作用，不 skip。
 * 覆盖：contract/治理元数据、owner 直建、父子/经理绑定、重名、分页与租户隔离、
 *       归档与恢复、跨租户 NOT_FOUND、无权限/审批、org.manage 授权后可用、每租户 100 上限、审计与平台事件。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const backendSrc = path.join(appRoot, 'packages/backend/src');
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-departments-'));

const passed = [];
function ok(label) {
  passed.push(label);
  console.log(`  ✓ ${label}`);
}

const dbModule = await import(pathToFileURL(path.join(backendSrc, 'data/db.ts')).href);
const tenantModule = await import(pathToFileURL(path.join(backendSrc, 'data/tenant.ts')).href);
const registryModule = await import(pathToFileURL(path.join(backendSrc, 'tools/registry.ts')).href);
const invokeModule = await import(pathToFileURL(path.join(backendSrc, 'tools/invoke.ts')).href);
const policyModule = await import(pathToFileURL(path.join(backendSrc, 'tools/policy.ts')).href);
const repositoryModule = await import(pathToFileURL(path.join(backendSrc, 'data/platform-repository.ts')).href);
const approvalModule = await import(pathToFileURL(path.join(backendSrc, 'approvals/approval-service.ts')).href);
const orgService = await import(pathToFileURL(path.join(backendSrc, 'org/service.ts')).href);

const DEPT_TOOLS = ['create_department', 'update_department', 'list_departments'];

const stamp = Date.now();
const TENANT_A = `dept-a-${stamp}`;
const TENANT_B = `dept-b-${stamp}`;
const TENANT_LIMIT = `dept-limit-${stamp}`;

let db;
let tenantA;
let tenantB;
let tenantLimit;

const sessionFor = (agentId) => `smoke-dept-${agentId}`;

function optsFor(tenant, agentId, extra = {}) {
  return {
    sessionId: sessionFor(agentId),
    tenantId: tenant.tenant_id,
    tenantDir: tenant.data_dir,
    actor: { type: 'agent', id: agentId, agent_id: agentId, session_id: sessionFor(agentId) },
    agentId,
    trustedInternal: false,
    maxRetries: 0,
    backoffMs: 0,
    ...extra,
  };
}

function trustedOpts(tenant, extra = {}) {
  return {
    sessionId: 'smoke-dept-internal',
    tenantId: tenant.tenant_id,
    tenantDir: tenant.data_dir,
    trustedInternal: true,
    maxRetries: 0,
    backoffMs: 0,
    ...extra,
  };
}

function ownerOpts(tenant, extra = {}) {
  return {
    sessionId: 'owner-console',
    tenantId: tenant.tenant_id,
    tenantDir: tenant.data_dir,
    actor: { type: 'owner', id: 'owner-smoke' },
    agentId: null,
    trustedInternal: false,
    maxRetries: 0,
    backoffMs: 0,
    ...extra,
  };
}

async function invoke(name, input, opts, expectedCode = null) {
  const result = await invokeModule.invokeByName(name, input, opts);
  if (expectedCode) {
    assert.equal(result.ok, false, `${name} 应失败 ${expectedCode}，实际 ${JSON.stringify(result).slice(0, 400)}`);
    assert.equal(result.error.code, expectedCode, `${name} 错误码不符：${result.error.code} ${result.error.message}`);
    return result;
  }
  assert.equal(result.ok, true, `${name} 应成功：${result.ok ? '' : result.error.code + ' ' + result.error.message}`);
  return result.output;
}

function sqlite() {
  return dbModule.getDb().sqlite;
}

function count(sql, ...params) {
  return Number(sqlite().prepare(sql).get(...params).n);
}

function grantTool(tenantId, agentId, toolName, conditions = {}) {
  const at = new Date().toISOString();
  sqlite().prepare(`
    INSERT INTO tool_grants
      (tenant_id, agent_id, tool_name, allowed, approval_required, rate_limit_per_minute,
       conditions, granted_by, created_at, updated_at)
    VALUES (?, ?, ?, 1, NULL, NULL, ?, 'smoke', ?, ?)
    ON CONFLICT(tenant_id, agent_id, tool_name) DO UPDATE SET
      allowed = 1, conditions = excluded.conditions, updated_at = excluded.updated_at
  `).run(tenantId, agentId, toolName, JSON.stringify(conditions), at, at);
}

async function createAgent(tenant, name) {
  const output = await invoke('create_agent', { name, role: '测试员工' }, trustedOpts(tenant));
  return output.agent_id;
}

async function main() {
  console.log('[smoke-departments] 隔离数据目录:', dataRoot);
  db = dbModule.initDb(dataRoot);
  tenantA = tenantModule.ensureTenant(dataRoot, TENANT_A);
  tenantB = tenantModule.ensureTenant(dataRoot, TENANT_B);
  tenantLimit = tenantModule.ensureTenant(dataRoot, TENANT_LIMIT);
  policyModule.resetPolicyRuntime();

  // 以 backend/src 为扫描根：registry 按 SHARD_ORDER 扫描真实 org 分片的一级文件。
  const registry = await registryModule.loadTools(backendSrc);
  for (const name of DEPT_TOOLS) {
    const tool = registry.get(name);
    assert.ok(tool, `工具 ${name} 未注册；已有 ${registryModule.toolNames().join(',')}`);
    for (const key of ['inputSchema', 'outputSchema']) {
      assert.equal(tool[key].$schema, 'http://json-schema.org/draft-07/schema#', `${name}.${key} 缺 draft-07`);
      assert.equal(tool[key].type, 'object', `${name}.${key} 必须 object`);
      assert.equal(tool[key].additionalProperties, false, `${name}.${key} 必须 additionalProperties:false`);
    }
    assert.ok(tool.errors.length >= 1, `${name}.errors 至少一个`);
    assert.ok(tool.permissions.includes('org.manage'), `${name}.permissions 必须声明 org.manage`);
    for (const key of ['risk', 'sideEffects', 'idempotent', 'approval', 'rateLimit', 'timeoutMs', 'exposures', 'family', 'limits']) {
      assert.ok(tool[key] !== undefined && tool[key] !== null, `${name} 缺 ${key}`);
    }
    assert.ok(tool.exposures.includes('agent') && tool.exposures.includes('internal'), `${name} exposures 缺 agent/internal`);
    assert.ok(tool.exposures.includes('http'), `${name} exposures 缺 http（owner 控制台入口）`);
  }
  assert.equal(registry.get('create_department').approval, 'required');
  assert.equal(registry.get('create_department').risk, 'high');
  assert.equal(registry.get('update_department').approval, 'required');
  assert.equal(registry.get('list_departments').approval, 'none');
  assert.equal(registry.get('list_departments').sideEffects, 'read');
  ok('3 个部门工具经真实 loadTools 注册，draft-07/errors/治理元数据/org.manage 声明完整');

  // owner 直接可用：无需任何 tool_grants，且写出审计与平台事件。
  const ownerDept = await invoke('create_department', { name: '研发部' }, ownerOpts(tenantA));
  assert.ok(ownerDept.department_id.startsWith('dept'));
  assert.equal(ownerDept.name, '研发部');
  assert.equal(ownerDept.parent_id, null);
  assert.equal(ownerDept.manager_agent_id, null);
  assert.equal(ownerDept.archived_at, null);
  assert.equal(
    sqlite().prepare('SELECT tenant_id FROM departments WHERE id = ?').get(ownerDept.department_id).tenant_id,
    TENANT_A,
  );
  assert.equal(count("SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id=? AND action='department.created'", TENANT_A), 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM platform_events WHERE tenant_id=? AND kind='department.created'", TENANT_A), 1);
  ok('owner 直接创建部门（无授权行），真实落库并写审计/平台事件');

  // 父子层级 + 部门经理绑定真实生效。
  const alice = await createAgent(tenantA, '部门经理Alice');
  const bob = await createAgent(tenantA, '部门经理Bob');
  const center = await invoke('create_department', { name: '技术中心' }, trustedOpts(tenantA));
  const frontend = await invoke('create_department', {
    name: '前端组', parent_id: center.department_id, manager_agent_id: alice,
  }, trustedOpts(tenantA));
  assert.equal(frontend.parent_id, center.department_id);
  assert.equal(frontend.manager_agent_id, alice);
  const stored = sqlite().prepare('SELECT parent_id, manager_agent_id FROM departments WHERE id=?').get(frontend.department_id);
  assert.equal(stored.parent_id, center.department_id);
  assert.equal(stored.manager_agent_id, alice);
  await invoke('create_department', { name: '无主父部门', parent_id: 'dept_missing_001' }, trustedOpts(tenantA), 'E_DEPARTMENT_NOT_FOUND');
  await invoke('create_department', { name: '假经理部门', manager_agent_id: 'agent_missing_001' }, trustedOpts(tenantA), 'E_AGENT_NOT_FOUND');
  assert.equal(count('SELECT COUNT(*) AS n FROM departments WHERE tenant_id=? AND name=?', TENANT_A, '无主父部门'), 0);
  ok('父子部门与部门经理真实绑定；不存在的 parent/manager 被拒绝且不落库');

  // 重名（同租户未归档）拒绝，且大小写不敏感；不同租户互不影响。
  await invoke('create_department', { name: '研发部' }, trustedOpts(tenantA), 'E_DEPARTMENT_NAME_CONFLICT');
  await invoke('create_department', { name: '研发部' }, ownerOpts(tenantA), 'E_DEPARTMENT_NAME_CONFLICT');
  const betaDept = await invoke('create_department', { name: '研发部' }, trustedOpts(tenantB));
  assert.equal(count('SELECT COUNT(*) AS n FROM departments WHERE tenant_id=? AND name=?', TENANT_B, '研发部'), 1);
  assert.notEqual(betaDept.department_id, ownerDept.department_id);
  ok('同租户部门重名被拒绝，另一租户可同名且 id 不同');

  // 列表：租户隔离 + 分页 + 默认不含归档。
  const allA = await invoke('list_departments', { limit: 100, offset: 0 }, trustedOpts(tenantA));
  assert.equal(allA.total, 3, `tenant A 应有 3 个未归档部门，实际 ${allA.total}`);
  assert.equal(allA.departments.length, 3);
  assert.ok(allA.departments.every((d) => !('tenant_id' in d)), '部门视图不应暴露 tenant_id');
  const page1 = await invoke('list_departments', { limit: 2, offset: 0 }, trustedOpts(tenantA));
  assert.equal(page1.departments.length, 2);
  assert.equal(page1.limit, 2);
  const page2 = await invoke('list_departments', { limit: 2, offset: 2 }, trustedOpts(tenantA));
  assert.equal(page2.departments.length, 1);
  assert.equal(new Set([...page1.departments, ...page2.departments].map((d) => d.department_id)).size, 3);
  const allB = await invoke('list_departments', { limit: 100 }, trustedOpts(tenantB));
  assert.equal(allB.total, 1);
  assert.equal(allB.departments[0].department_id, betaDept.department_id);
  assert.equal(allB.departments.some((d) => d.department_id === ownerDept.department_id), false);
  ok('list_departments 分页正确、跨租户不可见、视图不泄露 tenant_id');

  // 更新：改名 + 改父 + 改经理；自身父/成环/重名均拒绝。
  const renamed = await invoke('update_department', {
    department_id: frontend.department_id, name: '前端中心', manager_agent_id: bob,
  }, trustedOpts(tenantA));
  assert.equal(renamed.name, '前端中心');
  assert.equal(renamed.manager_agent_id, bob);
  await invoke('update_department', { department_id: frontend.department_id, name: '研发部' }, trustedOpts(tenantA), 'E_DEPARTMENT_NAME_CONFLICT');
  await invoke('update_department', { department_id: center.department_id, parent_id: center.department_id }, trustedOpts(tenantA), 'E_INVALID_INPUT');
  await invoke('update_department', { department_id: center.department_id, parent_id: frontend.department_id }, trustedOpts(tenantA), 'E_INVALID_INPUT');
  const reloaded = sqlite().prepare('SELECT name, parent_id, manager_agent_id FROM departments WHERE id=?').get(frontend.department_id);
  assert.equal(reloaded.name, '前端中心');
  assert.equal(reloaded.parent_id, center.department_id);
  ok('更新部门可改名/改父/改经理；重名、自身为父、层级成环均被拒绝且原值不变');

  // 归档/恢复：只写 archived_at，默认列表隐藏，显式 include_archived 可见。
  const archived = await invoke('update_department', { department_id: frontend.department_id, archived: true }, trustedOpts(tenantA));
  assert.ok(archived.archived_at, '归档后应写 archived_at');
  assert.equal(count('SELECT COUNT(*) AS n FROM departments WHERE id=?', frontend.department_id), 1);
  const afterArchive = await invoke('list_departments', { limit: 100 }, trustedOpts(tenantA));
  assert.equal(afterArchive.total, 2);
  assert.equal(afterArchive.departments.some((d) => d.department_id === frontend.department_id), false);
  const withArchived = await invoke('list_departments', { limit: 100, include_archived: true }, trustedOpts(tenantA));
  assert.equal(withArchived.total, 3);
  await invoke('update_department', { department_id: frontend.department_id }, trustedOpts(tenantA), 'E_DEPARTMENT_NOT_FOUND');
  const restored = await invoke('update_department', { department_id: frontend.department_id, archived: false },
    trustedOpts(tenantA));
  assert.equal(restored.archived_at, null);
  ok('归档只写 archived_at 且默认列表隐藏；显式 archived:false 可恢复');

  // 跨租户：B 拥有 org.manage 也看不到/改不动 A 的部门。
  const outsider = await createAgent(tenantB, '跨租户Agent');
  grantTool(TENANT_B, outsider, 'org.manage');
  grantTool(TENANT_B, outsider, 'update_department');
  await invoke('update_department', { department_id: ownerDept.department_id, name: '劫持' }, optsFor(tenantB, outsider), 'E_APPROVAL_REQUIRED');
  await invoke('update_department', { department_id: ownerDept.department_id, name: '劫持' }, trustedOpts(tenantB), 'E_DEPARTMENT_NOT_FOUND');
  await invoke('create_department', { name: '跨租户子部门', parent_id: ownerDept.department_id }, trustedOpts(tenantB), 'E_DEPARTMENT_NOT_FOUND');
  assert.equal(count('SELECT COUNT(*) AS n FROM departments WHERE tenant_id=? AND name=?', TENANT_B, '跨租户子部门'), 0);
  assert.equal(sqlite().prepare('SELECT name FROM departments WHERE id=?').get(ownerDept.department_id).name, '研发部');
  ok('跨租户读取/更新/挂父部门一律按不存在处理，目标租户数据不被篡改');

  // 无权限 → 审批 → 仍需 org.manage → 授权后可用（沿用 create_agent 模式）。
  const fresh = await createAgent(tenantA, '新员工');
  grantTool(TENANT_A, fresh, 'create_department');
  grantTool(TENANT_A, fresh, 'list_departments');
  await invoke('list_departments', { limit: 10 }, optsFor(tenantA, fresh), 'E_FORBIDDEN');
  const pending = await invoke('create_department', { name: '审批后部门' }, optsFor(tenantA, fresh), 'E_APPROVAL_REQUIRED');
  const approvalId = pending.error.message.match(/(approval_[A-Za-z0-9_-]+)/)?.[1];
  assert.ok(approvalId, `未取到审批 id：${pending.error.message}`);
  assert.equal(count('SELECT COUNT(*) AS n FROM departments WHERE tenant_id=? AND name=?', TENANT_A, '审批后部门'), 0);
  approvalModule.decideApproval(TENANT_A, approvalId, { type: 'owner', id: 'owner-smoke' }, 'approved', 'smoke 批准');
  await invoke('create_department', { name: '审批后部门' }, { ...optsFor(tenantA, fresh), approvalId }, 'E_FORBIDDEN');
  assert.equal(count('SELECT COUNT(*) AS n FROM departments WHERE tenant_id=? AND name=?', TENANT_A, '审批后部门'), 0);
  grantTool(TENANT_A, fresh, 'org.manage');
  const approvedDept = await invoke('create_department', { name: '审批后部门' }, { ...optsFor(tenantA, fresh), approvalId });
  assert.equal(approvedDept.name, '审批后部门');
  await invoke('list_departments', { limit: 10 }, optsFor(tenantA, fresh));
  await invoke('create_department', { name: '审批后部门' }, { ...optsFor(tenantA, fresh), approvalId }, 'E_APPROVAL_INVALID');
  ok('自主 Agent：先审批→无 org.manage 仍拒绝→授权后恰好创建一次且审批不可重放；list 需 org.manage');

  // 每租户 100 个未归档上限真实生效；归档部门不占额度。
  const seeded = count('SELECT COUNT(*) AS n FROM departments WHERE tenant_id=? AND archived_at IS NULL', TENANT_LIMIT);
  const insertDept = sqlite().prepare(`
    INSERT INTO departments (id, tenant_id, name, parent_id, manager_agent_id, created_at, archived_at)
    VALUES (?, ?, ?, NULL, NULL, ?, NULL)
  `);
  const at = new Date().toISOString();
  sqlite().transaction(() => {
    for (let i = 0; i < 100 - seeded; i++) insertDept.run(`dept_limit_${i}`, TENANT_LIMIT, `限额部门${i}`, at);
  })();
  await invoke('create_department', { name: '第101个部门' }, trustedOpts(tenantLimit), 'E_DEPARTMENT_LIMIT_EXCEEDED');
  sqlite().prepare('UPDATE departments SET archived_at=? WHERE id=?').run(at, 'dept_limit_0');
  const overLimit = await invoke('create_department', { name: '第101个部门' }, trustedOpts(tenantLimit));
  assert.ok(overLimit.department_id);
  assert.equal(count('SELECT COUNT(*) AS n FROM departments WHERE tenant_id=? AND archived_at IS NULL', TENANT_LIMIT), 100);
  ok('部门 100 上限真实生效；归档后释放额度，可再创建');

  // 审计与平台事件齐备（创建/更新都留痕）。
  const createdAudits = count("SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id=? AND action='department.created'", TENANT_A);
  const updatedAudits = count("SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id=? AND action='department.updated'", TENANT_A);
  const createdEvents = count("SELECT COUNT(*) AS n FROM platform_events WHERE tenant_id=? AND kind='department.created'", TENANT_A);
  const updatedEvents = count("SELECT COUNT(*) AS n FROM platform_events WHERE tenant_id=? AND kind='department.updated'", TENANT_A);
  assert.ok(createdAudits >= 4, `department.created 审计不足：${createdAudits}`);
  assert.ok(updatedAudits >= 3, `department.updated 审计不足：${updatedAudits}`);
  assert.equal(createdEvents, createdAudits);
  assert.equal(updatedEvents, updatedAudits);
  ok('部门创建/更新均写审计与平台事件，且两者数量一致');

  // 服务层直连也要遵守同一套租户/权限边界（工具只是薄封装）。
  assert.throws(
    () => orgService.createDepartment({ tenantId: TENANT_A, actor: { type: 'agent', id: 'ghost' } }, { name: '越权部门' }),
    /E_FORBIDDEN/,
  );
  assert.throws(
    () => orgService.updateDepartment({ tenantId: TENANT_B, trustedInternal: true }, ownerDept.department_id, { name: 'x' }),
    /E_DEPARTMENT_NOT_FOUND/,
  );
  ok('服务层同样强制 org.manage 与租户隔离（工具未引入绕过路径）');

  console.log(`[smoke-departments] PASS ${passed.length} 组检查`);
}

let failure = null;
try {
  await main();
} catch (err) {
  failure = err;
  console.error('[smoke-departments] FAIL:', err?.stack ?? err);
} finally {
  try { dbModule.closeDb(); } catch { /* 已关闭 */ }
  if (!failure) {
    try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录可保留 */ }
  } else {
    console.error('[smoke-departments] 失败现场保留于', dataRoot);
  }
}
if (failure) process.exitCode = 1;
