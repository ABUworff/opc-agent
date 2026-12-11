/**
 * T5 校验层验收（闭环方案 v1.4 §4 / v2.1 §6 + HANDOFF §10）
 * 前置：后端已启动。禁 skip / xfail；负向用例必须同时验证“拒绝 + 未落盘”。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';
const DATA_ROOT = path.resolve(process.env.OPC_DATA_DIR ?? path.join(process.cwd(), 'data'));
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND_SRC = path.join(APP_ROOT, 'packages/backend/src');
const RUN = Date.now();
const PHONE = '13812345678';
let passed = 0;

function ok(label) { passed++; console.log(`  ✓ ${label}`); }
function tenant(name) { return `t5-${name}-${RUN}`; }
function dirs(t) {
  const root = path.join(DATA_ROOT, 'tenants', t);
  return {
    root,
    plans: path.join(root, 'plans'),
    staging: path.join(root, 'audit', 'staging'),
    audit: path.join(root, 'audit'),
    artifacts: path.join(root, 'artifacts'),
  };
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}
function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

async function req(pathname, init) {
  if (process.env.OPC_SMOKE_TRACE_REQ === '1') console.log('[t5-req]', init?.method ?? 'GET', pathname);
  const res = await fetch(`${BASE}${pathname}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

async function makeSession(t) {
  const r = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: t }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.session_id;
}

async function invoke(t, sid, tool, input) {
  return req('/api/tools/invoke', {
    method: 'POST',
    body: JSON.stringify({ tool, input, session_id: sid, tenant_id: t }),
  });
}

function seed(t, sid, name, options = {}) {
  const d = dirs(t);
  const plan = options.plan ?? [
    `# 方案 ${name}`, '', '- 渠道：小红书', '- 需求：T5 演习',
    '- 来源事件：lead.inbound#seq1', '- 线索来源：inbound', '',
  ].join('\n');
  const content = options.content ?? [
    `# 产物 ${name}`, '', '- 素材来源：本会话方案', '',
    '这是一份用于真实校验的草稿。', '',
  ].join('\n');
  const planPath = path.join(d.plans, sid, `${name}-plan.md`);
  const draftPath = path.join(d.staging, sid, `${name}.md`);
  const finalPath = path.join(d.artifacts, sid, `${name}.md`);
  write(planPath, plan);
  write(draftPath, content);
  return {
    planPath, draftPath, finalPath, content,
    hash: sha256(content),
    input: {
      plan_path: planPath,
      artifacts: [{ draft_path: draftPath, final_path: finalPath }],
      tasks: [],
      dispatch_seq: options.dispatchSeq ?? 11,
      purpose: 'artifact',
    },
  };
}

async function audit(t, sid, c, patch = {}) {
  return req('/api/audit/check', {
    method: 'POST',
    body: JSON.stringify({
      session_id: sid, tenant_id: t,
      input: { ...c.input, ...patch },
    }),
  });
}

async function writeArtifact(t, sid, c, patch = {}) {
  // write_artifact 是 dev 分片的内部工具，HTTP /api/tools/invoke 已不暴露（M5 收敛）。
  // 门禁仍必须真实执行：用真实 in-process invoke（真实 registry / Ajv / SQLite / 文件守卫），
  // 不 mock 工具，也不把断言放宽成 E_TOOL_NOT_EXPOSED。
  const result = invokeInProcess('write_artifact', {
    plan_path: c.planPath,
    dispatch_seq: c.input.dispatch_seq,
    draft_path: c.draftPath,
    final_path: c.finalPath,
    content_sha256: c.hash,
    ...patch,
  }, {
    sessionId: sid,
    tenantId: t,
    tenantDir: path.join(DATA_ROOT, 'tenants', t),
    // 进程内探针属于内部固定工作流；生产默认已改为 trustedInternal=false。
    trustedInternal: true,
    maxRetries: 0,
    backoffMs: 0,
  });
  return { status: result.ok ? 200 : 400, body: result };
}

/**
 * 真实 in-process invoke 探针：跑在独立 Node 进程里，直接加载后端 TS 源（tsx），
 * 用同一个 dataRoot 打开真实 SQLite / 审计记录 / 租户目录，执行统一 invoke。
 * 与 HTTP 的唯一区别是入口（不经路由白名单），工具、契约、trace、守卫全部真实。
 */
