/**
 * AC-11 / TR-9.1 / TR-9.2 扩展分片（技能、插件、工具目录与兜底调用）真实后端 smoke。
 *
 * 真实性：
 * - 真实临时 dataRoot + 真实 better-sqlite3；真实 initDb/ensureTenant/loadTools/invokeByName；
 * - 真实审批中心（decideApproval/claimApprovalExecution/completeApprovalExecution）；
 * - 不 mock 任何业务副作用，不 skip/xfail；任一场景失败最终非零退出。
 *
 * 隔离注册根（另一个子代理正在并行写 src/swarm，禁止用完整 src 跑 loadTools）：
 * - 在 packages/backend 下建 `.smoke-registry-extensions-<run>/`，用 junction 只暴露
 *   `tools`（原生工具）、`platform`（tool_describe/tool_invoke）、`extensions`（本分片）。
 * - junction 不可用时退化为复制文件并修正相对 import 深度，绝不跳过测试。
 *
 * 运行：cd ./app\app && node --import tsx scripts/smoke-extensions.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { initDb, closeDb, getDb } from '../packages/backend/src/data/db.ts';
import { ensureTenant } from '../packages/backend/src/data/tenant.ts';
import { loadTools, getTool, listGrantedTools } from '../packages/backend/src/tools/registry.ts';
import { invokeByName } from '../packages/backend/src/tools/invoke.ts';
import { decideApproval, getApproval } from '../packages/backend/src/approvals/approval-service.ts';
import { listPlatformEvents } from '../packages/backend/src/data/platform-repository.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND_ROOT = path.join(APP_ROOT, 'packages/backend');
const EXTENSIONS_SRC = path.join(BACKEND_ROOT, 'src/extensions');
const RUN = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const TENANT = `ext-smoke-${RUN}`;
const OTHER = `ext-other-${RUN}`;
const SESSION = `ext-smoke-session-${RUN}`;
const OWNER_ID = `owner_${TENANT}`;

const A = `agent_ext_a_${RUN}`;
const B = `agent_ext_b_${RUN}`;
const C = `agent_ext_c_${RUN}`;
const D = `agent_ext_d_${RUN}`;
const E = `agent_ext_e_${RUN}`;
const F = `agent_ext_f_${RUN}`;
const FOREIGN_AGENT = `agent_ext_other_${RUN}`;

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-extensions-smoke-'));
// 隔离注册根放在本分片目录内，避免沙箱重定向临时目录下的 junction 目标。
const registryRoot = path.join(BACKEND_ROOT, `.smoke-registry-extensions-${RUN}`);

const SHARDS = [
  { name: 'tools', target: path.join(BACKEND_ROOT, 'src/tools/tools') },
  { name: 'platform', target: path.join(BACKEND_ROOT, 'src/tools/platform') },
  { name: 'extensions', target: EXTENSIONS_SRC },
];
const createdLinks = [];

const EXTENSION_TOOLS = [
  'skill_register', 'skill_list', 'skill_enable', 'skill_disable', 'skill_bind', 'skill_unbind',
  'plugin_install', 'plugin_install_apply', 'plugin_trust', 'plugin_enable', 'plugin_disable',
  'plugin_list', 'plugin_bind', 'plugin_unbind',
];
const CATALOG_TOOLS = ['tool_describe', 'tool_invoke'];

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

/* --------------------------- 隔离注册根（junction / 复制） --------------------------- */

function stageShards() {
  fs.mkdirSync(registryRoot, { recursive: true });
  for (const shard of SHARDS) {
    const link = path.join(registryRoot, shard.name);
    try {
      fs.symlinkSync(shard.target, link, 'junction');
      createdLinks.push(link);
      continue;
    } catch (err) {
      console.log(`  ! junction 失败（${shard.name}）：${err?.code ?? err}，退化为复制并修正 import 深度`);
    }
    // 复制退化：副本比原目录深两层（registryRoot/<shard> → packages/backend/src/<shard>），
    // 只需把 `'../x'` 改成 `'../../src/x'`。仍共享生产 db/registry/approval 模块单例，不是 mock。
    fs.mkdirSync(link, { recursive: true });
    for (const file of fs.readdirSync(shard.target).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))) {
      const source = fs.readFileSync(path.join(shard.target, file), 'utf8');
      fs.writeFileSync(path.join(link, file), source.replaceAll("'../", "'../../src/"), 'utf8');
    }
  }
}

