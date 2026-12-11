/**
 * P0 组织与通信真实后端 smoke（AC-4）。
 * 进程内隔离 dataRoot + 真实 SQLite + 统一 invoke；不 mock 工具或副作用，不 skip。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const backendSrc = path.join(appRoot, 'packages/backend/src');
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-org-chat-'));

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

const TENANT_A = `org-a-${Date.now()}`;
const TENANT_B = `org-b-${Date.now()}`;
const TENANT_LIMITS = `org-limit-${Date.now()}`;
const TOOL_NAMES = [
  'create_agent', 'create_group', 'group_add_member', 'group_remove_member',
  'group_list_members', 'group_send', 'group_read', 'group_update',
  'dm_send', 'dm_read', 'dm_list', 'dm_mark_read',
];

let db;
let tenantA;
let tenantB;
let tenantLimits;
const sessionFor = (agentId) => `smoke-${agentId}`;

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
    sessionId: 'smoke-internal',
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
    assert.equal(result.ok, false, `${name} 应失败 ${expectedCode}，实际 ${JSON.stringify(result)}`);
    assert.equal(result.error.code, expectedCode, `${name} 错误码不符：${result.error.message}`);
    return result;
  }
  assert.equal(result.ok, true, `${name} 应成功：${result.ok ? '' : result.error.code + ' ' + result.error.message}`);
  return result.output;
}

function sqlite() {
  return dbModule.getDb().sqlite;
}

function grantAll(tenantId, agentId, { rate = 2000, permissions = [] } = {}) {
  const at = new Date().toISOString();
  const insert = sqlite().prepare(`
    INSERT INTO tool_grants
      (tenant_id, agent_id, tool_name, allowed, approval_required, rate_limit_per_minute,
       conditions, granted_by, created_at, updated_at)
    VALUES (?, ?, ?, 1, 0, ?, ?, 'smoke', ?, ?)
    ON CONFLICT(tenant_id, agent_id, tool_name) DO UPDATE SET
      allowed=1, approval_required=0, rate_limit_per_minute=excluded.rate_limit_per_minute,
      conditions=excluded.conditions, updated_at=excluded.updated_at
  `);
  const conditions = JSON.stringify({ permissions });
  sqlite().transaction(() => {
    for (const name of TOOL_NAMES) insert.run(tenantId, agentId, name, rate, conditions, at, at);
  })();
}

function count(sql, ...params) {
  return Number(sqlite().prepare(sql).get(...params).n);
}

function createAgentDirect(tenantId, name, role = '员工') {
  const id = `agent_smoke_${name}_${Math.random().toString(36).slice(2, 9)}`;
  const at = new Date().toISOString();
  sqlite().prepare(`
    INSERT INTO agents (id, tenant_id, name, name_key, role, autonomy, status, memory_scope,
      created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'low', 'active', 'agent', 'smoke', ?, ?)
  `).run(id, tenantId, name, name.toLocaleLowerCase(), role, at, at);
  return id;
}

async function createAndGrant(tenant, name, options = {}) {
  const output = await invoke('create_agent', { name, role: options.role ?? '测试员工' }, trustedOpts(tenant));
  assert.equal(output.status, 'active');
  if (!options.noGrants) grantAll(tenant.tenant_id, output.agent_id, options);
  return output.agent_id;
}

async function main() {
  console.log('[smoke-org-chat] 隔离数据目录:', dataRoot);
  db = dbModule.initDb(dataRoot);
  tenantA = tenantModule.ensureTenant(dataRoot, TENANT_A);
  tenantB = tenantModule.ensureTenant(dataRoot, TENANT_B);
  tenantLimits = tenantModule.ensureTenant(dataRoot, TENANT_LIMITS);
  policyModule.resetPolicyRuntime();

  // 以 backend/src 为扫描根：registry 按 SHARD_ORDER 扫描真实 org/communication 的一级文件，
  // 同时加载 src/tools 下的基础工具；所有相对服务/数据库导入均使用真实源码。
  const registry = await registryModule.loadTools(backendSrc);
  for (const name of TOOL_NAMES) {
    const tool = registry.get(name);
    assert.ok(tool, `工具 ${name} 未注册`);
    for (const key of ['inputSchema', 'outputSchema']) {
      assert.equal(tool[key].$schema, 'http://json-schema.org/draft-07/schema#', `${name}.${key} 缺 draft-07`);
      assert.equal(tool[key].type, 'object', `${name}.${key} 必须 object`);
    }
    assert.ok(tool.errors.length >= 1, `${name}.errors 至少一个`);
    for (const key of ['risk', 'sideEffects', 'idempotent', 'approval', 'rateLimit', 'timeoutMs', 'exposures']) {
      assert.ok(tool[key] !== undefined && tool[key] !== null, `${name} 缺 ${key}`);
    }
    assert.ok(tool.exposures.includes('agent') && tool.exposures.includes('internal'), `${name} exposures 缺 agent/internal`);
  }
  assert.equal(registry.get('create_agent').approval, 'required');
  assert.equal(registry.get('create_agent').risk, 'high');
  ok('12 个工具经真实 loadTools 注册，draft-07/errors/治理元数据完整');

  const ownerCreate = await invoke('create_agent', { name: 'Owner 直建', role: '主管' }, ownerOpts(tenantA));
  assert.equal(count('SELECT COUNT(*) AS n FROM tool_grants WHERE tenant_id=? AND agent_id=?', TENANT_A, ownerCreate.agent_id), 0);
  assert.equal(sqlite().prepare('SELECT status FROM agents WHERE id=?').get(ownerCreate.agent_id).status, 'active');
  await invoke('create_agent', { name: 'Owner 直建', role: '重复' }, trustedOpts(tenantA), 'E_AGENT_NAME_CONFLICT');
  ok('owner 可直接执行，Agent 默认 active 且零工具授权，同租户重名拒绝');

  const creator = await createAndGrant(tenantA, '创建者');
  const requested = { name: '审批后员工', role: '新员工' };
  const pending = await invoke('create_agent', requested, optsFor(tenantA, creator), 'E_APPROVAL_REQUIRED');
  const approvalId = pending.error.message.match(/(approval_[A-Za-z0-9_-]+)/)?.[1];
  assert.ok(approvalId, `未取到审批 id：${pending.error.message}`);
  assert.equal(count('SELECT COUNT(*) AS n FROM agents WHERE tenant_id=? AND name=?', TENANT_A, requested.name), 0);
  approvalModule.decideApproval(TENANT_A, approvalId, { type: 'owner', id: 'owner-smoke' }, 'approved', 'smoke 批准');
  await invoke('create_agent', requested, { ...optsFor(tenantA, creator), approvalId }, 'E_FORBIDDEN');
  assert.equal(count('SELECT COUNT(*) AS n FROM agents WHERE tenant_id=? AND name=?', TENANT_A, requested.name), 0);
  sqlite().prepare(`
    INSERT INTO tool_grants (tenant_id, agent_id, tool_name, allowed, approval_required,
      conditions, granted_by, created_at, updated_at)
    VALUES (?, ?, 'org.manage', 1, 0, '{}', 'smoke', ?, ?)
  `).run(TENANT_A, creator, new Date().toISOString(), new Date().toISOString());
  const approvedCreated = await invoke('create_agent', requested, { ...optsFor(tenantA, creator), approvalId });
  assert.equal(approvedCreated.status, 'active');
  assert.equal(count('SELECT COUNT(*) AS n FROM tool_grants WHERE tenant_id=? AND agent_id=?', TENANT_A, approvedCreated.agent_id), 0);
  const grantedToNewAgent = registryModule.listGrantedTools(TENANT_A, approvedCreated.agent_id).map((t) => t.name);
  assert.equal(TOOL_NAMES.some((name) => grantedToNewAgent.includes(name)), false);
  await invoke('dm_list', {}, optsFor(tenantA, approvedCreated.agent_id), 'E_TOOL_NOT_GRANTED');
  ok('create_agent 自主调用先审批；无 org.manage 即使批准也不能创建，授权后仅创建一次且仍无默认授权/不可见未授权工具');

  const alice = await createAndGrant(tenantA, 'Alice');
  const bob = await createAndGrant(tenantA, 'Bob');
  const carol = await createAndGrant(tenantA, 'Carol');
  const betaAgent = createAgentDirect(TENANT_B, 'Beta Agent');
  grantAll(TENANT_B, betaAgent);

  const group = await invoke('create_group', { name: '项目组', kind: 'custom', join_policy: 'manager' }, optsFor(tenantA, alice));
  assert.equal(group.role, 'manager');
  await invoke('group_add_member', { group_id: group.group_id, agent_id: bob, role: 'member' }, optsFor(tenantA, alice));
  await invoke('group_add_member', { group_id: group.group_id, agent_id: carol, role: 'member' }, optsFor(tenantA, alice));
  await invoke('group_add_member', { group_id: group.group_id, agent_id: carol }, optsFor(tenantA, bob), 'E_FORBIDDEN');
  await invoke('group_update', { group_id: group.group_id, name: '新项目组' }, optsFor(tenantA, bob), 'E_FORBIDDEN');
  await invoke('dm_send', { to_agent_id: bob, body: '秘密 sk-orgchat-secret-1234567890' }, optsFor(tenantA, alice), 'E_SENSITIVE_INPUT_BLOCKED');
  assert.equal(count("SELECT COUNT(*) AS n FROM messages WHERE tenant_id=? AND body LIKE '%sk-orgchat-secret%'", TENANT_A), 0);
  const updated = await invoke('group_update', {
    group_id: group.group_id, name: '新项目组', rules: { topic: '交付' }, join_policy: 'manager',
  }, optsFor(tenantA, alice));
  assert.equal(updated.name, '新项目组');
  const members = await invoke('group_list_members', { group_id: group.group_id, limit: 2, offset: 0 }, optsFor(tenantA, bob));
  assert.equal(members.total, 3);
  assert.equal(members.members.length, 2);
  const membersPage2 = await invoke('group_list_members', { group_id: group.group_id, limit: 2, offset: 2 }, optsFor(tenantA, bob));
  assert.equal(membersPage2.members.length, 1);
  ok('建群者为 manager；拉人/改群权限、成员列表分页与群更新真实生效');

  const queueBefore = count('SELECT COUNT(*) AS n FROM agent_messages WHERE tenant_id=?', TENANT_A);
  let seenEvent = null;
  const unsubscribe = repositoryModule.subscribePlatformEvents(TENANT_A, (event) => {
    if (event.kind === 'message.created' && event.payload.group_id === group.group_id) seenEvent = event;
  });
  const body = `群消息-${'内容'.repeat(80)}-TAIL_MUST_NOT_ENTER_EVENT`;
  const sent = await invoke('group_send', { group_id: group.group_id, body }, optsFor(tenantA, alice));
  assert.ok(sent.message_id && sent.at);
  await invoke('group_send', { group_id: group.group_id, body: '收到' }, optsFor(tenantA, bob));
  assert.ok(seenEvent, '应实时收到 message.created 平台事件');
  assert.equal(JSON.stringify(seenEvent.payload).includes('TAIL_MUST_NOT_ENTER_EVENT'), false);
  unsubscribe();
  const history = await invoke('group_read', { group_id: group.group_id, limit: 100, mark_read: false }, optsFor(tenantA, bob));
  assert.equal(history.messages.length, 2);
  assert.equal(history.messages[0].body, body);
  assert.equal(count('SELECT COUNT(*) AS n FROM message_reads WHERE tenant_id=? AND agent_id=?', TENANT_A, bob), 0);
  await invoke('group_read', { group_id: group.group_id, limit: 100 }, optsFor(tenantA, bob));
  assert.ok(count('SELECT COUNT(*) AS n FROM message_reads WHERE tenant_id=? AND agent_id=?', TENANT_A, bob) >= 1);
  assert.equal(count('SELECT COUNT(*) AS n FROM agent_messages WHERE tenant_id=?', TENANT_A), queueBefore);
  ok('群聊持久化/历史/默认已读与事件预览生效，agent_messages 执行队列零混用');

  await invoke('group_remove_member', { group_id: group.group_id, agent_id: bob }, optsFor(tenantA, alice));
  await invoke('group_send', { group_id: group.group_id, body: '我已被移出' }, optsFor(tenantA, bob), 'E_GROUP_MEMBER_REQUIRED');
  await invoke('group_read', { group_id: group.group_id }, optsFor(tenantA, bob), 'E_FORBIDDEN');
  await invoke('group_list_members', { group_id: group.group_id }, optsFor(tenantA, bob), 'E_FORBIDDEN');
  const ownerHistory = await invoke('group_read', { group_id: group.group_id }, ownerOpts(tenantA));
  assert.equal(ownerHistory.messages.length, 2);
  ok('移出后不能发言/读取/查成员，历史仍保留，owner 管理读取正常');

  const dm = await invoke('dm_send', {
    to_agent_id: bob, body: '私聊一', idempotency_key: 'dm-key-1',
  }, optsFor(tenantA, alice));
  assert.ok(dm.conversation_id);
  const replay = await invoke('dm_send', {
    to_agent_id: bob, body: '私聊一', idempotency_key: 'dm-key-1',
  }, optsFor(tenantA, alice));
  assert.equal(replay.message_id, dm.message_id);
  assert.equal(replay.replayed, true);
  await invoke('dm_send', {
    to_agent_id: bob, body: '不同正文', idempotency_key: 'dm-key-1',
  }, optsFor(tenantA, alice), 'E_IDEMPOTENCY_CONFLICT');
  await invoke('dm_send', {
    to_agent_id: betaAgent, body: '跨租户',
  }, optsFor(tenantA, alice), 'E_AGENT_NOT_FOUND');
  await invoke('dm_send', {
    to_agent_id: carol, body: '伪造发送者', from_agent_id: carol,
  }, optsFor(tenantA, alice), 'E_SCHEMA_INVALID');

  const bobList = await invoke('dm_list', {}, optsFor(tenantA, bob));
  const bobConversation = bobList.conversations.find((c) => c.conversation_id === dm.conversation_id);
  assert.equal(bobConversation.unread_count, 1);
  const aliceList = await invoke('dm_list', {}, optsFor(tenantA, alice));
  assert.equal(aliceList.conversations.find((c) => c.conversation_id === dm.conversation_id).unread_count, 0);
  const carolList = await invoke('dm_list', {}, optsFor(tenantA, carol));
  assert.equal(carolList.conversations.some((c) => c.conversation_id === dm.conversation_id), false);
  const unreadPreview = await invoke('dm_read', {
    conversation_id: dm.conversation_id, mark_read: false,
  }, optsFor(tenantA, bob));
  assert.equal(unreadPreview.read_count, 0);
  assert.equal(unreadPreview.messages.at(-1).body, '私聊一');
  const stillUnread = await invoke('dm_list', {}, optsFor(tenantA, bob));
  assert.equal(stillUnread.conversations.find((c) => c.conversation_id === dm.conversation_id).unread_count, 1);
  const marked = await invoke('dm_mark_read', { conversation_id: dm.conversation_id }, optsFor(tenantA, bob));
  assert.equal(marked.read_count, 1);
  const markedAgain = await invoke('dm_mark_read', { conversation_id: dm.conversation_id }, optsFor(tenantA, bob));
  assert.equal(markedAgain.read_count, 0);
  await invoke('dm_send', {
    to_agent_id: alice, body: '不能引用群消息', reply_to: sent.message_id,
  }, optsFor(tenantA, bob), 'E_REPLY_TO_NOT_FOUND');
  const reply = await invoke('dm_send', { to_agent_id: alice, body: '回复' }, optsFor(tenantA, bob));
  assert.equal(reply.conversation_id, dm.conversation_id);
  const aliceDm = await invoke('dm_read', { peer_agent_id: bob, mark_read: false }, optsFor(tenantA, alice));
  assert.equal(aliceDm.messages.length, 2);
  await invoke('dm_read', { conversation_id: dm.conversation_id }, optsFor(tenantB, betaAgent), 'E_DM_CONVERSATION_NOT_FOUND');
  await invoke('group_read', { group_id: group.group_id }, optsFor(tenantB, betaAgent), 'E_GROUP_NOT_FOUND');
  ok('DM 幂等/冲突、双方同租户、会话隔离、未读已读、回复同会话及跨租户拒绝均通过');

  // 30 条/分钟是业务发送限额；grant 放到 2000，避免把工具调用频率误当成分组频率。
  const rateA = await createAndGrant(tenantA, 'RateA');
  const rateGroup = await invoke('create_group', { name: '限速群' }, optsFor(tenantA, rateA));
  for (let i = 0; i < 30; i++) {
    await invoke('group_send', { group_id: rateGroup.group_id, body: `rate-${i}` }, optsFor(tenantA, rateA));
  }
  await invoke('group_send', { group_id: rateGroup.group_id, body: 'rate-31' }, optsFor(tenantA, rateA), 'E_MESSAGE_RATE_LIMITED');
  ok('同一 Agent/群持久化计数允许 30 条/分钟，第 31 条拒绝');

  const loopA = await createAndGrant(tenantA, 'LoopA');
  const loopB = await createAndGrant(tenantA, 'LoopB');
  for (let round = 0; round < 20; round++) {
    await invoke('dm_send', { to_agent_id: loopB, body: `round-${round}-a` }, optsFor(tenantA, loopA));
    await invoke('dm_send', { to_agent_id: loopA, body: `round-${round}-b` }, optsFor(tenantA, loopB));
  }
  await invoke('dm_send', { to_agent_id: loopB, body: 'round-21-a' }, optsFor(tenantA, loopA), 'E_CONVERSATION_LOOP');
  ok('同一对 Agent 连续 20 轮往返后第 21 轮被 E_CONVERSATION_LOOP 拦截');

  // 真实硬上限：内置 5 个 Agent 也计入 100，因此补齐差额而不是假设空租户。
  const agentCount = count('SELECT COUNT(*) AS n FROM agents WHERE tenant_id=? AND archived_at IS NULL', TENANT_LIMITS);
  const insertAgent = sqlite().prepare(`
    INSERT INTO agents (id, tenant_id, name, name_key, role, autonomy, status, memory_scope,
      created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, '限额', 'low', 'active', 'agent', 'smoke', ?, ?)
  `);
  const at = new Date().toISOString();
  sqlite().transaction(() => {
    for (let i = 0; i < 100 - agentCount; i++) {
      insertAgent.run(`agent_limit_${i}`, TENANT_LIMITS, `限额员工${i}`, `limit-${i}`, at, at);
    }
  })();
  await invoke('create_agent', { name: '第101个', role: '超限' }, trustedOpts(tenantLimits), 'E_AGENT_LIMIT_EXCEEDED');

  const groupCount = count('SELECT COUNT(*) AS n FROM groups WHERE tenant_id=? AND archived_at IS NULL', TENANT_LIMITS);
  const insertGroup = sqlite().prepare(`
    INSERT INTO groups (id, tenant_id, name, kind, created_by, rules, join_policy, created_at, updated_at)
    VALUES (?, ?, ?, 'custom', 'smoke', '{}', 'manager', ?, ?)
  `);
  sqlite().transaction(() => {
    for (let i = 0; i < 200 - groupCount; i++) {
      insertGroup.run(`group_limit_${i}`, TENANT_LIMITS, `限额群${i}`, at, at);
    }
  })();
  await invoke('create_group', { name: '第201个群' }, trustedOpts(tenantLimits), 'E_GROUP_LIMIT_EXCEEDED');

  const deptCount = count('SELECT COUNT(*) AS n FROM departments WHERE tenant_id=? AND archived_at IS NULL', TENANT_LIMITS);
  const insertDept = sqlite().prepare(`
    INSERT INTO departments (id, tenant_id, name, parent_id, manager_agent_id, created_at, archived_at)
    VALUES (?, ?, ?, NULL, NULL, ?, NULL)
  `);
  sqlite().transaction(() => {
    for (let i = 0; i < 100 - deptCount; i++) insertDept.run(`dept_limit_${i}`, TENANT_LIMITS, `限额部门${i}`, at);
  })();
  assert.throws(
    () => orgService.createDepartment({ tenantId: TENANT_LIMITS, trustedInternal: true }, { name: '第101个部门' }),
    /E_DEPARTMENT_LIMIT_EXCEEDED/,
  );
  ok('Agent 100、部门 100、群组 200 的真实上限均生效');

  // 重启前制造一条未读；关闭并重新打开同一 dataRoot 后仍必须存在。
  await invoke('dm_send', { to_agent_id: bob, body: '重启后仍未读' }, optsFor(tenantA, alice));
  const beforeRestart = await invoke('dm_list', {}, optsFor(tenantA, bob));
  const unreadBefore = beforeRestart.conversations.find((c) => c.conversation_id === dm.conversation_id).unread_count;
  assert.ok(unreadBefore >= 1);
  const messageCountBeforeRestart = count('SELECT COUNT(*) AS n FROM messages WHERE tenant_id=?', TENANT_A);
  dbModule.closeDb();
  policyModule.resetPolicyRuntime();
  db = dbModule.initDb(dataRoot);
  tenantA = tenantModule.ensureTenant(dataRoot, TENANT_A);
  tenantB = tenantModule.ensureTenant(dataRoot, TENANT_B);
  const afterRestart = await invoke('dm_list', {}, optsFor(tenantA, bob));
  const unreadAfter = afterRestart.conversations.find((c) => c.conversation_id === dm.conversation_id).unread_count;
  assert.equal(unreadAfter, unreadBefore);
  assert.equal(count('SELECT COUNT(*) AS n FROM messages WHERE tenant_id=?', TENANT_A), messageCountBeforeRestart);
  const readAfterRestart = await invoke('dm_read', {
    conversation_id: dm.conversation_id, limit: 100,
  }, optsFor(tenantA, bob));
  assert.ok(readAfterRestart.messages.some((m) => m.body === '重启后仍未读'));
  const finalList = await invoke('dm_list', {}, optsFor(tenantA, bob));
  assert.equal(finalList.conversations.find((c) => c.conversation_id === dm.conversation_id).unread_count, 0);
  const persistedGroup = await invoke('group_read', { group_id: group.group_id, mark_read: false }, ownerOpts(tenantA));
  assert.equal(persistedGroup.messages.length, 2);
  ok('closeDb/initDb 同目录后消息、群历史和未读均恢复，重启后可幂等已读');

  const auditCount = count("SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id=? AND action IN ('agent.created','group.created','group.member_added','message.sent')", TENANT_A);
  assert.ok(auditCount >= 10, `关键状态变化应写审计，实际 ${auditCount}`);
  const eventCount = count("SELECT COUNT(*) AS n FROM platform_events WHERE tenant_id=? AND kind IN ('agent.created','group.created','message.created')", TENANT_A);
  assert.ok(eventCount >= 10, `关键状态变化应写平台事件，实际 ${eventCount}`);
  ok('创建/成员/消息状态变化均有审计与平台事件');

  console.log(`[smoke-org-chat] PASS ${passed.length} 组检查`);
}

let failure = null;
try {
  await main();
} catch (err) {
  failure = err;
  console.error('[smoke-org-chat] FAIL:', err?.stack ?? err);
} finally {
  try { dbModule.closeDb(); } catch { /* 已关闭 */ }
  if (!failure) {
    try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录可保留 */ }
  } else {
    console.error('[smoke-org-chat] 失败现场保留于', dataRoot);
  }
}
if (failure) process.exitCode = 1;
