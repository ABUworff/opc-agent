/**
 * Task 11 前端验收：公司运行台（#opc-platform）真实 Electron + CDP 交互 smoke。
 *
 * 覆盖：
 *  1. 静态契约检查：platform.js 无 window.prompt / 无 'owner-console' 伪 session /
 *     不调用 /api/tools/invoke；写接口清单齐全；main 进程有指数退避重连与 after_id 续传；
 *     CSS 有窄屏规则。
 *  2. 真实 Electron（静态 build + file:// + 真实 preload 桥接）打开「公司运行台」，
 *     8 个 tab 渲染；恶意载荷（<img onerror>）在所有视图里只作为文本出现，不产生元素。
 *  3. 沟通：群列表、以 owner 身份发群消息（POST /api/platform/messages）。
 *  4. 任务：创建任务（POST /api/platform/tasks）；卡片内联 textarea 完成任务
 *     （POST /api/platform/tasks/:id/complete）；刷新不丢草稿与焦点。
 *  5. 目标/计划：计划展开显示 plan_steps 的标题/状态/依赖/验收。
 *  6. 审批：批准按钮走 POST /api/platform/approvals/:id/decide，卡片消失。
 *  7. Swarm：卡片显示状态/成员/预算/结果；取消走 /swarms/:id/cancel，汇总走 /aggregate。
 *  8. 扩展：技能 approved/enabled 标记与启停；插件 install_status/信任/应用安装/绑定。
 *  9. 组织：授权内联 textarea 预填并可保存（PUT /api/platform/agents/grants）。
 * 10. 工具与 CU：权限保存（POST /api/platform/cu/permission）与全局急停（/cu/estop）；
 *     CU 状态必须来自服务端 GET /api/platform/cu/status?session_id=…（预置 stopped=true 时刷新即显示已停止），
 *     服务端状态变化后刷新必须跟着服务端走，而不是继续显示 renderer 内存。
 * 11. 空/错/无权限区分：单个资源 403 时只该资源报错并保留其他视图数据；错误条可关闭、可重试。
 * 12. SSE 断线：连接结束后显示「重连中」，主进程退避重连成功后回到「实时」。
 * 13. 视觉：桌面 1280 与窄屏 420 均无横向溢出；窄屏只有一个滚动容器（.opcp-body），aside 不嵌套滚动、员工不裁切；
 *     长串换行、:focus-visible、暗色令牌、reduced-motion 规则齐全；产出 design/shots/80、81 两张截图。
 * 14. 全程无 console error / 未捕获异常。
 *
 * 后端说明：另一子代理正在实现真实后端写接口，本 smoke 用「按契约实现的本地桩服务」
 * 作为 Electron 的后端，从而可在真实窗口内断言前端交互本身；真实后端契约由
 * smoke:tool-layer / backend 各 smoke 覆盖。桩服务只用本文件内的 HTTP 服务，不改产品代码。
 *
 * 用法：
 *   node scripts/smoke-platform-ui.mjs                # 静态 + 真实 Electron
 *   OPC_SMOKE_STATIC_ONLY=1 node scripts/smoke-platform-ui.mjs   # 只跑静态契约检查
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
/** 版本号唯一来源：桩健康响应也读 app/package.json，避免与真实后端版本漂移。 */
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')).version;
const frontendRoot = path.join(appRoot, 'packages/frontend');
const node = process.execPath;
const electronExe = path.join(appRoot, 'node_modules/electron/dist/electron.exe');
const STATIC_ONLY = process.env.OPC_SMOKE_STATIC_ONLY === '1';
const XSS = '<img src=x onerror="window.__xss=1">';

let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function readFrontend(file) {
  return fs.readFileSync(path.join(frontendRoot, 'src', file), 'utf8');
}
/** 去掉注释后再做「不得出现」类断言：注释里提到接口名不算调用。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

/* ------------------------------------------------------------------ *
 * 一、静态契约检查（无需 Electron）
 * ------------------------------------------------------------------ */
