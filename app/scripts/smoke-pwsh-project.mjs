/**
 * Task 2 pwsh 项目脚本审批通道 smoke（禁止 skip/xfail）。
 *
 * 真实临时 dataRoot + 真实 SQLite + 真实 registry/Ajv/invoke + 真实 node 子进程：
 * - 没有规范化动作声明的调用仍按现状拒绝（白名单通道原状）
 * - 声明了规范化动作但没审批 → E_PWSH_APPROVAL_REQUIRED，脚本零副作用
 * - 批准后只执行这一份 argv（参数顺序、脚本路径都与声明一致）
 * - 篡改一律拒绝：参数换序 / 追加参数 / 换脚本路径 / command 通道夹带 raw 参数
 * - 参数不在白名单、裸 * 白名单、绝对路径、.. 逃逸、非脚本扩展名、脚本不存在都显式失败
 * - 批准后的审批只能执行一次，重放 E_APPROVAL_INVALID
 * - 审批不能兑换任意命令执行：批准过的 `node -e` 依旧 E_COMMAND_ARGS_NOT_ALLOWED
 *
 * 验收范围：**只有 node 通道**（`.mjs` 脚本经 `node <script> <args>`）。
 * `.ps1`（`pwsh -NoProfile -NonInteractive -File`）**未在真机 pwsh 验收**，本脚本只覆盖 `.ps1` 的两件事：
 * 非法声明不建审批、命令缺失明确报 E_COMMAND_NOT_FOUND。任何报告里都不得写成“已支持 .ps1”。
 * 未真机验收的原因是两件事叠加：本机没有 PowerShell 7（`pwsh` 不在 PATH），
 * 且 Windows PowerShell 5.1 的默认执行策略是 Restricted（`.ps1` 默认无法加载）。
 * 两者都要查：只装 pwsh 能解决前者，不解决后者。
 *
 * 运行：node --import tsx scripts/smoke-pwsh-project.mjs（app 目录）
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const moduleUrl = (relative) => pathToFileURL(path.join(appRoot, relative)).href;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-pwsh-project-smoke-'));
const tenantA = `pwsh-project-${Date.now()}`;
const agentA = `agent_pwsh_${Date.now()}`;
const sessionA = `pwsh-session-${Date.now()}`;
const runA = `pwsh-run-${Date.now()}`;
const owner = { type: 'owner', id: 'owner-smoke' };
const actorA = { type: 'agent', id: agentA, agent_id: agentA, session_id: sessionA };

let passed = 0;
function ok(label) {
  passed++;
  console.log(`  ✓ ${label}`);
}
function expectInvokeError(result, code, label) {
  assert.equal(result.ok, false, `${label}：invoke 应失败，实际 ${JSON.stringify(result).slice(0, 400)}`);
  assert.equal(result.error.code, code, `${label}：${JSON.stringify(result.error)}`);
  ok(label);
  return result;
}
function approvalIdOf(result) {
  return result.ok ? null : result.error.message.match(/(approval_[A-Za-z0-9_-]+)/)?.[1] ?? null;
}

const db = await import(moduleUrl('packages/backend/src/data/db.ts'));
const tenant = await import(moduleUrl('packages/backend/src/data/tenant.ts'));
const registry = await import(moduleUrl('packages/backend/src/tools/registry.ts'));
const invokeModule = await import(moduleUrl('packages/backend/src/tools/invoke.ts'));
const service = await import(moduleUrl('packages/backend/src/approvals/approval-service.ts'));
const pwshAction = await import(moduleUrl('packages/backend/src/tools/tools/pwsh-project-action.ts'));

db.initDb(dataRoot);
tenant.ensureTenant(dataRoot, tenantA);
const now = new Date().toISOString();
db.getDb().sqlite.prepare(`
  INSERT INTO agents (id, tenant_id, name, name_key, role, status, autonomy, memory_scope,
                      created_by, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'tester', 'active', 'low', 'agent', 'smoke', ?, ?)
`).run(agentA, tenantA, '项目脚本测试', 'pwsh_project', now, now);
db.getDb().sqlite.prepare(`
  INSERT INTO tool_grants (tenant_id, agent_id, tool_name, allowed, approval_required,
                           rate_limit_per_minute, conditions, created_at, updated_at)
  VALUES (?, ?, 'pwsh', 1, NULL, 1000, '{}', ?, ?)
`).run(tenantA, agentA, now, now);

await registry.loadTools(path.join(appRoot, 'packages/backend/src/tools'));
assert.ok(registry.getTool('pwsh'));

// 真实项目脚本：把收到的参数追加到 marker 文件，并回显 argv。
const marker = path.join(dataRoot, 'probe-marker.txt');
const scriptPath = path.join(dataRoot, 'scripts', 'probe.mjs');
fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
const opts = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const idx = arg.indexOf('=');
  return [arg.slice(2, idx), arg.slice(idx + 1)];
}));
fs.appendFileSync(opts.marker, String(opts.tag) + '\\n');
console.log(JSON.stringify({ argv: process.argv.slice(2) }));
`.trimStart(), 'utf8');
const markerLines = () => (fs.existsSync(marker)
  ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean)
  : []);

const baseOpts = {
  sessionId: sessionA,
  tenantId: tenantA,
  tenantDir: path.join(dataRoot, 'tenants', tenantA),
  actor: actorA,
  agentId: agentA,
  runId: runA,
  trustedInternal: false,
  maxRetries: 0,
  backoffMs: 0,
};
const trustedOpts = {
  sessionId: sessionA, tenantId: tenantA, tenantDir: path.join(dataRoot, 'tenants', tenantA),
  trustedInternal: true, maxRetries: 0, backoffMs: 0,
};

const declaredArgs = [`--marker=${marker}`, '--tag=first'];
const declaration = {
  path: 'scripts/probe.mjs',
  runner: 'node',
  args: declaredArgs,
  args_allowlist: ['--marker=*', '--tag=*'],
};
const projectInput = (overrides = {}) => ({
  command: 'node', args: [], project_script: { ...declaration, ...overrides },
});

// 0. 规范化动作本身：哈希只绑定动作，参数顺序/路径/白名单变化都会变哈希。
const normalized = pwshAction.normalizeProjectAction(declaration);
assert.equal(normalized.runner, 'node');
assert.equal(normalized.script, 'scripts/probe.mjs');
assert.deepEqual(normalized.args, declaredArgs);
assert.deepEqual(normalized.command, ['<script>', ...declaredArgs]);
assert.match(normalized.hash, /^[0-9a-f]{64}$/);
assert.equal(
  pwshAction.normalizeProjectAction({ ...declaration, args: [...declaredArgs].reverse() }).hash !== normalized.hash,
  true, '参数换序必须改变规范化哈希',
);
assert.equal(
  pwshAction.normalizeProjectAction({ ...declaration, path: 'scripts/other.mjs' }).hash !== normalized.hash,
  true, '换脚本路径必须改变规范化哈希',
);
ok('规范化动作：runner/脚本/参数/白名单确定唯一 sha256，换序与换路径都会变哈希');

// 1. 白名单通道原状：版本/帮助形态照旧可跑，任意执行入口照旧拒。
assert.equal(fs.existsSync(marker), false);
const versionCall = await invokeModule.invokeByName('pwsh', { command: 'node', args: ['--version'] }, trustedOpts);
assert.equal(versionCall.ok, true, JSON.stringify(versionCall).slice(0, 300));
assert.match(versionCall.output.stdout, /^v\d+\./);
ok('未经规范化动作声明的白名单通道保持原状：node --version 正常返回');

// 2. 声明了规范化动作但没有审批（trusted internal 直连）→ 拒绝且零副作用。
expectInvokeError(
  await invokeModule.invokeByName('pwsh', projectInput(), trustedOpts),
  'E_PWSH_APPROVAL_REQUIRED',
  '未审批的项目脚本动作被拒绝（trusted internal 也不能绕过审批）',
);
assert.equal(fs.existsSync(marker), false, '未审批时脚本不得执行');
assert.equal(markerLines().length, 0);

// 3. 参数不在声明的白名单内 → E_PWSH_ARG_NOT_ALLOWED（白名单不是装饰）。
expectInvokeError(
  await invokeModule.invokeByName('pwsh', projectInput({ args: [`--marker=${marker}`, '--exec=rm'] }), trustedOpts),
  'E_PWSH_ARG_NOT_ALLOWED',
  '参数不在 args_allowlist 内被拒绝',
);
expectInvokeError(
  await invokeModule.invokeByName('pwsh', projectInput({ args_allowlist: ['*'] }), trustedOpts),
  'E_PWSH_ACTION_INVALID',
  '裸 * 参数白名单被拒绝（参数必须逐项约束）',
);

// 4. 路径形态：绝对路径 / .. 逃逸 / 非脚本扩展名 一律拒绝。
expectInvokeError(
  await invokeModule.invokeByName('pwsh', projectInput({ path: scriptPath }), trustedOpts),
  'E_PWSH_ACTION_INVALID',
  '项目脚本不接受绝对路径',
);
expectInvokeError(
  await invokeModule.invokeByName('pwsh', projectInput({ path: '../escape.mjs' }), trustedOpts),
  'E_PWSH_ACTION_INVALID',
  '项目脚本不允许 .. 逃逸允许根',
);
expectInvokeError(
  await invokeModule.invokeByName('pwsh', projectInput({ path: 'scripts/notes.txt' }), trustedOpts),
  'E_PWSH_ACTION_INVALID',
  '项目脚本扩展名必须在 .mjs/.cjs/.js/.ps1 内',
);
expectInvokeError(
  await invokeModule.invokeByName('pwsh', projectInput({ runner: 'pwsh' }), trustedOpts),
  'E_PWSH_ACTION_INVALID',
  'runner 与扩展名冲突被拒绝',
);
ok('规范化动作声明非法形态全部显式失败：绝对路径/.. 逃逸/非脚本扩展名/runner 冲突');

// 5. command 通道夹带 raw 参数 → 拒绝（参数只能来自规范化动作）。
expectInvokeError(
  await invokeModule.invokeByName('pwsh', {
    ...projectInput(), args: [...declaredArgs],
  }, trustedOpts),
  'E_PWSH_ACTION_INVALID',
  'command 通道不得为项目脚本追加 raw 参数',
);
assert.equal(fs.existsSync(marker), false);

// 6. 正常审批链路：Agent 调 invoke → 挂起审批 → owner 批准 → 只执行一份 argv。
const deferred = await invokeModule.invokeByName('pwsh', projectInput(), baseOpts);
expectInvokeError(deferred, 'E_APPROVAL_REQUIRED', '项目脚本动作经真实 invoke 挂起审批且未执行');
const projectApprovalId = approvalIdOf(deferred);
assert.ok(projectApprovalId, `E_APPROVAL_REQUIRED 必须带审批 id：${deferred.error?.message}`);
assert.equal(fs.existsSync(marker), false, '挂起审批阶段脚本不得执行');
const pending = service.getApproval(tenantA, projectApprovalId);
assert.equal(pending.status, 'pending');
assert.equal(pending.action, 'pwsh');
assert.equal(pending.payload.project_script.path, 'scripts/probe.mjs');
assert.equal(pending.action_hash, service.approvalActionHash('pwsh', projectInput()));
assert.equal(pending.action_hash, service.approvalActionHash('pwsh', {
  project_script: { args_allowlist: ['--marker=*', '--tag=*'], args: declaredArgs, runner: 'node', path: 'scripts/probe.mjs' },
  args: [], command: 'node',
}), '对象键顺序不影响审批哈希');
ok('审批绑定 pwsh 的规范化输入，payload 保留规范化动作声明（尚未执行）');

// 7. owner 批准；批准后篡改一律拒绝：参数换序 / 追加参数 / 换脚本路径（同一审批 id）。
service.decideApproval(tenantA, projectApprovalId, owner, 'approved', '允许执行项目脚本',
  pending.action_hash);
assert.equal(service.getApproval(tenantA, projectApprovalId).status, 'approved');
const tamperCases = [
  ['参数换序', projectInput({ args: [...declaredArgs].reverse() })],
  ['追加参数', projectInput({ args: [...declaredArgs, '--tag=second'] })],
  ['换脚本路径', projectInput({ path: 'scripts/other.mjs' })],
];
for (const [label, tampered] of tamperCases) {
  expectInvokeError(
    await invokeModule.invokeByName('pwsh', tampered, { ...baseOpts, approvalId: projectApprovalId }),
    'E_APPROVAL_ACTION_MISMATCH',
    `${label}被拒绝（审批绑定的规范化动作不一致）`,
  );
}
assert.equal(fs.existsSync(marker), false, '篡改调用不得执行脚本');
assert.equal(service.getApproval(tenantA, projectApprovalId).execution_status, 'not_started',
  '篡改调用不得消耗审批');
ok('三种篡改（换序/追加/换路径）都会因规范化动作哈希不一致被拒，且零副作用、不消耗审批');

// 8. 批准后只执行一次：argv 与声明完全一致。
const executed = await invokeModule.invokeByName('pwsh', projectInput(), {
  ...baseOpts, approvalId: projectApprovalId,
});
assert.equal(executed.ok, true, JSON.stringify(executed).slice(0, 400));
assert.equal(executed.output.exitCode, 0);
assert.deepEqual(JSON.parse(executed.output.stdout).argv, declaredArgs, '实际 argv 必须与声明的参数顺序完全一致');
assert.deepEqual(markerLines(), ['first'], '脚本副作用恰好一次，且参数按声明顺序传入');
assert.equal(service.getApproval(tenantA, projectApprovalId).execution_status, 'completed');
ok('批准后只执行这一个规范化动作：argv/顺序与声明一致，副作用恰好一次');

// 9. 重放被拒：同一审批再 invoke 一次不得产生第二个副作用。
expectInvokeError(
  await invokeModule.invokeByName('pwsh', projectInput(), { ...baseOpts, approvalId: projectApprovalId }),
  'E_APPROVAL_INVALID',
  '同一审批重放被拒绝',
);
assert.deepEqual(markerLines(), ['first'], '重放不得产生新的副作用');
ok('重放被拒且不产生第二个副作用');

// 10. 执行层独立复核（不依赖 invoke/审批）：直连 tool.run 也拒绝非法声明。
// 缺陷 F 之后，非法参数再也拿不到审批（见第 13 项），所以这里守的是第二道防线本身：
// 执行路径自己重新规范化，绕过统一执行器也拦得住，且零副作用。
const directTool = registry.getTool('pwsh');
const legacyCtx = {
  sessionId: sessionA,
  tenantId: tenantA,
  tenantDir: path.join(dataRoot, 'tenants', tenantA),
  emit: () => {},
};
await assert.rejects(
  Promise.resolve().then(() => directTool.run(projectInput({ args: ['--evil=1'] }), legacyCtx)),
  /E_PWSH_ARG_NOT_ALLOWED/,
  '直连 tool.run 必须拒绝白名单外参数',
);
ok('执行层独立复核：直连 tool.run 绕过 invoke 也拒绝参数不在白名单的声明');
await assert.rejects(
  Promise.resolve().then(() => directTool.run(projectInput({ path: scriptPath }), legacyCtx)),
  /E_PWSH_ACTION_INVALID/,
  '直连 tool.run 必须拒绝绝对路径声明',
);
assert.deepEqual(markerLines(), ['first'], '执行层拒绝非法声明时 marker 未被追加');
ok('执行层独立复核：直连 tool.run 也拒绝非法路径声明，零副作用');

// 11. 脚本不存在：批准了也只得到 E_PWSH_SCRIPT_NOT_FOUND。
const missingDeferred = await invokeModule.invokeByName('pwsh', projectInput({ path: 'scripts/missing.mjs' }), {
  ...baseOpts, runId: `${runA}-missing`,
});
const missingId = approvalIdOf(missingDeferred);
assert.ok(missingId, missingDeferred.error?.message);
service.decideApproval(tenantA, missingId, owner, 'approved', '缺失脚本探针',
  service.getApproval(tenantA, missingId).action_hash);
expectInvokeError(
  await invokeModule.invokeByName('pwsh', projectInput({ path: 'scripts/missing.mjs' }), {
    ...baseOpts, runId: `${runA}-missing`, approvalId: missingId,
  }),
  'E_PWSH_SCRIPT_NOT_FOUND',
  '不存在的项目脚本被显式拒绝',
);
ok('脚本不存在时显式 E_PWSH_SCRIPT_NOT_FOUND');

// 12. 审批不能兑换任意命令执行：批准过的 node -e 仍被参数级授权拒绝。
const execDeferred = await invokeModule.invokeByName('pwsh', {
  command: 'node', args: ['-e', 'process.exit(0)'],
}, { ...baseOpts, runId: `${runA}-exec` });
const execApprovalId = approvalIdOf(execDeferred);
assert.ok(execApprovalId, execDeferred.error?.message);
service.decideApproval(tenantA, execApprovalId, owner, 'approved', '任意执行探针',
  service.getApproval(tenantA, execApprovalId).action_hash);
expectInvokeError(
  await invokeModule.invokeByName('pwsh', { command: 'node', args: ['-e', 'process.exit(0)'] }, {
    ...baseOpts, runId: `${runA}-exec`, approvalId: execApprovalId,
  }),
  'E_COMMAND_ARGS_NOT_ALLOWED',
  '批准后的 node -e 仍被参数级授权拒绝（不放开任意命令执行）',
);
ok('审批通道没有放开任意命令执行：node -e 即批准也被拒');

// ────────── 缺陷 F：非法声明不得先挂出一条注定失败的审批 ──────────
// 修法在 invoke.ts：工具自带的 preValidateInput 钩子早于「是否需要审批」执行，
// 只调 normalizeProjectAction（纯函数，不执行、不落库），错误码沿用它的原码。
const approvalCount = () => db.getDb().sqlite.prepare(
  'SELECT COUNT(*) AS n FROM approvals WHERE tenant_id = ?'
).get(tenantA).n;

/** 非法声明：必须在 invoke 阶段直接失败，且 approvals 零新增。 */
async function expectRejectedWithoutApproval(code, slug, input, label) {
  const before = approvalCount();
  const result = await invokeModule.invokeByName('pwsh', input, { ...baseOpts, runId: `${runA}-f-${slug}` });
  assert.equal(result.ok, false, `${label}：invoke 应失败，实际 ${JSON.stringify(result).slice(0, 400)}`);
  assert.equal(result.error.code, code, `${label}：${JSON.stringify(result.error)}`);
  assert.match(result.error.message, new RegExp(code), `${label}：错误信息应带 ${code}`);
  assert.equal(approvalCount(), before, `${label}：非法声明不得生成审批行`);
}

