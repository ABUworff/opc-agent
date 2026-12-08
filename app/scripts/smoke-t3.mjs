/**
 * T3 验收（方案 v2.1 §5 成型判据）
 * 假来客 → 营销真出方案文件 → 秘书真派活 → 开发真产物文件 → trace 串起整链
 * 数据可假，但每一环真实走一遍。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';
const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? path.join(process.cwd(), 'data'));
const TENANT = 't3-smoke-' + Date.now();

let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }

async function req(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function main() {
  console.log('[T3 smoke] 开始');

  // 1. 注入假来客 → 部门链应自动跑完（同步递归处理器）
  const inbound = await req('/api/events', {
    method: 'POST',
    body: JSON.stringify({
      tenant_id: TENANT,
      kind: 'lead.inbound',
      actor: 'customer',
      payload: { name: '演习客户', channel: '小红书', intent: '想验证部门链真实跑通', source: 'inbound' },
    }),
  });
  assert.equal(inbound.status, 201);
  const sid = inbound.body.session_id;
  assert.equal(inbound.body.processed, true, 'processor 已注册，应被处理');
  ok(`假来客注入 · session=${sid} · 已处理`);

  // 2. 整条事件链：lead.inbound → marketing.plan_ready → secretary.dispatched → dev.artifact_ready
  const list = await req(`/api/events?session_id=${sid}&tenant_id=${TENANT}&limit=50`);
  assert.equal(list.status, 200);
  const kinds = list.body.events.map((e) => e.kind);
  const expected = ['lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready'];
  assert.deepEqual(kinds.slice(0, 4), expected, `前四环应为 ${expected.join('→')}，实际 ${kinds.join('→')}`);
  // T7 在产物就绪后追加真实复核投递；不改变原四环顺序。
  assert.equal(kinds[4], 'review.requested');
  assert.deepEqual(list.body.events.map((e) => e.seq), [1, 2, 3, 4, 5]);
  ok(`事件链完整：${kinds.join(' → ')}`);

  // 3. 所有事件 processed（无遗漏）
  assert.ok(list.body.events.every((e) => e.payload._result), '每个事件都应有处理结果');
  ok('4 环事件全部真实处理（payload 含 _result）');

  // 4. 营销方案文件真实存在（租户 plans/ 目录）
  const planDir = path.join(DATA_ROOT, 'tenants', TENANT, 'plans', sid);
  const planFiles = fs.readdirSync(planDir).filter((f) => f.endsWith('.md'));
  assert.ok(planFiles.length >= 1, '营销部应产出方案文件');
  const planContent = fs.readFileSync(path.join(planDir, planFiles[0]), 'utf8');
  assert.ok(planContent.includes('演习客户'), '方案应含客户名');
  assert.ok(planContent.includes('切入点'), '方案应有切入点章节');
  ok(`营销方案文件真实存在 · ${planFiles[0]} · ${planContent.length} 字符`);

  // 5. 开发部产物文件真实存在（租户 artifacts/ 目录）
  const artDir = path.join(DATA_ROOT, 'tenants', TENANT, 'artifacts', sid);
  const artFiles = fs.readdirSync(artDir).filter((f) => /^artifact-seq.*\.(md|txt)$/.test(f));
  assert.ok(artFiles.length >= 1, '开发部应产出产物文件');
  const artContent = fs.readFileSync(path.join(artDir, artFiles[0]), 'utf8');
  assert.ok(artContent.includes('演习客户'), '产物应含客户名');
  assert.ok(artContent.includes('本产物尚未经过人工复核'), '产物应带复核提示');
  ok(`开发产物文件真实存在 · ${artFiles[0]} · ${artContent.length} 字符`);

  // 6. 产物 API 返回绝对路径（贴给用户复核）
  const artifacts = await req(`/api/artifacts?session_id=${sid}&tenant_id=${TENANT}`);
  assert.equal(artifacts.status, 200);
  const manifest = artifacts.body.result.manifest;
  assert.ok(manifest.files.length >= 1);
  assert.ok(path.isAbsolute(manifest.files[0].path), '产物路径应为绝对路径');
  assert.ok(fs.existsSync(manifest.files[0].path), '产物路径应可打开');
  ok('产物 API 返回绝对路径且文件可打开');

  // 7. trace 串起整链：营销/秘书/开发三个分片都有 trace
  const traces = await req(`/api/traces?session_id=${sid}&tenant_id=${TENANT}&limit=200`);
  assert.equal(traces.status, 200);
  const shards = new Set(traces.body.traces.map((t) => t.shard));
  for (const shard of ['trigger', 'marketing', 'secretary', 'dev']) {
    assert.ok(shards.has(shard), `缺 ${shard} 分片 trace`);
  }
  const tools = traces.body.traces.map((t) => t.tool);
  for (const tool of ['event_enqueue', 'write_plan', 'dispatch', 'write_artifact']) {
    assert.ok(tools.includes(tool), `缺 ${tool} trace`);
  }
  ok(`trace 串起整链 · 分片=[${[...shards].join(',')}] · 工具齐全`);

  // 8. 跨租户隔离：其他 tenant 查不到产物
  const wrong = await req(`/api/artifacts?session_id=${sid}&tenant_id=other-tenant`);
  assert.equal(wrong.status, 404);
  ok('跨租户查产物被拒绝');

  console.log(`[T3 smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => {
  console.error('[T3 smoke] 失败:', err);
  process.exit(1);
});
