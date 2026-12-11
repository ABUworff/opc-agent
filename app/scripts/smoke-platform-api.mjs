/**
 * Task 11 后端 API 面 smoke（真实 HTTP，不 mock 工具副作用）。
 *
 * 覆盖：
 * 1) owner 控制台 session：`session_id:'owner-console'` 首次调用自动创建真实 session 并持久化到
 *    settings（键 owner_console_session_id），第二次复用同一 session（settings 只有一条、session 数不增长），
 *    trace 归属真实 session（不再 404 E_SESSION_NOT_FOUND）。
 * 2) /api/tools/invoke 的 group_send / task_create 成功，并经平台只读列表核对真实落库。
 * 3) 平台写接口：tasks 创建（input/扁平两种 body）与完成；swarms spawn/列表/详情/aggregate/cancel；
 *    skills 注册/启用/绑定/解绑/停用；plugins install → 真实审批 → apply → trust → enable → bind。
 * 4) CU permission / estop（真实 cu_permissions / cu_stops 行）。
 * 5) 安全与错误映射：跨租户 404、非法审批 decision 400、非法 tenant_id 400、未授权 Origin 403。
 *
 * 真实依赖：better-sqlite3 临时 dataRoot、真实 initDb/ensureTenant/loadTools、真实 handleRequest 路由
 * （node:http 随机回环端口 + fetch），不 mock 业务副作用，不使用 skip/xfail；任一断言失败即非零退出。
 *
 * 运行：cd app && node --import tsx scripts/smoke-platform-api.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appRoot = path.resolve(import.meta.dirname, '..');
const toUrl = (relative) => pathToFileURL(path.join(appRoot, relative)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-platform-api-'));

const dbmod = await import(toUrl('packages/backend/src/data/db.ts'));
dbmod.initDb(dataRoot);
const tenantMod = await import(toUrl('packages/backend/src/data/tenant.ts'));
const registry = await import(toUrl('packages/backend/src/tools/registry.ts'));
await registry.loadTools(path.join(appRoot, 'packages/backend/src/tools'));
const { handleRequest } = await import(toUrl('packages/backend/src/api/routes.ts'));
const { OWNER_CONSOLE_SETTING_KEY } = await import(toUrl('packages/backend/src/api/owner-session.ts'));

const stamp = Date.now();
const TENANT = `api-smoke-${stamp}`;
const OTHER_TENANT = `api-other-${stamp}`;
tenantMod.ensureTenant(dataRoot, TENANT);
tenantMod.ensureTenant(dataRoot, OTHER_TENANT);

// 真实后端入口：与 index.ts 相同的 createServer + handleRequest，只把端口交给系统分配。
const server = http.createServer((req, res) => {
  handleRequest(req, res, { version: 'smoke-platform-api' }).catch((err) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code: 'E_SMOKE_HARNESS', message: err instanceof Error ? err.message : String(err) } }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

let passed = 0;
function ok(label, detail) {
  passed++;
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
}
function section(title) {
  console.log(`\n[${title}]`);
}
const sqlite = () => dbmod.getDb().sqlite;

/** 真实 HTTP：body 为对象时自动 JSON 序列化（GET/HEAD 不带 body，fetch 会拒绝）。 */
async function req(pathname, init = {}) {
  const { body, headers, ...rest } = init;
  const res = await fetch(`${BASE}${pathname}`, {
    ...rest,
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

const withTenant = (tenantId, extra = {}) =>
  '?' + new URLSearchParams({ tenant_id: tenantId, ...extra }).toString();

function invoke(tool, input, tenantId = TENANT, sessionId = 'owner-console') {
  return req('/api/tools/invoke', {
    method: 'POST',
    body: { tool, input, session_id: sessionId, tenant_id: tenantId },
  });
}

function countSessions(tenantId) {
  return Number(sqlite().prepare('SELECT COUNT(*) AS n FROM sessions WHERE tenant_id = ?').get(tenantId).n);
}
function ownerConsoleSettings(tenantId) {
  return sqlite().prepare('SELECT * FROM settings WHERE tenant_id = ? AND key = ?')
    .all(tenantId, OWNER_CONSOLE_SETTING_KEY);
}

const created = {};

try {
  /* ------------------------- 1. owner 控制台 session ------------------------- */
  section('owner-console session');

  const sessionsBefore = countSessions(TENANT);
  const first = await invoke('task_create', {
    title: `老板控制台任务 ${stamp}`,
    acceptance: '人工核对结果',
    priority: 'normal',
  });
  assert.equal(first.status, 200, `task_create HTTP ${first.status}: ${JSON.stringify(first.body)}`);
  assert.equal(first.body.ok, true, JSON.stringify(first.body));
  assert.equal(first.body.output.status, 'todo');
  const ownerSessionId = first.body.session_id;
  assert.equal(typeof ownerSessionId, 'string');
  assert.notEqual(ownerSessionId, 'owner-console', 'owner-console 必须被解析成真实 session');
  created.consoleTaskId = first.body.output.task_id;

  const settingsAfterFirst = ownerConsoleSettings(TENANT);
  assert.equal(settingsAfterFirst.length, 1, 'settings 里 owner 控制台键必须只有一条');
  assert.equal(settingsAfterFirst[0].value, ownerSessionId);
  assert.equal(countSessions(TENANT), sessionsBefore + 1, '首次调用应恰好新建 1 个 session');
  ok('首次调用自动创建真实 session 并写回 settings', `${ownerSessionId.slice(0, 8)}…`);

  const second = await invoke('task_list', { limit: 20 });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.ok, true);
  assert.equal(second.body.session_id, ownerSessionId, '第二次调用必须复用同一 session');
  assert.equal(ownerConsoleSettings(TENANT).length, 1, 'settings 仍只有一条');
  assert.equal(countSessions(TENANT), sessionsBefore + 1, '第二次调用不得新建 session');
  ok('第二次调用复用同一 session（session 数不增长、settings 只有一条）');

  // trace 归属：第一/第二次调用的 trace 都挂在真实 session 上（此前会 404 E_SESSION_NOT_FOUND）。
  const traces = await req(`/api/traces${withTenant(TENANT, { session_id: ownerSessionId, limit: '200' })}`);
  assert.equal(traces.status, 200, JSON.stringify(traces.body));
  const tools = (traces.body.traces ?? []).map((t) => t.tool);
  assert.ok(tools.includes('task_create'), `trace 缺少 task_create：${tools.join(',')}`);
  assert.ok(tools.includes('task_list'), `trace 缺少 task_list：${tools.join(',')}`);
  assert.ok((traces.body.traces ?? []).every((t) => t.session_id === ownerSessionId));
  ok('trace 归属真实 session', `${tools.length} 条 trace`);

  const missingSession = await invoke('task_list', {}, TENANT, 'no-such-session');
  assert.equal(missingSession.status, 404, JSON.stringify(missingSession.body));
  assert.equal(missingSession.body.error.code, 'E_SESSION_NOT_FOUND');
  ok('其他 session 仍严格校验归属（不存在 → 404）');

  /* ------------------------- 2. /api/tools/invoke 写工具 ------------------------- */
  section('/api/tools/invoke');

  const group = await invoke('create_group', { name: `老板群 ${stamp}`, kind: 'custom' });
  assert.equal(group.status, 200, JSON.stringify(group.body));
  assert.equal(group.body.ok, true);
  created.groupId = group.body.output.group_id;

  const send = await invoke('group_send', { group_id: created.groupId, body: '今天的重点是发布检查单' });
  assert.equal(send.status, 200, JSON.stringify(send.body));
  assert.equal(send.body.ok, true);
  assert.equal(typeof send.body.output.message_id, 'string');
  const messages = await req(`/api/platform/messages${withTenant(TENANT, { group_id: created.groupId, limit: '50' })}`);
  assert.equal(messages.status, 200, JSON.stringify(messages.body));
  assert.ok(messages.body.items.some((m) => m.body === '今天的重点是发布检查单'), '群消息未落库');
  ok('group_send 成功并经 /api/platform/messages 读到真实消息');

  /* ------------------------- 3. 平台任务写接口 ------------------------- */
  section('platform tasks');

  const taskA = await req(`/api/platform/tasks${withTenant(TENANT)}`, {
    method: 'POST',
    body: { input: { title: `平台任务A ${stamp}`, acceptance: '老板验收 A', priority: 'high' } },
  });
  assert.equal(taskA.status, 201, JSON.stringify(taskA.body));
  assert.equal(taskA.body.ok, true);
  assert.equal(taskA.body.output.task.title, `平台任务A ${stamp}`);
  created.taskId = taskA.body.output.task_id;
  ok('POST /api/platform/tasks（body.input）创建成功', created.taskId);

  const taskB = await req(`/api/platform/tasks${withTenant(TENANT)}`, {
    method: 'POST',
    body: { title: `平台任务B ${stamp}`, acceptance: '老板验收 B', priority: 'normal', session_id: 'owner-console' },
  });
  assert.equal(taskB.status, 201, JSON.stringify(taskB.body));
  assert.equal(taskB.body.ok, true);
  ok('POST /api/platform/tasks（扁平字段）创建成功');

  const taskList = await req(`/api/platform/tasks${withTenant(TENANT, { limit: '100' })}`);
  assert.equal(taskList.status, 200);
  const titles = taskList.body.items.map((t) => t.title);
  assert.ok(titles.includes(`平台任务A ${stamp}`) && titles.includes(`平台任务B ${stamp}`), '平台任务列表缺少新建任务');
  ok('GET /api/platform/tasks 列表反映新建任务', `${taskList.body.total} 条`);

  const complete = await req(`/api/platform/tasks/${encodeURIComponent(created.taskId)}/complete${withTenant(TENANT)}`, {
    method: 'POST',
    body: { input: { result: '已完成并通过自查', acceptance: '老板验收 A' } },
  });
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal(complete.body.ok, true);
  assert.equal(complete.body.output.status, 'done');
  const completedTask = await req(`/api/platform/tasks/${encodeURIComponent(created.taskId)}${withTenant(TENANT)}`);
  assert.equal(completedTask.body.item.status, 'done');
  ok('POST /api/platform/tasks/:id/complete 完成任务', complete.body.output.status);

  const completeAgain = await req(`/api/platform/tasks/${encodeURIComponent(created.taskId)}/complete${withTenant(TENANT)}`, {
    method: 'POST',
    body: { input: { result: '已完成并通过自查' } },
  });
  assert.equal(completeAgain.status, 200, JSON.stringify(completeAgain.body));
  assert.equal(completeAgain.body.output.noop, true, '相同结果重复完成必须幂等');
  ok('重复完成幂等（noop=true）');

  /* ------------------------- 4. Swarm ------------------------- */
  section('platform swarms');

  const spawn = await req(`/api/platform/swarms${withTenant(TENANT)}`, {
    method: 'POST',
    body: {
      input: {
        goal: `平台 Swarm 冒烟 ${stamp}`,
        members: [
          { name: 'researcher', role: 'research', task: '列出三条发布检查项' },
          { name: 'designer', role: 'design', task: '给出检查单排版建议' },
        ],
      },
    },
  });
  assert.equal(spawn.status, 201, JSON.stringify(spawn.body));
  assert.equal(spawn.body.ok, true);
  created.swarmId = spawn.body.output.swarm_id;
  assert.ok(created.swarmId.startsWith('swarm'));
  assert.equal(spawn.body.output.members.length, 2);
  ok('POST /api/platform/swarms 创建 Swarm', `${created.swarmId} status=${spawn.body.output.status}`);

  const swarmList = await req(`/api/platform/swarms${withTenant(TENANT, { limit: '50' })}`);
  assert.equal(swarmList.status, 200);
  assert.ok(swarmList.body.items.some((s) => s.id === created.swarmId), 'Swarm 列表缺少新建 Swarm');
  const swarmDetail = await req(`/api/platform/swarms/${encodeURIComponent(created.swarmId)}${withTenant(TENANT)}`);
  assert.equal(swarmDetail.status, 200, JSON.stringify(swarmDetail.body));
  assert.equal(swarmDetail.body.item.goal, `平台 Swarm 冒烟 ${stamp}`);
  const members = await req(`/api/platform/swarm_members${withTenant(TENANT, { swarm_id: created.swarmId })}`);
  assert.equal(members.status, 200);
  assert.equal(members.body.items.length, 2);
  ok('Swarm 列表/详情/成员列表读取一致');

  const aggregate = await req(`/api/platform/swarms/${encodeURIComponent(created.swarmId)}/aggregate${withTenant(TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(aggregate.status, 200, JSON.stringify(aggregate.body));
  assert.equal(aggregate.body.ok, true);
  assert.equal(aggregate.body.output.swarm_id, created.swarmId);
  assert.equal(typeof aggregate.body.output.summary_text, 'string');
  ok('POST /api/platform/swarms/:id/aggregate 返回真实聚合', aggregate.body.output.summary_text.slice(0, 40));

  const cancel = await req(`/api/platform/swarms/${encodeURIComponent(created.swarmId)}/cancel${withTenant(TENANT)}`, {
    method: 'POST',
    body: { input: { reason: '冒烟结束，主动取消' } },
  });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.equal(cancel.body.ok, true);
  assert.equal(cancel.body.output.status, 'canceled');
  const canceledDetail = await req(`/api/platform/swarms/${encodeURIComponent(created.swarmId)}${withTenant(TENANT)}`);
  assert.equal(canceledDetail.body.item.status, 'canceled');
  ok('POST /api/platform/swarms/:id/cancel 级联取消', `canceled_members=${cancel.body.output.canceled_members}`);

  /* ------------------------- 5. 技能 ------------------------- */
  section('platform skills');

  const skill = await req(`/api/platform/skills${withTenant(TENANT)}`, {
    method: 'POST',
    body: {
      input: {
        name: `发布检查-${stamp}`,
        version: '1.0.0',
        scope: 'tenant',
        content: '按发布检查单逐项核对，只做只读核查并输出结论。',
        permissions: ['tool:read', 'tool:grep'],
        source: 'owner-console smoke',
      },
    },
  });
  assert.equal(skill.status, 201, JSON.stringify(skill.body));
  assert.equal(skill.body.ok, true);
  created.skillId = skill.body.output.skill_id;
  assert.equal(skill.body.output.enabled, false, '注册后默认未启用');
  ok('POST /api/platform/skills 注册技能', created.skillId);

  const enable = await req(`/api/platform/skills/${encodeURIComponent(created.skillId)}/enable${withTenant(TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(enable.status, 200, JSON.stringify(enable.body));
  assert.equal(enable.body.output.enabled, true);
  ok('POST /api/platform/skills/:id/enable 启用技能');

  const bind = await req(`/api/platform/skills/${encodeURIComponent(created.skillId)}/bind${withTenant(TENANT)}`, {
    method: 'POST',
    body: { agent_id: `agent_secretary_${TENANT}` },
  });
  assert.equal(bind.status, 200, JSON.stringify(bind.body));
  assert.equal(bind.body.ok, true);
  assert.equal(bind.body.output.bound, true);
  ok('POST /api/platform/skills/:id/bind 绑定到 Agent', bind.body.output.agent_id);

  const unbind = await req(`/api/platform/skills/${encodeURIComponent(created.skillId)}/unbind${withTenant(TENANT)}`, {
    method: 'POST',
    body: { agent_id: `agent_secretary_${TENANT}` },
  });
  assert.equal(unbind.status, 200, JSON.stringify(unbind.body));
  assert.equal(unbind.body.output.revoked, true);
  ok('POST /api/platform/skills/:id/unbind 解绑');

  const disable = await req(`/api/platform/skills/${encodeURIComponent(created.skillId)}/disable${withTenant(TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(disable.status, 200, JSON.stringify(disable.body));
  assert.equal(disable.body.output.enabled, false);
  const bindDisabled = await req(`/api/platform/skills/${encodeURIComponent(created.skillId)}/bind${withTenant(TENANT)}`, {
    method: 'POST',
    body: { agent_id: `agent_secretary_${TENANT}` },
  });
  assert.equal(bindDisabled.status, 409, JSON.stringify(bindDisabled.body));
  assert.equal(bindDisabled.body.error.code, 'E_SKILL_NOT_ENABLED');
  ok('停用后绑定被拒（409 E_SKILL_NOT_ENABLED），技能状态真实生效');

  const skills = await req(`/api/platform/skills${withTenant(TENANT, { limit: '50' })}`);
  assert.equal(skills.status, 200);
  assert.ok(skills.body.items.some((s) => s.id === created.skillId), '技能列表缺少新技能');
  ok('GET /api/platform/skills 列表反映技能');

  /* ------------------------- 6. 插件（真实审批链） ------------------------- */
  section('platform plugins');

  const install = await req(`/api/platform/plugins${withTenant(TENANT)}`, {
    method: 'POST',
    body: {
      input: {
        name: `发布助手-${stamp}`,
        version: '1.0.0',
        source: 'local:./plugins/release-helper',
        tools: ['plugin_list', 'skill_list'],
        manifest: { description: '只读汇总发布状态', entry: 'index.js', capabilities: ['release'] },
      },
    },
  });
  assert.equal(install.status, 201, JSON.stringify(install.body));
  assert.equal(install.body.ok, true);
  created.pluginId = install.body.output.plugin_id;
  created.approvalId = install.body.output.approval_id;
  assert.equal(install.body.output.install_status, 'pending_approval');
  assert.equal(install.body.output.plugin.trusted, false);
  ok('POST /api/platform/plugins 登记安装（pending_approval + 审批）', created.approvalId);

  const enableBeforeApproval = await req(`/api/platform/plugins/${encodeURIComponent(created.pluginId)}/enable${withTenant(TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(enableBeforeApproval.status, 409, JSON.stringify(enableBeforeApproval.body));
  assert.equal(enableBeforeApproval.body.error.code, 'E_PLUGIN_NOT_APPROVED');
  ok('未批准插件不能启用（409 E_PLUGIN_NOT_APPROVED）');

  const pending = await req(`/api/platform/approvals${withTenant(TENANT, { status: 'pending', limit: '50' })}`);
  assert.equal(pending.status, 200);
  const approval = pending.body.items.find((a) => a.id === created.approvalId);
  assert.ok(approval, '审批列表缺少插件安装审批');
  assert.equal(approval.action, 'plugin.install');
  ok('审批列表包含真实 plugin.install 审批');

  const badDecision = await req(`/api/platform/approvals/${encodeURIComponent(created.approvalId)}/decide${withTenant(TENANT)}`, {
    method: 'POST',
    body: { decision: 'maybe', reason: '非法决定' },
  });
  assert.equal(badDecision.status, 400, JSON.stringify(badDecision.body));
  assert.equal(badDecision.body.error.code, 'E_APPROVAL_DECISION_INVALID');
  ok('非法审批 decision → 400 E_APPROVAL_DECISION_INVALID');

  const decide = await req(`/api/platform/approvals/${encodeURIComponent(created.approvalId)}/decide${withTenant(TENANT)}`, {
    method: 'POST',
    body: { decision: 'approved', reason: '冒烟：批准安装只读插件' },
  });
  assert.equal(decide.status, 200, JSON.stringify(decide.body));
  assert.equal(decide.body.status, 'approved');
  ok('owner 真实批准安装审批', decide.body.decided_by);

  const apply = await req(`/api/platform/plugins/${encodeURIComponent(created.pluginId)}/apply${withTenant(TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(apply.status, 200, JSON.stringify(apply.body));
  assert.equal(apply.body.ok, true);
  assert.equal(apply.body.output.install_status, 'installed');
  ok('POST /api/platform/plugins/:id/apply 落地安装', apply.body.output.install_status);

  const enableBeforeTrust = await req(`/api/platform/plugins/${encodeURIComponent(created.pluginId)}/enable${withTenant(TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(enableBeforeTrust.status, 409, JSON.stringify(enableBeforeTrust.body));
  assert.equal(enableBeforeTrust.body.error.code, 'E_PLUGIN_NOT_TRUSTED');
  ok('未信任插件不能启用（409 E_PLUGIN_NOT_TRUSTED）');

  const trust = await req(`/api/platform/plugins/${encodeURIComponent(created.pluginId)}/trust${withTenant(TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(trust.status, 200, JSON.stringify(trust.body));
  assert.equal(trust.body.output.trusted, true);
  ok('POST /api/platform/plugins/:id/trust 由 owner 显式信任');

  const enablePlugin = await req(`/api/platform/plugins/${encodeURIComponent(created.pluginId)}/enable${withTenant(TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(enablePlugin.status, 200, JSON.stringify(enablePlugin.body));
  assert.equal(enablePlugin.body.output.enabled, true);
  ok('POST /api/platform/plugins/:id/enable 启用插件');

  const pluginBind = await req(`/api/platform/plugins/${encodeURIComponent(created.pluginId)}/bind${withTenant(TENANT)}`, {
    method: 'POST',
    body: { agent_id: `agent_secretary_${TENANT}` },
  });
  assert.equal(pluginBind.status, 200, JSON.stringify(pluginBind.body));
  assert.equal(pluginBind.body.ok, true);
  assert.ok(pluginBind.body.output.granted.length >= 1, '插件绑定应授予其声明工具');
  ok('POST /api/platform/plugins/:id/bind 绑定并授予声明工具', pluginBind.body.output.granted.join(','));

  const pluginRow = await req(`/api/platform/plugins/${encodeURIComponent(created.pluginId)}${withTenant(TENANT)}`);
  assert.equal(pluginRow.status, 200);
  assert.equal(pluginRow.body.item.install_status, 'installed');
  assert.equal(pluginRow.body.item.trusted, true);
  assert.equal(pluginRow.body.item.enabled, true);
  ok('插件终态 install_status=installed / trusted / enabled');

  const pluginDisable = await req(`/api/platform/plugins/${encodeURIComponent(created.pluginId)}/disable${withTenant(TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(pluginDisable.status, 200, JSON.stringify(pluginDisable.body));
  assert.equal(pluginDisable.body.output.enabled, false);
  assert.ok(pluginDisable.body.output.revoked_agents >= 1, '停用插件应撤销已授予的工具');
  ok('POST /api/platform/plugins/:id/disable 停用并撤销授权', `revoked_agents=${pluginDisable.body.output.revoked_agents}`);

  /* ------------------------- 7. CU 权限/急停 ------------------------- */
  section('CU');

  const permission = await req(`/api/platform/cu/permission${withTenant(TENANT)}`, {
    method: 'POST',
    body: { session_id: ownerSessionId, permission: 'manual', reason: '冒烟：会话权限' },
  });
  assert.equal(permission.status, 200, JSON.stringify(permission.body));
  assert.equal(permission.body.permission, 'manual');
  const permissionRow = sqlite().prepare(
    'SELECT permission FROM cu_permissions WHERE tenant_id = ? AND session_id = ? AND agent_id = ?',
  ).get(TENANT, ownerSessionId, '');
  assert.equal(permissionRow.permission, 'manual');
  ok('POST /api/platform/cu/permission 持久化会话权限', permission.body.permission);

  // 默认状态：未急停、不进执行、不改变任何 CU 行。
  const defaultStatus = await req(`/api/platform/cu/status${withTenant(TENANT, { session_id: ownerSessionId })}`);
  assert.equal(defaultStatus.status, 200, JSON.stringify(defaultStatus.body));
  assert.deepEqual(
    Object.keys(defaultStatus.body).sort(),
    ['adapter', 'permission', 'session_id', 'stopped'],
    `状态字段必须恰好是 stopped/adapter/permission/session_id：${JSON.stringify(defaultStatus.body)}`,
  );
  assert.equal(defaultStatus.body.stopped, false);
  assert.equal(defaultStatus.body.adapter, 'mock', `未注入真实执行器时 adapter 应为 mock：${defaultStatus.body.adapter}`);
  assert.equal(defaultStatus.body.permission, 'manual');
  assert.equal(defaultStatus.body.session_id, ownerSessionId);
  ok('GET /api/platform/cu/status 默认状态（stopped=false / adapter=mock / permission=manual）');

  const estop = await req(`/api/platform/cu/estop${withTenant(TENANT)}`, {
    method: 'POST',
    body: { stopped: true, reason: '冒烟：急停' },
  });
  assert.equal(estop.status, 200, JSON.stringify(estop.body));
  assert.equal(estop.body.stopped, true);
  assert.equal(Number(sqlite().prepare("SELECT stopped FROM cu_stops WHERE scope_key='global'").get().stopped), 1);
  const stoppedStatus = await req(`/api/platform/cu/status${withTenant(TENANT, { session_id: ownerSessionId })}`);
  assert.equal(stoppedStatus.status, 200, JSON.stringify(stoppedStatus.body));
  assert.equal(stoppedStatus.body.stopped, true, '急停后状态必须是 stopped=true');
  assert.equal(stoppedStatus.body.session_id, ownerSessionId);
  ok('GET /api/platform/cu/status 急停后 stopped=true', `adapter=${stoppedStatus.body.adapter}`);

  const resume = await req(`/api/platform/cu/estop${withTenant(TENANT)}`, {
    method: 'POST',
    body: { stopped: false, reason: '冒烟：恢复' },
  });
  assert.equal(resume.status, 200, JSON.stringify(resume.body));
  assert.equal(resume.body.stopped, false);
  assert.equal(Number(sqlite().prepare("SELECT stopped FROM cu_stops WHERE scope_key='global'").get().stopped), 0);
  const resumedStatus = await req(`/api/platform/cu/status${withTenant(TENANT, { session_id: ownerSessionId })}`);
  assert.equal(resumedStatus.status, 200, JSON.stringify(resumedStatus.body));
  assert.equal(resumedStatus.body.stopped, false, '恢复后状态必须是 stopped=false');
  assert.equal(resumedStatus.body.permission, 'manual', '恢复不应改动会话权限');
  ok('POST /api/platform/cu/estop 急停与恢复正常', `status.stopped=${resumedStatus.body.stopped}`);

  // 只读状态的边界：无 session_id → 400；跨租户/不存在 → 404（不泄露别的租户状态）。
  const noSession = await req(`/api/platform/cu/status${withTenant(TENANT)}`);
  assert.equal(noSession.status, 400, JSON.stringify(noSession.body));
  assert.equal(noSession.body.error.code, 'E_SCHEMA_INVALID');
  const crossSession = await req(`/api/platform/cu/status${withTenant(OTHER_TENANT, { session_id: ownerSessionId })}`);
  assert.equal(crossSession.status, 404, JSON.stringify(crossSession.body));
  assert.equal(crossSession.body.error.code, 'E_SESSION_NOT_FOUND');
  const ghostSession = await req(`/api/platform/cu/status${withTenant(TENANT, { session_id: `ghost-${stamp}` })}`);
  assert.equal(ghostSession.status, 404, JSON.stringify(ghostSession.body));
  ok('GET /api/platform/cu/status：无 session_id→400，跨租户/不存在 session→404');

  /* ------------------------- 7b. 管理动作 trace ------------------------- */
  section('管理动作 trace');

  const managementTrace = (action, okFlag) => sqlite().prepare(`
    SELECT tool, ok, latency_ms, session_id, input, error FROM traces
    WHERE tenant_id = ? AND tool = ? AND ok = ? ORDER BY id DESC LIMIT 1
  `).get(TENANT, action, okFlag);

  // 起一次真实运行（管理动作里唯一有副作用、且此前完全没有 trace 的入口）。
  const runStart = await req(`/api/platform/agents/runs${withTenant(TENANT)}`, {
    method: 'POST',
    body: {
      agent_id: `agent_secretary_${TENANT}`,
      input: { task: `管理动作 trace 用例 ${stamp}` },
      session_id: ownerSessionId,
    },
  });
  assert.equal(runStart.status, 202, JSON.stringify(runStart.body));
  assert.equal(typeof runStart.body.run_id, 'string');
  const runStartTrace = managementTrace('platform.agent_run.start', 1);
  assert.ok(runStartTrace, '起运行必须留下管理动作 trace');
  assert.equal(runStartTrace.session_id, ownerSessionId, 'trace 必须归属请求的会话');
  assert.equal(runStartTrace.ok, 1);
  assert.equal(typeof runStartTrace.latency_ms, 'number');
  assert.match(String(runStartTrace.input), /"agent_id"/, `trace.input 应记录目标 Agent：${runStartTrace.input}`);
  assert.doesNotMatch(String(runStartTrace.input), /管理动作 trace 用例/,
    `trace.input 不得记录任务正文：${runStartTrace.input}`);
  ok('POST /api/platform/agents/runs 成功并留下 ok 管理动作 trace（正文未入 trace）');

  const runStartDenied = await req(`/api/platform/agents/runs${withTenant(TENANT)}`, {
    method: 'POST',
    body: { agent_id: `agent_missing_${stamp}`, input: { task: '不存在的 Agent' }, session_id: ownerSessionId },
  });
  assert.equal(runStartDenied.status, 404, JSON.stringify(runStartDenied.body));
  assert.equal(runStartDenied.body.error.code, 'E_AGENT_NOT_FOUND');
  const deniedTrace = managementTrace('platform.agent_run.start', 0);
  assert.ok(deniedTrace, '失败的管理动作同样必须留 trace（否则无法按会话回看失败时序）');
  assert.match(String(deniedTrace.error), /^E_AGENT_NOT_FOUND/, `失败 trace 必须带归类错误码：${deniedTrace.error}`);
  ok('起运行失败也留 ok=false 管理动作 trace（error 为归类错误码）');

  const permissionTrace = managementTrace('platform.cu.permission', 1);
  assert.ok(permissionTrace, '缺少管理动作 trace：platform.cu.permission');
  assert.equal(permissionTrace.session_id, ownerSessionId, '权限变更的 trace 必须归属被改的会话');
  assert.equal(typeof permissionTrace.latency_ms, 'number');
  assert.match(String(permissionTrace.input), /"permission":"manual"/, `权限 trace 应记录新权限：${permissionTrace.input}`);
  assert.doesNotMatch(String(permissionTrace.input), /冒烟：/, `trace.input 不得带理由原文：${permissionTrace.input}`);

  // 全局急停没有会话：trace 按既定约定落 bootstrap（与 session_create 一致），scope 记 global。
  const globalEstopTrace = managementTrace('platform.cu.estop', 1);
  assert.ok(globalEstopTrace, '缺少管理动作 trace：platform.cu.estop');
  assert.equal(globalEstopTrace.session_id, 'bootstrap', '全局急停没有归属会话，trace 落 bootstrap');
  assert.equal(typeof globalEstopTrace.latency_ms, 'number');
  assert.match(String(globalEstopTrace.input), /"scope":"global"/, `急停 trace 应记录作用域：${globalEstopTrace.input}`);
  assert.doesNotMatch(String(globalEstopTrace.input), /冒烟：/, `trace.input 不得带理由原文：${globalEstopTrace.input}`);

  // 会话级急停：同一动作带 session_id 时 trace 必须挂到该会话，证明归属解析真实生效。
  const sessionEstop = await req(`/api/platform/cu/estop${withTenant(TENANT)}`, {
    method: 'POST',
    body: { stopped: false, session_id: ownerSessionId, reason: '冒烟：会话级恢复' },
  });
  assert.equal(sessionEstop.status, 200, JSON.stringify(sessionEstop.body));
  assert.equal(sessionEstop.body.stopped, false);
  const sessionEstopTrace = sqlite().prepare(`
    SELECT tool, session_id, input FROM traces
    WHERE tenant_id = ? AND tool = 'platform.cu.estop' AND session_id = ? ORDER BY id DESC LIMIT 1
  `).get(TENANT, ownerSessionId);
  assert.ok(sessionEstopTrace, '会话级急停的 trace 必须归属该会话');
  assert.match(String(sessionEstopTrace.input), /"scope":"session"/, `会话级急停应记 scope=session：${sessionEstopTrace.input}`);
  ok('CU permission / estop 各留一条管理动作 trace（会话归属、含 latency、无理由原文）');

  /* ------------------------- 8. 安全与错误映射 ------------------------- */
  section('security');

  const crossTask = await req(`/api/platform/tasks/${encodeURIComponent(created.taskId)}/complete${withTenant(OTHER_TENANT)}`, {
    method: 'POST',
    body: { input: { result: '越权完成' } },
  });
  assert.equal(crossTask.status, 404, JSON.stringify(crossTask.body));
  assert.equal(crossTask.body.error.code, 'E_TASK_NOT_FOUND');
  const crossSkill = await req(`/api/platform/skills/${encodeURIComponent(created.skillId)}/enable${withTenant(OTHER_TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(crossSkill.status, 404, JSON.stringify(crossSkill.body));
  assert.equal(crossSkill.body.error.code, 'E_SKILL_NOT_FOUND');
  const crossSwarm = await req(`/api/platform/swarms/${encodeURIComponent(created.swarmId)}/cancel${withTenant(OTHER_TENANT)}`, {
    method: 'POST',
    body: {},
  });
  assert.equal(crossSwarm.status, 404, JSON.stringify(crossSwarm.body));
  assert.equal(crossSwarm.body.error.code, 'E_SWARM_NOT_FOUND');
  const crossRead = await req(`/api/platform/tasks/${encodeURIComponent(created.taskId)}${withTenant(OTHER_TENANT)}`);
  assert.equal(crossRead.status, 404, JSON.stringify(crossRead.body));
  ok('跨租户写/读统一 404（task/skill/swarm）');

  const badTenant = await req('/api/platform/tasks?tenant_id=bad%20tenant!', {
    method: 'POST',
    body: { input: { title: '非法租户' } },
  });
  assert.equal(badTenant.status, 400, JSON.stringify(badTenant.body));
  assert.equal(badTenant.body.error.code, 'E_TENANT_ID_INVALID');
  ok('非法 tenant_id → 400 E_TENANT_ID_INVALID');

  const badOrigin = await req(`/api/platform/tasks${withTenant(TENANT)}`, {
    method: 'POST',
    headers: { origin: 'https://evil.example' },
    body: { input: { title: '跨站写入' } },
  });
  assert.equal(badOrigin.status, 403, JSON.stringify(badOrigin.body));
  assert.equal(badOrigin.body.error.code, 'E_ORIGIN_FORBIDDEN');
  const badOriginInvoke = await req('/api/tools/invoke', {
    method: 'POST',
    headers: { origin: 'https://evil.example' },
    body: { tool: 'task_create', input: { title: '跨站工具' }, session_id: 'owner-console', tenant_id: TENANT },
  });
  assert.equal(badOriginInvoke.status, 403, JSON.stringify(badOriginInvoke.body));
  assert.equal(badOriginInvoke.body.error.code, 'E_ORIGIN_FORBIDDEN');
  ok('未授权 Origin → 403 E_ORIGIN_FORBIDDEN（平台与工具入口）');

  const localOrigin = await req(`/api/platform/tasks${withTenant(TENANT)}`, {
    method: 'POST',
    headers: { origin: 'file://' },
    body: { input: { title: `Electron 本地任务 ${stamp}`, acceptance: '来自 file:// 入口' } },
  });
  assert.equal(localOrigin.status, 201, JSON.stringify(localOrigin.body));
  ok('file:// 本地源仍可写入（Origin 门禁只挡跨站）');

  console.log(`\nPASS ${passed} 项（dataRoot=${dataRoot}）`);
} catch (err) {
  console.error('\nFAIL:', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
} finally {
  await new Promise((resolve) => server.close(resolve));
  try { dbmod.closeDb(); } catch { /* 关闭失败不掩盖真实断言结果 */ }
  try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录清理由 OS 兜底 */ }
}