// 13. 非法参数不再建审批（修前：先 E_APPROVAL_REQUIRED 挂审批，批准后才报错）。
const markerBeforeF = markerLines().length;
await expectRejectedWithoutApproval(
  'E_PWSH_ARG_NOT_ALLOWED', 'arg',
  projectInput({ args: [`--marker=${marker}`, '-Evil=1'] }),
  '非法参数 -Evil=1',
);
assert.equal(markerLines().length, markerBeforeF, '非法参数零副作用');
ok('缺陷 F：参数不在 args_allowlist 时直接 E_PWSH_ARG_NOT_ALLOWED，approvals 零新增、零副作用');

// 14. 四类非法路径声明同样不建审批。
for (const [slug, label, override] of [
  ['abs', '绝对路径', { path: scriptPath }],
  ['dotdot', '.. 逃逸', { path: '../escape.mjs' }],
  ['ext', '非脚本扩展名', { path: 'scripts/notes.txt' }],
  ['runner', 'runner 与扩展名冲突', { runner: 'pwsh' }],
]) {
  await expectRejectedWithoutApproval('E_PWSH_ACTION_INVALID', slug, projectInput(override), label);
}
ok('缺陷 F：绝对路径 / .. 逃逸 / 非脚本扩展名 / runner 冲突都直接 E_PWSH_ACTION_INVALID，approvals 零新增');

