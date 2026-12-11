/** 通用 Agent loop：注入确定性模型（测试替身只替代模型决策，工具与 SQLite 全部真实）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const appRoot = path.resolve(import.meta.dirname, '..');
const toUrl = (p) => pathToFileURL(path.join(appRoot, p)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-agent-loop-'));
const { initDb, closeDb, getDb } = await import(toUrl('packages/backend/src/data/db.ts'));
const { ensureTenant } = await import(toUrl('packages/backend/src/data/tenant.ts'));
const { loadTools } = await import(toUrl('packages/backend/src/tools/registry.ts'));
const loop = await import(toUrl('packages/backend/src/runtime/agent-loop.ts'));
initDb(dataRoot);
const tenant = `loop-${Date.now()}`; ensureTenant(dataRoot, tenant);
await loadTools(path.join(appRoot, 'packages/backend/src/tools'));
const agent = `agent_dev_${tenant}`;
getDb().sqlite.prepare(`INSERT INTO tool_grants (tenant_id,agent_id,tool_name,allowed,created_at,updated_at) VALUES (?,?,?,1,?,?)`)
  .run(tenant, agent, 'whoami', new Date().toISOString(), new Date().toISOString());
let passed = 0; const ok = (m) => { passed++; console.log(`  ✓ ${m}`); };
const calls = [];
const model = {
  identity: 'deterministic-test-model',
  async complete(messages, tools) {
    calls.push({ messages, tools });
    if (calls.length === 1) return { message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'whoami', arguments: '{}' } }] }, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
    return { message: { role: 'assistant', content: '身份查询完成', tool_calls: [] }, usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } };
  },
};
try {
  const queued = await loop.startAgentRun({ tenantId: tenant, agentId: agent, input: '查询身份', model, maxTurns: 4, budget: 1000 });
  let state;
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 50));
    state = JSON.parse(getDb().sqlite.prepare('SELECT state FROM agent_runs WHERE id=?').get(queued.run_id).state);
    if (['completed', 'failed'].includes(state.status)) break;
  }
  assert.equal(state.status, 'completed', JSON.stringify(state));
  assert.equal(state.final_content, '身份查询完成');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].tools.some((t) => t.function.name === 'whoami'));
  assert.ok(!calls[0].tools.some((t) => t.function.name === 'task_create'), '未授权工具不得出现在模型清单');
  const toolResult = JSON.parse(state.messages.find((m) => m.role === 'tool').content);
  assert.equal(toolResult.ok, true); assert.equal(toolResult.output.agent_id, agent);
  const usage = getDb().sqlite.prepare("SELECT SUM(cost) n FROM budget_usage WHERE tenant_id=? AND run_id=?").get(tenant, queued.run_id);
  assert.equal(usage.n, 31); ok('多步 tool_calls → 真实 invoke → 结果回填 → 最终答复与 token 预算落库');
  const trace = getDb().sqlite.prepare("SELECT agent_id,run_id FROM traces WHERE tenant_id=? AND tool='whoami'").get(tenant);
  assert.equal(trace.agent_id, agent); assert.equal(trace.run_id, queued.run_id); ok('工具 trace 绑定 agent/run');
  const duplicate = await loop.startAgentRun({ tenantId: tenant, agentId: agent, input: '查询身份', model, idempotencyKey: 'same-run' });
  const duplicate2 = await loop.startAgentRun({ tenantId: tenant, agentId: agent, input: '查询身份', model, idempotencyKey: 'same-run' });
  assert.equal(duplicate.run_id, duplicate2.run_id); ok('相同 idempotency_key 返回同一 run');
  console.log(`\n[smoke-agent-loop] ${passed} passed`);
} finally {
  closeDb();
  try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录清理由 OS 兜底 */ }
}