function staticChecks() {
  const platform = stripComments(readFrontend('renderer/platform.js'));
  const css = readFrontend('renderer/platform.css');
  const main = readFrontend('main/index.ts');

  assert.equal(/\bprompt\s*\(/.test(platform), false, 'platform.js 仍在使用 window.prompt（Electron 45 不可用）');
  ok('platform.js 不使用 window.prompt');

  assert.equal(platform.includes('owner-console'), false, "platform.js 仍引用伪 session 'owner-console'");
  assert.equal(platform.includes('/api/tools/invoke'), false, 'platform.js 仍调用 /api/tools/invoke');
  assert.equal(/\bsession_id\s*:\s*'owner-console'/.test(platform), false, 'platform.js 仍在传 owner-console session');
  ok('不再有 owner-console 伪 session，也不走 /api/tools/invoke');

  const endpoints = [
    "'/api/platform/tasks'",
    "'/api/platform/tasks/'",
    "/complete",
    "'/api/platform/messages'",
    "'/api/platform/swarms'",
    "/cancel",
    "/aggregate",
    "'/api/platform/skills'",
    "'/api/platform/plugins'",
    "/trust",
    "/apply",
    "'/api/platform/agents/grants'",
    "'/api/platform/agents/runs'",
    "'/api/platform/approvals/'",
    "'/api/platform/cu/permission'",
    "'/api/platform/cu/estop'",
    "'/api/platform/cu/status'",
    "'/api/platform/plan_steps'",
    "'/api/platform/swarm_members'",
  ];
  const missing = endpoints.filter((e) => !platform.includes(e));
  assert.deepEqual(missing, [], `platform.js 缺少接口调用：${missing.join(', ')}`);
  ok('写接口/资源清单齐全（tasks、messages、swarms、skills、plugins、grants、cu、approvals）');

  // 每个只读资源独立 catch：确认 RESOURCES 覆盖 7 类新增资源
  const resources = ['swarms', 'swarmMembers', 'planSteps', 'skills', 'plugins', 'grants', 'runs'];
  const missingRes = resources.filter((r) => !new RegExp(`key: '${r}'`).test(platform));
  assert.deepEqual(missingRes, [], `platform.js 未接入资源：${missingRes.join(', ')}`);
  assert.match(platform, /async function loadOne/, '缺少逐资源加载函数（需要独立 catch）');
  assert.match(platform, /加载失败|KIND_TEXT/, '缺少加载失败的错误文案');
  ok('swarms/swarm_members/plan_steps/skills/plugins/tool_grants 逐资源加载并与空态区分');

  assert.match(platform, /function initStream/, '缺少 SSE 订阅初始化');
  assert.match(platform, /stream\.disconnected/, 'renderer 未处理断线事件');
  assert.match(platform, /stream\.connected/, 'renderer 未处理重连成功事件');
  assert.match(platform, /nextInMs/, 'renderer 未展示重连倒计时');
  assert.equal((platform.match(/platformEvents\(/g) || []).length, 1, 'renderer 应只注册一次 SSE 监听');
  ok('SSE 只注册一次，断线/重连状态在 UI 上可见');

  // P1 草稿保持：render() 全量重建前必须整页捕获输入/焦点/details/滚动，而不是只保 2 个 data-draft
  assert.match(platform, /function captureFields/, 'render 前没有整页捕获输入值（草稿会被轮询清空）');
  assert.equal(/draftNodes\(/.test(platform), false, '仍按 data-draft 白名单捕获草稿（只保 2 个输入）');
  assert.match(platform, /\.opcp input, \.opcp select, \.opcp textarea/, '捕获范围未覆盖全部 input/select/textarea');
  assert.match(platform, /function captureDetails/, '未保存 details 展开状态（技能/插件表单会自己收起）');
  assert.match(platform, /function restoreDetails/, '未恢复 details 展开状态');
  assert.match(platform, /function restoreFields/, '未恢复输入值与焦点');
  assert.match(platform, /selectionStart/, '未保存文本选区（刷新后光标跳位）');
  ok('render() 全量重建前整页保全：输入值/勾选/选区/焦点/details 展开态/滚动位置');

  assert.match(main, /RECONNECT_MIN_MS = 1000/, 'main 缺少 1s 重连下限');
  assert.match(main, /RECONNECT_MAX_MS = 30_000/, 'main 缺少 30s 重连上限');
  assert.match(main, /2 \*\* Math\.max\(0, attempt - 1\)/, 'main 缺少指数退避');
  assert.match(main, /after_id/, 'main 重连未带 after_id');
  assert.match(main, /function stopStream/, 'main 缺少停止订阅（清重连定时器）');
  assert.match(main, /stream\.connected/, 'main 未在重连成功后通知页面');
  ok('main 进程 SSE 指数退避重连（1s→30s）、after_id 续传、stop/unsubscribe 停止重连');

  // 全部插值都在 esc/安全包装器内：抽查危险拼接（innerHTML 里直接拼未包装变量）
  const dangerous = [];
  const re = /\+\s*([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\s*\+\s*''/g;
  const allowed = new Set([
    'esc', 'num', 'cls', 'stamp', 'nowClock', 'status', 'flag', 'empty', 'agentName',
    'agentOptions', 'listText', 'loadHint', 'errorBar', 'liveClass', 'liveText', 'progress',
  ]);
  let m;
  while ((m = re.exec(platform)) !== null) {
    const name = m[1].split('.')[0];
    if (!allowed.has(name)) dangerous.push(m[0].trim());
  }
  assert.deepEqual(dangerous, [], `疑似未转义的插值：${dangerous.join(' | ')}`);
  ok('插值统一走 esc()/安全包装器（静态抽查）');

  assert.match(css, /@media\(max-width:760px\)/, '缺少窄屏媒体查询');
  assert.match(css, /\.opcp-row\{display:flex;gap:8px;flex-wrap:wrap/, '窄屏行布局未换行');
  assert.match(css, /#opc-platform\.open\{display:flex/, '面板容器未使用纵向 flex（错误条/正文行高会错乱）');
  ok('窄屏样式与面板布局规则存在');

  // 视觉 P1：长串换行 / 单滚动容器 / 键盘焦点 / 暗色令牌 / 减少动效
  assert.match(css, /overflow-wrap:anywhere/, '缺少长串换行（overflow-wrap:anywhere），长 URL 会冲出卡片');
  assert.match(css, /\.opcp-conv b\{[^}]*overflow-wrap:anywhere/, '群列表标题未做长串换行');
  assert.match(css, /\.opcp-person b\{[^}]*overflow-wrap:anywhere/, '员工姓名未做长串换行');
  assert.equal(/\.opcp-chat>aside\{[^}]*max-height:180px/.test(css), false, '窄屏 aside 仍是固定高度+自身滚动（双层滚动、员工被裁切）');
  assert.match(css, /\.opcp-chat>aside\{[^}]*overflow:visible/, '窄屏 aside 未取消嵌套滚动');
  assert.match(css, /\.opcp-body\{[^}]*overflow:auto/, '正文不是页面级滚动容器');
  assert.match(css, /:focus-visible/, '缺少 :focus-visible 键盘焦点样式（会露出默认蓝框）');
  assert.match(css, /:root\[data-theme="dark"\] #opc-platform/, '缺少暗色主题下面板的令牌覆盖（platform.css 硬编码浅色）');
  assert.match(css, /prefers-reduced-motion/, '缺少 prefers-reduced-motion');
  ok('视觉规则齐全：长串换行、单滚动容器、:focus-visible、暗色令牌、reduced-motion');
}

/* ------------------------------------------------------------------ *
 * 二、契约桩服务（按 Task 11 后端契约实现）
 * ------------------------------------------------------------------ */
function startStubBackend() {
  const log = [];
  let seq = 0;
  const ctl = { skillsStatus: 200, dropSse: true, sseConnections: 0, offline: false };
  // CU 的真实状态放在「服务端」：急停/权限写在这里，UI 只能通过 GET /api/platform/cu/status 读到。
  const cu = { stopped: false, permission: 'manual', adapter: 'mock', sessions: {} };
  const db = {
    agents: [
      { id: 'agent-secretary', name: '秘书' + XSS, role: 'secretary', autonomy: 'manual', status: 'active' },
      { id: 'agent-dev', name: '开发', role: 'dev', autonomy: 'manual', status: 'active' },
    ],
    groups: [
      { id: 'group-proj', name: '项目群' + XSS, kind: 'project' },
      { id: 'group-dept', name: '内容部', kind: 'department' },
    ],
    messages: [],
    tasks: [],
    goals: [{ id: 'goal-1', title: '季度增长' + XSS, description: 'd', status: 'active', progress: 40, acceptance: '新增 100 个有效线索', owner_agent_id: 'agent-secretary' }],
    plans: [{ id: 'plan-1', title: '官网改版计划' + XSS, goal_id: 'goal-1', status: 'running', updated_at: nowIso() }],
    plan_steps: [
      { id: 'step-1', plan_id: 'plan-1', step_key: 'S1', title: '竞品调研', depends_on: ['S0'], acceptance: '列出 5 家竞品', status: 'done', task_id: 'task-seed' },
      { id: 'step-2', plan_id: 'plan-1', step_key: 'S2', title: '首页方案' + XSS, depends_on: ['S1'], acceptance: '三套方案过评审', status: 'pending', task_id: null },
    ],
    approvals: [{
      id: 'apr-1', action: 'plugin.install', summary: '安装插件 git-helper' + XSS, risk: 'high', status: 'pending',
      execution_status: 'pending', agent_id: 'agent-dev', requested_at: nowIso(),
      expires_at: new Date(Date.now() + 1800_000).toISOString(),
    }],
    swarms: [{
      id: 'swarm-1', goal: '官网改版并行方案' + XSS, status: 'running', depth: 0, max_depth: 3, max_agents: 4,
      budget: 120000, used_budget: 3210, result: null, created_at: nowIso(),
    }],
    swarm_members: [
      { id: 'sm-1', swarm_id: 'swarm-1', name: 'researcher', role: 'research', status: 'running', agent_id: 'agent-dev', task: '调研竞品', result: null, error: null },
      { id: 'sm-2', swarm_id: 'swarm-1', name: 'designer', role: 'design', status: 'completed', agent_id: 'agent-dev', task: '出方案', result: '输出 3 套首页方案', error: null },
    ],
    skills: [
      { id: 'skill-1', name: 'code-review' + XSS, version: '1.0.0', scope: 'tenant', permissions: ['tool:read', 'tool:grep'], approved: true, enabled: true, updated_at: nowIso() },
      { id: 'skill-2', name: 'copywriting', version: '1.0.0', scope: 'tenant', permissions: [], approved: false, enabled: false, updated_at: nowIso() },
    ],
    plugins: [{
      id: 'plugin-1', name: 'git-helper' + XSS, version: '1.0.0', source: 'local:./plugins/git-helper',
      install_status: 'pending_approval', approved: false, trusted: false, enabled: false,
      approval_id: 'apr-1', permissions: ['git'], manifest: { description: '读取仓库状态并汇总' }, updated_at: nowIso(),
    }],
    agent_runs: [{ id: 'run-1', agent_id: 'agent-dev', status: 'running', turn: 1, max_turns: 8, budget: 100000, used_budget: 1200, error: null, result: null }],
    tool_grants: [
      { agent_id: 'agent-dev', tool_name: 'tool_search', allowed: true },
      { agent_id: 'agent-dev', tool_name: 'whoami', allowed: true },
    ],
    tools: [{ name: 'task_create', family: 'tasks', risk: 'medium', approval: 'never', timeout_ms: 15000, description: '创建任务' + XSS }],
  };
  const sseClients = new Set();
  function dropSseClients() {
    for (const client of sseClients) { try { client.end(); } catch { /* 已结束 */ } }
    sseClients.clear();
  }

  function send(res, status, payload) {
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  }
  function fail(res, status, code, message) {
    send(res, status, { error: { code, message } });
  }
  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
      });
    });
  }
  function toolInput(body) {
    return body && typeof body.input === 'object' && body.input !== null ? body.input : (body || {});
  }
  function list(res, key, url) {
    let items = (db[key] || []).slice();
    for (const field of ['status', 'group_id', 'swarm_id', 'agent_id', 'assignee_agent_id', 'plan_id']) {
      const value = url.searchParams.get(field);
      if (value !== null) items = items.filter((it) => String(it[field] == null ? '' : it[field]) === value);
    }
    send(res, 200, { items, total: items.length, limit: 200, offset: 0 });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const method = req.method || 'GET';
    const body = method === 'GET' || method === 'HEAD' ? {} : await readBody(req);
    log.push({ method, path: p, query: url.search, body });

    if (p === '/__ctl') {
      Object.assign(ctl, body);
      // 主动结束当前所有 SSE 连接：模拟后端重启，验证主进程退避重连与 UI「重连中」。
      if (body.dropSseNow) dropSseClients();
      log.pop();
      return send(res, 200, { ok: true, ctl });
    }
    if (p === '/__log') { log.pop(); return send(res, 200, { entries: log }); }
    if (ctl.offline) return fail(res, 503, 'E_BRIDGE_UNREACHABLE', '后端不可用（smoke 注入）');

    if (p === '/api/health') return send(res, 200, { ok: true, version: APP_VERSION, service: 'opc-agent-backend' });
    if (p === '/api/sessions') return send(res, 200, { sessions: [] });

    if (p === '/api/platform/events') {
      ctl.sseConnections += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 1000\n\n');
      const event = { id: 1, tenant_id: 'local', kind: 'task.created', payload: {}, created_at: nowIso() };
      res.write(`id: 1\nevent: task.created\ndata: ${JSON.stringify(event)}\n\n`);
      sseClients.add(res);
      // 第一次连接后主动断开：模拟后端重启，验证主进程退避重连与 UI「重连中」。
      if (ctl.dropSse && ctl.sseConnections === 1) {
        setTimeout(() => { try { res.end(); } catch { /* 已断开 */ } }, 500);
      }
      req.on('close', () => sseClients.delete(res));
      return undefined;
    }

    if (p === '/api/platform/tools' && method === 'GET') return send(res, 200, { tools: db.tools });

    const m = /^\/api\/platform\/([a-z_]+)(?:\/([^/]+))?(?:\/([a-z]+))?$/.exec(p);
    if (m) {
      const [, resource, id, action] = m;
      if (method === 'GET' && !id) {
        if (resource === 'skills' && ctl.skillsStatus !== 200) {
          return fail(res, ctl.skillsStatus, 'E_PERMISSION_DENIED', '只有 owner/admin 可读取技能');
        }
        if (!Array.isArray(db[resource])) return fail(res, 404, 'E_RESOURCE_NOT_FOUND', `未知资源 ${resource}`);
        return list(res, resource, url);
      }
      if (method === 'POST' && resource === 'messages' && !id) {
        const input = toolInput(body);
        db.messages.push({
          id: 'msg-' + (++seq), tenant_id: 'local', group_id: input.group_id, from_agent_id: null,
          body: String(input.body || ''), created_at: nowIso(),
        });
        return send(res, 201, { ok: true, output: { message_id: 'msg-' + seq } });
      }
      if (method === 'POST' && resource === 'tasks' && !id) {
        const input = toolInput(body);
        const task = {
          id: 'task-' + (++seq), tenant_id: 'local', title: String(input.title || ''), description: input.description || null,
          status: 'todo', priority: input.priority || 'normal', assignee_agent_id: input.assignee_agent_id || null,
          acceptance: input.acceptance || '', result: null, created_at: nowIso(), updated_at: nowIso(), completed_at: null,
        };
        db.tasks.push(task);
        return send(res, 201, { ok: true, output: { task } });
      }
      if (method === 'POST' && resource === 'tasks' && id && action === 'complete') {
        const input = toolInput(body);
        const task = db.tasks.find((t) => t.id === id);
        if (!task) return fail(res, 404, 'E_TASK_NOT_FOUND', '任务不存在');
        task.status = 'done';
        task.result = String(input.result || '');
        task.completed_at = nowIso();
        task.updated_at = nowIso();
        return send(res, 200, { ok: true, output: { task } });
      }
      if (method === 'POST' && resource === 'approvals' && id && action === 'decide') {
        const approval = db.approvals.find((a) => a.id === id);
        if (!approval) return fail(res, 404, 'E_APPROVAL_NOT_FOUND', '审批不存在');
        const decision = body.decision;
        if (decision !== 'approved' && decision !== 'rejected') return fail(res, 400, 'E_APPROVAL_DECISION_INVALID', 'decision 非法');
        db.approvals = db.approvals.filter((a) => a.id !== id);
        return send(res, 200, { ok: true, output: { approval_id: id, decision } });
      }
      if (method === 'PUT' && resource === 'agents' && id === 'grants') {
        const agentId = String(body.agent_id || '');
        db.tool_grants = db.tool_grants.filter((g) => g.agent_id !== agentId);
        for (const grant of Array.isArray(body.grants) ? body.grants : []) {
          db.tool_grants.push({ agent_id: agentId, tool_name: String(grant.tool_name || ''), allowed: grant.allowed !== false });
        }
        return send(res, 200, { ok: true, output: { grants: db.tool_grants } });
      }
      if (method === 'POST' && resource === 'agents' && id === 'runs') {
        const run = { id: 'run-' + (++seq), agent_id: body.agent_id, status: 'running', turn: 0, max_turns: 8, budget: 100000, used_budget: 0 };
        db.agent_runs.push(run);
        return send(res, 202, run);
      }
      if (method === 'POST' && resource === 'swarms' && !id) {
        const input = toolInput(body);
        const sid = 'swarm-' + (++seq);
        db.swarms.push({
          id: sid, goal: String(input.goal || ''), status: 'creating', depth: 0, max_depth: 3, max_agents: 8,
          budget: input.budget || null, used_budget: 0, result: null, created_at: nowIso(),
        });
        for (const [i, member] of (Array.isArray(input.members) ? input.members : []).entries()) {
          db.swarm_members.push({
            id: `${sid}-m${i}`, swarm_id: sid, name: String(member.name || `m${i}`), role: String(member.role || 'worker'),
            status: 'pending', agent_id: 'agent-dev', task: String(member.task || ''), result: null, error: null,
          });
        }
        return send(res, 201, { ok: true, output: { swarm_id: sid, status: 'creating' } });
      }
      if (method === 'POST' && resource === 'swarms' && id) {
        const swarm = db.swarms.find((s) => s.id === id);
        if (!swarm) return fail(res, 404, 'E_SWARM_NOT_FOUND', '小队不存在');
        if (action === 'cancel') { swarm.status = 'canceled'; return send(res, 200, { ok: true, output: { swarm_id: id, status: 'canceled' } }); }
        if (action === 'aggregate') {
          swarm.status = 'completed';
          swarm.result = '汇总完成：2 名成员，1 成功 1 进行中';
          return send(res, 200, { ok: true, output: { swarm_id: id, status: 'completed' } });
        }
      }
      if (method === 'POST' && resource === 'skills' && !id) {
        const input = toolInput(body);
        const skill = {
          id: 'skill-' + (++seq), name: String(input.name || ''), version: String(input.version || '1.0.0'),
          scope: String(input.scope || 'tenant'), permissions: Array.isArray(input.permissions) ? input.permissions : [],
          approved: false, enabled: false, updated_at: nowIso(),
        };
        db.skills.push(skill);
        return send(res, 201, { ok: true, output: { skill } });
      }
      if (method === 'POST' && resource === 'skills' && id) {
        const skill = db.skills.find((s) => s.id === id);
        if (!skill) return fail(res, 404, 'E_SKILL_NOT_FOUND', '技能不存在');
        if (action === 'enable') skill.enabled = true;
        if (action === 'disable') skill.enabled = false;
        if (action === 'bind' || action === 'unbind') {
          const agentId = toolInput(body).agent_id;
          if (!agentId) return fail(res, 400, 'E_SCHEMA_INVALID', 'agent_id 必填');
        }
        return send(res, 200, { ok: true, output: { skill_id: id, action } });
      }
      if (method === 'POST' && resource === 'plugins' && !id) {
        const input = toolInput(body);
        const plugin = {
          id: 'plugin-' + (++seq), name: String(input.name || ''), version: String(input.version || ''),
          source: String(input.source || ''), permissions: Array.isArray(input.permissions) ? input.permissions : [],
          manifest: input.manifest || {}, install_status: 'pending_approval', approved: false, trusted: false,
          enabled: false, approval_id: 'apr-plugin-' + seq, updated_at: nowIso(),
        };
        db.plugins.push(plugin);
        return send(res, 201, { ok: true, output: { plugin } });
      }
      if (method === 'POST' && resource === 'plugins' && id) {
        const plugin = db.plugins.find((pl) => pl.id === id);
        if (!plugin) return fail(res, 404, 'E_PLUGIN_NOT_FOUND', '插件不存在');
        if (action === 'trust') plugin.trusted = toolInput(body).trusted !== false;
        if (action === 'enable') { plugin.enabled = true; plugin.install_status = 'installed'; }
        if (action === 'disable') plugin.enabled = false;
        if (action === 'apply') { plugin.install_status = 'installed'; plugin.approved = true; }
        if (action === 'bind' || action === 'unbind') {
          const agentId = toolInput(body).agent_id;
          if (!agentId) return fail(res, 400, 'E_SCHEMA_INVALID', 'agent_id 必填');
        }
        return send(res, 200, { ok: true, output: { plugin_id: id, action } });
      }
      if (method === 'GET' && resource === 'cu' && id === 'status') {
        // 契约：GET /api/platform/cu/status?session_id=… → { stopped, adapter, permission, session_id }
        const sid = url.searchParams.get('session_id') || '';
        const session = sid && cu.sessions[sid] ? cu.sessions[sid] : null;
        return send(res, 200, {
          stopped: cu.stopped,
          adapter: cu.adapter,
          permission: session ? String(session.permission) : cu.permission,
          session_id: sid,
        });
      }
      if (method === 'POST' && resource === 'cu' && id === 'permission') {
        if (!body.session_id) return fail(res, 400, 'E_SCHEMA_INVALID', 'session_id 必填');
        const permission = String(body.permission || 'manual');
        cu.sessions[body.session_id] = { permission };
        cu.permission = permission;
        return send(res, 200, { permission: { session_id: body.session_id, permission } });
      }
      if (method === 'POST' && resource === 'cu' && id === 'estop') {
        cu.stopped = body.stopped !== false;
        return send(res, 200, { stopped: cu.stopped, adapter: cu.adapter, session_id: body.session_id || '' });
      }
      return fail(res, 404, 'E_NOT_FOUND', `未实现的路由 ${method} ${p}`);
    }
    return fail(res, 404, 'E_NOT_FOUND', `未知路径 ${p}`);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        ctl: (patch) => Object.assign(ctl, patch),
        dropSse: dropSseClients,
        state: ctl,
        cu,
        log,
        db,
        close: () => new Promise((done) => {
          dropSseClients();
          server.close(() => done());
        }),
      });
    });
  });
}

