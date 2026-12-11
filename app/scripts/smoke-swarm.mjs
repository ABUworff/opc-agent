/**
 * P3 AC-10 Swarm 小队与级联取消真实后端 smoke（TR-8.1 / TR-8.2）。
 *
 * 真实部分：better-sqlite3 临时 dataRoot、真实 initDb/ensureTenant、真实工具注册表与统一 invoke、
 * 真实 startAgentRun，以及确定性 AgentModel（只替代模型决策；工具/SQLite/审计/事件全部真实）。
 * 隔离注册根：packages/backend/.smoke-registry-swarm-<run>/ 下用 junction 只暴露 tools/tools、
 * tools/system 与 swarm 三个分片，避免把并行开发中的 src/extensions 拉进来；结束时先 unlink 链接再删目录。
 * junction 不可用时退化为“复制文件并重算相对 import”（副本仍指向真实 src 模块，db 仍是同一单例）。
 *
 * 运行：cd app && node --import tsx scripts/smoke-swarm.mjs
 * 禁止 skip/xfail；任何场景失败最终非零退出。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND = path.join(APP_ROOT, 'packages/backend');
const SRC = path.join(BACKEND, 'src');
const RUN = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-swarm-smoke-'));
const registryRoot = path.join(BACKEND, `.smoke-registry-swarm-${RUN}`);
const TENANT = `swarm-smoke-${RUN}`;
const OTHER = `swarm-other-${RUN}`;
const A = `agent_swarm_parent_${RUN}`;
const B = `agent_swarm_other_${RUN}`;
const SWARM_TOOLS = ['swarm_spawn', 'swarm_status', 'swarm_wait', 'swarm_aggregate', 'swarm_cancel', 'swarm_list'];
const D7 = 'http://json-schema.org/draft-07/schema#';
// tools/system 一起挂进来：成员只读模板里的 tool_search 在这个分片，不加载就看不到真实目录。
const SHARDS = [
  ['tools', path.join(SRC, 'tools/tools')],
  ['system', path.join(SRC, 'tools/system')],
  ['swarm', path.join(SRC, 'swarm')],
];

const moduleUrl = (relative) => pathToFileURL(path.join(SRC, relative)).href;
const { initDb, closeDb, getDb } = await import(moduleUrl('data/db.ts'));
const { ensureTenant } = await import(moduleUrl('data/tenant.ts'));
const { loadTools, getTool, toolNames } = await import(moduleUrl('tools/registry.ts'));
const { invokeByName } = await import(moduleUrl('tools/invoke.ts'));
const { listPlatformEvents } = await import(moduleUrl('data/platform-repository.ts'));
const { createSession } = await import(moduleUrl('session/session.ts'));
const { decideApproval } = await import(moduleUrl('approvals/approval-service.ts'));
const { HARD_LIMITS } = await import('@opc-agent/shared');
const loop = await import(moduleUrl('runtime/agent-loop.ts'));
const swarmService = await import(moduleUrl('swarm/service.ts'));

let passed = 0;
const failures = [];
const state = {};
let PARENT_SESSION;
let OTHER_SESSION;

function ok(label) {
  passed += 1;
  console.log(`  ✓ ${label}`);
}

async function group(name, fn) {
  try {
    await fn();
    ok(name);
  } catch (err) {
    failures.push({ name, err });
    console.error(`  ✗ ${name}\n${err?.stack ?? String(err)}`);
  }
}

function sql() {
  return getDb().sqlite;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(25);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

/* ------------------------------ 确定性模型 ------------------------------ */

let activeCalls = 0;
let maxActiveCalls = 0;
let modelCalls = 0;
const slowResponses = new Map();
/** 已发出过一次工具调用的任务：第二回合回到正常文本，避免无限工具循环。 */
const emittedToolCalls = new Set();
/** 每个任务最近一次模型回合看到的工具清单（成员授权的真实投影）。 */
const toolListsByTask = new Map();
/** [hold] 任务的运行保持时间：让“在场成员 Agent 身份”类用例有稳定窗口，不靠碰运气。 */
let holdUntil = 0;
function holdFor(ms) { holdUntil = Date.now() + ms; }
function releaseHold() { holdUntil = 0; }

const deterministicModel = {
  identity: 'deterministic-swarm-model',
  async complete(messages, tools) {
    activeCalls += 1;
    modelCalls += 1;
    maxActiveCalls = Math.max(maxActiveCalls, activeCalls);
    try {
      const first = messages.find((message) => message.role === 'user');
      const raw = String(first?.content ?? '');
      let payload = {};
      try { payload = JSON.parse(raw); } catch { payload = { task: raw }; }
      const task = String(payload.task ?? payload.input ?? raw);
      // 成员 Agent 每一回合拿到的工具清单：直接取自 listGrantedTools → toChatTool 的真实入参，
      // 因此「只读模板」断言看的是模型真正看到的目录，不是另查一次表。
      toolListsByTask.set(task, (tools ?? []).map((tool) => String(tool?.function?.name ?? '')).sort());
      await sleep(60);
      if (task.includes('[hold]')) {
        // 真实地占住模型回合：运行保持 running，成员 Agent 保持未归档，供身份类断言使用。
        while (Date.now() < holdUntil) await sleep(25);
      }
      if (task.includes('[slow]')) {
        const seen = slowResponses.get(task) ?? 0;
        slowResponses.set(task, seen + 1);
        // 刻意拖长模型回合：验证级联取消能在工具执行前终止运行。
        await sleep(600);
        if (seen === 0) {
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: `slow-call-${seen}`,
                type: 'function',
                // write 是隔离注册根里真实注册的写类工具，且不在成员只读模板内：
                // - 未取消时调用一定以 E_TOOL_NOT_GRANTED 结束（不会真的落盘），
                // - 被取消的运行连 agent_run_calls 都留不下来。
                // 两者合起来即「取消真的阻止了工具执行」的硬证据。
                function: {
                  name: 'write',
                  arguments: JSON.stringify({
                    path: path.join(dataRoot, 'tenants', TENANT, 'swarm-slow-should-not-exist.md'),
                    content: '取消用例：该文件不应被写出',
                  }),
                },
              }],
            },
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          };
        }
      }
      if (task.includes('[read-tool]') && !emittedToolCalls.has(task)) {
        // 真实调用一次只读工具：glob 在成员只读模板内，根目录限定在本租户目录内。
        emittedToolCalls.add(task);
        return {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: `read-call-${emittedToolCalls.size}`,
              type: 'function',
              function: {
                name: 'glob',
                arguments: JSON.stringify({
                  pattern: '**/*', root: path.join(dataRoot, 'tenants', TENANT), maxResults: 5,
                }),
              },
            }],
          },
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        };
      }
      if (task.includes('[write-tool]') && !emittedToolCalls.has(task)) {
        // 成员调用写类工具：必须在 invoke 的策略层被拒（E_TOOL_NOT_GRANTED），且不能让运行崩掉。
        emittedToolCalls.add(task);
        return {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: `write-call-${emittedToolCalls.size}`,
              type: 'function',
              function: {
                name: 'write',
                arguments: JSON.stringify({
                  path: path.join(dataRoot, 'tenants', TENANT, 'swarm-member-should-not-write.md'),
                  content: '成员不该写成功',
                }),
              },
            }],
          },
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        };
      }
      return {
        message: { role: 'assistant', content: `已完成：${task}`, tool_calls: [] },
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
      };
    } finally {
      activeCalls -= 1;
    }
  },
};

/* ------------------------------ 注册根隔离 ------------------------------ */

function cleanupRegistry() {
  for (const [name] of SHARDS) {
    const link = path.join(registryRoot, name);
    try {
      if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
    } catch { /* 不存在或已被删除 */ }
  }
  try { fs.rmSync(registryRoot, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

function stageJunctions() {
  fs.mkdirSync(registryRoot, { recursive: true });
  for (const [name, target] of SHARDS) fs.symlinkSync(target, path.join(registryRoot, name), 'junction');
}

function stageCopies() {
  fs.mkdirSync(registryRoot, { recursive: true });
  for (const [name, target] of SHARDS) {
    const link = path.join(registryRoot, name);
    fs.mkdirSync(link, { recursive: true });
    for (const file of fs.readdirSync(target).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))) {
      const source = fs.readFileSync(path.join(target, file), 'utf8');
      const rewritten = source.replace(/(from\s+')(\.{1,2}\/[^']*)(')/g, (match, pre, spec, post) => {
        const absolute = path.resolve(target, spec);
        const relative = path.relative(link, absolute).split(path.sep).join('/');
        return `${pre}${relative.startsWith('.') ? relative : `./${relative}`}${post}`;
      });
      fs.writeFileSync(path.join(link, file), rewritten, 'utf8');
    }
  }
}

/* ------------------------------ invoke 上下文 ------------------------------ */