// 15. 合法声明的行为完全不变：仍先挂审批，批准后正常执行。
const approvalCountBeforeLegal = approvalCount();
const legalArgs = [`--marker=${marker}`, '--tag=legal'];
const legalInput = {
  command: 'node', args: [],
  project_script: { ...declaration, args: legalArgs },
};
const legalDeferred = await invokeModule.invokeByName('pwsh', legalInput, { ...baseOpts, runId: `${runA}-f-legal` });
assert.equal(legalDeferred.ok, false, JSON.stringify(legalDeferred).slice(0, 400));
assert.equal(legalDeferred.error.code, 'E_APPROVAL_REQUIRED', JSON.stringify(legalDeferred.error));
assert.equal(approvalCount(), approvalCountBeforeLegal + 1, '合法声明必须恰好挂出一条审批');
const legalId = approvalIdOf(legalDeferred);
assert.ok(legalId, legalDeferred.error?.message);
service.decideApproval(tenantA, legalId, owner, 'approved', '合法声明执行探针',
  service.getApproval(tenantA, legalId).action_hash);
const legalExecuted = await invokeModule.invokeByName('pwsh', legalInput, {
  ...baseOpts, runId: `${runA}-f-legal`, approvalId: legalId,
});
assert.equal(legalExecuted.ok, true, JSON.stringify(legalExecuted).slice(0, 400));
assert.equal(legalExecuted.output.exitCode, 0);
assert.deepEqual(JSON.parse(legalExecuted.output.stdout).argv, legalArgs);
assert.equal(markerLines().at(-1), 'legal', '合法声明批准后按声明执行一次');
assert.equal(service.getApproval(tenantA, legalId).execution_status, 'completed');
ok('缺陷 F 只改非法路径：合法声明照旧 E_APPROVAL_REQUIRED → 批准 → 正常执行');