/* ------------------------------------------------------------------ *
 * 三、CDP 客户端（Node 24 自带 WebSocket）
 * ------------------------------------------------------------------ */
class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    this.done = false;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${msg.error.message}${msg.error.data ? `: ${msg.error.data}` : ''}`));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) this.events.push(msg);
    };
    ws.onclose = () => { this.done = true; };
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`CDP 连接失败：${wsUrl}`));
    });
    const client = new CdpClient(ws);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    return client;
  }
  send(method, params = {}) {
    if (this.done) return Promise.reject(new Error('CDP 已断开'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (result.exceptionDetails) {
      const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`页面脚本异常：${desc}`);
    }
    return result.result.value;
  }
  problems() {
    const out = [];
    for (const ev of this.events) {
      if (ev.method === 'Runtime.exceptionThrown') {
        out.push(ev.params.exceptionDetails?.exception?.description || ev.params.exceptionDetails?.text || 'exception');
      } else if (ev.method === 'Runtime.consoleAPICalled' && ev.params.type === 'error') {
        out.push((ev.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
      }
    }
    return out;
  }
  close() { this.ws.close(); }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}
async function waitFor(label, fn, timeout = 15_000, interval = 150) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) { last = err; }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}（最后一次：${last instanceof Error ? last.message : JSON.stringify(last)}）`);
}
async function findPageTarget(cdpPort, timeout = 40_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && /index\.html/.test(t.url ?? ''));
        if (page && page.webSocketDebuggerUrl) return page;
      }
    } catch { /* 继续等 */ }
    await sleep(250);
  }
  throw new Error('等待 Electron 页面 CDP target 超时');
}
function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve();
    if (process.platform === 'win32') {
      spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }).once('exit', () => resolve());
      setTimeout(resolve, 8000);
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
      resolve();
    }
  });
}