const PROBE_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'opc-t5-invoke-')), 'invoke-probe.mjs',
);
const backendModule = (rel) => pathToFileURL(path.join(BACKEND_SRC, rel)).href;
fs.writeFileSync(PROBE_FILE, `
const { initDb, closeDb } = await import(${JSON.stringify(backendModule('data/db.ts'))});
const { loadTools } = await import(${JSON.stringify(backendModule('tools/registry.ts'))});
const { invokeByName } = await import(${JSON.stringify(backendModule('tools/invoke.ts'))});
initDb(process.env.OPC_PROBE_DATA_ROOT);
await loadTools(${JSON.stringify(path.join(BACKEND_SRC, 'tools'))});
const task = JSON.parse(process.env.OPC_PROBE_TASK);
const result = await invokeByName(task.tool, task.input, task.opts);
closeDb();
process.stdout.write('__PROBE__' + JSON.stringify(result));
`, 'utf8');
process.on('exit', () => {
  try { fs.rmSync(path.dirname(PROBE_FILE), { recursive: true, force: true }); } catch { /* 临时目录 */ }
});

function invokeInProcess(tool, input, opts) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', PROBE_FILE], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      OPC_PROBE_DATA_ROOT: DATA_ROOT,
      OPC_PROBE_TASK: JSON.stringify({ tool, input, opts }),
    },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(r.status, 0, `in-process invoke 失败（status=${r.status}）：${r.stderr || r.stdout}`);
  const line = String(r.stdout ?? '').split(/\r?\n/).find((l) => l.startsWith('__PROBE__'));
  assert.ok(line, `in-process invoke 未返回结果：${r.stdout}\n${r.stderr}`);
  return JSON.parse(line.slice('__PROBE__'.length));
}

function auditOutputOf(r) {
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  return r.body.output;
}
function conclusionOf(r) {
  return auditOutputOf(r).conclusion;
}
function findFinding(c, rulePrefix) {
  return c.findings.find((f) => f.rule_id.startsWith(rulePrefix));
}
function assertAbsent(file) {
  assert.equal(fs.existsSync(file), false, `不应留下正式产物：${file}`);
}