// 16. 缺陷 G：命令缺失必须明确报 E_COMMAND_NOT_FOUND，不是 ok=true + exitCode=1；
//     反方向（真实执行、退出码非 0）必须保持结构化输出，不能被误判成「命令未启动」。
const ps1ScriptPath = path.join(dataRoot, 'scripts', 'probe.ps1');
fs.writeFileSync(ps1ScriptPath, 'Write-Output "probe"\n', 'utf8');
const ps1Input = {
  command: 'pwsh', args: [],
  project_script: { path: 'scripts/probe.ps1', args: ['-Tag=probe'], args_allowlist: ['-Tag=*'] },
};
const ps1Deferred = await invokeModule.invokeByName('pwsh', ps1Input, { ...baseOpts, runId: `${runA}-f-ps1` });
assert.equal(ps1Deferred.ok, false, JSON.stringify(ps1Deferred).slice(0, 400));
assert.equal(ps1Deferred.error.code, 'E_APPROVAL_REQUIRED', JSON.stringify(ps1Deferred.error));
const ps1Id = approvalIdOf(ps1Deferred);
assert.ok(ps1Id, ps1Deferred.error?.message);
service.decideApproval(tenantA, ps1Id, owner, 'approved', 'pwsh 命令缺失探针',
  service.getApproval(tenantA, ps1Id).action_hash);