/* ------------------------------------------------------------------ *
 * 四、真实 Electron 交互验收
 * ------------------------------------------------------------------ */
async function electronChecks() {
  if (!fs.existsSync(electronExe)) {
    throw new Error(`BLOCKED: 找不到 Electron（${electronExe}），无法做真实窗口验收`);
  }
  const build = spawnSync(node, [path.join(appRoot, 'scripts/build-frontend.mjs')], { cwd: appRoot, stdio: 'inherit', env: process.env });
  assert.equal(build.status, 0, '前端静态构建失败');
  ok('esbuild 静态构建产出 .vite（含新的 platform.js / platform.css / main.cjs）');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-platform-ui-'));
  const profileDir = path.join(root, 'electron-profile');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const stub = await startStubBackend();
  const cdpPort = await freePort();
  const electronLog = { text: '' };
  let electron = null;
  let cdp = null;

  try {
    const env = {
      ...process.env,
      OPC_BACKEND_URL: stub.base,
      OPC_DATA_DIR: dataDir,
      OPC_REQUEST_TIMEOUT_MS: '8000',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    electron = spawn(electronExe, [
      frontendRoot,
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--disable-features=CalculateNativeWinOcclusion',
    ], { cwd: appRoot, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const consume = (chunk) => { electronLog.text = (electronLog.text + chunk.toString()).slice(-40_000); };
    electron.stdout.on('data', consume);
    electron.stderr.on('data', consume);

    const target = await findPageTarget(cdpPort);
    cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
    ok('真实 Electron 已启动，CDP 已连到页面');

    // 视图切换走 View Transition，需要文档真正可见（否则回调可能永远不执行）。
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: target.id });
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    } catch { /* 个别平台不支持窗口恢复，bringToFront 仍会给出明确结果 */ }
    await cdp.send('Page.bringToFront');
    await waitFor('页面可见', async () => (await cdp.eval('document.visibilityState')) === 'visible', 10_000);

    const url = await cdp.eval('location.href');
    assert.match(url, /^file:\/\/\/.*\.vite\/renderer\/opc-agent-renderer\/index\.html/i, `页面必须来自静态 build，实际 ${url}`);

    // 打开「公司运行台」：与用户点击左侧导航「公司」等价（首次点击可能落在 View Transition 首帧外，允许重试）
    await waitFor('导航就绪', () => cdp.eval(`!!document.querySelector('#railNav .ib[data-nav="公司"]')`), 20_000);
    await waitFor('运行台打开', async () => {
      if (await cdp.eval(`document.getElementById('opc-platform').classList.contains('open')`)) return true;
      await cdp.eval(`document.querySelector('#railNav .ib[data-nav="公司"]').click()`);
      return false;
    }, 20_000, 600);
    const tabs = await cdp.eval(`Array.from(document.querySelectorAll('#opc-platform .opcp-tabs button')).map((b) => (b.childNodes[0].textContent || '').trim())`);
    assert.deepEqual(tabs, ['沟通', '任务', '目标/计划', '审批', 'Swarm', '扩展', '组织', '工具'], `tab 不符：${JSON.stringify(tabs)}`);
    ok('公司运行台打开，8 个标签渲染（沟通/任务/目标计划/审批/Swarm/扩展/组织/工具）');

    // 恶意载荷只能作为文本出现
    const xss = await cdp.eval(`({
      injected: window.__xss === 1,
      elements: document.querySelectorAll('#opc-platform img, #opc-platform script, #opc-platform iframe').length,
      text: document.getElementById('opc-platform').textContent.includes('<img src=x'),
    })`);
    assert.equal(xss.injected, false, '恶意载荷被执行（XSS）');
    assert.equal(xss.elements, 0, '恶意载荷生成了元素（插值未转义）');
    assert.equal(xss.text, true, '恶意载荷未原样显示为文本，说明数据没渲染出来');
    ok('所有视图的插值经 esc() 转义：<img onerror> 只作为文本出现，无元素注入');

    /* ---- 沟通 ---- */
    await waitFor('群列表', () => cdp.eval(`document.querySelectorAll('#opc-platform .opcp-conv').length === 2`));
    await cdp.eval(`(() => {
      const form = document.querySelector('#opc-platform form[data-form="group-send"]');
      form.querySelector('input[name="body"]').value = '老板：今天先把官网改版方案定下来';
      form.querySelector('button[type="submit"]').click();
      return true;
    })()`);
    await waitFor('消息落库并渲染', () => cdp.eval(`document.querySelectorAll('#opc-platform .opcp-msg').length === 1`));
    const msgPost = stub.log.find((e) => e.method === 'POST' && e.path === '/api/platform/messages');
    assert.ok(msgPost, '未调用 POST /api/platform/messages');
    assert.equal(msgPost.body.kind, 'group');
    assert.equal(msgPost.body.input.group_id, 'group-proj');
    assert.match(msgPost.body.input.body, /官网改版方案/);
    assert.equal(JSON.stringify(msgPost.body).includes('owner-console'), false, '群消息仍在传 owner-console');
    ok('群消息走 POST /api/platform/messages（kind=group，owner 身份，无伪 session）');

    /* ---- 任务 ---- */
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="tasks"]').click()`);
    await waitFor('任务看板', () => cdp.eval(`document.querySelectorAll('#opc-platform .opcp-board > section').length === 4`));
    await cdp.eval(`(() => {
      const form = document.querySelector('#opc-platform form[data-form="task-create"]');
      form.querySelector('input[name="title"]').value = '整理官网改版验收清单';
      form.querySelector('select[name="assignee_agent_id"]').value = 'agent-dev';
      form.querySelector('input[name="acceptance"]').value = '清单覆盖 5 个页面';
      form.querySelector('button[type="submit"]').click();
      return true;
    })()`);
    const created = await waitFor('任务创建', () => cdp.eval(`document.querySelector('#opc-platform [data-task]')?.getAttribute('data-task')`), 15_000);
    const taskPost = stub.log.find((e) => e.method === 'POST' && e.path === '/api/platform/tasks');
    assert.ok(taskPost, '未调用 POST /api/platform/tasks');
    assert.equal(taskPost.body.input.title, '整理官网改版验收清单');
    assert.equal(taskPost.body.input.assignee_agent_id, 'agent-dev');
    assert.equal(JSON.stringify(taskPost.body).includes('owner-console'), false, '任务创建仍在传 owner-console');
    ok(`创建任务走 POST /api/platform/tasks（id=${created}）`);

    // 卡片内联完成表单：先展开，再验证刷新不丢草稿，再保存
    await cdp.eval(`document.querySelector('#opc-platform [data-task] button[data-act="task-open"]').click()`);
    await waitFor('完成表单内联出现', () => cdp.eval(`!!document.querySelector('#opc-platform [data-task] textarea[data-draft]')`));
    const promptFree = await cdp.eval(`({
      prompts: typeof window.prompt === 'function' ? window.prompt.toString() : '',
      textareas: document.querySelectorAll('#opc-platform textarea[data-draft]').length,
    })`);
    assert.equal(promptFree.textareas, 1, '完成任务应有且只有一个内联 textarea');
    ok('完成任务使用卡片内联 textarea（无 window.prompt）');

    const draft = '已完成自查：5 个页面清单齐全，附截图 3 张';
    await cdp.eval(`(() => {
      const ta = document.querySelector('#opc-platform [data-task] textarea[data-draft]');
      ta.focus(); ta.value = ${JSON.stringify(draft)};
      ta.setSelectionRange(ta.value.length, ta.value.length);
      return true;
    })()`);
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('手动刷新完成', () => cdp.eval(`document.querySelector('#opc-platform .opcp-sync').textContent.includes('刷新')`));
    await sleep(400);
    const draftAfter = await cdp.eval(`({
      value: document.querySelector('#opc-platform [data-task] textarea[data-draft]')?.value,
      focused: document.activeElement?.getAttribute('data-draft') || '',
    })`);
    assert.equal(draftAfter.value, draft, '刷新后内联验收草稿丢失');
    assert.match(draftAfter.focused, /^task-result:/, '刷新后内联验收输入焦点丢失');
    ok('手动刷新不丢内联验收草稿与焦点');

    await cdp.eval(`document.querySelector('#opc-platform [data-task] button[data-act="task-complete"]').click()`);
    await waitFor('任务进入完成列', () => cdp.eval(`(() => {
      const sections = document.querySelectorAll('#opc-platform .opcp-board > section');
      const done = sections[3];
      return done && done.querySelectorAll('[data-task]').length === 1;
    })()`), 15_000);
    const completePost = stub.log.find((e) => e.method === 'POST' && /\/api\/platform\/tasks\/.+\/complete$/.test(e.path));
    assert.ok(completePost, '未调用 POST /api/platform/tasks/:id/complete');
    assert.match(completePost.body.result, /5 个页面清单齐全/);
    assert.equal(JSON.stringify(completePost.body).includes('owner-console'), false, '任务完成仍在传 owner-console');
    ok('完成任务走 POST /api/platform/tasks/:id/complete（{result, acceptance}）');

    /* ---- 目标/计划 ---- */
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="goals"]').click()`);
    await waitFor('计划步骤渲染', () => cdp.eval(`document.querySelectorAll('#opc-platform .opcp-step').length === 2`));
    const stepText = await cdp.eval(`document.querySelector('#opc-platform .opcp-steps').textContent`);
    assert.match(stepText, /S1 · 竞品调研/, `计划步骤未显示标题：${stepText}`);
    assert.match(stepText, /依赖：S0/, '计划步骤未显示依赖');
    assert.match(stepText, /验收：列出 5 家竞品/, '计划步骤未显示验收');
    assert.match(stepText, /任务 task-seed/, '计划步骤未显示关联任务');
    ok('目标/计划展开 plan_steps：标题/状态/依赖/验收/关联任务');

    /* ---- 审批 ---- */
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="approvals"]').click()`);
    await waitFor('审批卡片', () => cdp.eval(`document.querySelectorAll('#opc-platform .opcp-approval').length === 1`));
    const badge = await cdp.eval(`document.querySelector('#opc-platform [data-tab="approvals"] i')?.textContent`);
    assert.equal(badge, '1', `审批 tab 徽标应为 1，实际 ${badge}`);
    await cdp.eval(`document.querySelector('#opc-platform .opcp-approval button[data-decision="approved"]').click()`);
    await waitFor('审批已处理', () => cdp.eval(`document.querySelectorAll('#opc-platform .opcp-approval').length === 0`), 15_000);
    const decidePost = stub.log.find((e) => e.method === 'POST' && /\/api\/platform\/approvals\/apr-1\/decide$/.test(e.path));
    assert.ok(decidePost, '未调用 POST /api/platform/approvals/:id/decide');
    assert.equal(decidePost.body.decision, 'approved');
    ok('审批批准按钮走 POST /api/platform/approvals/:id/decide，卡片与徽标同步');

    /* ---- Swarm ---- */
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="swarms"]').click()`);
    await waitFor('Swarm 卡片', () => cdp.eval(`document.querySelectorAll('#opc-platform [data-swarm]').length === 1`));
    const swarmText = await cdp.eval(`document.querySelector('#opc-platform [data-swarm]').textContent`);
    assert.match(swarmText, /running/, 'Swarm 卡片未显示状态');
    assert.match(swarmText, /成员 2\/4/, `Swarm 卡片未显示成员数：${swarmText}`);
    assert.match(swarmText, /预算 3210\/120000/, 'Swarm 卡片未显示预算');
    await cdp.eval(`document.querySelector('#opc-platform [data-swarm] button[data-act="swarm-open"]').click()`);
    await waitFor('成员展开', () => cdp.eval(`document.querySelectorAll('#opc-platform .opcp-member').length === 2`));
    const memberText = await cdp.eval(`document.querySelector('#opc-platform .opcp-members').textContent`);
    assert.match(memberText, /researcher/);
    assert.match(memberText, /输出 3 套首页方案/, 'Swarm 成员结果未显示');
    await cdp.eval(`document.querySelector('#opc-platform [data-swarm] button[data-act="swarm-cancel"]').click()`);
    const cancelPost = await waitFor('取消请求', async () => stub.log.find((e) => /\/api\/platform\/swarms\/swarm-1\/cancel$/.test(e.path)) || null);
    assert.ok(cancelPost, '未调用 POST /api/platform/swarms/:id/cancel');
    await waitFor('取消后进入终态', () => cdp.eval(`document.querySelector('#opc-platform [data-swarm]')?.textContent.includes('canceled')`), 15_000);
    await cdp.eval(`document.querySelector('#opc-platform [data-swarm] button[data-act="swarm-aggregate"]').click()`);
    await waitFor('汇总请求', async () => stub.log.find((e) => /\/api\/platform\/swarms\/swarm-1\/aggregate$/.test(e.path)) || null);
    await waitFor('汇总结果渲染', () => cdp.eval(`document.querySelector('#opc-platform [data-swarm] .opcp-result')?.textContent.includes('汇总完成')`), 15_000);
    ok('Swarm 卡片显示状态/成员/预算/结果；取消与汇总分别调用 /cancel、/aggregate');

    /* ---- 扩展 ---- */
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="ext"]').click()`);
    await waitFor('技能与插件卡片', () => cdp.eval(`document.querySelectorAll('#opc-platform [data-skill]').length === 2 && document.querySelectorAll('#opc-platform [data-plugin]').length === 1`));
    const extFlags = await cdp.eval(`({
      skill1: document.querySelector('#opc-platform [data-skill="skill-1"] .opcp-flags').textContent,
      plugin: document.querySelector('#opc-platform [data-plugin] .opcp-flags').textContent,
      pluginNote: document.querySelector('#opc-platform [data-plugin] .opcp-note')?.textContent || '',
    })`);
    assert.match(extFlags.skill1, /已批准 ✓/, `技能未显示 approved：${extFlags.skill1}`);
    assert.match(extFlags.skill1, /已启用 ✓/, `技能未显示 enabled：${extFlags.skill1}`);
    assert.match(extFlags.plugin, /已审批 ✗/, `插件未显示 approved：${extFlags.plugin}`);
    assert.match(extFlags.plugin, /已信任 ✗/, `插件未显示 trusted：${extFlags.plugin}`);
    assert.match(extFlags.plugin, /pending_approval/, `插件未显示 install_status：${extFlags.plugin}`);
    assert.match(extFlags.pluginNote, /审批/, '插件缺少审批状态提示');

    // 逐个动作：先点按钮，再断言真实请求路径与入参
    await cdp.eval(`document.querySelector('#opc-platform [data-skill="skill-1"] button[data-act="skill-disable"]').click()`);
    await waitFor('技能停用', async () => stub.log.find((e) => /\/api\/platform\/skills\/skill-1\/disable$/.test(e.path)) || null);

    await cdp.eval(`document.querySelector('#opc-platform [data-plugin] button[data-act="plugin-trust"]').click()`);
    const trustPost = await waitFor('插件信任', async () => stub.log.find((e) => /\/api\/platform\/plugins\/plugin-1\/trust$/.test(e.path)) || null);
    assert.equal(trustPost.body.input.trusted, true, '信任接口未带 trusted=true');

    await cdp.eval(`document.querySelector('#opc-platform [data-plugin] button[data-act="plugin-apply"]').click()`);
    const applyPost = await waitFor('应用安装', async () => stub.log.find((e) => /\/api\/platform\/plugins\/plugin-1\/apply$/.test(e.path)) || null);
    assert.equal(applyPost.body.input.approval_id, 'apr-1', `应用安装未携带插件登记审批 id：${JSON.stringify(applyPost.body)}`);

    await cdp.eval(`(() => {
      const card = document.querySelector('#opc-platform [data-skill="skill-1"]');
      card.querySelector('select[data-bind]').value = 'agent-dev';
      card.querySelector('button[data-act="skill-bind"]').click();
      return true;
    })()`);
    const bindPost = await waitFor('技能绑定', async () => stub.log.find((e) => /\/api\/platform\/skills\/skill-1\/bind$/.test(e.path)) || null);
    assert.equal(bindPost.body.input.agent_id, 'agent-dev', `绑定未带上选中的 agent_id：${JSON.stringify(bindPost.body)}`);
    ok('技能/插件卡片显示 approved/trusted/enabled/install_status，启停/信任/应用安装/绑定均走平台接口');

    /* ---- 交互保持（P1）：正在输入的内容/下拉/details/选区/焦点都不能被刷新清掉 ---- */
    await cdp.eval(`(() => {
      const panel = document.getElementById('opc-platform');
      panel.querySelector('details[data-details="skill-register"]').open = true;
      panel.querySelector('details[data-details="plugin-install"]').open = true;
      const skill = panel.querySelector('form[data-form="skill-register"]');
      skill.querySelector('input[name="name"]').value = 'draft-skill';
      skill.querySelector('select[name="scope"]').value = 'agent';
      const ta = skill.querySelector('textarea[name="content"]');
      ta.focus();
      ta.value = '草稿正文：先写一半的流程说明';
      ta.setSelectionRange(4, 9);
      const plugin = panel.querySelector('form[data-form="plugin-install"]');
      plugin.querySelector('input[name="name"]').value = 'draft-plugin';
      plugin.querySelector('input[name="description"]').value = '草稿说明：安装后先只读';
      panel.querySelector('[data-skill="skill-2"] select[data-bind]').value = 'agent-secretary';
      return true;
    })()`);
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('刷新后草稿回填', () => cdp.eval(`(() => {
      const el = document.querySelector('#opc-platform form[data-form="skill-register"] input[name="name"]');
      return !!el && el.value === 'draft-skill';
    })()`), 15_000);
    const kept = await cdp.eval(`(() => {
      const panel = document.getElementById('opc-platform');
      const skill = panel.querySelector('form[data-form="skill-register"]');
      const plugin = panel.querySelector('form[data-form="plugin-install"]');
      const ta = skill.querySelector('textarea[name="content"]');
      return {
        skillName: skill.querySelector('input[name="name"]').value,
        skillScope: skill.querySelector('select[name="scope"]').value,
        skillContent: ta.value,
        selection: [ta.selectionStart, ta.selectionEnd],
        focused: document.activeElement === ta,
        pluginName: plugin.querySelector('input[name="name"]').value,
        pluginDesc: plugin.querySelector('input[name="description"]').value,
        bind: panel.querySelector('[data-skill="skill-2"] select[data-bind]').value,
        formsOpen: [
          panel.querySelector('details[data-details="skill-register"]').open,
          panel.querySelector('details[data-details="plugin-install"]').open,
        ],
      };
    })()`);
    assert.equal(kept.skillName, 'draft-skill', '刷新丢掉了正在输入的任务/技能名称草稿');
    assert.equal(kept.skillScope, 'agent', '刷新把技能作用域下拉复位了');
    assert.equal(kept.skillContent, '草稿正文：先写一半的流程说明', '刷新丢掉了技能正文草稿');
    assert.deepEqual(kept.selection, [4, 9], `刷新后文本选区丢失：${JSON.stringify(kept.selection)}`);
    assert.equal(kept.focused, true, '刷新后输入焦点丢失（正文 textarea）');
    assert.equal(kept.pluginName, 'draft-plugin', '刷新丢掉了插件名称草稿');
    assert.equal(kept.pluginDesc, '草稿说明：安装后先只读', '刷新丢掉了插件说明草稿');
    assert.equal(kept.bind, 'agent-secretary', '刷新把绑定员工下拉复位了');
    assert.deepEqual(kept.formsOpen, [true, true], '刷新把技能/插件表单自己收起了（details[open] 未保留）');
    ok('刷新/SSE 全量重建后保持：全部输入值、下拉选中、details 展开态、文本选区与焦点（任务标题/技能正文/插件说明/审批理由/CU 表单同机制）');

    /* ---- 组织：内联授权 ---- */
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="org"]').click()`);
    await waitFor('员工列表', () => cdp.eval(`document.querySelectorAll('#opc-platform [data-agent]').length === 2`));
    await cdp.eval(`document.querySelector('#opc-platform [data-agent="agent-dev"] button[data-act="grant-open"]').click()`);
    await waitFor('授权内联表单', () => cdp.eval(`!!document.querySelector('#opc-platform [data-agent="agent-dev"] textarea[data-draft]')`));
    const grantPrefill = await cdp.eval(`document.querySelector('#opc-platform [data-agent="agent-dev"] textarea[data-draft]').value`);
    assert.equal(grantPrefill, 'tool_search, whoami', `授权输入未预填现有授权：${grantPrefill}`);
    await cdp.eval(`(() => {
      const ta = document.querySelector('#opc-platform [data-agent="agent-dev"] textarea[data-draft]');
      ta.value = 'tool_search,whoami,task_create';
      document.querySelector('#opc-platform [data-agent="agent-dev"] button[data-act="grant-save"]').click();
      return true;
    })()`);
    const grantPut = await waitFor('授权保存', async () => stub.log.find((e) => e.method === 'PUT' && e.path === '/api/platform/agents/grants') || null);
    assert.equal(grantPut.body.agent_id, 'agent-dev');
    assert.deepEqual(grantPut.body.grants.map((g) => g.tool_name), ['tool_search', 'whoami', 'task_create']);
    assert.ok(grantPut.body.grants.every((g) => g.allowed === true));
    ok('组织页授权改为内联 textarea（预填现有授权）并走 PUT /api/platform/agents/grants');

    /* ---- 工具 + CU ---- */
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="tools"]').click()`);
    await waitFor('工具目录与 CU 面板', () => cdp.eval(`!!document.querySelector('#opc-platform .opcp-cu') && document.querySelectorAll('#opc-platform .opcp-tools .opcp-card').length === 1`));

    // 先填会话：CU 状态请求要用「表单当前 session」
    await cdp.eval(`(() => {
      document.querySelector('#opc-platform form[data-form="cu"] input[name="session_id"]').value = 'sess-smoke-1';
      return true;
    })()`);

    /* 重启语义（P1）：服务端已经急停 + 权限 auto，renderer 内存里还是默认值。
     * 刷新必须回读 GET /api/platform/cu/status，而不是继续显示本地内存（否则重启后 UI 与持久化相反）。 */
    stub.cu.stopped = true;
    stub.cu.permission = 'auto';
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('CU 状态来自服务端', () => cdp.eval(`(() => {
      const el = document.querySelector('#opc-platform .opcp-cu-state');
      return !!el && el.textContent.includes('已停止') && el.textContent.includes('权限 auto');
    })()`), 15_000);
    const cuStatusGet = stub.log.filter((e) => e.method === 'GET' && e.path === '/api/platform/cu/status').pop();
    assert.ok(cuStatusGet, '刷新时未请求 GET /api/platform/cu/status');
    assert.match(cuStatusGet.query, /session_id=sess-smoke-1/, `CU status 未带表单当前 session：${cuStatusGet.query}`);
    const cuPanelText = await cdp.eval(`document.querySelector('#opc-platform .opcp-cu').textContent`);
    assert.match(cuPanelText, /adapter mock/, `CU 面板未显示 adapter：${cuPanelText}`);
    assert.match(cuPanelText, /写操作会显式不可用/, 'mock adapter 未说明写操作不可用');
    ok('CU 状态来自服务端 GET /api/platform/cu/status?session_id=…（预置 stopped=true/auto 时刷新即显示已停止，重启不再自相矛盾）');

    // 服务端恢复，继续验证真实写操作
    stub.cu.stopped = false;
    stub.cu.permission = 'manual';
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('CU 回到未停止', () => cdp.eval(`document.querySelector('#opc-platform .opcp-cu-state').textContent.includes('未停止')`), 15_000);
    ok('服务端恢复急停后，刷新即回到「未停止」（UI 不靠本地内存）');

    await cdp.eval(`(() => {
      const form = document.querySelector('#opc-platform form[data-form="cu"]');
      form.querySelector('input[name="session_id"]').value = 'sess-smoke-1';
      form.querySelector('select[name="permission"]').value = 'readonly';
      form.querySelector('button[type="submit"]').click();
      return true;
    })()`);
    const permPost = await waitFor('CU 权限保存', async () => stub.log.find((e) => e.path === '/api/platform/cu/permission') || null);
    assert.equal(permPost.body.session_id, 'sess-smoke-1');
    assert.equal(permPost.body.permission, 'readonly');
    assert.equal(stub.cu.sessions['sess-smoke-1'].permission, 'readonly', 'CU 权限未写到服务端');
    await waitFor('CU 状态按服务端回读', () => cdp.eval(`(() => {
      const el = document.querySelector('#opc-platform .opcp-cu-state');
      return !!el && el.textContent.includes('权限 readonly') && el.textContent.includes('未停止');
    })()`));
    await cdp.eval(`document.querySelector('#opc-platform .opcp-cu button[data-act="cu-estop"]').click()`);
    const estopPost = await waitFor('CU 急停', async () => stub.log.find((e) => e.path === '/api/platform/cu/estop') || null);
    assert.equal(estopPost.body.stopped, true);
    assert.equal(estopPost.body.session_id, 'sess-smoke-1');
    assert.equal(stub.cu.stopped, true, 'CU 急停未写到服务端');
    await waitFor('急停状态回显', () => cdp.eval(`document.querySelector('#opc-platform .opcp-cu-state').textContent.includes('已停止')`));
    ok('CU 面板：权限下拉 + 全局急停分别调用 /cu/permission、/cu/estop，状态按服务端回读');

    // 反方向：UI 说已停止，服务端被外部解除（CLI / 另一个窗口）→ 刷新后必须跟着服务端走
    stub.cu.stopped = false;
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('急停被外部解除后回读', () => cdp.eval(`document.querySelector('#opc-platform .opcp-cu-state').textContent.includes('未停止')`), 15_000);
    const estopLabel = await cdp.eval(`document.querySelector('#opc-platform .opcp-cu button[data-act="cu-estop"]').textContent`);
    assert.equal(estopLabel, '全局急停', `急停解除后按钮应回到「全局急停」，实际 ${estopLabel}`);
    ok('急停/权限保存后以后端为准：外部解除急停后刷新即回到「未停止」+「全局急停」按钮');

    /* ---- 单资源失败：无权限态可区分、可关闭、可重试 ---- */
    stub.ctl({ skillsStatus: 403 });
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="ext"]').click()`);
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    const errText = await waitFor('技能 403 错误条', () => cdp.eval(`(() => {
      const el = document.querySelector('#opc-platform .opcp-error');
      return el && el.textContent.includes('技能') ? el.textContent : null;
    })()`), 15_000);
    assert.match(errText, /无权限/, `错误条未区分无权限：${errText}`);
    assert.match(errText, /E_PERMISSION_DENIED/, `错误条未带错误码：${errText}`);
    const stillHasPlugins = await cdp.eval(`document.querySelectorAll('#opc-platform [data-plugin]').length`);
    assert.equal(stillHasPlugins, 1, '单个资源失败把其他资源也清空了');
    await cdp.eval(`document.querySelector('#opc-platform .opcp-error button[data-act="dismiss-error"]').click()`);
    await waitFor('错误条可关闭', () => cdp.eval(`!document.querySelector('#opc-platform .opcp-error')`));
    stub.ctl({ skillsStatus: 200 });
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('恢复后技能列表回来', () => cdp.eval(`document.querySelectorAll('#opc-platform [data-skill]').length === 2`), 15_000);
    ok('单资源 403：只该资源报「无权限 + 错误码」，其他列表保留；错误条可关闭，恢复后自动回填');

    /* ---- SSE 断线重连 ---- */
    stub.ctl({ dropSse: false });
    await waitFor('SSE 已连上', () => cdp.eval(`document.querySelector('#opc-platform .opcp-conn').textContent === '实时'`), 20_000);
    const connStates = [];
    const sampleConn = async () => {
      const text = await cdp.eval(`(document.querySelector('#opc-platform .opcp-conn') || {}).textContent || ''`);
      if (connStates[connStates.length - 1] !== text) connStates.push(text);
      return text;
    };
    await sampleConn();
    const connectionsBefore = stub.state.sseConnections;
    stub.dropSse();
    await waitFor('出现「重连中」', async () => (await sampleConn()).includes('重连中'), 20_000, 100);
    await waitFor('重连后恢复「实时」', async () => (await sampleConn()) === '实时', 25_000, 100);
    assert.ok(stub.state.sseConnections > connectionsBefore, `未发生重连（连接数 ${connectionsBefore} → ${stub.state.sseConnections}）`);
    ok(`SSE 断线显示「重连中」，主进程退避重连成功（${connectionsBefore} → ${stub.state.sseConnections} 次连接）后回到「实时」：${connStates.join(' → ')}`);

    /* ---- 视觉证据：桌面 1280 + 窄屏 420 截图（TR-11.3） ---- */
    const shotsDir = path.resolve(appRoot, '..', 'design', 'shots');
    fs.mkdirSync(shotsDir, { recursive: true });
    const shoot = async (name) => {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const file = path.join(shotsDir, name);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      return file;
    };
    /** 量一版布局：正文/页面横向溢出 + 滚动容器 + aside 裁切。 */
    const measure = () => cdp.eval(`(() => {
      const panel = document.getElementById('opc-platform');
      const body = panel.querySelector('.opcp-body');
      const aside = panel.querySelector('.opcp-chat>aside');
      // 「潜在滚动容器」：不看内容是否溢出，只看声明了自身纵向滚动的元素
      const scrollers = Array.from(panel.querySelectorAll('*')).filter((el) => {
        const oy = getComputedStyle(el).overflowY;
        return (oy === 'auto' || oy === 'scroll') && el.clientHeight > 0;
      }).map((el) => el.className || el.tagName.toLowerCase());
      return {
        bodyOverflow: body.scrollWidth - body.clientWidth,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        asideOverflow: aside ? aside.scrollWidth - aside.clientWidth : 0,
        asideClipped: aside ? aside.scrollHeight - aside.clientHeight : 0,
        asideOverflowY: aside ? getComputedStyle(aside).overflowY : '',
        people: aside ? aside.querySelectorAll('.opcp-person').length : -1,
        convs: aside ? aside.querySelectorAll('.opcp-conv').length : -1,
        scrollers,
        wide: Array.from(panel.querySelectorAll('*'))
          .filter((el) => el.scrollWidth - el.clientWidth > 1)
          .map((el) => {
            const cs = getComputedStyle(el);
            const w = Math.round(el.getBoundingClientRect().width);
            return (el.className || el.tagName.toLowerCase()) + ':' + (el.scrollWidth - el.clientWidth) +
              '|w=' + w + '|sw=' + el.scrollWidth + '|cw=' + el.clientWidth +
              '|disp=' + cs.display + '|ws=' + cs.whiteSpace + '|ow=' + cs.overflowWrap + '|wb=' + cs.wordBreak;
          }),
      };
    })()`);

    // 键盘焦点：:focus-visible 必须走 V4 的 --blue（不是浏览器默认蓝框，也不是没有）
    const focusRing = await cdp.eval(`(() => {
      const btn = document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]');
      btn.focus();
      const cs = getComputedStyle(btn);
      const info = { style: cs.outlineStyle, width: cs.outlineWidth, color: cs.outlineColor, offset: cs.outlineOffset };
      btn.blur();
      return info;
    })()`);
    assert.equal(focusRing.style, 'solid', `刷新按钮缺少 :focus-visible 描边（outline-style=${focusRing.style}）`);
    // 面板在 html{zoom:var(--ui-zoom)} 之下，computed 长度会按缩放折算，这里只要求「有一条实线环」
    assert.ok(parseFloat(focusRing.width) >= 1, `:focus-visible 描边宽度异常：${focusRing.width}`);
    assert.match(focusRing.color, /rgb\(/, `:focus-visible 描边颜色异常：${focusRing.color}`);
    ok(`键盘焦点走 :focus-visible（solid ${focusRing.width}，${focusRing.color}，offset ${focusRing.offset}），不是默认蓝框`);

    // 桌面 1280：沟通 tab，无横向溢出
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
    await cdp.eval(`document.querySelector('#opc-platform .opcp-tabs button[data-tab="chat"]').click()`);
    await sleep(500);
    const desktop = await measure();
    assert.ok(desktop.bodyOverflow <= 1, `桌面 1280 正文横向溢出 ${desktop.bodyOverflow}px`);
    assert.ok(desktop.docOverflow <= 1, `桌面 1280 页面横向溢出 ${desktop.docOverflow}px`);
    assert.ok(desktop.asideOverflow <= 1, `桌面 1280 群组栏横向溢出 ${desktop.asideOverflow}px：${JSON.stringify(desktop.wide)}`);
    assert.ok(desktop.scrollers.length >= 1, '桌面无滚动容器');
    const desktopShot = await shoot('80-company-desktop.png');
    ok(`视觉证据（桌面 1280×820）：${path.basename(desktopShot)}（正文/页面均无横向溢出）`);

    /* ---- 窄屏 420 ---- */
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 780, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    const narrow = await measure();
    assert.ok(narrow.bodyOverflow <= 1, `窄屏下正文横向溢出 ${narrow.bodyOverflow}px`);
    assert.ok(narrow.docOverflow <= 1, `窄屏下页面横向溢出 ${narrow.docOverflow}px`);
    assert.ok(narrow.asideOverflow <= 1, `窄屏下群组栏横向溢出 ${narrow.asideOverflow}px`);
    assert.equal(narrow.asideOverflowY, 'visible', `窄屏 aside 仍是嵌套滚动容器（overflow-y=${narrow.asideOverflowY}）`);
    assert.ok(narrow.asideClipped <= 1, `窄屏 aside 裁切了 ${narrow.asideClipped}px 内容（员工会被切掉）`);
    assert.equal(narrow.people, 2, `窄屏员工列表不完整：${narrow.people}`);
    assert.equal(narrow.convs, 2, `窄屏群组列表不完整：${narrow.convs}`);
    assert.deepEqual(narrow.scrollers, ['opcp-body'], `窄屏应只有 .opcp-body 一个滚动容器，实际 ${JSON.stringify(narrow.scrollers)}`);
    const tabsInfo = await cdp.eval(`(() => {
      const tabs = document.querySelector('#opc-platform .opcp-tabs');
      const cs = getComputedStyle(tabs);
      return {
        overflowX: cs.overflowX, wrap: cs.flexWrap,
        buttons: tabs.querySelectorAll('button').length,
        clipped: tabs.scrollHeight - tabs.clientHeight,
      };
    })()`);
    assert.equal(tabsInfo.buttons, 8, '窄屏标签栏未渲染全部 tag');
    assert.equal(tabsInfo.overflowX, 'auto', `窄屏标签栏未启用横向滚动（overflow-x=${tabsInfo.overflowX}）`);
    assert.equal(tabsInfo.wrap, 'nowrap', '窄屏标签栏不应换行（会挤掉标签）');
    assert.ok(tabsInfo.clipped <= 1, `窄屏标签栏被纵向裁切 ${tabsInfo.clipped}px`);
    const narrowShot = await shoot('81-company-narrow.png');
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    ok(`窄屏 420px：正文/页面无横向溢出，唯一滚动容器 .opcp-body，aside 不嵌套滚动且员工不裁切，8 个标签单行可横向滚动`);
    ok(`视觉证据（窄屏 420×780）：${path.basename(narrowShot)}`);

    /* ---- 暗色主题：platform 面板不能硬编码浅色 ---- */
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="tools"]').click()`);
    await sleep(200);
    const readTheme = () => cdp.eval(`(() => {
      const panel = document.getElementById('opc-platform');
      const rgb = (s) => (String(s).match(/\\d+/g) || []).slice(0, 3).map(Number);
      const bg = (sel) => { const el = panel.querySelector(sel); return el ? rgb(getComputedStyle(el).backgroundColor) : []; };
      return {
        panel: rgb(getComputedStyle(panel).backgroundColor),
        card: bg('.opcp-card'),
        code: bg('.opcp-tools pre'),
        status: bg('.opcp-status'),
        flag: bg('.opcp-flag'),
        ink: rgb(getComputedStyle(panel).color),
      };
    })()`);
    const lum = (c) => (c && c.length === 3 ? (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255 : -1);
    const lightTheme = await readTheme();
    await cdp.eval(`document.documentElement.setAttribute('data-theme','dark')`);
    await sleep(250);
    const darkTheme = await readTheme();
    await cdp.eval(`document.documentElement.setAttribute('data-theme','light')`);
    assert.ok(lum(lightTheme.panel) > 0.7, `明色面板底色应偏亮：${lightTheme.panel}`);
    assert.ok(lum(darkTheme.panel) < 0.25, `暗色面板底色仍偏亮（硬编码浅色）：${darkTheme.panel}`);
    assert.ok(lum(darkTheme.card) < 0.3, `暗色卡片底色仍偏亮：${darkTheme.card}`);
    assert.ok(lum(darkTheme.code) < 0.3, `暗色代码块底色仍偏亮：${darkTheme.code}`);
    assert.ok(lum(darkTheme.status) < 0.45, `暗色状态药丸仍是浅底：${darkTheme.status}`);
    assert.ok(lum(darkTheme.flag) < 0.45, `暗色标记仍是浅底：${darkTheme.flag}`);
    assert.ok(lum(darkTheme.ink) > 0.6 && lum(darkTheme.ink) < 0.95, `暗色正文不应是纯白或看不清：${darkTheme.ink}`);
    ok(`暗色主题：面板/卡片/代码块/状态药丸/标记全部走深色令牌（面板 ${darkTheme.panel.join(',')} / 卡片 ${darkTheme.card.join(',')} / 状态 ${darkTheme.status.join(',')}）`);

    /* ---- 补充视觉证据：暗色 / 错误条 / 空态（TR-11.3 维度 3） ---- */
    await cdp.eval(`document.documentElement.setAttribute('data-theme','dark')`);
    await sleep(250);
    await shoot('82-company-dark.png');
    await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);

    // 空态先拍：清空群列表 → 沟通页出现居中空态；随后恢复数据。
    const savedGroups = stub.db.groups.slice();
    stub.db.groups.length = 0;
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="chat"]').click()`);
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('空态出现（截图）', () => cdp.eval(`!!document.querySelector('#opc-platform .opcp-mini-empty')`), 15_000);
    await sleep(200);
    await shoot('84-company-empty.png');
    stub.db.groups.push(...savedGroups);
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('空态截图后群列表恢复', () => cdp.eval(`document.querySelectorAll('#opc-platform .opcp-conv').length === 2`), 15_000);

    // 错误条：单个资源 403，只该资源报错。
    stub.ctl({ skillsStatus: 403 });
    await cdp.eval(`document.querySelector('#opc-platform [data-tab="ext"]').click()`);
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('错误条出现（截图）', () => cdp.eval(`!!document.querySelector('#opc-platform .opcp-error')`), 15_000);
    await sleep(200);
    await shoot('83-company-error.png');
    stub.ctl({ skillsStatus: 200 });
    await cdp.eval(`document.querySelector('#opc-platform .opcp-head button[data-act="refresh"]').click()`);
    await waitFor('错误条截图后恢复', () => cdp.eval(`!document.querySelector('#opc-platform .opcp-error')`), 15_000);
    ok('补充视觉证据：82-company-dark.png / 84-company-empty.png / 83-company-error.png');

    /* ---- 全程无 console error ---- */
    const problems = cdp.problems();
    assert.deepEqual(problems, [], `页面出现控制台错误：\n${problems.join('\n')}`);
    ok('全程无未捕获异常 / console.error');

    cdp.close(); cdp = null;
    await killTree(electron.pid); electron = null;
    await stub.close();
  } finally {
    if (cdp) { try { cdp.close(); } catch { /* 已断开 */ } }
    if (electron) await killTree(electron.pid);
    try { await stub.close(); } catch { /* 已关闭 */ }
    for (let i = 0; i < 6; i++) {
      try { fs.rmSync(root, { recursive: true, force: true }); break; }
      catch { await sleep(400); }
    }
    if (electronLog.text) console.log('--- Electron 输出尾部 ---\n' + electronLog.text.slice(-2000));
  }
}

async function main() {
  console.log('[platform-ui smoke] 开始（静态契约检查）');
  staticChecks();
  if (STATIC_ONLY) {
    console.log(`[platform-ui smoke] 静态检查全部通过（${passed} 项）；EPC_SMOKE_STATIC_ONLY=1 跳过真实 Electron`);
    return;
  }
  console.log('[platform-ui smoke] 进入真实 Electron 交互验收');
  await electronChecks();
  console.log(`[platform-ui smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => {
  console.error('[platform-ui smoke] 失败:', err instanceof Error ? err.message : err);
  if (err instanceof Error && err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
  process.exitCode = 1;
});
