/**
 * P1 AC-7 任务/目标/计划真实后端 smoke。
 *
 * 使用临时 dataRoot、真实 better-sqlite3、真实 invoke/policy/registry 和全部 task 工具文件。
 * 为避免加载其他并行分片的未完成模块，registry 根下用 Windows junction/目录链接只暴露 tasks；
 * 这不是 mock：注册表扫描、draft-07 校验、授权、trace、审计和事件均为生产实现。
 *
 * 运行：npm run smoke:tasks
 * 禁止 skip/xfail；任何场景失败最终非零退出。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { initDb, closeDb, getDb } from '../packages/backend/src/data/db.ts';
import { ensureTenant } from '../packages/backend/src/data/tenant.ts';
import { loadTools, getTool, toolNames } from '../packages/backend/src/tools/registry.ts';
import { invokeByName } from '../packages/backend/src/tools/invoke.ts';
import { listPlatformEvents } from '../packages/backend/src/data/platform-repository.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TASKS_SRC = path.join(APP_ROOT, 'packages/backend/src/tasks');
const RUN = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const TENANT = `tasks-smoke-${RUN}`;
const OTHER = `tasks-other-${RUN}`;
const A = `agent_task_a_${RUN}`;
const B = `agent_task_b_${RUN}`;
const C = `agent_task_c_${RUN}`;
const SESSION = `tasks-smoke-session-${RUN}`;

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-tasks-smoke-'));
// 沙箱会重定向临时目录下的 junction 目标；把隔离注册表放在本分片内，避免该问题。
const registryRoot = path.join(TASKS_SRC, `.smoke-registry-${RUN}`);
const registryTasks = path.join(registryRoot, 'tasks');
fs.mkdirSync(registryTasks, { recursive: true });
// 复制真实工具文件；副本比原目录深两层，仅把 ../data 调整为 ../../../data。
// 这样所有副本仍共用生产 db/platform-repository 模块单例，不是 mock 或另一套服务。
for (const name of fs.readdirSync(TASKS_SRC).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))) {
  const source = fs.readFileSync(path.join(TASKS_SRC, name), 'utf8');
  const staged = source.replaceAll("'../data/", "'../../../data/");
  fs.writeFileSync(path.join(registryTasks, name), staged, 'utf8');
}

let passed = 0;
const failures = [];
const state = {};

function ok(label) {
  passed++;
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

function ctx(kind = 'trusted', agentId = null) {
  if (kind === 'trusted') {
    return { sessionId: SESSION, tenantId: TENANT, trustedInternal: true, maxRetries: 0, backoffMs: 0, shard: 'tasks' };
  }
  if (kind === 'owner') {
    return {
      sessionId: SESSION, tenantId: TENANT, trustedInternal: false,
      actor: { type: 'owner', id: `owner_${TENANT}` },
      maxRetries: 0, backoffMs: 0, shard: 'tasks',
    };
  }
  return {
    sessionId: SESSION, tenantId: TENANT, trustedInternal: false, agentId,
    actor: { type: 'agent', id: agentId, agent_id: agentId, session_id: SESSION },
    maxRetries: 0, backoffMs: 0, shard: 'tasks',
  };
}

function otherCtx() {
  return { sessionId: `${SESSION}-other`, tenantId: OTHER, trustedInternal: true, maxRetries: 0, backoffMs: 0, shard: 'tasks' };
}

async function call(name, input, context = ctx()) {
  return invokeByName(name, input, {
    ...context,
    tenantDir: path.join(dataRoot, 'tenants', context.tenantId),
  });
}

async function good(name, input, context = ctx()) {
  const result = await call(name, input, context);
  assert.equal(result.ok, true, `${name} 应成功：${JSON.stringify(result.error)}`);
  return result.output;
}

async function errorCode(name, input, code, context = ctx()) {
  const result = await call(name, input, context);
  assert.equal(result.ok, false, `${name} 应失败 ${code}，实际成功：${JSON.stringify(result.output)}`);
  assert.equal(result.error.code, code, `${name} 错误码不符：${JSON.stringify(result.error)}`);
  return result.error;
}

function sql() {
  return getDb().sqlite;
}

function insertAgent(id, tenantId = TENANT) {
  const now = new Date().toISOString();
  sql().prepare(`
    INSERT INTO agents (id, tenant_id, name, name_key, role, autonomy, status, memory_scope, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'tester', 'normal', 'active', 'agent', ?, ?)
  `).run(id, tenantId, id, id, now, now);
}

const TOOL_NAMES = [
  'task_create', 'create_task', 'task_update', 'task_list', 'task_cancel', 'task_complete',
  'goal_create', 'create_goal', 'goal_update', 'goal_list',
  'plan_create', 'create_plan', 'plan_update', 'plan_get', 'plan_step_complete',
];

function assertSchemaObject(schema, label) {
  if (!schema || typeof schema !== 'object') return;
  if (schema.type === 'object') {
    assert.equal(schema.additionalProperties, false, `${label} 必须 additionalProperties=false`);
  }
  if (schema.properties) {
    for (const [key, child] of Object.entries(schema.properties)) assertSchemaObject(child, `${label}.properties.${key}`);
  }
  if (schema.items) assertSchemaObject(schema.items, `${label}.items`);
  for (const child of schema.anyOf ?? []) assertSchemaObject(child, `${label}.anyOf`);
}

async function main() {
  console.log('[P1 tasks smoke] 临时数据：', dataRoot);
  initDb(dataRoot);
  ensureTenant(dataRoot, TENANT);
  ensureTenant(dataRoot, OTHER);
  insertAgent(A);
  insertAgent(B);
  insertAgent(C);
  await loadTools(registryRoot);

  const now = new Date().toISOString();
  const grant = sql().prepare(`
    INSERT INTO tool_grants (tenant_id, agent_id, tool_name, allowed, conditions, created_at, updated_at)
    VALUES (?, ?, ?, 1, '{}', ?, ?)
  `);
  for (const agent of [A, B]) {
    for (const name of TOOL_NAMES) grant.run(TENANT, agent, name, now, now);
  }
  // C 是真实已登记 Agent，但没有任何任务工具授权。
  grant.run(TENANT, B, 'tasks.assign', now, now);

  await group('15 个工具名全部经真实 registry 注册，schema/治理元数据完整', () => {
    for (const name of TOOL_NAMES) {
      const tool = getTool(name);
      assert.ok(tool, `缺少工具 ${name}；已有 ${toolNames().join(',')}`);
      assert.equal(tool.inputSchema.$schema, 'http://json-schema.org/draft-07/schema#');
      assert.equal(tool.outputSchema.$schema, 'http://json-schema.org/draft-07/schema#');
      assertSchemaObject(tool.inputSchema, `${name}.input`);
      assertSchemaObject(tool.outputSchema, `${name}.output`);
      assert.ok(['low', 'medium'].includes(tool.risk));
      assert.equal(tool.approval, 'none');
      assert.equal(tool.timeoutMs, 10_000);
      assert.ok(tool.exposures.includes('agent') && tool.exposures.includes('internal'));
      assert.equal(tool.sideEffects, name.startsWith('task_list') || name.startsWith('goal_list') || name === 'plan_get' ? 'read' : 'write');
    }
    assert.equal(getTool('create_task').run, getTool('task_create').run);
    assert.equal(getTool('create_goal').run, getTool('goal_create').run);
    assert.equal(getTool('create_plan').run, getTool('plan_create').run);
    assert.equal(getTool('task_create').approval, 'none');
  });

  await group('goal 创建/查询/进度边界/100 自动完成', async () => {
    const created = await good('goal_create', { title: '季度交付', acceptance: '全部验收通过' });
    state.goalId = created.goal_id;
    assert.equal(created.goal.progress, 0);
    const updated = await good('goal_update', { goal_id: state.goalId, progress: 60, status: 'active' });
    assert.equal(updated.goal.progress, 60);
    await errorCode('goal_update', { goal_id: state.goalId, progress: 101 }, 'E_SCHEMA_INVALID');
    await errorCode('goal_update', { goal_id: state.goalId, progress: -0.1 }, 'E_SCHEMA_INVALID');
    await errorCode('goal_update', { goal_id: state.goalId, progress: '60' }, 'E_SCHEMA_INVALID');
    const done = await good('goal_update', { goal_id: state.goalId, progress: 100 });
    assert.equal(done.status, 'done');
    assert.equal(done.goal.progress, 100);
    const listed = await good('goal_list', { goal_id: state.goalId });
    assert.equal(listed.total, 1);
    assert.equal(listed.goals[0].status, 'done');

    const own = await good('goal_create', { title: 'A 的目标', owner_agent_id: A }, ctx('agent', A));
    state.agentGoalId = own.goal_id;
    await good('goal_update', { goal_id: own.goal_id, progress: 10 }, ctx('agent', A));
    await errorCode('goal_update', { goal_id: own.goal_id, progress: 20 }, 'E_PERMISSION_DENIED', ctx('agent', B));
    await errorCode('goal_update', { goal_id: state.goalId, progress: 20 }, 'E_PERMISSION_DENIED', ctx('agent', A));
  });

  await group('task 创建/分配/查询/ISO 校验/幂等键冲突', async () => {
    const pre = await good('task_create', {
      title: '前置任务', assignee_agent_id: A, acceptance: '前置验收',
      priority: 'high', due_at: '2026-12-31T18:00:00Z',
    });
    state.preId = pre.task_id;
    const main = await good('create_task', {
      title: '主任务', assignee_agent_id: A, depends_on: [state.preId],
      goal_id: state.goalId, acceptance: '主任务验收', priority: 'urgent',
    });
    state.mainId = main.task_id;
    assert.deepEqual(main.task.depends_on, [state.preId]);

    const listed = await good('task_list', { task_id: state.mainId });
    assert.equal(listed.total, 1);
    assert.equal(listed.tasks[0].priority, 'urgent');
    const assigned = await good('task_list', { assignee_agent_id: A, status: ['todo'] });
    assert.ok(assigned.tasks.some((t) => t.task_id === state.mainId));
    const page = await good('task_list', { assignee_agent_id: A, limit: 1, offset: 0 });
    assert.equal(page.tasks.length, 1);
    assert.ok(page.total >= 2);
    await errorCode('task_create', { title: '坏时间', due_at: '2026-02-30T00:00:00Z' }, 'E_DUE_AT_INVALID');

    const first = await good('task_create', {
      title: '幂等任务', assignee_agent_id: A, idempotency_key: 'same-key',
    });
    const replay = await good('task_create', {
      title: '幂等任务', assignee_agent_id: A, idempotency_key: 'same-key',
    });
    assert.equal(replay.task_id, first.task_id);
    assert.equal(replay.idempotent, true);
    assert.equal(replay.noop, true);
    await errorCode('task_create', {
      title: '不同标题', assignee_agent_id: A, idempotency_key: 'same-key',
    }, 'E_IDEMPOTENT_CONFLICT');

    const ownerTask = await good('task_create', {
      title: 'owner 任务', idempotency_key: 'owner-same-key',
    }, ctx('owner'));
    assert.ok(ownerTask.task_id.startsWith('task_'));
    const ownerReplay = await good('task_create', {
      title: 'owner 任务', idempotency_key: 'owner-same-key',
    }, ctx('owner'));
    assert.equal(ownerReplay.task_id, ownerTask.task_id);
    assert.equal(ownerReplay.idempotent, true);
    const ownerList = await good('task_list', { task_id: ownerTask.task_id }, ctx('owner'));
    assert.equal(ownerList.total, 1);
  });

  await group('任务依赖阻止 doing/done，验收和完成结果落库', async () => {
    await errorCode('task_update', { task_id: state.mainId, status: 'doing' }, 'E_DEPENDENCY_UNFINISHED');
    await errorCode('task_complete', { task_id: state.mainId, result: '提前完成' }, 'E_DEPENDENCY_UNFINISHED');

    const noAcceptance = await good('task_create', { title: '无验收前置' });
    await errorCode('task_complete', {
      task_id: noAcceptance.task_id, result: '只有 result',
    }, 'E_TASK_ACCEPTANCE_REQUIRED');

    const preDone = await good('task_complete', {
      task_id: state.preId, result: 'pre-result', acceptance: 'pre-acceptance',
    });
    assert.equal(preDone.status, 'done');
    assert.equal(preDone.task.result, 'pre-result');
    const replay = await good('task_complete', { task_id: state.preId, result: 'pre-result' });
    assert.equal(replay.noop, true);
    assert.equal(replay.idempotent, true);
    await errorCode('task_complete', { task_id: state.preId, result: 'different' }, 'E_IDEMPOTENT_CONFLICT');

    const doing = await good('task_update', { task_id: state.mainId, status: 'doing' });
    assert.equal(doing.status, 'doing');
    const blocked = await good('task_update', { task_id: state.mainId, status: 'blocked' });
    assert.equal(blocked.status, 'blocked');
    const resumed = await good('task_update', { task_id: state.mainId, status: 'doing' });
    assert.equal(resumed.status, 'doing');
    const done = await good('task_complete', { task_id: state.mainId, result: 'main-result' });
    assert.equal(done.status, 'done');
    assert.equal(done.task.result, 'main-result');
    await errorCode('task_update', { task_id: state.mainId, title: '完成后改标题' }, 'E_INVALID_TRANSITION');
    await errorCode('task_cancel', { task_id: state.mainId }, 'E_INVALID_TRANSITION');
    const same = await good('task_complete', { task_id: state.mainId, result: 'main-result' });
    assert.equal(same.noop, true);
    await errorCode('task_complete', { task_id: state.mainId, result: 'changed-result' }, 'E_IDEMPOTENT_CONFLICT');
  });

  await group('任务自依赖/环/非法转换/取消幂等', async () => {
    await errorCode('task_update', { task_id: state.mainId, depends_on: [state.mainId] }, 'E_INVALID_TRANSITION');
    const draft = await good('task_create', { title: '自依赖校验' });
    await errorCode('task_update', { task_id: draft.task_id, depends_on: [draft.task_id] }, 'E_DEPENDENCY_INVALID');
    const a = await good('task_create', { title: '环 A' });
    const b = await good('task_create', { title: '环 B' });
    await good('task_update', { task_id: a.task_id, depends_on: [b.task_id] });
    await errorCode('task_update', { task_id: b.task_id, depends_on: [a.task_id] }, 'E_DEPENDENCY_CYCLE');

    const c = await good('task_create', { title: '待取消' });
    const canceled = await good('task_cancel', { task_id: c.task_id });
    assert.equal(canceled.status, 'canceled');
    const again = await good('task_cancel', { task_id: c.task_id });
    assert.equal(again.noop, true);
    await errorCode('task_update', { task_id: c.task_id, status: 'doing' }, 'E_INVALID_TRANSITION');
  });

  await group('自主 Agent 身份、授权、自有任务与派活权限', async () => {
    const own = await good('task_create', {
      title: 'A 自己的任务', assignee_agent_id: A,
    }, ctx('agent', A));
    state.agentTaskId = own.task_id;
    assert.equal(own.task.creator_agent_id, A);
    await good('task_update', { task_id: own.task_id, status: 'doing' }, ctx('agent', A));
    await errorCode('task_update', { task_id: own.task_id, status: 'blocked' }, 'E_PERMISSION_DENIED', ctx('agent', B));
    await errorCode('task_update', { task_id: own.task_id, status: 'blocked' }, 'E_TOOL_NOT_GRANTED', ctx('agent', C));
    await errorCode('task_create', {
      title: '伪造创建者', creator_agent_id: B,
    }, 'E_ACTOR_MISMATCH', ctx('agent', A));
    await errorCode('task_create', {
      title: '无权派给 B', assignee_agent_id: B,
    }, 'E_PERMISSION_DENIED', ctx('agent', A));

    // A 也需要 tasks.assign 才能给 B 派活；B 的 assign 权限用于后续反向往 A 派活。
    grant.run(TENANT, A, 'tasks.assign', now, now);
    const assigned = await good('task_create', {
      title: 'A 派给 B', assignee_agent_id: B,
    }, ctx('agent', A));
    await good('task_update', { task_id: assigned.task_id, status: 'doing' }, ctx('agent', B));
    grant.run(TENANT, B, 'tasks.manage', now, now);
    await good('task_update', { task_id: own.task_id, priority: 'low' }, ctx('agent', B));
  });

  await group('跨租户 task/goal/plan 与依赖统一 NOT_FOUND', async () => {
    const foreignTask = await good('task_create', { title: '其他租户任务' }, otherCtx());
    const foreignGoal = await good('goal_create', { title: '其他租户目标' }, otherCtx());
    const foreignPlan = await good('plan_create', {
      title: '其他租户计划', steps: [{ key: 'x', title: 'X', acceptance: 'x' }],
    }, otherCtx());
    await errorCode('task_list', { task_id: foreignTask.task_id }, 'E_TASK_NOT_FOUND');
    await errorCode('task_complete', { task_id: foreignTask.task_id }, 'E_TASK_NOT_FOUND');
    await errorCode('goal_update', { goal_id: foreignGoal.goal_id, progress: 10 }, 'E_GOAL_NOT_FOUND');
    await errorCode('plan_get', { plan_id: foreignPlan.plan_id }, 'E_PLAN_NOT_FOUND');
    await errorCode('plan_step_complete', {
      plan_id: foreignPlan.plan_id, step_key: 'x', result: 'x',
    }, 'E_PLAN_NOT_FOUND');
    await errorCode('task_create', {
      title: '跨租户依赖', depends_on: [foreignTask.task_id],
    }, 'E_TASK_NOT_FOUND');
    await errorCode('task_create', {
      title: '跨租户目标', goal_id: foreignGoal.goal_id,
    }, 'E_GOAL_NOT_FOUND');
    await errorCode('plan_create', {
      title: '跨租户目标计划', goal_id: foreignGoal.goal_id,
      steps: [{ key: 'a', title: 'A' }],
    }, 'E_GOAL_NOT_FOUND');
  });

  await group('plan 创建校验：重复 key、缺失依赖、DAG 环、跨租户关联任务', async () => {
    await errorCode('plan_create', {
      title: '重复 key', steps: [{ key: 'a', title: 'A' }, { key: 'a', title: 'A2' }],
    }, 'E_PLAN_STEP_KEY_DUPLICATE');
    await errorCode('plan_create', {
      title: '缺失依赖', steps: [{ key: 'a', title: 'A', depends_on: ['missing'] }],
    }, 'E_PLAN_DEPENDENCY_INVALID');
    await errorCode('plan_create', {
      title: '环', steps: [
        { key: 'a', title: 'A', depends_on: ['b'] },
        { key: 'b', title: 'B', depends_on: ['a'] },
      ],
    }, 'E_PLAN_DAG_CYCLE');
    const foreignTask = await good('task_create', { title: '外部关联' }, otherCtx());
    await errorCode('plan_create', {
      title: '跨租户任务', steps: [{ key: 'a', title: 'A', task_id: foreignTask.task_id }],
    }, 'E_TASK_NOT_FOUND');
    await errorCode('plan_create', {
      title: '新步骤不可越序 doing',
      steps: [
        { key: 'a', title: 'A' },
        { key: 'b', title: 'B', depends_on: ['a'], status: 'doing' },
      ],
    }, 'E_PLAN_DEPENDENCY_UNFINISHED');
  });

  await group('plan 步骤依赖、plan_update、自动建任务与全完成自动 completed', async () => {
    const created = await good('plan_create', {
      goal_id: state.goalId, title: '交付计划', owner_agent_id: A,
      steps: [
        { key: 'design', title: '设计', acceptance: '设计验收' },
        { key: 'build', title: '开发', depends_on: ['design'], acceptance: '开发验收' },
        { key: 'verify', title: '复核', depends_on: ['build'], acceptance: '复核验收' },
      ],
    });
    state.planId = created.plan_id;
    assert.equal(created.plan.steps.length, 3);
    await errorCode('plan_step_complete', {
      plan_id: state.planId, step_key: 'build', result: '越序',
    }, 'E_PLAN_DEPENDENCY_UNFINISHED');

    await good('plan_update', { plan_id: state.planId, status: 'active' });
    await errorCode('plan_update', {
      plan_id: state.planId,
      steps: [{ key: 'design', depends_on: ['verify'] }],
    }, 'E_PLAN_DAG_CYCLE');
    const design = await good('plan_step_complete', {
      plan_id: state.planId, step_key: 'design', result: 'design-result',
    });
    assert.equal(design.plan.status, 'active');

    const buildUpdate = await good('plan_update', {
      plan_id: state.planId,
      steps: [{ key: 'build', title: '开发实现', status: 'doing', acceptance: '新开发验收' }],
    });
    assert.equal(buildUpdate.plan.steps.find((s) => s.key === 'build').title, '开发实现');
    await errorCode('plan_update', {
      plan_id: state.planId,
      steps: [{ key: 'verify', status: 'doing' }],
    }, 'E_PLAN_DEPENDENCY_UNFINISHED');

    const build = await good('plan_step_complete', {
      plan_id: state.planId, step_key: 'build', result: 'build-result',
      create_task: true, task_title: '由计划步骤创建的任务', assignee_agent_id: A,
    });
    state.stepTaskId = build.task_id;
    assert.ok(build.task);
    assert.equal(build.task.status, 'todo');
    assert.equal(build.step.task_id, build.task_id);
    const buildReplay = await good('plan_step_complete', {
      plan_id: state.planId, step_key: 'build', result: 'build-result',
      create_task: true, task_title: '由计划步骤创建的任务', assignee_agent_id: A,
    });
    assert.equal(buildReplay.noop, true);
    await errorCode('plan_step_complete', {
      plan_id: state.planId, step_key: 'build', result: 'different',
    }, 'E_IDEMPOTENT_CONFLICT');

    const verify = await good('plan_step_complete', {
      plan_id: state.planId, step_key: 'verify', result: 'verify-result',
    });
    assert.equal(verify.plan.status, 'completed');
    assert.ok(verify.plan.steps.every((s) => s.status === 'done'));
    await errorCode('plan_update', { plan_id: state.planId, title: '完成后修改' }, 'E_INVALID_TRANSITION');

    const fetched = await good('plan_get', { plan_id: state.planId });
    assert.equal(fetched.plan.status, 'completed');
    const list = await good('plan_get', { goal_id: state.goalId, status: 'completed' });
    assert.ok(list.plans.some((p) => p.plan_id === state.planId));

    const noEvidence = await good('plan_create', {
      title: '无证据步骤', owner_agent_id: A,
      steps: [{ key: 'a', title: 'A' }],
    }, ctx('agent', A));
    const beforeOrphan = Number(sql().prepare(`
      SELECT COUNT(*) AS n FROM tasks WHERE tenant_id = ? AND idempotency_key = ?
    `).get(TENANT, `plan-step:${noEvidence.plan_id}:a`).n);
    await errorCode('plan_step_complete', {
      plan_id: noEvidence.plan_id, step_key: 'a', create_task: true,
    }, 'E_PLAN_STEP_INVALID', ctx('agent', A));
    const afterOrphan = Number(sql().prepare(`
      SELECT COUNT(*) AS n FROM tasks WHERE tenant_id = ? AND idempotency_key = ?
    `).get(TENANT, `plan-step:${noEvidence.plan_id}:a`).n);
    assert.equal(afterOrphan, beforeOrphan, '失败的步骤完成不得留下自动创建任务');

    const otherPlan = await good('plan_create', {
      title: 'A 的进行中计划', owner_agent_id: A,
      steps: [{ key: 'a', title: 'A', acceptance: 'a' }],
    }, ctx('agent', A));
    grant.run(TENANT, C, 'plan_update', now, now);
    await errorCode('plan_update', {
      plan_id: otherPlan.plan_id, title: 'C 越权',
    }, 'E_PERMISSION_DENIED', ctx('agent', C));
  });

  await group('进程重启后任务结果/依赖/计划步骤/幂等键与事件仍一致', async () => {
    closeDb();
    initDb(dataRoot);
    await loadTools(registryRoot);

    const main = await good('task_list', { task_id: state.mainId });
    assert.equal(main.tasks[0].status, 'done');
    assert.equal(main.tasks[0].result, 'main-result');
    assert.deepEqual(main.tasks[0].depends_on, [state.preId]);
    const replay = await good('task_complete', { task_id: state.mainId, result: 'main-result' });
    assert.equal(replay.noop, true);
    const idem = await good('task_create', {
      title: '幂等任务', assignee_agent_id: A, idempotency_key: 'same-key',
    });
    assert.equal(idem.idempotent, true);
    const plan = await good('plan_get', { plan_id: state.planId });
    assert.equal(plan.plan.status, 'completed');
    assert.equal(plan.plan.steps.find((s) => s.key === 'build').task_id, state.stepTaskId);
    assert.equal(plan.plan.steps.find((s) => s.key === 'design').result, 'design-result');
  });

  await group('审计、平台事件和 invoke 失败 trace 真实落库', () => {
    const audit = sql().prepare(`
      SELECT entity_type, COUNT(*) AS n FROM audit_log
      WHERE tenant_id = ? AND entity_type IN ('task','goal','plan','plan_step')
      GROUP BY entity_type
    `).all(TENANT);
    const counts = Object.fromEntries(audit.map((r) => [r.entity_type, Number(r.n)]));
    for (const type of ['task', 'goal', 'plan', 'plan_step']) assert.ok(counts[type] > 0, `缺少 ${type} 审计`);

    const events = listPlatformEvents(TENANT, 0, 500);
    const kinds = new Set(events.map((e) => e.kind));
    for (const kind of ['task.created', 'task.updated', 'task.completed', 'task.canceled', 'goal.created', 'goal.updated', 'plan.created', 'plan.updated', 'plan.step_completed', 'plan.completed']) {
      assert.ok(kinds.has(kind), `缺少事件 ${kind}`);
    }
    for (const event of events) {
      assert.equal(event.tenant_id, TENANT);
      assert.equal('description' in event.payload, false);
      assert.equal('acceptance' in event.payload, false);
      assert.equal('result' in event.payload, false);
      assert.equal('title' in event.payload, false);
    }
    const failedTrace = sql().prepare(`
      SELECT error FROM traces WHERE tenant_id = ? AND tool = 'task_complete' AND ok = 0
      ORDER BY id ASC LIMIT 1
    `).get(TENANT);
    assert.ok(failedTrace?.error, '缺少失败 invoke trace');
    assert.match(String(failedTrace.error), /^E_[A-Z_]+:/);

    // 自动创建的步骤任务只有一条，重复完成没有再次创建。
    const linked = sql().prepare(`
      SELECT COUNT(*) AS n FROM tasks WHERE tenant_id = ? AND title = '由计划步骤创建的任务'
    `).get(TENANT);
    assert.equal(Number(linked.n), 1);
  });

  if (failures.length) {
    throw new Error(`${failures.length} 个场景失败：${failures.map((f) => f.name).join('；')}`);
  }
  console.log(`[P1 tasks smoke] 全部通过（${passed} 组）`);
}

let exitCode = 0;
try {
  await main();
} catch (err) {
  exitCode = 1;
  console.error('[P1 tasks smoke] 失败:', err?.stack ?? err);
} finally {
  try { closeDb(); } catch { /* 已关闭 */ }
  try { fs.rmSync(registryRoot, { recursive: true, force: true }); } catch { /* 临时注册表副本清理 */ }
  if (exitCode === 0) {
    try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结果 */ }
  } else {
    console.error('[P1 tasks smoke] 保留失败数据目录：', dataRoot);
  }
}
process.exitCode = exitCode;