function agentCtx(agentId = A, sessionId = PARENT_SESSION) {
  return {
    sessionId, tenantId: TENANT, tenantDir: path.join(dataRoot, 'tenants', TENANT),
    actor: { type: 'agent', id: agentId, agent_id: agentId, session_id: sessionId },
    agentId, trustedInternal: false, maxRetries: 0, backoffMs: 0,
  };
}

function trustedCtx(tenantId = TENANT, sessionId = PARENT_SESSION) {
  return {
    sessionId, tenantId, tenantDir: path.join(dataRoot, 'tenants', tenantId),
    trustedInternal: true, maxRetries: 0, backoffMs: 0,
  };
}

async function call(name, input, context) {
  return invokeByName(name, input, context ?? agentCtx());
}

/* ------------------------------ 审批（真实审批中心，不绕过） ------------------------------ */

const APPROVAL_ID_RE = /(approval_[0-9A-Za-z-]+)/;

/** 原始 invoke：不代劳审批，用于「审批门本身」的用例。 */
async function invokeRaw(name, input, context) {
  return invokeByName(name, input, context ?? agentCtx());
}

function approveAsOwner(tenantId, approvalId) {
  return decideApproval(tenantId, approvalId, { type: 'owner', id: 'owner_swarm_smoke' }, 'approved', 'smoke: 老板批准');
}

/**
 * 统一调用：先走真实 invoke。自主 Agent 触发的动作若需要审批，会拿到真实 E_APPROVAL_REQUIRED；
 * 此时由 owner 在审批中心真实批准，再带 approvalId 重放同一动作（未经批准的动作永不执行）。
 */
async function callWithApproval(name, input, context) {
  const ctx = context ?? agentCtx();
  const first = await invokeByName(name, input, ctx);
  if (first.ok || first.error?.code !== 'E_APPROVAL_REQUIRED') return first;
  const approvalId = APPROVAL_ID_RE.exec(first.error.message ?? '')?.[1];
  assert.ok(approvalId, `E_APPROVAL_REQUIRED 必须带审批 id：${first.error.message}`);
  approveAsOwner(ctx.tenantId, approvalId);
  return invokeByName(name, input, { ...ctx, approvalId });
}

async function good(name, input, context) {
  const result = await callWithApproval(name, input, context);
  assert.equal(result.ok, true, `${name} 应成功：${JSON.stringify(result.error)}`);
  return result.output;
}

async function errorCode(name, input, code, context) {
  const result = await callWithApproval(name, input, context);
  assert.equal(result.ok, false, `${name} 应失败 ${code}，实际成功：${JSON.stringify(result.output).slice(0, 400)}`);
  assert.equal(result.error.code, code, `${name} 错误码不符：${JSON.stringify(result.error)}`);
  return result.error;
}

function insertAgent(id, tenantId = TENANT) {
  const now = new Date().toISOString();
  sql().prepare(`
    INSERT INTO agents (id, tenant_id, name, name_key, role, autonomy, status, memory_scope, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'tester', 'normal', 'active', 'agent', ?, ?)
  `).run(id, tenantId, id, id, now, now);
}

function grant(tenantId, agentId, tool) {
  const now = new Date().toISOString();
  sql().prepare(`
    INSERT INTO tool_grants (tenant_id, agent_id, tool_name, allowed, conditions, created_at, updated_at)
    VALUES (?, ?, ?, 1, '{}', ?, ?)
  `).run(tenantId, agentId, tool, now, now);
}

function memberRunRows(swarmId) {
  return sql().prepare(`
    SELECT * FROM agent_runs WHERE tenant_id = ? AND idempotency_key LIKE ? ORDER BY created_at ASC
  `).all(TENANT, `swarm:${swarmId}:%`);
}

/** 成员 Agent 的授权行（含 conditions，用于验证来源标记与撤销）。 */
function memberGrantRows(agentId) {
  return sql().prepare(`
    SELECT tool_name, allowed, conditions FROM tool_grants
    WHERE tenant_id = ? AND agent_id = ? ORDER BY tool_name ASC
  `).all(TENANT, agentId);
}

function count(table, where, ...params) {
  return Number(sql().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params).n);
}

function snapshot() {
  return {
    audit: count('audit_log', 'tenant_id = ?', TENANT),
    events: count('platform_events', 'tenant_id = ?', TENANT),
    canceledRuns: count('agent_runs', "tenant_id = ? AND status = 'canceled'", TENANT),
  };
}

function assertStrictSchema(schema, label) {
  if (!schema || typeof schema !== 'object') return;
  if (schema.type === 'object') {
    assert.equal(schema.additionalProperties, false, `${label} 必须 additionalProperties=false`);
  }
  if (schema.properties) {
    for (const [key, child] of Object.entries(schema.properties)) assertStrictSchema(child, `${label}.${key}`);
  }
  if (schema.items) assertStrictSchema(schema.items, `${label}.items`);
}

const oneMember = (task, name = 'solo', goal) => ({
  goal: goal ?? `目标 ${name}`,
  members: [{ name, role: 'worker', task }],
});