const pwshProbe = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { encoding: 'utf8' });
const pwshAvailable = pwshProbe.status === 0;
const ps1Run = await invokeModule.invokeByName('pwsh', ps1Input, {
  ...baseOpts, runId: `${runA}-f-ps1`, approvalId: ps1Id,
});
if (pwshAvailable) {
  // 本机装了 pwsh 时缺陷 G 触发不了，只能跳过这一方向，并说明为什么跳过。
  console.log('  · 说明：本机存在 pwsh（probe status=0），跳过 E_COMMAND_NOT_FOUND 断言；'
    + '缺陷 G 只在命令无法启动时触发');
  assert.equal(ps1Run.ok, true, JSON.stringify(ps1Run).slice(0, 400));
} else {
  assert.equal(ps1Run.ok, false, `命令缺失不得返回 ok=true：${JSON.stringify(ps1Run).slice(0, 400)}`);
  assert.equal(ps1Run.error.code, 'E_COMMAND_NOT_FOUND', JSON.stringify(ps1Run.error));
  assert.match(ps1Run.error.message, /pwsh 无法启动/);
}

const exit3ScriptPath = path.join(dataRoot, 'scripts', 'exit3.mjs');
// 故意让脚本自己往 stderr 打「命令不存在」的文案：这类 stderr 是脚本的输出，
// 不是启动失败的证据。用文案猜「命令未启动」会在这里吞掉真实退出码（回归用例 C）。
fs.writeFileSync(exit3ScriptPath, `
console.error("boom: 'x' is not recognized as an internal or external command");
console.error("boom: 'x' 不是内部或外部命令，也不是可运行的程序或批处理文件。");
process.exit(3);
`.trimStart(), 'utf8');
const exit3Input = {
  command: 'node', args: [],
  project_script: { path: 'scripts/exit3.mjs', runner: 'node', args: [], args_allowlist: ['--none=*'] },
};
const exit3Deferred = await invokeModule.invokeByName('pwsh', exit3Input, { ...baseOpts, runId: `${runA}-f-exit3` });
assert.equal(exit3Deferred.error?.code, 'E_APPROVAL_REQUIRED', JSON.stringify(exit3Deferred).slice(0, 400));
const exit3Id = approvalIdOf(exit3Deferred);
assert.ok(exit3Id, exit3Deferred.error?.message);
service.decideApproval(tenantA, exit3Id, owner, 'approved', '非零退出探针',
  service.getApproval(tenantA, exit3Id).action_hash);