function removeShards() {
  for (const link of createdLinks.splice(0)) {
    try { fs.unlinkSync(link); } catch { /* junction 可能已删除 */ }
    try { fs.rmSync(link, { recursive: false, force: true }); } catch { /* 已删除 */ }
  }
  try { fs.rmSync(registryRoot, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

/* ---------------------------------- 调用助手 ---------------------------------- */

function ctx(kind = 'owner', agentId = null) {
  if (kind === 'trusted') {
    return {
      sessionId: SESSION, tenantId: TENANT, trustedInternal: true,
      maxRetries: 0, backoffMs: 0, shard: 'extensions',
    };
  }
  if (kind === 'owner') {
    return {
      sessionId: SESSION, tenantId: TENANT, trustedInternal: false,
      actor: { type: 'owner', id: OWNER_ID },
      maxRetries: 0, backoffMs: 0, shard: 'extensions',
    };
  }
  return {
    sessionId: SESSION, tenantId: TENANT, trustedInternal: false, agentId,
    actor: { type: 'agent', id: agentId, agent_id: agentId, session_id: SESSION },
    maxRetries: 0, backoffMs: 0, shard: 'extensions',
  };
}

function otherCtx() {
  return {
    sessionId: `${SESSION}-other`, tenantId: OTHER, trustedInternal: true,
    maxRetries: 0, backoffMs: 0, shard: 'extensions',
  };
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

const grantStmt = () => sql().prepare(`
  INSERT INTO tool_grants (tenant_id, agent_id, tool_name, allowed, conditions, granted_by, created_at, updated_at)
  VALUES (?, ?, ?, 1, ?, 'smoke', ?, ?)
`);

function grant(agentId, toolName, conditions = '{}', tenantId = TENANT) {
  const now = new Date().toISOString();
  grantStmt().run(tenantId, agentId, toolName, conditions, now, now);
}

function grantedNames(agentId, tenantId = TENANT) {
  return listGrantedTools(tenantId, agentId).map((tool) => tool.name).sort();
}

function countAudit(tenantId, action) {
  const row = sql().prepare(`
    SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id = ? AND action = ?
  `).get(tenantId, action);
  return Number(row.n);
}

function countApprovals(tenantId, action) {
  const row = sql().prepare(`
    SELECT COUNT(*) AS n FROM approvals WHERE tenant_id = ? AND action = ?
  `).get(tenantId, action);
  return Number(row.n);
}

function assertSchemaObject(schema, label) {
  assert.ok(schema && typeof schema === 'object', `${label} 必须是对象`);
  if (schema.type === 'object') {
    assert.equal(schema.additionalProperties, false, `${label} 必须显式 additionalProperties=false`);
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      assertSchemaObject(child, `${label}.properties.${key}`);
    }
  }
  if (schema.items) assertSchemaObject(schema.items, `${label}.items`);
  for (const child of schema.anyOf ?? []) assertSchemaObject(child, `${label}.anyOf`);
}

/* ----------------------------------- 场景 ----------------------------------- */

async function main() {
  console.log('[AC-11 extensions smoke] 临时数据：', dataRoot);
  stageShards();
  initDb(dataRoot);
  ensureTenant(dataRoot, TENANT);
  ensureTenant(dataRoot, OTHER);
  for (const agent of [A, B, C, D, E, F]) insertAgent(agent);
  insertAgent(FOREIGN_AGENT, OTHER);
  await loadTools(registryRoot);

  // 基础授权：A/B 具备扩展只读与目录能力，D 只有 skill_list + tool_invoke（故意缺少 extensions.read）。
  for (const agent of [A, B]) {
    grant(agent, 'skill_list');
    grant(agent, 'plugin_list');
    grant(agent, 'extensions.read');
  }
  for (const toolName of ['skill_list', 'tool_invoke']) grant(D, toolName);
  for (const toolName of [
    'plugin_trust', 'plugin_enable', 'plugin_disable', 'plugin_bind', 'plugin_unbind', 'plugin_install',
  ]) grant(C, toolName);
  grant(F, 'skill_list'); // F 的独立授权：解绑插件时不得被撤销

  await group('14 个扩展工具 + 目录工具经真实 registry 注册，draft-07 与治理元数据完整', async () => {
    for (const name of EXTENSION_TOOLS) {
      const tool = getTool(name);
      assert.ok(tool, `缺少工具 ${name}`);
      assert.equal(tool.shard, 'extensions', `${name}.shard 必须是 extensions`);
      assert.equal(tool.tier, 'specific');
      assert.ok(['skills', 'plugins'].includes(tool.family), `${name}.family 非法：${tool.family}`);
      assert.ok(tool.description.length >= 4, `${name} 缺少 description`);
      assert.equal(tool.inputSchema.$schema, 'http://json-schema.org/draft-07/schema#', `${name}.inputSchema 非 draft-07`);
      assert.equal(tool.outputSchema.$schema, 'http://json-schema.org/draft-07/schema#', `${name}.outputSchema 非 draft-07`);
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(tool.outputSchema.type, 'object');
      assertSchemaObject(tool.inputSchema, `${name}.input`);
      assertSchemaObject(tool.outputSchema, `${name}.output`);
      assert.ok(Array.isArray(tool.errors) && tool.errors.length >= 5, `${name}.errors 不完整`);
      for (const item of tool.errors) assert.ok(item.code && item.meaning, `${name}.errors 条目缺少 code/meaning`);
      assert.ok(['low', 'medium', 'high'].includes(tool.risk), `${name}.risk 非法`);
      assert.ok(['none', 'read', 'write', 'external', 'execution'].includes(tool.sideEffects), `${name}.sideEffects 非法`);
      assert.equal(typeof tool.idempotent, 'boolean', `${name}.idempotent 必须是布尔`);
      assert.ok(['none', 'required', 'policy'].includes(tool.approval), `${name}.approval 非法`);
      assert.ok(tool.rateLimit && tool.rateLimit.per_minute > 0, `${name}.rateLimit 缺失`);
      assert.ok(tool.timeoutMs > 0, `${name}.timeoutMs 缺失`);
      for (const exposure of ['agent', 'internal', 'http']) {
        assert.ok(tool.exposures.includes(exposure), `${name}.exposures 缺少 ${exposure}`);
      }
      assert.ok(Array.isArray(tool.permissions) && tool.permissions.length > 0, `${name}.permissions 缺失`);
      assert.ok(tool.limits && Object.keys(tool.limits).length > 0, `${name}.limits 缺失`);
    }
    for (const name of CATALOG_TOOLS) {
      const tool = getTool(name);
      assert.ok(tool, `缺少目录工具 ${name}`);
      assert.equal(tool.shard, 'system');
      assert.ok(Array.isArray(tool.errors) && tool.errors.length > 0);
    }
    // 只读工具默认低风险、可重试；写工具不可重试。
    for (const name of ['skill_list', 'plugin_list']) {
      assert.equal(getTool(name).sideEffects, 'read');
      assert.equal(getTool(name).retryable, true);
      assert.equal(getTool(name).idempotent, true);
    }
    for (const name of ['plugin_install', 'plugin_install_apply', 'plugin_trust']) {
      assert.equal(getTool(name).retryable, false, `${name} 写工具不得自动重试`);
      assert.equal(getTool(name).idempotent, true, `${name} 必须声明幂等语义`);
    }
    // service.ts 不得导出 tool/tools，避免被注册表误当成工具定义。
    const serviceModule = await import(pathToFileURL(path.join(EXTENSIONS_SRC, 'service.ts')).href);
    assert.equal('tool' in serviceModule, false, 'service.ts 不得导出 tool');
    assert.equal('tools' in serviceModule, false, 'service.ts 不得导出 tools');
  });

  await group('tool_describe 目录可读；tool_invoke 与原生调用授权/审计语义一致', async () => {
    const described = await good('tool_describe', { name: 'skill_list' });
    assert.equal(described.tool.name, 'skill_list');
    assert.equal(described.tool.inputSchema.$schema, 'http://json-schema.org/draft-07/schema#');
    assert.equal(described.tool.outputSchema.$schema, 'http://json-schema.org/draft-07/schema#');
    assert.ok(described.tool.errors.length > 0, '目录必须暴露错误码');
    assert.ok(Array.isArray(described.tool.examples), '目录必须暴露示例字段');
    assert.equal(described.tool.risk, 'low');
    assert.ok(described.tool.permissions.includes('extensions.read'));

    const native = await good('skill_list', { limit: 5 });
    assert.equal(native.total, 0);
    const viaInvoke = await good('tool_invoke', { tool: 'skill_list', input: { limit: 5 } });
    assert.equal(viaInvoke.ok, true);
    assert.equal(viaInvoke.output.total, 0);
    assert.equal(viaInvoke.output.limit, native.limit);

    await errorCode('tool_invoke', { tool: 'tool_invoke', input: {} }, 'E_TOOL_RECURSION_BLOCKED');

    // 同一未授权/无权限动作：原生路径与 tool_invoke 兜底路径返回同一错误码，且都留 trace。
    const nativeDenied = await errorCode('skill_list', {}, 'E_PERMISSION_DENIED', ctx('agent', D));
    const fallback = await good('tool_invoke', { tool: 'skill_list', input: {} }, ctx('agent', D));
    assert.equal(fallback.ok, false, '兜底调用必须回传内层失败');
    assert.equal(fallback.output, null, '失败时不得回传内层输出');
    assert.equal(fallback.error.code, nativeDenied.code);

    const traces = sql().prepare(`
      SELECT error FROM traces WHERE tenant_id = ? AND tool = 'skill_list' AND ok = 0
    `).all(TENANT);
    assert.ok(traces.length >= 2, `原生与兜底各留一条失败 trace，实际 ${traces.length}`);
    for (const trace of traces) assert.match(String(trace.error), /^E_PERMISSION_DENIED:/);

    // 未授权 Agent 连兜底入口本身也拿不到。
    await errorCode('tool_invoke', { tool: 'skill_list', input: {} }, 'E_TOOL_NOT_GRANTED', ctx('agent', E));
  });

  await group('技能注册/列表/幂等/声明校验：声明工具必须在注册表中', async () => {
    const created = await good('skill_register', {
      name: 'code-review',
      version: '1.0.0',
      content: '按仓库规范逐条核对改动，列出问题与修复建议。',
      description: '代码复核技能',
      permissions: ['tool:read', 'tool:grep'],
      source: 'builtin:code-review',
    });
    state.skillId = created.skill_id;
    assert.equal(created.enabled, false, '注册后默认未启用');
    assert.equal(created.approved, true);
    assert.equal(created.noop, false);
    assert.deepEqual(created.skill.tools, ['grep', 'read']);
    assert.deepEqual(created.skill.permissions, ['tool:grep', 'tool:read']);

    const replay = await good('skill_register', {
      name: 'code-review',
      version: '1.0.0',
      content: '按仓库规范逐条核对改动，列出问题与修复建议。',
      permissions: ['tool:read', 'tool:grep'],
    });
    assert.equal(replay.skill_id, created.skill_id);
    assert.equal(replay.noop, true);
    assert.equal(replay.idempotent, true);
    assert.equal(countAudit(TENANT, 'skill.registered'), 1, '重复注册不得产生第二条审计');

    await errorCode('skill_register', {
      name: 'code-review', version: '1.0.0', content: '不同的正文', permissions: ['tool:read'],
    }, 'E_EXTENSION_IDEMPOTENT_CONFLICT');
    await errorCode('skill_register', {
      name: 'bad-skill', version: '1.0.0', content: '正文', permissions: ['tool:not_a_registered_tool'],
    }, 'E_EXTENSION_UNKNOWN_TOOL');
    await errorCode('skill_register', {
      name: 'wild-skill', version: '1.0.0', content: '正文', permissions: ['*'],
    }, 'E_EXTENSION_PERMISSION_WIDENING');
    await errorCode('skill_register', {
      name: 'bad-version', version: 'v 1', content: '正文', permissions: ['tool:read'],
    }, 'E_INVALID_INPUT');

    // 纯提示类技能可以不声明工具（不额外限制），也不授予任何工具。
    const plain = await good('skill_register', {
      name: 'tone-guide', version: '1.0.0', content: '统一对外表述语气，先给结论再给依据。',
    });
    assert.deepEqual(plain.skill.tools, []);

    const listed = await good('skill_list', { name: 'code-review' });
    assert.equal(listed.total, 1);
    assert.equal(listed.skills[0].skill_id, state.skillId);
    assert.equal(listed.skills[0].enabled, false);

    // 普通 Agent 即使拿到 skill_list 工具，没有 extensions.read 也读不到目录。
    await errorCode('skill_list', {}, 'E_PERMISSION_DENIED', ctx('agent', D));
  });

  await group('技能启停/绑定立即影响 Agent 有效工具清单，绑定不授予任何工具', async () => {
    const before = grantedNames(A);
    // listGrantedTools 只列已注册工具；extensions.read 是权限行，不会出现在工具清单里。
    assert.ok(before.includes('skill_list') && before.includes('plugin_list'), `A 的工具授权：${before.join(',')}`);

    const enabled = await good('skill_enable', { skill_id: state.skillId });
    assert.equal(enabled.enabled, true);
    const replay = await good('skill_enable', { skill_id: state.skillId });
    assert.equal(replay.noop, true, '重复启用必须幂等');

    const bound = await good('skill_bind', { skill_id: state.skillId, agent_id: A });
    assert.equal(bound.bound, true);
    assert.equal(bound.noop, false);
    const boundAgain = await good('skill_bind', { skill_id: state.skillId, agent_id: A });
    assert.equal(boundAgain.noop, true);

    // 绑定后：tool_grants 一条没多（不放大权限），但该技能声明的工具范围立即生效。
    assert.deepEqual(grantedNames(A), before, '技能绑定不得新增/删除工具授权');
    await errorCode('skill_list', {}, 'E_TOOL_BLOCKED_BY_SKILL', ctx('agent', A));
    await errorCode('plugin_list', {}, 'E_TOOL_BLOCKED_BY_SKILL', ctx('agent', A));

    const unbound = await good('skill_unbind', { skill_id: state.skillId, agent_id: A });
    assert.equal(unbound.revoked, true);
    const unboundAgain = await good('skill_unbind', { skill_id: state.skillId, agent_id: A });
    assert.equal(unboundAgain.noop, true, '重复解绑必须幂等');
    const restored = await good('skill_list', {}, ctx('agent', A));
    assert.ok(restored.total >= 1, '解绑后限制立即解除');

    // skill_disable 同样立即生效（不依赖解绑）。
    const helper = await good('skill_register', {
      name: 'listing-helper', version: '1.0.0', content: '只允许查看插件目录。',
      permissions: ['tool:plugin_list'],
    });
    state.helperSkillId = helper.skill_id;
    await good('skill_enable', { skill_id: helper.skill_id });
    await good('skill_bind', { skill_id: helper.skill_id, agent_id: B });
    await errorCode('skill_list', {}, 'E_TOOL_BLOCKED_BY_SKILL', ctx('agent', B));
    const disabled = await good('skill_disable', { skill_id: helper.skill_id });
    assert.equal(disabled.enabled, false);
    const afterDisable = await good('skill_list', {}, ctx('agent', B));
    assert.ok(afterDisable.total >= 1, '停用技能后限制立即消失');
  });

  await group('插件安装必须经审批：pending 不能启用，未信任不能启用，批准+信任后启用成功', async () => {
    const installed = await good('plugin_install', {
      name: 'git-helper',
      version: '1.0.0',
      source: 'local:./plugins/git-helper',
      tools: ['plugin_list', 'skill_list'],
      manifest: { description: '读取仓库状态并汇总改动', entry: 'index.js', capabilities: ['git'] },
    });
    state.pluginId = installed.plugin_id;
    state.approvalId = installed.approval_id;
    assert.equal(installed.install_status, 'pending_approval');
    assert.equal(installed.plugin.trusted, false, '默认不信任');
    assert.equal(installed.plugin.approved, false);
    assert.equal(installed.plugin.enabled, false);
    assert.equal(installed.plugin.manifest.code_loaded, false, '不得声称加载了插件代码');
    assert.ok(installed.approval_id.startsWith('approval_'));

    const replay = await good('plugin_install', {
      name: 'git-helper', version: '1.0.0', source: 'local:./plugins/git-helper',
      tools: ['plugin_list', 'skill_list'],
    });
    assert.equal(replay.plugin_id, installed.plugin_id);
    assert.equal(replay.noop, true);
    assert.equal(replay.approval_id, installed.approval_id);
    assert.equal(countApprovals(TENANT, 'plugin.install'), 1, '重复安装不得重复登记审批');

    await errorCode('plugin_enable', { plugin_id: state.pluginId }, 'E_PLUGIN_NOT_APPROVED');
    await errorCode('plugin_trust', { plugin_id: state.pluginId }, 'E_PLUGIN_NOT_INSTALLED');
    await errorCode('plugin_bind', { plugin_id: state.pluginId, agent_id: E }, 'E_PLUGIN_NOT_APPROVED');
    await errorCode('plugin_install_apply', {
      plugin_id: state.pluginId, approval_id: state.approvalId,
    }, 'E_PLUGIN_APPROVAL_PENDING');
    await errorCode('plugin_install_apply', {
      plugin_id: state.pluginId, approval_id: 'approval_not_exists',
    }, 'E_PLUGIN_APPROVAL_INVALID');

    const pending = getApproval(TENANT, state.approvalId);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.action, 'plugin.install');
    assert.equal(pending.risk, 'high');

    decideApproval(TENANT, state.approvalId, { type: 'owner', id: OWNER_ID }, 'approved', 'smoke 批准安装');
    assert.equal(getApproval(TENANT, state.approvalId).status, 'approved');

    const applied = await good('plugin_install_apply', {
      plugin_id: state.pluginId, approval_id: state.approvalId,
    });
    assert.equal(applied.install_status, 'installed');
    assert.equal(applied.plugin.approved, true);
    assert.equal(applied.plugin.trusted, false, '审批通过不等于信任');
    assert.equal(applied.noop, false);

    await errorCode('plugin_enable', { plugin_id: state.pluginId }, 'E_PLUGIN_NOT_TRUSTED');

    const trusted = await good('plugin_trust', { plugin_id: state.pluginId });
    assert.equal(trusted.trusted, true);
    assert.equal(trusted.enabled, false);
    const trustedAgain = await good('plugin_trust', { plugin_id: state.pluginId });
    assert.equal(trustedAgain.noop, true);

    const enabled = await good('plugin_enable', { plugin_id: state.pluginId });
    assert.equal(enabled.enabled, true);
    const enabledAgain = await good('plugin_enable', { plugin_id: state.pluginId });
    assert.equal(enabledAgain.noop, true, '重复启用必须幂等');

    // 重复落地：审批执行完成后再调用不得产生第二次副作用。
    const reapplied = await good('plugin_install_apply', {
      plugin_id: state.pluginId, approval_id: state.approvalId,
    });
    assert.equal(reapplied.noop, true);
    assert.equal(reapplied.idempotent, true);
    assert.equal(countAudit(TENANT, 'plugin.installed'), 1, '安装落地只能有一条审计');
    const approval = getApproval(TENANT, state.approvalId);
    assert.equal(approval.execution_status, 'completed');

    // Agent 不能自批、不能自我信任、不能自行启用/绑定/安装。
    await errorCode('plugin_trust', { plugin_id: state.pluginId }, 'E_PERMISSION_DENIED', ctx('agent', C));
    await errorCode('plugin_enable', { plugin_id: state.pluginId }, 'E_PERMISSION_DENIED', ctx('agent', C));
    await errorCode('plugin_disable', { plugin_id: state.pluginId }, 'E_PERMISSION_DENIED', ctx('agent', C));
    await errorCode('plugin_bind', { plugin_id: state.pluginId, agent_id: E }, 'E_PERMISSION_DENIED', ctx('agent', C));
    await errorCode('plugin_unbind', { plugin_id: state.pluginId, agent_id: E }, 'E_PERMISSION_DENIED', ctx('agent', C));
    // 安装是高风险写操作：自主 Agent 即使有授权也先被策略挂起审批，不能直接落库。
    await errorCode('plugin_install', {
      name: 'agent-plugin', version: '1.0.0', source: 'local:./x', tools: ['plugin_list'],
    }, 'E_APPROVAL_REQUIRED', ctx('agent', C));
    assert.equal(countApprovals(TENANT, 'plugin_install'), 1, '插件安装必须先挂起审批');
  });

  await group('插件绑定/解绑/停用立即改变 listGrantedTools，且只撤销自己授予的项', async () => {
    assert.deepEqual(grantedNames(E), [], 'E 初始没有任何工具授权');

    const bound = await good('plugin_bind', { plugin_id: state.pluginId, agent_id: E });
    assert.deepEqual(bound.granted, ['plugin_list', 'skill_list']);
    assert.deepEqual(bound.preexisting, []);
    assert.deepEqual(grantedNames(E), ['plugin_list', 'skill_list'], '绑定必须立即出现在有效工具清单里');

    const marked = sql().prepare(`
      SELECT tool_name, conditions FROM tool_grants WHERE tenant_id = ? AND agent_id = ? ORDER BY tool_name
    `).all(TENANT, E);
    for (const row of marked) {
      const conditions = JSON.parse(row.conditions);
      assert.equal(conditions.source, 'plugin');
      assert.equal(conditions.plugin_id, state.pluginId);
    }

    const boundAgain = await good('plugin_bind', { plugin_id: state.pluginId, agent_id: E });
    assert.equal(boundAgain.noop, true);
    assert.deepEqual(boundAgain.already, ['plugin_list', 'skill_list']);
    assert.equal(countAudit(TENANT, 'plugin.bound'), 1, '重复绑定不得重复审计');

    const unbound = await good('plugin_unbind', { plugin_id: state.pluginId, agent_id: E });
    assert.deepEqual(unbound.revoked, ['plugin_list', 'skill_list']);
    assert.deepEqual(grantedNames(E), [], '解绑后立即从有效工具清单消失');
    const unboundAgain = await good('plugin_unbind', { plugin_id: state.pluginId, agent_id: E });
    assert.equal(unboundAgain.noop, true);

    await good('plugin_bind', { plugin_id: state.pluginId, agent_id: E });
    const disabled = await good('plugin_disable', { plugin_id: state.pluginId });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.revoked_agents, 1);
    assert.deepEqual(grantedNames(E), [], '停用插件后其授予立即撤销');
    assert.equal((await good('plugin_disable', { plugin_id: state.pluginId })).noop, true);
    await good('plugin_enable', { plugin_id: state.pluginId });

    // F 的 skill_list 来自独立授权：绑定只补 plugin_list，解绑不撤销独立授权。
    const fBind = await good('plugin_bind', { plugin_id: state.pluginId, agent_id: F });
    assert.deepEqual(fBind.granted, ['plugin_list']);
    assert.deepEqual(fBind.preexisting, ['skill_list']);
    assert.deepEqual(grantedNames(F), ['plugin_list', 'skill_list']);
    const fUnbind = await good('plugin_unbind', { plugin_id: state.pluginId, agent_id: F });
    assert.deepEqual(fUnbind.revoked, ['plugin_list']);
    assert.deepEqual(grantedNames(F), ['skill_list'], '只撤销插件自己授予的项');
    const independent = sql().prepare(`
      SELECT allowed, conditions FROM tool_grants WHERE tenant_id = ? AND agent_id = ? AND tool_name = 'skill_list'
    `).get(TENANT, F);
    assert.equal(Number(independent.allowed), 1);
    assert.equal(independent.conditions, '{}', '独立授权行不得被插件改动');

    // 取消信任必须同时停用插件并撤销其授予，不能留下“已启用但不可信”的状态。
    await good('plugin_bind', { plugin_id: state.pluginId, agent_id: E });
    const untrusted = await good('plugin_trust', { plugin_id: state.pluginId, trusted: false });
    assert.equal(untrusted.trusted, false);
    assert.equal(untrusted.enabled, false);
    assert.equal(untrusted.revoked_agents, 1);
    assert.deepEqual(grantedNames(E), [], '取消信任立即撤销其授予');
    await errorCode('plugin_enable', { plugin_id: state.pluginId }, 'E_PLUGIN_NOT_TRUSTED');
    // 恢复信任与启用，供重启场景断言最终状态。
    await good('plugin_trust', { plugin_id: state.pluginId });
    await good('plugin_enable', { plugin_id: state.pluginId });
  });

  await group('跨租户统一按不存在拒绝，不做存在性区分', async () => {
    const foreign = await good('plugin_install', {
      name: 'git-helper', version: '1.0.0', source: 'local:./plugins/git-helper', tools: ['plugin_list'],
    }, otherCtx());
    await errorCode('plugin_install_apply', { plugin_id: foreign.plugin_id, approval_id: foreign.approval_id }, 'E_PLUGIN_NOT_FOUND');
    await errorCode('plugin_trust', { plugin_id: foreign.plugin_id }, 'E_PLUGIN_NOT_FOUND');
    await errorCode('plugin_enable', { plugin_id: foreign.plugin_id }, 'E_PLUGIN_NOT_FOUND');
    await errorCode('plugin_bind', { plugin_id: foreign.plugin_id, agent_id: A }, 'E_PLUGIN_NOT_FOUND');
    await errorCode('plugin_unbind', { plugin_id: foreign.plugin_id, agent_id: A }, 'E_PLUGIN_NOT_FOUND');
    assert.equal((await good('plugin_list', { plugin_id: foreign.plugin_id })).total, 0);

    const foreignSkill = await good('skill_register', {
      name: 'other-skill', version: '1.0.0', content: '其他租户技能正文。', permissions: ['tool:read'],
    }, otherCtx());
    await errorCode('skill_enable', { skill_id: foreignSkill.skill_id }, 'E_SKILL_NOT_FOUND');
    await errorCode('skill_bind', { skill_id: foreignSkill.skill_id, agent_id: A }, 'E_SKILL_NOT_FOUND');
    await errorCode('skill_unbind', { skill_id: foreignSkill.skill_id, agent_id: A }, 'E_SKILL_NOT_FOUND');
    assert.equal((await good('skill_list', { skill_id: foreignSkill.skill_id })).total, 0);

    // 本租户技能不能绑定到其他租户的 Agent。
    await errorCode('skill_bind', { skill_id: state.skillId, agent_id: FOREIGN_AGENT }, 'E_AGENT_NOT_FOUND');
    await errorCode('plugin_bind', { plugin_id: state.pluginId, agent_id: FOREIGN_AGENT }, 'E_AGENT_NOT_FOUND');
    // 其他租户的审批也不能被本租户认领。
    await errorCode('plugin_install_apply', {
      plugin_id: state.pluginId, approval_id: foreign.approval_id,
    }, 'E_PLUGIN_APPROVAL_INVALID');

    state.finalSkillEnabled = (await good('skill_list', { skill_id: state.skillId })).skills[0].enabled;
    state.finalPlugin = (await good('plugin_list', { plugin_id: state.pluginId })).plugins[0];
  });

  await group('closeDb/initDb 重启后技能、插件、授权与审批状态一致', async () => {
    closeDb();
    initDb(dataRoot);
    await loadTools(registryRoot);

    const plugin = (await good('plugin_list', { plugin_id: state.pluginId })).plugins[0];
    assert.equal(plugin.install_status, 'installed');
    assert.equal(plugin.approved, true);
    assert.equal(plugin.trusted, true);
    assert.equal(plugin.enabled, true);
    assert.deepEqual(plugin.tools, state.finalPlugin.tools);

    const skill = (await good('skill_list', { skill_id: state.skillId })).skills[0];
    assert.equal(skill.enabled, state.finalSkillEnabled);
    assert.deepEqual(skill.tools, ['grep', 'read']);

    assert.deepEqual(grantedNames(E), [], '停用/解绑结果跨重启保持');
    assert.deepEqual(grantedNames(F), ['skill_list']);
    assert.ok(grantedNames(A).includes('skill_list'));

    const reapplied = await good('plugin_install_apply', {
      plugin_id: state.pluginId, approval_id: state.approvalId,
    });
    assert.equal(reapplied.noop, true, '重启后重复落地仍幂等');
    assert.equal(getApproval(TENANT, state.approvalId).execution_status, 'completed');

    const replayInstall = await good('plugin_install', {
      name: 'git-helper', version: '1.0.0', source: 'local:./plugins/git-helper',
      tools: ['plugin_list', 'skill_list'],
    });
    assert.equal(replayInstall.noop, true);
    assert.equal(countApprovals(TENANT, 'plugin.install'), 1);
  });

  await group('审计与平台事件真实落库，敏感输入被拦截且不落库', async () => {
    const audit = sql().prepare(`
      SELECT action, COUNT(*) AS n FROM audit_log
      WHERE tenant_id = ? AND entity_type IN ('skill', 'plugin', 'agent')
      GROUP BY action
    `).all(TENANT);
    const actions = new Map(audit.map((row) => [row.action, Number(row.n)]));
    for (const action of [
      'skill.registered', 'skill.enabled', 'skill.disabled', 'skill.bound', 'skill.unbound',
      'plugin.install_requested', 'plugin.installed', 'plugin.trusted', 'plugin.enabled',
      'plugin.disabled', 'plugin.bound', 'plugin.unbound',
    ]) {
      assert.ok(actions.get(action) > 0, `缺少审计动作 ${action}`);
    }

    const events = listPlatformEvents(TENANT, 0, 500);
    const kinds = new Set(events.map((event) => event.kind));
    for (const kind of [
      'skill.registered', 'skill.enabled', 'skill.disabled', 'skill.bound', 'skill.unbound',
      'plugin.install_requested', 'plugin.installed', 'plugin.trusted', 'plugin.enabled',
      'plugin.disabled', 'plugin.bound', 'plugin.unbound',
    ]) {
      assert.ok(kinds.has(kind), `缺少平台事件 ${kind}`);
    }
    for (const event of events) {
      assert.equal(event.tenant_id, TENANT);
      assert.equal('content' in event.payload, false, `事件 ${event.kind} 不得带技能正文`);
      assert.equal('manifest' in event.payload, false, `事件 ${event.kind} 不得带插件清单`);
      assert.equal('description' in event.payload, false, `事件 ${event.kind} 不得带描述正文`);
    }

    // 敏感正文（口令字段）必须在任何写入之前拦截。
    await errorCode('skill_register', {
      name: 'secret-skill', version: '1.0.0',
      content: '内部代理配置：password: hunter2secretvalue',
      permissions: ['tool:read'],
    }, 'E_EXTENSION_SENSITIVE_BLOCKED');
    const leaked = sql().prepare(`
      SELECT COUNT(*) AS n FROM skills WHERE tenant_id = ? AND (name = 'secret-skill' OR content LIKE '%hunter2secretvalue%')
    `).get(TENANT);
    assert.equal(Number(leaked.n), 0, '敏感技能不得落库');

    const failed = sql().prepare(`
      SELECT error FROM traces WHERE tenant_id = ? AND ok = 0 AND tool IN ('plugin_enable', 'plugin_install_apply')
      ORDER BY id ASC LIMIT 1
    `).get(TENANT);
    assert.ok(failed?.error, '缺少插件失败 trace');
    assert.match(String(failed.error), /^E_[A-Z_]+:/);
  });

  if (failures.length) {
    throw new Error(`${failures.length} 个场景失败：${failures.map((f) => f.name).join('；')}`);
  }
  console.log(`[AC-11 extensions smoke] 全部通过（${passed} 组）`);
}

let exitCode = 0;
try {
  await main();
} catch (err) {
  exitCode = 1;
  console.error('[AC-11 extensions smoke] 失败:', err?.stack ?? err);
} finally {
  try { closeDb(); } catch { /* 已关闭 */ }
  removeShards();
  if (exitCode === 0) {
    try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结论 */ }
  } else {
    console.error('[AC-11 extensions smoke] 保留失败数据目录：', dataRoot);
  }
}
process.exitCode = exitCode;