async function main() {
  console.log('[P3 swarm smoke] 临时数据：', dataRoot);
  console.log('[P3 swarm smoke] 隔离注册根：', registryRoot);
  initDb(dataRoot);
  ensureTenant(dataRoot, TENANT);
  ensureTenant(dataRoot, OTHER);
  insertAgent(A);
  insertAgent(B);
  PARENT_SESSION = createSession(TENANT).session_id;
  OTHER_SESSION = createSession(OTHER).session_id;
  for (const tool of SWARM_TOOLS) grant(TENANT, A, tool);
  for (const tool of ['swarm_status', 'swarm_aggregate', 'swarm_cancel', 'swarm_list']) grant(TENANT, B, tool);
  loop.setAgentModelFactory(() => deterministicModel);
  await loadTools(registryRoot);

  await group('6 个 swarm 工具经真实 registry 注册，draft-07 与治理元数据齐全，注册根隔离', () => {
    for (const name of SWARM_TOOLS) {
      const tool = getTool(name);
      assert.ok(tool, `缺少工具 ${name}；已有 ${toolNames().join(',')}`);
      assert.equal(tool.shard, 'swarm', `${name}.shard`);
      assert.equal(tool.family, 'swarm');
      assert.equal(tool.tier, 'specific');
      assert.equal(tool.inputSchema.$schema, D7);
      assert.equal(tool.outputSchema.$schema, D7);
      assertStrictSchema(tool.inputSchema, `${name}.input`);
      assertStrictSchema(tool.outputSchema, `${name}.output`);
      assert.ok(['low', 'medium'].includes(tool.risk), `${name}.risk`);
      assert.ok(['read', 'write'].includes(tool.sideEffects));
      assert.equal(typeof tool.idempotent, 'boolean');
      // 只有 spawn 走审批门（创建真实 Agent/任务/运行）；其余 swarm 读写工具不新增审批。
      assert.equal(tool.approval, name === 'swarm_spawn' ? 'required' : 'none', `${name}.approval`);
      assert.ok(tool.timeoutMs > 0 && tool.timeoutMs <= 60_000);
      assert.ok(tool.rateLimit.per_minute > 0);
      assert.deepEqual(tool.exposures, ['agent', 'internal', 'http']);
      assert.ok(Array.isArray(tool.permissions) && tool.permissions.length > 0);
      assert.equal(tool.limits.max_members, 8);
      assert.equal(tool.limits.max_depth, 3);
      assert.equal(tool.limits.max_budget, 1_000_000);
      for (const code of ['E_SWARM_NOT_FOUND', 'E_SWARM_LIMIT_EXCEEDED', 'E_SWARM_DEPTH_EXCEEDED',
        'E_SWARM_BUDGET_EXCEEDED', 'E_SWARM_RECURSION_DENIED']) {
        assert.ok(tool.errors.some((item) => item.code === code), `${name} 缺少错误码 ${code}`);
      }
    }
    assert.equal(getTool('swarm_spawn').idempotent, false);
    assert.equal(getTool('swarm_spawn').approval, 'required');
    assert.equal(getTool('swarm_cancel').idempotent, true);
    assert.equal(getTool('swarm_status').sideEffects, 'read');
    assert.equal(getTool('swarm_spawn').sideEffects, 'write');
    // 隔离注册根只暴露 tools + swarm：并行开发中的 extensions/tasks 不应被加载。
    assert.ok(!toolNames().includes('task_create'), `隔离注册根不应加载 tasks：${toolNames().join(',')}`);
    assert.ok(!toolNames().some((name) => name.startsWith('skill_') || name.startsWith('plugin_')),
      '隔离注册根不应加载 extensions');
  });

  await group('TR-8.1 并行子任务：成员 Session/任务/运行真实创建且并行执行', async () => {
    const spawn = await good('swarm_spawn', {
      goal: '并行完成官网改版调研',
      members: [
        { name: 'research', role: 'research', task: '调研竞品信息架构' },
        { name: 'design', role: 'design', task: '输出三套首页方案' },
        { name: 'copy', role: 'copy', task: '撰写首页文案' },
      ],
      budget: 300_000,
    });
    state.swarmId = spawn.swarm_id;
    assert.equal(spawn.status, 'running');
    assert.equal(spawn.depth, 0);
    assert.equal(spawn.members.length, 3);
    assert.equal(spawn.counts.total, 3);
    assert.equal(spawn.swarm.parent_swarm_id, null);
    assert.equal(spawn.swarm.parent_agent_id, A);
    assert.equal(spawn.swarm.budget, 300_000);

    const coordinator = sql().prepare('SELECT * FROM sessions WHERE session_id = ? AND tenant_id = ?')
      .get(spawn.swarm.session_id, TENANT);
    assert.ok(coordinator, '缺少 swarm 协调 Session');
    assert.equal(coordinator.kind, 'agent');
    assert.equal(coordinator.parent_session_id, PARENT_SESSION, '协调 Session 必须挂在调用方 Session 下');

    for (const member of spawn.members) {
      assert.ok(member.agent_id && member.session_id && member.task_id, `成员 ${member.name} 缺少 agent/session/task`);
      assert.ok(member.run_id, `成员 ${member.name} 缺少真实 run_id`);
      assert.equal(member.depth, 1);
      const session = sql().prepare('SELECT * FROM sessions WHERE session_id = ? AND tenant_id = ?')
        .get(member.session_id, TENANT);
      assert.equal(session.kind, 'agent');
      assert.equal(session.parent_session_id, spawn.swarm.session_id, '成员 Session 必须挂在 swarm 协调 Session 下');
      const agent = sql().prepare('SELECT role, manager_id FROM agents WHERE id = ? AND tenant_id = ?')
        .get(member.agent_id, TENANT);
      assert.equal(agent.role, 'swarm_member');
      assert.equal(agent.manager_id, A);
      const task = sql().prepare('SELECT status, assignee_agent_id FROM tasks WHERE id = ? AND tenant_id = ?')
        .get(member.task_id, TENANT);
      assert.equal(task.assignee_agent_id, member.agent_id);
    }
    assert.equal(memberRunRows(state.swarmId).length, 3, '每个成员必须有独立 agent_run');

    await waitUntil(async () => {
      const waited = await good('swarm_wait', { swarm_id: state.swarmId, wait_ms: 5_000 });
      if (waited.timed_out) return false;
      state.firstWait = waited;
      return true;
    }, 20_000, '三个成员运行终态');
    assert.equal(state.firstWait.status, 'completed', JSON.stringify(state.firstWait.counts));
    assert.equal(state.firstWait.counts.completed, 3);
    assert.equal(state.firstWait.timed_out, false);
    // 并行证据：同一时刻至少有两个成员在调用模型。
    assert.ok(maxActiveCalls >= 2, `期望并行模型调用，实际最大并发 ${maxActiveCalls}`);
    for (const member of state.firstWait.members) {
      assert.equal(member.status, 'completed');
      assert.match(String(member.result), /^已完成：/);
    }
  });

  await group('swarm_wait 不阻塞事件循环，终态后立即返回，未完成时如实 timed_out', async () => {
    const startedAt = Date.now();
    const again = await good('swarm_wait', { swarm_id: state.swarmId, wait_ms: 5_000 });
    const elapsed = Date.now() - startedAt;
    assert.equal(again.timed_out, false);
    assert.equal(again.status, 'completed');
    assert.ok(elapsed < 1_000, `已完成 swarm 的 wait 应立即返回，实际 ${elapsed}ms`);

    // 用真实计时器证明等待期间事件循环仍在推进。
    const slow = await good('swarm_spawn', oneMember('[slow] 慢任务一', 'slowpoke'));
    state.slowSwarmId = slow.swarm_id;
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 10);
    const waited = await good('swarm_wait', { swarm_id: state.slowSwarmId, wait_ms: 150 });
    clearInterval(timer);
    assert.equal(waited.timed_out, true, '慢任务在 150ms 内不可能完成');
    assert.ok(['running', 'creating'].includes(waited.status), JSON.stringify(waited.status));
    assert.ok(ticks >= 5, `等待期间事件循环应继续运行，实际 tick=${ticks}`);

    // 对照组：这个慢 swarm 没被取消，模型发出的工具调用必须真的走到 invoke（留下 1 条 call 记录），
    // 这样“被取消的运行 0 条 call”才是有意义的证据。
    assert.ok(getTool('write'), 'write 必须已在隔离注册根中注册');
    const finished = await good('swarm_wait', { swarm_id: state.slowSwarmId, wait_ms: 10_000 });
    assert.equal(finished.timed_out, false);
    assert.equal(finished.status, 'completed');
    const slowRun = memberRunRows(state.slowSwarmId)[0];
    const slowCalls = sql().prepare('SELECT tool_name, status, error FROM agent_run_calls WHERE run_id = ?')
      .all(slowRun.id);
    assert.equal(slowCalls.length, 1, '未取消的运行必须留下真实的工具调用记录');
    assert.equal(slowCalls[0].tool_name, 'write');
    assert.equal(slowCalls[0].status, 'failed');
    assert.match(String(slowCalls[0].error), /E_TOOL_NOT_GRANTED/);
    // 写类工具被拒发生在副作用之前：目标文件不应存在。
    assert.equal(fs.existsSync(path.join(dataRoot, 'tenants', TENANT, 'swarm-slow-should-not-exist.md')), false,
      '未授权的 write 不得落盘');
  });

  await group('swarm_status 反映真实成员/任务状态并回写终态', async () => {
    const status = await good('swarm_status', { swarm_id: state.swarmId });
    assert.equal(status.status, 'completed');
    assert.equal(status.counts.completed, 3);
    assert.equal(status.counts.pending + status.counts.running, 0);
    assert.ok(status.swarm.used_budget > 0, '预算用量必须来自真实 agent_runs.used_budget');
    for (const member of status.members) {
      const run = sql().prepare('SELECT status FROM agent_runs WHERE id = ? AND tenant_id = ?')
        .get(member.run_id, TENANT);
      assert.equal(run.status, 'completed');
      assert.equal(member.status, 'completed');
      const task = sql().prepare('SELECT status, result FROM tasks WHERE id = ? AND tenant_id = ?')
        .get(member.task_id, TENANT);
      assert.equal(task.status, 'done', '成员完成后其任务应联动为 done');
      assert.equal(task.result, member.result);
    }
  });

  await group('swarm_aggregate 汇总并持久化到 swarms.result（只写一次）', async () => {
    const aggregate = await good('swarm_aggregate', { swarm_id: state.swarmId });
    assert.equal(aggregate.complete, true);
    assert.ok(aggregate.result, '终态必须写出汇总结果');
    assert.equal(aggregate.result.status, 'completed');
    assert.equal(aggregate.result.swarm_id, state.swarmId);
    assert.equal(aggregate.result.counts.completed, 3);
    assert.equal(aggregate.result.members.length, 3);
    assert.match(aggregate.summary_text, /3\/3 成员完成/);
    const row = sql().prepare('SELECT result, status FROM swarms WHERE id = ? AND tenant_id = ?')
      .get(state.swarmId, TENANT);
    assert.equal(row.status, 'completed');
    assert.deepEqual(JSON.parse(row.result), aggregate.result, 'swarms.result 与工具返回必须一致');
    const replay = await good('swarm_aggregate', { swarm_id: state.swarmId });
    assert.deepEqual(replay.result, aggregate.result);
    state.resultBeforeRestart = aggregate.result;
  });

  await group('重启（closeDb/initDb）后 swarm 状态与汇总一致', async () => {
    closeDb();
    initDb(dataRoot);
    await loadTools(registryRoot);
    const status = await good('swarm_status', { swarm_id: state.swarmId });
    assert.equal(status.status, 'completed');
    assert.equal(status.counts.completed, 3);
    assert.deepEqual(status.swarm.result, state.resultBeforeRestart);
    const aggregate = await good('swarm_aggregate', { swarm_id: state.swarmId });
    assert.deepEqual(aggregate.result, state.resultBeforeRestart);
    assert.equal(count('swarm_members', "tenant_id = ? AND swarm_id = ? AND status = 'completed'", TENANT, state.swarmId), 3);
  });

  await group('TR-8.2 超员/超深/超预算/重名被拒绝且不留副作用', async () => {
    const swarmsBefore = count('swarms', 'tenant_id = ?', TENANT);
    const membersBefore = count('agents', "tenant_id = ? AND role = 'swarm_member'", TENANT);
    const tasksBefore = count('tasks', 'tenant_id = ?', TENANT);
    const nine = Array.from({ length: 9 }, (_, index) => ({ name: `m${index}`, task: `任务 ${index}` }));
    await errorCode('swarm_spawn', { goal: '超员', members: nine }, 'E_SWARM_LIMIT_EXCEEDED');
    await errorCode('swarm_spawn', { goal: '超员上限', members: oneMember('x').members, max_agents: 9 }, 'E_SWARM_LIMIT_EXCEEDED');
    await errorCode('swarm_spawn', {
      goal: '超过本次配额', members: [{ name: 'a', task: 'A' }, { name: 'b', task: 'B' }, { name: 'c', task: 'C' }], max_agents: 2,
    }, 'E_SWARM_CAPACITY_EXCEEDED');
    await errorCode('swarm_spawn', { goal: '空成员', members: [] }, 'E_SCHEMA_INVALID');
    await errorCode('swarm_spawn', { goal: '超深参数', members: oneMember('x').members, max_depth: 4 }, 'E_SWARM_LIMIT_EXCEEDED');
    await errorCode('swarm_spawn', { goal: '超预算', members: oneMember('x').members, budget: 1_000_001 }, 'E_SWARM_LIMIT_EXCEEDED');
    await errorCode('swarm_spawn', {
      goal: '成员预算超总额',
      members: [{ name: 'a', task: 'A', budget: 60_000 }, { name: 'b', task: 'B', budget: 60_000 }],
      budget: 100_000,
    }, 'E_SWARM_BUDGET_EXCEEDED');
    await errorCode('swarm_spawn', { goal: '重名成员', members: [{ name: 'x', task: 'A' }, { name: 'x', task: 'B' }] }, 'E_SWARM_INVALID');
    assert.equal(count('swarms', 'tenant_id = ?', TENANT), swarmsBefore, '被拒绝的 spawn 不得创建 swarm 行');
    assert.equal(count('agents', "tenant_id = ? AND role = 'swarm_member'", TENANT), membersBefore, '被拒绝的 spawn 不得创建成员 Agent');
    assert.equal(count('tasks', 'tenant_id = ?', TENANT), tasksBefore, '被拒绝的 spawn 不得创建成员任务');
  });

  await group('父子 Session 深度绑定：depth=父+1，第 4 层被拒绝', async () => {
    const root = await good('swarm_spawn', oneMember('根任务', 'root'));
    const child = await good('swarm_spawn', { ...oneMember('子任务', 'child'), parent_swarm_id: root.swarm_id });
    const grand = await good('swarm_spawn', { ...oneMember('孙任务', 'grand'), parent_swarm_id: child.swarm_id });
    const great = await good('swarm_spawn', { ...oneMember('曾孙任务', 'great'), parent_swarm_id: grand.swarm_id });
    assert.equal(root.depth, 0);
    assert.equal(child.depth, 1);
    assert.equal(grand.depth, 2);
    assert.equal(great.depth, 3);
    assert.equal(child.swarm.parent_swarm_id, root.swarm_id);
    assert.equal(grand.swarm.parent_swarm_id, child.swarm_id);
    const childSession = sql().prepare('SELECT * FROM sessions WHERE session_id = ? AND tenant_id = ?')
      .get(child.swarm.session_id, TENANT);
    assert.equal(childSession.parent_session_id, root.swarm.session_id, '子 swarm 协调 Session 必须挂在父 swarm 协调 Session 下');
    await errorCode('swarm_spawn', { ...oneMember('过深', 'toodeep'), parent_swarm_id: great.swarm_id }, 'E_SWARM_DEPTH_EXCEEDED');
    state.depthRoot = root.swarm_id;
    state.depthGreat = great.swarm_id;
  });

  await group('递归生成被拒绝：在场成员 Agent 不能再创建或查看其他 swarm', async () => {
    // 终态 swarm 的成员 Agent 已归档（不再具备调用身份），所以这里用一个仍在运行的成员。
    holdFor(20_000);
    const live = await good('swarm_spawn', oneMember('[hold] 递归守卫长任务', 'recursion-guard'));
    state.recursionGuardId = live.swarm_id;
    await waitUntil(() => {
      const rows = memberRunRows(live.swarm_id);
      return rows.length === 1 && rows[0].status === 'running';
    }, 10_000, '递归用例成员运行进入 running');
    const memberRow = sql().prepare('SELECT agent_id, session_id FROM swarm_members WHERE tenant_id = ? AND swarm_id = ?')
      .get(TENANT, live.swarm_id);
    const memberAgent = memberRow.agent_id;
    const memberSession = memberRow.session_id;
    const memberAgentRow = sql().prepare('SELECT archived_at FROM agents WHERE id = ? AND tenant_id = ?')
      .get(memberAgent, TENANT);
    assert.equal(memberAgentRow.archived_at, null, '运行中的成员 Agent 不得被归档');
    grant(TENANT, memberAgent, 'swarm_spawn');
    grant(TENANT, memberAgent, 'swarm_status');
    await errorCode('swarm_spawn', oneMember('嵌套越权', 'recursive'), 'E_SWARM_RECURSION_DENIED',
      agentCtx(memberAgent, memberSession));
    await errorCode('swarm_status', { swarm_id: state.depthRoot }, 'E_SWARM_NOT_FOUND', agentCtx(memberAgent, memberSession));
    releaseHold();
    const canceled = await good('swarm_cancel', { swarm_id: live.swarm_id, reason: '递归用例清理' });
    assert.equal(canceled.status, 'canceled');
    const archivedNow = sql().prepare('SELECT archived_at FROM agents WHERE id = ? AND tenant_id = ?')
      .get(memberAgent, TENANT);
    assert.ok(archivedNow.archived_at, '取消后成员 Agent 必须归档');
  });

  await group('审批门：自主 Agent 调 spawn 先 E_APPROVAL_REQUIRED，owner 批准后只执行一次', async () => {
    const swarmsBefore = count('swarms', 'tenant_id = ?', TENANT);
    const membersBefore = count('agents', "tenant_id = ? AND role = 'swarm_member'", TENANT);
    const input = oneMember('审批门用例任务', 'approval-gate');

    const gated = await invokeRaw('swarm_spawn', input, agentCtx());
    assert.equal(gated.ok, false, `自主 Agent 调 spawn 必须先进审批：${JSON.stringify(gated.output).slice(0, 300)}`);
    assert.equal(gated.error.code, 'E_APPROVAL_REQUIRED');
    const approvalId = APPROVAL_ID_RE.exec(gated.error.message ?? '')?.[1];
    assert.ok(approvalId, `E_APPROVAL_REQUIRED 必须带审批 id：${gated.error.message}`);
    assert.equal(count('swarms', 'tenant_id = ?', TENANT), swarmsBefore, '未批准不得创建 Swarm 行');
    assert.equal(count('agents', "tenant_id = ? AND role = 'swarm_member'", TENANT), membersBefore, '未批准不得创建成员 Agent');
    const pending = sql().prepare('SELECT status, action, agent_id, session_id FROM approvals WHERE id = ? AND tenant_id = ?')
      .get(approvalId, TENANT);
    assert.equal(pending.status, 'pending', '审批必须真实挂起在审批中心');
    assert.equal(pending.action, 'swarm_spawn');
    assert.equal(pending.agent_id, A, '审批必须绑定发起 Agent');
    assert.equal(pending.session_id, PARENT_SESSION, '审批必须绑定发起 Session');

    approveAsOwner(TENANT, approvalId);
    const executed = await invokeRaw('swarm_spawn', input, { ...agentCtx(), approvalId });
    assert.equal(executed.ok, true, `owner 批准后应执行：${JSON.stringify(executed.error)}`);
    const spawnedId = executed.output.swarm_id;
    assert.equal(count('swarms', 'tenant_id = ?', TENANT), swarmsBefore + 1, '批准后只创建 1 个 Swarm');

    // 同一审批不能被兑换成第二次执行（审批只覆盖一次动作）。
    const replay = await invokeRaw('swarm_spawn', input, { ...agentCtx(), approvalId });
    assert.equal(replay.ok, false, '同一审批不得执行第二次');
    assert.equal(replay.error.code, 'E_APPROVAL_INVALID', `审批重放应被拒绝：${JSON.stringify(replay.error)}`);
    assert.equal(count('swarms', 'tenant_id = ?', TENANT), swarmsBefore + 1, '重放不得创建第二个 Swarm');

    // owner/trustedInternal 仍可直接执行（不需要审批）。
    const direct = await invokeRaw('swarm_spawn', oneMember('内部直连任务', 'internal-direct'), trustedCtx());
    assert.equal(direct.ok, true, `owner/trustedInternal 应直接执行：${JSON.stringify(direct.error)}`);
    assert.equal(count('swarms', 'tenant_id = ?', TENANT), swarmsBefore + 2);

    const waited = await good('swarm_wait', { swarm_id: spawnedId, wait_ms: 15_000 });
    assert.equal(waited.status, 'completed');
    const directWaited = await good('swarm_wait', { swarm_id: direct.output.swarm_id, wait_ms: 15_000 }, trustedCtx());
    assert.equal(directWaited.status, 'completed');
    // 两个终态 swarm 的成员 Agent 都归档（direct 由 owner 身份创建，parent_agent_id 为空）。
    for (const swarmId of [spawnedId, direct.output.swarm_id]) {
      const pendingMembers = Number(sql().prepare(`
        SELECT COUNT(*) AS n FROM agents a
        JOIN swarm_members m ON m.agent_id = a.id AND m.tenant_id = a.tenant_id
        WHERE m.tenant_id = ? AND m.swarm_id = ? AND a.archived_at IS NULL
      `).get(TENANT, swarmId).n);
      assert.equal(pendingMembers, 0, `终态 swarm ${swarmId} 的成员 Agent 必须归档`);
    }
  });

  await group('授权：跨租户与跨 Agent 一律按不存在处理，且不改动对方状态', async () => {
    const foreign = await good('swarm_spawn', oneMember('外部租户任务', 'foreign'), trustedCtx(OTHER, OTHER_SESSION));
    await errorCode('swarm_status', { swarm_id: foreign.swarm_id }, 'E_SWARM_NOT_FOUND');
    await errorCode('swarm_aggregate', { swarm_id: foreign.swarm_id }, 'E_SWARM_NOT_FOUND');
    await errorCode('swarm_cancel', { swarm_id: foreign.swarm_id, reason: '跨租户取消' }, 'E_SWARM_NOT_FOUND');
    const foreignRow = sql().prepare('SELECT status, cancel_requested FROM swarms WHERE id = ? AND tenant_id = ?')
      .get(foreign.swarm_id, OTHER);
    assert.notEqual(foreignRow.status, 'canceled', '跨租户取消不得生效');
    assert.equal(Number(foreignRow.cancel_requested), 0);

    await errorCode('swarm_status', { swarm_id: state.swarmId }, 'E_SWARM_NOT_FOUND', agentCtx(B, PARENT_SESSION));
    await errorCode('swarm_cancel', { swarm_id: state.swarmId, reason: '越权' }, 'E_SWARM_NOT_FOUND', agentCtx(B, PARENT_SESSION));
    const listedByB = await good('swarm_list', { limit: 20 }, agentCtx(B, PARENT_SESSION));
    assert.equal(listedByB.swarms.length, 0, 'B 不应看到 A 的 swarm');
    const listedByA = await good('swarm_list', { limit: 50 });
    assert.ok(listedByA.total > 0 && listedByA.swarms.every((swarm) => swarm.parent_agent_id === A));
    await errorCode('swarm_spawn', oneMember('未授权', 'nogrant'), 'E_TOOL_NOT_GRANTED', agentCtx(B, PARENT_SESSION));
  });

  await group('TR-8.2 级联取消：父/子 swarm、成员、运行、任务全停且副作用不重复', async () => {
    const root = await good('swarm_spawn', {
      goal: '会被取消的小队',
      members: [
        { name: 'slow-a', task: '[slow] 长任务 A' },
        { name: 'slow-b', task: '[slow] 长任务 B' },
        { name: 'slow-c', task: '[slow] 长任务 C' },
      ],
    });
    const child = await good('swarm_spawn', { ...oneMember('[slow] 子 Swarm 长任务', 'slow-child'), parent_swarm_id: root.swarm_id });
    state.cancelSwarmId = root.swarm_id;
    state.cancelChildId = child.swarm_id;

    await waitUntil(() => {
      const rows = [...memberRunRows(root.swarm_id), ...memberRunRows(child.swarm_id)];
      return rows.length === 4 && rows.every((row) => row.status === 'running');
    }, 10_000, '四个成员运行进入 running');

    const before = snapshot();
    const canceled = await good('swarm_cancel', { swarm_id: root.swarm_id, reason: '目标已变更', cascade: true });
    assert.equal(canceled.changed, true);
    assert.equal(canceled.noop, false);
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.canceled_members, 4, `应取消 4 个成员，实际 ${canceled.canceled_members}`);
    assert.equal(canceled.canceled_runs, 4, `应取消 4 个运行，实际 ${canceled.canceled_runs}`);
    assert.equal(canceled.canceled_tasks, 4, `应取消 4 个成员任务，实际 ${canceled.canceled_tasks}`);
    assert.equal(canceled.canceled_child_swarms, 1, '应级联取消 1 个子 swarm');
    for (const member of canceled.members) {
      assert.equal(member.status, 'canceled');
      assert.match(String(member.error), /canceled/);
    }
    const childRow = sql().prepare('SELECT status, cancel_requested FROM swarms WHERE id = ? AND tenant_id = ?')
      .get(child.swarm_id, TENANT);
    assert.equal(childRow.status, 'canceled');
    assert.equal(Number(childRow.cancel_requested), 1);
    for (const row of [...memberRunRows(root.swarm_id), ...memberRunRows(child.swarm_id)]) {
      assert.equal(row.status, 'canceled');
    }

    const afterFirst = snapshot();
    assert.equal(afterFirst.audit, before.audit + 1, '一次级联取消只写 1 条聚合审计');
    assert.ok(afterFirst.events > before.events, '取消必须写平台事件');
    assert.equal(afterFirst.canceledRuns, before.canceledRuns + 4);

    // 幂等：第二次取消不产生任何新的审计/事件/运行状态变化。
    const second = await good('swarm_cancel', { swarm_id: root.swarm_id, reason: '目标已变更', cascade: true });
    assert.equal(second.changed, false);
    assert.equal(second.noop, true);
    assert.equal(second.status, 'canceled');
    assert.deepEqual(snapshot(), afterFirst, '重复取消不得新增审计/事件/运行状态变化');

    // 取消后模型即使返回 tool_call，也不得再执行工具副作用。
    await sleep(1_000);
    const runIds = [...memberRunRows(root.swarm_id), ...memberRunRows(child.swarm_id)].map((row) => row.id);
    const placeholders = runIds.map(() => '?').join(',');
    const executed = Number(sql().prepare(`
      SELECT COUNT(*) AS n FROM agent_run_calls WHERE run_id IN (${placeholders})
    `).get(...runIds).n);
    assert.equal(executed, 0, '取消后不应再执行任何工具调用');
    assert.equal(count('swarm_members', "tenant_id = ? AND swarm_id = ? AND status = 'canceled'", TENANT, root.swarm_id), 3,
      '取消后的成员状态不得被运行回写覆盖');
  });

  await group('取消后 aggregate/wait 返回明确状态，重启后仍一致', async () => {
    const aggregate = await good('swarm_aggregate', { swarm_id: state.cancelSwarmId });
    assert.equal(aggregate.status, 'canceled');
    assert.equal(aggregate.complete, true);
    assert.ok(aggregate.result, '取消后也应写出终态汇总');
    assert.equal(aggregate.result.status, 'canceled');
    assert.equal(aggregate.result.counts.canceled, 3);
    assert.match(aggregate.summary_text, /已取消/);
    const waited = await good('swarm_wait', { swarm_id: state.cancelSwarmId, wait_ms: 2_000 });
    assert.equal(waited.timed_out, false);
    assert.equal(waited.status, 'canceled');
    const beforeRestart = aggregate.result;

    closeDb();
    initDb(dataRoot);
    await loadTools(registryRoot);
    const status = await good('swarm_status', { swarm_id: state.cancelSwarmId });
    assert.equal(status.status, 'canceled');
    assert.equal(status.swarm.cancel_requested, true);
    assert.deepEqual(status.swarm.result, beforeRestart);
    const childStatus = await good('swarm_status', { swarm_id: state.cancelChildId });
    assert.equal(childStatus.status, 'canceled');
  });

  await group('终态 swarm 不能再派生，级联覆盖 4 层并拒绝新增子 swarm', async () => {
    await errorCode('swarm_spawn', { ...oneMember('取消后派生', 'after-cancel'), parent_swarm_id: state.cancelSwarmId }, 'E_SWARM_TERMINAL');
    const canceled = await good('swarm_cancel', { swarm_id: state.depthRoot, reason: '深度链清理' });
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.canceled_child_swarms, 3, `应级联取消 3 层子 swarm，实际 ${canceled.canceled_child_swarms}`);
    await errorCode('swarm_spawn', { ...oneMember('终态派生', 'terminal'), parent_swarm_id: state.depthRoot }, 'E_SWARM_TERMINAL');
    const greatStatus = await good('swarm_status', { swarm_id: state.depthGreat });
    assert.equal(greatStatus.status, 'canceled', '级联取消必须沿会话链覆盖 4 层 swarm');
  });

  await group('模型不可用时成员运行显式失败，不伪造结果', async () => {
    loop.setAgentModelFactory(null);
    try {
      const spawn = await good('swarm_spawn', oneMember('没有模型时的任务', 'nomodel'));
      const waited = await good('swarm_wait', { swarm_id: spawn.swarm_id, wait_ms: 10_000 });
      assert.equal(waited.timed_out, false);
      assert.equal(waited.status, 'failed');
      assert.equal(waited.counts.failed, 1);
      assert.equal(waited.members[0].result, null, '失败成员不得有伪造结果');
      assert.match(String(waited.members[0].error), /E_MODEL_NOT_CONFIGURED/);
      const aggregate = await good('swarm_aggregate', { swarm_id: spawn.swarm_id });
      assert.equal(aggregate.result.status, 'failed');
      assert.equal(aggregate.result.members[0].result, null);
      assert.match(String(aggregate.result.members[0].error), /E_MODEL_NOT_CONFIGURED/);
    } finally {
      loop.setAgentModelFactory(() => deterministicModel);
    }
  });

  await group('成员 Agent 终态归档：释放租户 Agent 配额且不丢审计行', async () => {
    // 主租户现状：所有终态/已取消 swarm 的成员 Agent 必须已归档，且一行都没被删。
    const archived = count('agents', "tenant_id = ? AND role = 'swarm_member' AND archived_at IS NOT NULL", TENANT);
    const memberRowsTotal = count('agents', "tenant_id = ? AND role = 'swarm_member'", TENANT);
    assert.ok(archived > 0, '终态 swarm 的成员 Agent 应已归档');
    assert.ok(memberRowsTotal > 0, '归档不等于删除：成员 Agent 行必须保留');
    assert.equal(archived, memberRowsTotal, '本用例执行到此已无在场 swarm，成员 Agent 应全部归档');
    const leaked = Number(sql().prepare(`
      SELECT COUNT(*) AS n FROM agents a
      JOIN swarm_members m ON m.agent_id = a.id AND m.tenant_id = a.tenant_id
      JOIN swarms s ON s.id = m.swarm_id AND s.tenant_id = m.tenant_id
      WHERE a.tenant_id = ? AND a.archived_at IS NULL AND s.status IN ('completed','failed','canceled')
    `).get(TENANT).n);
    assert.equal(leaked, 0, '终态 swarm 不得留下未归档成员 Agent（否则永久占用租户配额）');

    // 配额场景：把租户填到上限-2，再连续 spawn 5 次；
    // 不归档的话第 3 次就会因为「未归档 Agent 数」超限失败，因此 5 次全过即是归档真的生效。
    const quotaTenant = `swarm-quota-${RUN}`;
    ensureTenant(dataRoot, quotaTenant);
    const quotaSession = createSession(quotaTenant).session_id;
    // 租户初始化自带若干 Agent：填充到「上限-2」，留出 2 个位置给成员 Agent。
    const target = HARD_LIMITS.maxAgentsPerTenant - 2;
    const seeded = count('agents', 'tenant_id = ? AND archived_at IS NULL', quotaTenant);
    for (let index = seeded; index < target; index += 1) insertAgent(`agent_quota_${RUN}_${index}`, quotaTenant);
    const activeAgents = () => count('agents', 'tenant_id = ? AND archived_at IS NULL', quotaTenant);
    const base = activeAgents();
    assert.equal(base, target, `填充后未归档 Agent 数应为上限-2（实际 ${base}）`);
    const quotaCtx = () => trustedCtx(quotaTenant, quotaSession);
    for (let round = 1; round <= 5; round += 1) {
      const spawned = await invokeByName('swarm_spawn', oneMember(`配额用例任务 ${round}`, `quota-${round}`, `配额目标 ${round}`), quotaCtx());
      assert.equal(spawned.ok, true, `第 ${round} 次 spawn 应成功（归档已释放配额）：${JSON.stringify(spawned.error)}`);
      const waited = await invokeByName('swarm_wait', { swarm_id: spawned.output.swarm_id, wait_ms: 20_000 }, quotaCtx());
      assert.equal(waited.ok, true, JSON.stringify(waited.error));
      assert.equal(waited.output.status, 'completed', `第 ${round} 次 spawn 应正常完成`);
      assert.ok(activeAgents() <= base + 1, `第 ${round} 次结束后未归档 Agent 不得累积（实际 ${activeAgents()}）`);
    }
    assert.equal(activeAgents(), base, '5 次 spawn 结束后未归档 Agent 回到填充值');
    assert.equal(count('agents', "tenant_id = ? AND role = 'swarm_member' AND archived_at IS NOT NULL", quotaTenant), 5,
      '5 个成员 Agent 行必须保留且已归档');
    assert.equal(count('swarms', "tenant_id = ? AND status = 'completed'", quotaTenant), 5);
  });

  /* ------------------------------------------------------------------ *
   * Swarm 成员最小工具授权（A）
   * 成员此前零授权 → 现在默认只授予只读模板，授权真实落进 tool_grants 并走统一 policy；
   * 声明超集显式失败；终态归档只撤销本 swarm 自己授予的行。
   * ------------------------------------------------------------------ */

  await group('成员默认只读授权：真实落库、模型可见清单、一次真实调用成功', async () => {
    const spawned = await good('swarm_spawn', oneMember('[read-tool] 读一次目录', 'reader', '最小授权用例'));
    assert.deepEqual(spawned.member_tools, ['read', 'glob', 'grep', 'tool_search'],
      `默认成员工具必须是只读模板：${JSON.stringify(spawned.member_tools)}`);
    const member = spawned.members[0];
    const rows = memberGrantRows(member.agent_id);
    assert.deepEqual(rows.map((row) => row.tool_name), ['glob', 'grep', 'read', 'tool_search'],
      `成员授权行必须只有只读模板：${JSON.stringify(rows.map((row) => row.tool_name))}`);
    assert.ok(rows.every((row) => Number(row.allowed) === 1), '默认授权行必须 allowed=1');
    for (const row of rows) {
      const conditions = JSON.parse(row.conditions);
      assert.equal(conditions.source, 'swarm', `授权来源必须标记 source=swarm：${row.conditions}`);
      assert.equal(conditions.swarm_id, spawned.swarm_id, '授权行必须绑定该 swarm_id');
    }

    const waited = await good('swarm_wait', { swarm_id: spawned.swarm_id, wait_ms: 15_000 });
    assert.equal(waited.timed_out, false);
    assert.equal(waited.status, 'completed');
    assert.match(String(waited.members[0].result), /^已完成：/);

    // ①-a 模型真正看到的工具目录就是只读模板（取自 listGrantedTools → toChatTool 的入参）。
    const seen = toolListsByTask.get('[read-tool] 读一次目录') ?? [];
    assert.deepEqual(seen, ['glob', 'grep', 'read', 'tool_search'],
      `成员模型可见工具必须恰好是只读模板：${JSON.stringify(seen)}`);

    // ①-b 真的调用了一次（不是只查表）：agent_run_calls 成功 + trace 落库到成员自己的 session。
    const calls = sql().prepare('SELECT tool_name, status, error FROM agent_run_calls WHERE run_id = ?').all(member.run_id);
    assert.equal(calls.length, 1, `成员应真实发起 1 次工具调用：${JSON.stringify(calls)}`);
    assert.equal(calls[0].tool_name, 'glob');
    assert.equal(calls[0].status, 'succeeded', `只读工具应调用成功：${calls[0].error}`);
    const trace = sql().prepare(`
      SELECT tool, ok, agent_id FROM traces WHERE tenant_id = ? AND session_id = ? AND tool = 'glob'
    `).get(TENANT, member.session_id);
    assert.ok(trace, '成员的工具调用必须留下 invoke trace');
    assert.equal(Number(trace.ok), 1);
    assert.equal(trace.agent_id, member.agent_id, 'trace 必须归属成员 Agent');
    state.grantMember = member;
  });

  await group('声明超集显式失败、只读子集可收紧，且被拒绝的 spawn 不留副作用', async () => {
    const swarmsBefore = count('swarms', 'tenant_id = ?', TENANT);
    const membersBefore = count('agents', "tenant_id = ? AND role = 'swarm_member'", TENANT);
    const grantsBefore = count('tool_grants', 'tenant_id = ?', TENANT);
    for (const memberTools of [['write'], ['read', 'pwsh'], ['cu'], ['read', 'nope_tool']]) {
      const denied = await errorCode('swarm_spawn',
        { ...oneMember(`超集声明 ${memberTools.join('-')}`, 'superset'), member_tools: memberTools },
        'E_SWARM_TOOL_NOT_ALLOWED');
      assert.match(String(denied.message), /只读/, `拒绝原因必须说明只读边界：${denied.message}`);
    }
    assert.equal(count('swarms', 'tenant_id = ?', TENANT), swarmsBefore, '被拒绝的 spawn 不得创建 swarm');
    assert.equal(count('agents', "tenant_id = ? AND role = 'swarm_member'", TENANT), membersBefore,
      '被拒绝的 spawn 不得创建成员 Agent');
    assert.equal(count('tool_grants', 'tenant_id = ?', TENANT), grantsBefore, '被拒绝的 spawn 不得写授权行');

    // 收紧：显式声明只读子集 → 成员只拿到子集，不会自动补齐其余只读工具。
    const narrowed = await good('swarm_spawn', {
      ...oneMember('[narrow] 只给 read 的成员', 'narrow', '收紧声明用例'), member_tools: ['read'],
    });
    assert.deepEqual(narrowed.member_tools, ['read']);
    const rows = memberGrantRows(narrowed.members[0].agent_id);
    assert.deepEqual(rows.map((row) => row.tool_name), ['read'], '收紧后不得出现未声明的只读工具');
    const narrowedWait = await good('swarm_wait', { swarm_id: narrowed.swarm_id, wait_ms: 15_000 });
    assert.equal(narrowedWait.status, 'completed');
    assert.deepEqual(toolListsByTask.get('[narrow] 只给 read 的成员'), ['read'],
      '模型可见工具必须跟随显式声明的子集');
  });

  await group('成员调用未授权工具返回 E_TOOL_NOT_GRANTED，不崩、不落盘', async () => {
    const spawned = await good('swarm_spawn', oneMember('[write-tool] 试图写文件', 'writer', '未授权工具用例'));
    const member = spawned.members[0];
    const waited = await good('swarm_wait', { swarm_id: spawned.swarm_id, wait_ms: 15_000 });
    assert.equal(waited.timed_out, false);
    assert.equal(waited.status, 'completed', '未授权工具必须是被归类拒绝，而不是把运行打崩');
    assert.match(String(waited.members[0].result), /^已完成：/, '拒绝后运行仍应正常收尾');
    const calls = sql().prepare('SELECT tool_name, status, error FROM agent_run_calls WHERE run_id = ?').all(member.run_id);
    assert.equal(calls.length, 1, JSON.stringify(calls));
    assert.equal(calls[0].tool_name, 'write');
    assert.equal(calls[0].status, 'failed');
    assert.match(String(calls[0].error), /^E_TOOL_NOT_GRANTED/, `未授权工具的错误码：${calls[0].error}`);
    assert.equal(fs.existsSync(path.join(dataRoot, 'tenants', TENANT, 'swarm-member-should-not-write.md')), false,
      '被拒的 write 不得落盘');
  });

  await group('终态归档撤销本 swarm 授予的授权（只撤自己授予的），再调用被拒', async () => {
    const member = state.grantMember;
    const rows = memberGrantRows(member.agent_id);
    assert.equal(rows.length, 4, '撤销后授权行保留（allowed=0），不删除证据');
    assert.ok(rows.every((row) => Number(row.allowed) === 0),
      `终态归档后本 swarm 授予的授权必须全部撤销：${JSON.stringify(rows.map((row) => [row.tool_name, row.allowed]))}`);
    const archived = sql().prepare('SELECT archived_at FROM agents WHERE id = ? AND tenant_id = ?')
      .get(member.agent_id, TENANT);
    assert.ok(archived.archived_at, '撤销与归档同一步完成');

    // 归档本身也是硬门；为了单独举证「授权被撤销」而不是「Agent 已归档」，
    // 先把这一行还原成在场的 active（真实系统里对应“人工恢复同一 Agent”），再调用同一工具。
    sql().prepare("UPDATE agents SET archived_at = NULL, status = 'active' WHERE id = ? AND tenant_id = ?")
      .run(member.agent_id, TENANT);
    try {
      const denied = await invokeByName('glob', {
        pattern: '**/*', root: path.join(dataRoot, 'tenants', TENANT), maxResults: 5,
      }, agentCtx(member.agent_id, member.session_id));
      assert.equal(denied.ok, false, '撤销后再调用必须被拒');
      assert.equal(denied.error.code, 'E_TOOL_NOT_GRANTED', `拒绝码应为 E_TOOL_NOT_GRANTED：${JSON.stringify(denied.error)}`);

      // 其它来源的 grant 不受影响：给父 Agent 手工授权的 swarm 工具仍在。
      const parentGrants = sql().prepare(`
        SELECT tool_name FROM tool_grants WHERE tenant_id = ? AND agent_id = ? AND allowed = 1
      `).all(TENANT, A).map((row) => row.tool_name);
      for (const tool of SWARM_TOOLS) assert.ok(parentGrants.includes(tool), `父 Agent 的授权不得被撤销：${tool}`);
    } finally {
      // 恢复归档态，保持“终态 swarm 的成员全部归档”这一全局不变量。
      sql().prepare("UPDATE agents SET archived_at = ?, status = 'archived' WHERE id = ? AND tenant_id = ?")
        .run(archived.archived_at, member.agent_id, TENANT);
    }
  });

  await group('审计、平台事件与 invoke trace 真实落库', () => {
    const audits = sql().prepare(`
      SELECT action, COUNT(*) AS n FROM audit_log
      WHERE tenant_id = ? AND entity_type IN ('swarm','swarm_member') GROUP BY action
    `).all(TENANT);
    const actions = new Set(audits.map((row) => row.action));
    for (const action of ['swarm.created', 'swarm.canceled', 'swarm.completed', 'swarm.failed', 'swarm.member_completed']) {
      assert.ok(actions.has(action), `缺少审计动作 ${action}；实际 ${[...actions].join(',')}`);
    }
    const events = listPlatformEvents(TENANT, 0, 500);
    const kinds = new Set(events.map((event) => event.kind));
    for (const kind of ['swarm.created', 'swarm.started', 'swarm.updated', 'swarm.canceled', 'swarm.member_updated']) {
      assert.ok(kinds.has(kind), `缺少事件 ${kind}`);
    }
    for (const event of events) {
      assert.equal(event.tenant_id, TENANT);
      assert.equal('created_tasks' in event.payload, false);
    }
    const traces = sql().prepare('SELECT tool, shard, ok FROM traces WHERE tenant_id = ? AND shard = ?')
      .all(TENANT, 'swarm');
    assert.ok(traces.length >= SWARM_TOOLS.length, '每个 swarm 工具调用都应有 trace');
    assert.ok(traces.every((row) => row.shard === 'swarm'));
    const failed = sql().prepare(`
      SELECT error FROM traces WHERE tenant_id = ? AND shard = 'swarm' AND ok = 0 ORDER BY id ASC LIMIT 1
    `).get(TENANT);
    assert.ok(failed?.error, '缺少失败 trace');
    assert.match(String(failed.error), /^E_[A-Z_]+:/);
  });

  /* ------------------------------------------------------------------ *
   * 归档时机回归（缺陷：归档只看 swarm 终态 → 成员 run 未终态就被回收）
   * 这四条都走真实 reconcile / recoverRuns / executeRun；只有「时序」用 SQL 造出来，
   * 因为该缺陷本身就是一个时序窗口，没有 API 能在窗口内停住。
   * ------------------------------------------------------------------ */

  await group('归档等成员运行终态：终态 swarm 里仍在跑的成员不被误归档，run 终态后收敛', async () => {
    const spawned = await good('swarm_spawn', {
      goal: '归档时机回归',
      members: [
        { name: 'archive-a', task: '[slow] 归档用例成员 A' },
        { name: 'archive-b', task: '[slow] 归档用例成员 B' },
      ],
    });
    const swarmId = spawned.swarm_id;
    const memberA = spawned.members.find((member) => member.name === 'archive-a');
    const memberB = spawned.members.find((member) => member.name === 'archive-b');
    assert.ok(memberA?.run_id && memberB?.run_id, '两名成员都必须有真实 run');

    await waitUntil(() => {
      const rows = memberRunRows(swarmId);
      return rows.length === 2 && rows.every((row) => row.status === 'running');
    }, 10_000, '归档用例两个成员运行进入 running');

    const canceled = await good('swarm_cancel', { swarm_id: swarmId, reason: '归档时机回归用例' });
    assert.equal(canceled.status, 'canceled');
    // 等在场 executeRun 真的落到取消终态：否则它稍后的 saveState 会覆盖下面造出来的时序。
    await waitUntil(() => memberRunRows(swarmId).every((row) => row.status === 'canceled'), 10_000, '两个成员运行落到 canceled');
    await sleep(700);

    // 造时序：member-a 的 run 回到未终态（真实系统的来源是并发恢复/重投把它重新拉起来），
    // 并把两个成员的归档复位 —— archived_at IS NULL 是归档 UPDATE 的门槛，不复位就分不出成败。
    sql().prepare("UPDATE agent_runs SET status = 'waiting_approval', finished_at = NULL WHERE id = ? AND tenant_id = ?")
      .run(memberA.run_id, TENANT);
    for (const member of [memberA, memberB]) {
      sql().prepare("UPDATE agents SET archived_at = NULL, status = 'active' WHERE id = ? AND tenant_id = ?")
        .run(member.agent_id, TENANT);
    }

    // 真实 reconcile 入口：swarm 已终态，一个成员 run 未终态、另一个已终态。
    const status = await good('swarm_status', { swarm_id: swarmId });
    assert.equal(status.status, 'canceled', 'swarm 仍应是终态');
    const rowA = sql().prepare('SELECT archived_at, status FROM agents WHERE id = ? AND tenant_id = ?')
      .get(memberA.agent_id, TENANT);
    const rowB = sql().prepare('SELECT archived_at, status FROM agents WHERE id = ? AND tenant_id = ?')
      .get(memberB.agent_id, TENANT);
    assert.equal(rowA.archived_at, null, '成员运行未终态时不得归档该成员 Agent（主修核心断言）');
    assert.equal(rowA.status, 'active', '未归档的成员 Agent 应保持 active');
    assert.ok(rowB.archived_at, '同一 swarm 里 run 已终态的成员必须被归档（判据不能把归档整体关掉）');

    // 收敛：运行真正终态后，启动恢复入口把延后的归档补齐（不依赖有人再 poll 这个 swarm）。
    sql().prepare("UPDATE agent_runs SET status = 'completed', finished_at = ? WHERE id = ? AND tenant_id = ?")
      .run(new Date().toISOString(), memberA.run_id, TENANT);
    swarmService.recoverSwarms();
    const convergedA = sql().prepare('SELECT archived_at FROM agents WHERE id = ? AND tenant_id = ?')
      .get(memberA.agent_id, TENANT);
    assert.ok(convergedA.archived_at, '运行终态后延后的归档必须由 recoverSwarms 补齐');
    state.archiveMemberA = memberA;
    state.archiveMemberB = memberB;
  });

  await group('恢复路径区分「运行坏了」与「Agent 被回收」：得到 E_RUN_AGENT_ARCHIVED', async () => {
    const memberAgentId = state.archiveMemberA.agent_id;
    const agentRow = sql().prepare('SELECT archived_at FROM agents WHERE id = ? AND tenant_id = ?')
      .get(memberAgentId, TENANT);
    assert.ok(agentRow.archived_at, '用例前提：成员 Agent 已随 Swarm 归档');

    // 造数：已归档 Agent + 仍 waiting_approval 的 run + 已批准的审批（照实复现归档与 run 解耦）。
    const sessionId = createSession(TENANT).session_id;
    const runId = `run_archived_orphan_${RUN}`;
    const at = new Date().toISOString();
    const runState = {
      run_id: runId, status: 'waiting_approval', turn: 1,
      messages: [{ role: 'user', content: '需要审批的动作' }], pending_approvals: [],
    };
    sql().prepare(`
      INSERT INTO agent_runs (id,tenant_id,agent_id,session_id,status,input,state,turn,max_turns,budget,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(runId, TENANT, memberAgentId, sessionId, 'waiting_approval', JSON.stringify({ seeded: true }),
      JSON.stringify(runState), 1, 6, 1_000, at, at);
    sql().prepare(`
      INSERT INTO approvals (id,tenant_id,agent_id,session_id,run_id,action,action_key,action_hash,summary,payload,risk,
        status,requested_at,expires_at,execution_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(`approval_archived_orphan_${RUN}`, TENANT, memberAgentId, sessionId, runId, 'swarm_cancel',
      'k-archived-orphan', 'h-archived-orphan', '归档成员上的孤立审批', '{}', 'high', 'approved', at,
      new Date(Date.now() + 1_800_000).toISOString(), 'not_started');

    const recovery = await loop.recoverRuns();
    const entry = recovery.runs.find((item) => item.run_id === runId);
    assert.ok(entry, `recoverRuns 必须覆盖到该 run：${JSON.stringify(recovery.runs.slice(-3))}`);
    assert.equal(entry.action, 'failed');
    assert.equal(entry.code, 'E_RUN_AGENT_ARCHIVED', `归档语义必须有专门错误码：${JSON.stringify(entry)}`);
    assert.match(String(entry.message), /归档/);
    assert.match(String(entry.message), /重新派生成员/);
    const runRow = sql().prepare('SELECT status, error FROM agent_runs WHERE id = ? AND tenant_id = ?').get(runId, TENANT);
    assert.equal(runRow.status, 'failed');
    assert.match(String(runRow.error), /^E_RUN_AGENT_ARCHIVED:/, `库里的错误码也要改成归档语义：${runRow.error}`);
    assert.doesNotMatch(String(runRow.error), /E_AGENT_NOT_FOUND/, '不得再把归档写成笼统的 Agent 不存在');
    assert.equal(recovery.errors, 0,
      `归档不应被计成恢复异常：${JSON.stringify(recovery.runs.filter((item) => item.action === 'error'))}`);
  });

  await group('归档同时把 Agent status 置为 archived，且 archived_at 仍是权限硬门槛', async () => {
    // 正常完成路径
    const spawned = await good('swarm_spawn', oneMember('状态对齐任务', 'status-align'));
    const waited = await good('swarm_wait', { swarm_id: spawned.swarm_id, wait_ms: 15_000 });
    assert.equal(waited.status, 'completed');
    const completedMember = sql().prepare('SELECT archived_at, status FROM agents WHERE id = ? AND tenant_id = ?')
      .get(spawned.members[0].agent_id, TENANT);
    assert.ok(completedMember.archived_at, '正常完成后成员 Agent 必须归档');
    assert.equal(completedMember.status, 'archived', `归档后 status 必须是 archived，实际 ${completedMember.status}`);
    // 取消路径同样对齐（用上一条用例里真实取消出来的成员）
    const canceledMember = sql().prepare('SELECT archived_at, status FROM agents WHERE id = ? AND tenant_id = ?')
      .get(state.archiveMemberA.agent_id, TENANT);
    assert.ok(canceledMember.archived_at, '取消后成员 Agent 必须归档');
    assert.equal(canceledMember.status, 'archived', `取消归档后 status 必须是 archived，实际 ${canceledMember.status}`);
    // 归档语义没有被放宽：archived_at 仍是 authenticateAgent 的硬门槛
    await assert.rejects(
      () => loop.startAgentRun({ tenantId: TENANT, agentId: spawned.members[0].agent_id, input: '归档后还想跑' }),
      /E_AGENT_NOT_FOUND/,
    );
  });

  await group('executeRun 终态早退：返回的 state.status 与 DB 的 status 一致', async () => {
    // 真实来源：swarm_cancel 用条件 UPDATE 把 run 直接置 canceled，state 文本却仍写着 waiting_approval。
    const at = new Date().toISOString();
    const runId = `run_status_align_${RUN}`;
    const staleState = {
      run_id: runId, status: 'waiting_approval', turn: 1,
      messages: [{ role: 'user', content: '被取消悬挂的运行' }], pending_approvals: [],
    };
    sql().prepare(`
      INSERT INTO agent_runs (id,tenant_id,agent_id,session_id,status,input,state,turn,max_turns,budget,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(runId, TENANT, A, PARENT_SESSION, 'canceled', JSON.stringify({ seeded: true }), JSON.stringify(staleState),
      1, 6, 1_000, at, at);

    const rowStatus = sql().prepare('SELECT status FROM agent_runs WHERE id = ? AND tenant_id = ?').get(runId, TENANT).status;
    assert.equal(rowStatus, 'canceled');
    const early = await loop.executeRun(runId);
    assert.equal(early.status, rowStatus, `早退返回的 state.status 必须与 DB 对齐，实际 ${early.status} vs ${rowStatus}`);
    const after = sql().prepare('SELECT status FROM agent_runs WHERE id = ? AND tenant_id = ?').get(runId, TENANT).status;
    assert.equal(after, early.status, '早退不得改动 DB 状态');
  });

  if (failures.length) {
    throw new Error(`${failures.length} 个场景失败：${failures.map((item) => item.name).join('；')}`);
  }
  console.log(`[P3 swarm smoke] 全部通过（${passed} 组，真实模型调用 ${modelCalls} 次，最大并发 ${maxActiveCalls}）`);
}

let exitCode = 0;
try {
  try {
    stageJunctions();
  } catch (err) {
    console.warn('[P3 swarm smoke] junction 不可用，退化为复制 + 重写相对 import：', err?.message ?? String(err));
    cleanupRegistry();
    stageCopies();
  }
  await main();
} catch (err) {
  exitCode = 1;
  console.error('[P3 swarm smoke] 失败:', err?.stack ?? err);
} finally {
  try { closeDb(); } catch { /* 已关闭 */ }
  cleanupRegistry();
  if (exitCode === 0) {
    try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  } else {
    console.error('[P3 swarm smoke] 保留失败数据目录：', dataRoot);
  }
}
process.exitCode = exitCode;