const exit3 = await invokeModule.invokeByName('pwsh', exit3Input, {
  ...baseOpts, runId: `${runA}-f-exit3`, approvalId: exit3Id,
});
assert.equal(exit3.ok, true, `真实执行的非零退出必须仍是结构化输出：${JSON.stringify(exit3).slice(0, 400)}`);
assert.equal(exit3.output.exitCode, 3, '真实执行的退出码必须原样返回');
assert.match(exit3.output.stderr, /boom/);
// 脚本自己打的「命令不存在」文案必须原样透出，不能反过来被当成启动失败。
assert.match(exit3.output.stderr, /is not recognized as an internal or external command/);
assert.match(exit3.output.stderr, /不是内部或外部命令/);
ok(pwshAvailable
  ? '缺陷 G：真实执行退出码非 0 仍是结构化输出，脚本自打的「命令不存在」文案不被误判（本机有 pwsh，命令缺失方向按说明跳过）'
  : '缺陷 G：命令缺失抛 E_COMMAND_NOT_FOUND（不是 ok=true+exitCode=1）；真实执行退出码非 0 仍返回结构化输出，脚本自打的「命令不存在」文案不被误判');

console.log(`\n[pwsh-project] ${passed} 项断言场景全部通过；dataRoot=${dataRoot}`);
db.closeDb();
try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* 临时目录清理由 OS 兜底 */ }