async function main() {
  console.log('[T5 smoke] 开始');

  // ---------- 1. 未审核不得写 ----------
  {
    const t = tenant('gate'); const sid = await makeSession(t);
    const c = seed(t, sid, 'unapproved');
    const r = await writeArtifact(t, sid, c);
    assert.equal(r.status, 400);
    assert.match(r.body.error.code, /E_AUDIT_APPROVAL_REQUIRED|E_TOOL_FAILED/);
    assertAbsent(c.finalPath);
    ok('未审核直接 write_artifact 被拒，正式文件不存在');

    // HTTP 入口不再暴露 write_artifact：外部请求必须被白名单挡下（安全边界单独断言）
    const viaHttp = await invoke(t, sid, 'write_artifact', {
      plan_path: c.planPath, dispatch_seq: c.input.dispatch_seq,
      draft_path: c.draftPath, final_path: c.finalPath, content_sha256: c.hash,
    });
    assert.equal(viaHttp.status, 400);
    assert.equal(viaHttp.body.error.code, 'E_TOOL_NOT_EXPOSED');
    assertAbsent(c.finalPath);
    ok('write_artifact 不对 HTTP 暴露（E_TOOL_NOT_EXPOSED），正式文件不存在');

    const bypass = await invoke(t, sid, 'write', { path: c.finalPath, content: '绕过审核', mode: 'create' });
    assert.equal(bypass.status, 400);
    assert.match(bypass.body.error.code, /E_ARTIFACT_USE_WRITE_ARTIFACT|E_TOOL_FAILED/);
    assertAbsent(c.finalPath);
    ok('通用 write 直接写 artifacts 绕过被拒');

    const rulesFile = path.join(dirs(t).audit, 'records', 'forged.json');
    const forged = await invoke(t, sid, 'write', { path: rulesFile, content: '{}', mode: 'create' });
    assert.equal(forged.status, 400);
    assert.match(forged.body.error.code, /E_AUDIT_STORE_PROTECTED|E_TOOL_FAILED/);
    assert.equal(fs.existsSync(rulesFile), false);
    ok('通用 write 篡改 audit 记录区被拒');
  }

  // ---------- 2. 缺文档显式降级 + 四层真实执行 + 通过写入 ----------
  let passCase;
  {
    const t = tenant('pass'); const sid = await makeSession(t);
    const c = seed(t, sid, 'valid');
    const r = await audit(t, sid, c);
    const conclusion = conclusionOf(r);
    assert.equal(conclusion.verdict, 'pass', JSON.stringify(conclusion.findings));
    assert.equal(conclusion.passed, true);
    assert.ok(r.body.output.approval, '通过必须返回服务端 approval');
    assert.deepEqual(conclusion.layers.map((l) => l.layer), [
      'hard_rules', 'experience_rules', 'history_samples', 'model',
    ]);
    assert.equal(conclusion.layers[0].status, 'pass');
    assert.equal(conclusion.layers[1].status, 'degraded');
    assert.equal(conclusion.layers[2].status, 'degraded');
    assert.equal(conclusion.layers[3].status, 'pass');
    assert.ok(conclusion.layers[3].executed, '模型层必须真实执行');
    assert.equal(conclusion.sources.find((s) => s.kind === 'experience_rules').present, false);
    assert.equal(conclusion.sources.find((s) => s.kind === 'history_samples').present, false);
    assert.ok(conclusion.degradations.some((d) => d.includes('经验规则文档缺失')));
    assert.ok(conclusion.degradations.some((d) => d.includes('历史内容样例缺失')));
    assert.ok(conclusion.degradations.some((d) => d.includes('fake-model')));
    ok('缺规则/样例显式降级，四层均有状态与证据，不假称语义合格');

    const w = await writeArtifact(t, sid, c);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal(w.body.output.created, true);
    assert.equal(fs.readFileSync(c.finalPath, 'utf8'), c.content);
    const w2 = await writeArtifact(t, sid, c);
    assert.equal(w2.status, 200);
    assert.equal(w2.body.output.idempotent, true);
    ok('审核通过后真实写入正式产物，同内容重放幂等');

    const list = await req(`/api/audit?session_id=${sid}&tenant_id=${t}`);
    assert.equal(list.status, 200);
    assert.equal(list.body.records.at(-1).conclusion.content_sha256, undefined);
    assert.equal(list.body.records.at(-1).approval.content_hashes[c.finalPath], c.hash);
    assert.equal(list.body.records.at(-1).conclusion.artifacts[0].sha256, c.hash);
    ok('audit API 可查持久化结论与内容哈希');
    passCase = { t, sid, c };
  }

  // ---------- 3. 硬规则打回 ----------
  {
    const t = tenant('hard-empty'); const sid = await makeSession(t);
    const c = seed(t, sid, 'empty', { content: '   \n' });
    const conclusion = conclusionOf(await audit(t, sid, c));
    assert.equal(conclusion.verdict, 'reject');
    assert.ok(findFinding(conclusion, 'HARD.NON_EMPTY'));
    assert.equal(conclusion.layers[3].status, 'skipped_after_fail');
    assertAbsent(c.finalPath);
    const w = await writeArtifact(t, sid, c);
    assert.equal(w.status, 400);
    ok('空草稿被硬规则打回，模型层标记未执行，写入无凭据');
  }
  {
    const t = tenant('hard-promise'); const sid = await makeSession(t);
    const c = seed(t, sid, 'promise', { content: '# x\n\n我们保证成交，全网最低价。\n' });
    const conclusion = conclusionOf(await audit(t, sid, c));
    assert.equal(conclusion.verdict, 'reject');
    const hit = findFinding(conclusion, 'HARD.NO_PRICE_PROMISE');
    assert.ok(hit && hit.line >= 1);
    assertAbsent(c.finalPath);
    ok('报价/收益承诺词被拒，并给出行号');
  }
  {
    const t = tenant('hard-source'); const sid = await makeSession(t);
    const plan = '# 无来源方案\n\n- 渠道：小红书\n';
    const c = seed(t, sid, 'no-source', { plan });
    const conclusion = conclusionOf(await audit(t, sid, c));
    assert.equal(conclusion.verdict, 'reject');
    assert.ok(findFinding(conclusion, 'HARD.SOURCE'));
    ok('方案缺来源字段被拒（未删除“有来源”规则）');
  }
  {
    const t = tenant('sensitive'); const sid = await makeSession(t);
    const c = seed(t, sid, 'phone', { content: `# x\n\n联系电话 ${PHONE}。\n` });
    const r = await audit(t, sid, c);
    const conclusion = conclusionOf(r);
    assert.equal(conclusion.verdict, 'reject');
    assert.ok(findFinding(conclusion, 'HARD.SENSITIVE'));
    assert.equal(JSON.stringify(r.body).includes(PHONE), false, '审核响应不得回显敏感原文');
    assertAbsent(c.finalPath);

    const event = await req('/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: t, session_id: sid, kind: 'lead.inbound', actor: 'customer',
        payload: { name: '测试', channel: '微信', intent: `回电 ${PHONE}`, source: 'inbound' },
      }),
    });
    assert.equal(event.status, 400, JSON.stringify(event.body));
    assert.equal(JSON.stringify(event.body).includes(PHONE), false);
    const events = await req(`/api/events?session_id=${sid}&tenant_id=${t}`);
    assert.equal(events.body.events.length, 0, '敏感事件不得先落库');

    const secretFile = path.join(dirs(t).root, 'tools', 'secret.md');
    const writeSecret = await invoke(t, sid, 'write', {
      path: secretFile, content: `token=${PHONE}`, mode: 'create',
    });
    assert.equal(writeSecret.status, 400);
    assert.equal(fs.existsSync(secretFile), false);
    const traces = await req(`/api/traces?session_id=${sid}&tenant_id=${t}&limit=500`);
    assert.equal(traces.status, 200);
    assert.equal(JSON.stringify(traces.body).includes(PHONE), false, 'trace 不得保存敏感原文');
    ok('敏感信息在事件入口/工具执行器/审核/trace 均被拦截或脱敏');
  }

  // ---------- 4. 经验规则 ----------
  {
    const t = tenant('exp'); const sid = await makeSession(t);
    const d = dirs(t);
    write(path.join(d.audit, 'experience-rules.md'), [
      '# 我的经验', '',
      '[EXP-001] [BLOCKER] 禁止词：禁止废话',
      '[EXP-002] 必须包含：真实来源',
      '[EXP-003] 最大长度：2000',
      '',
    ].join('\n'));
    const c = seed(t, sid, 'rules', { content: '# x\n\n这里全是禁止废话，且没有必需项。\n' });
    const conclusion = conclusionOf(await audit(t, sid, c));
    assert.equal(conclusion.verdict, 'reject');
    assert.ok(findFinding(conclusion, 'EXP.EXP-001'));
    assert.ok(findFinding(conclusion, 'EXP.EXP-002'));
    assert.equal(conclusion.layers[1].status, 'fail');
    assert.equal(conclusion.sources[0].loaded_entries, 3);
    assert.ok(conclusion.sources[0].sha256);
    ok('经验规则每次真实读取并逐条执行，违规编号/来源行可追溯');

    write(path.join(d.audit, 'experience-rules.md'), '[EXP-BAD] 禁止词：\n');
    const brokenResult = auditOutputOf(await audit(t, sid, c));
    assert.equal(brokenResult.conclusion.verdict, 'needs_human');
    assert.ok(findFinding(brokenResult.conclusion, 'EXP.PARSE_ERROR'));
    assert.equal(brokenResult.approval, null);
    ok('经验规则语法损坏 → needs_human，不静默忽略/自动放行');
  }
  {
    const t = tenant('advisory'); const sid = await makeSession(t);
    const d = dirs(t);
    write(path.join(d.audit, 'experience-rules.md'), '# 经验\n\n语气要像真人，不要像广告。\n');
    const c = seed(t, sid, 'advisory');
    const conclusion = conclusionOf(await audit(t, sid, c));
    assert.equal(conclusion.verdict, 'pass');
    assert.equal(conclusion.layers[1].status, 'degraded');
    assert.equal(conclusion.layers[1].metrics.advisory, 1);
    assert.ok(conclusion.degradations.some((x) => x.includes('没有可执行条目')));
    ok('自然语言经验明确标为 advisory，交模型阅读而不冒充确定性规则');
  }

  // ---------- 5. 历史样例 ----------
  {
    const t = tenant('sample'); const sid = await makeSession(t);
    const d = dirs(t);
    write(path.join(d.audit, 'history-samples.md'), [
      '## SAMPLE-001 认可的边界', '',
      '- 禁止：绝对化承诺',
      '- 语气：具体、克制', '',
      '这是历史正文。', '',
    ].join('\n'));
    const c = seed(t, sid, 'sample-hit', { content: '# x\n\n这句包含绝对化承诺。\n' });
    const conclusion = conclusionOf(await audit(t, sid, c));
    assert.equal(conclusion.verdict, 'reject');
    const hit = findFinding(conclusion, 'SAMPLE.BOUNDARY_FORBIDDEN');
    assert.ok(hit);
    assert.equal(hit.source_ref, 'SAMPLE-001');
    assert.equal(conclusion.sources[1].loaded_entries, 1);
    ok('历史样例真实读取，明确禁止边界可执行并回指样例编号');

    write(path.join(d.audit, 'history-samples.md'), [
      '## SAMPLE-X 第一段', '正文', '## SAMPLE-X 重复编号', '正文二',
    ].join('\n'));
    const broken = conclusionOf(await audit(t, sid, c));
    assert.equal(broken.verdict, 'needs_human');
    assert.ok(findFinding(broken, 'SAMPLE.PARSE_ERROR'));
    ok('样例编号冲突无法可靠解析 → needs_human');
  }

  // ---------- 6. 内容/方案/派活/路径/会话/租户绑定 ----------
  {
    const { t, sid, c } = passCase;
    const tampered = '# changed after audit\n';
    write(c.draftPath, tampered);
    const w = await writeArtifact(t, sid, c);
    assert.equal(w.status, 400);
    assert.equal(w.body.error.code, 'E_AUDIT_CONTENT_MISMATCH');
    // 该路径在正向用例中已存在；这里验证篡改后的草稿没有覆盖已审计版本。
    assert.notEqual(fs.readFileSync(c.finalPath, 'utf8'), tampered);
    assert.equal(fs.readFileSync(c.finalPath, 'utf8'), c.content);
    ok('审核后篡改草稿 → 哈希不匹配，已审计正式文件不被覆盖');
    write(c.draftPath, c.content); // 恢复，供后续绑定用例读取
  }
  {
    const t = tenant('bind'); const sid = await makeSession(t);
    const otherSid = await makeSession(t);
    const c = seed(t, sid, 'bind');
    const passed = conclusionOf(await audit(t, sid, c));
    assert.equal(passed.verdict, 'pass');

    const wrongDispatch = await writeArtifact(t, sid, c, { dispatch_seq: 99 });
    assert.equal(wrongDispatch.status, 400);
    assert.equal(wrongDispatch.body.error.code, 'E_AUDIT_APPROVAL_REQUIRED');

    // 把同一草稿/方案放到 otherSid 的合法目录，专门验证审批记录不能跨 session 复用。
    const otherC = seed(t, otherSid, 'bind-other-session');
    write(otherC.planPath, fs.readFileSync(c.planPath, 'utf8'));
    write(otherC.draftPath, c.content);
    const wrongSession = await writeArtifact(t, otherSid, otherC, { content_sha256: c.hash });
    assert.equal(wrongSession.status, 400);
    assert.equal(wrongSession.body.error.code, 'E_AUDIT_APPROVAL_REQUIRED');

    const otherFinal = path.join(dirs(t).artifacts, sid, 'swapped.md');
    const wrongPath = await writeArtifact(t, sid, c, { final_path: otherFinal });
    assert.equal(wrongPath.status, 400);
    assertAbsent(otherFinal);

    write(c.planPath, `${fs.readFileSync(c.planPath, 'utf8')}\n- 事后修改：true\n`);
    const changedPlan = await writeArtifact(t, sid, c);
    assert.equal(changedPlan.status, 400);
    assert.equal(changedPlan.body.error.code, 'E_AUDIT_APPROVAL_REQUIRED');
    assertAbsent(c.finalPath);
    ok('派活序号/session/最终路径/方案哈希任一变化都不能复用通过记录');

    const otherTenant = tenant('bind-other');
    const otherTenantSid = await makeSession(otherTenant);
    const cross = await writeArtifact(otherTenant, otherTenantSid, c);
    assert.equal(cross.status, 400);
    assert.match(cross.body.error.code, /E_PATH_OUT_OF_SCOPE|E_TOOL_FAILED/);
    ok('跨租户借用方案/草稿路径被真实路径守卫拒绝');
  }

  // ---------- 6.5 pwsh 参数级绕过 ----------
  {
    const t = tenant('pwsh'); const sid = await makeSession(t);
    const normal = await invoke(t, sid, 'pwsh', { command: 'node', args: ['--version'] });
    assert.equal(normal.status, 200, JSON.stringify(normal.body));
    const injected = await invoke(t, sid, 'pwsh', {
      command: 'node', args: ['-e', `require('fs').writeFileSync(${JSON.stringify(path.join(dirs(t).artifacts, 'pwsh-bypass.md'))}, 'x')`],
    });
    assert.equal(injected.status, 400);
    assert.match(injected.body.error.code, /E_COMMAND_ARGS_NOT_ALLOWED|E_TOOL_FAILED/);
    assert.equal(fs.existsSync(path.join(dirs(t).artifacts, 'pwsh-bypass.md')), false);
    const ps = await invoke(t, sid, 'pwsh', {
      command: 'powershell', args: ['-NoProfile', '-Command', 'Set-Content -Path bypass.txt -Value x'],
    });
    assert.equal(ps.status, 400);
    ok('pwsh 保留真实 node --version，node -e / powershell -Command 任意执行参数被拒');
  }

  // ---------- 7. 事件归属 ----------
  {
    const owner = tenant('owner'); const other = tenant('intruder');
    const sid = await makeSession(owner); await makeSession(other);
    const payload = { kind: 'health.ping', actor: 'system', payload: {} };
    const inject = await req('/api/events', {
      method: 'POST', body: JSON.stringify({ ...payload, tenant_id: other, session_id: sid }),
    });
    assert.equal(inject.status, 404);
    const drain = await req('/api/events/drain', {
      method: 'POST', body: JSON.stringify({ tenant_id: other, session_id: sid }),
    });
    assert.equal(drain.status, 404);
    const outreach = await req('/api/trigger/outreach', {
      method: 'POST', body: JSON.stringify({ tenant_id: other, session_id: sid }),
    });
    assert.equal(outreach.status, 404);
    ok('跨租户事件注入/drain/outreach 全部被拒');
  }

  // ---------- 8. 真实部门链接入 ----------
  {
    const t = tenant('chain');
    const inbound = await req('/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: t, kind: 'lead.inbound', actor: 'customer',
        payload: { name: '演习客户', channel: '小红书', intent: '验证 T5 部门链', source: 'inbound' },
      }),
    });
    assert.equal(inbound.status, 201, JSON.stringify(inbound.body));
    const sid = inbound.body.session_id;
    const list = await req(`/api/events?session_id=${sid}&tenant_id=${t}`);
    const kinds = list.body.events.map((e) => e.kind);
    assert.deepEqual(kinds.slice(0, 4), ['lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready']);
    assert.equal(kinds[4], 'review.requested');
    const files = fs.readdirSync(path.join(dirs(t).artifacts, sid)).filter((f) => f.endsWith('.md'));
    assert.ok(files.length >= 1, '审核通过后应有正式产物');
    const text = fs.readFileSync(path.join(dirs(t).artifacts, sid, files[0]), 'utf8');
    assert.ok(text.includes('本产物尚未经过人工复核'));
    const audit = await req(`/api/audit?session_id=${sid}&tenant_id=${t}`);
    assert.equal(audit.body.records.at(-1).conclusion.passed, true);
    const traces = await req(`/api/traces?session_id=${sid}&tenant_id=${t}&limit=500`);
    for (const tool of ['audit_check', 'write_artifact']) {
      assert.ok(traces.body.traces.some((x) => x.tool === tool && x.ok), `缺成功 trace ${tool}`);
    }
    assert.ok(traces.body.traces.some((x) => x.shard === 'audit'));
    ok('部门链真实经过 audit_check → write_artifact，事件/文件/trace/审核记录齐全');
  }
  {
    const t = tenant('chain-reject');
    write(path.join(dirs(t).audit, 'experience-rules.md'), '[EXP-NO] 禁止词：不许通过\n');
    const inbound = await req('/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: t, kind: 'lead.inbound', actor: 'customer',
        payload: { name: '演习客户', channel: '小红书', intent: '请写不许通过的内容', source: 'inbound' },
      }),
    });
    assert.equal(inbound.status, 201);
    const sid = inbound.body.session_id;
    const list = await req(`/api/events?session_id=${sid}&tenant_id=${t}`);
    const failed = list.body.events.find((e) => e.status === 'failed' && e.kind === 'secretary.dispatched');
    assert.ok(failed, '审核拒绝应让触发开发的 secretary.dispatched 事件失败，而不是假称 artifact_ready');
    assert.match(String(failed.payload._result?.error), /E_AUDIT_REJECTED/);
    assert.equal(list.body.events.some((e) => e.kind === 'dev.artifact_ready'), false);
    const rejectedArtifactsDir = path.join(dirs(t).artifacts, sid);
    const rejectedArtifacts = fs.existsSync(rejectedArtifactsDir) ? fs.readdirSync(rejectedArtifactsDir) : [];
    assert.equal(rejectedArtifacts.some((f) => f.endsWith('.md')), false);
    const audit = await req(`/api/audit?session_id=${sid}&tenant_id=${t}`);
    assert.equal(audit.body.records.at(-1).conclusion.verdict, 'reject');
    ok('部门链坏内容被打回：无 artifact_ready、无正式文件、错误理由可读');
  }

  // ---------- meta-test：证明断言探针有效，不做源码文本扫描 ----------
  assert.throws(() => { throw new Error('E_T5_ASSERT_PROBE'); }, /E_T5_ASSERT_PROBE/);
  passed++;
  console.log('  ✓ meta-test：必然失败探针被 assert.throws 捕获，断言机制有效');

  assert.ok(passed >= 20, `验收项异常少：${passed}`);
  console.log(`[T5 smoke] 全部通过（${passed} 项）`);
}

main().catch((err) => {
  console.error('[T5 smoke] 失败:', err);
  process.exit(1);
});
