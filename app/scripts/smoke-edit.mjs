/**
 * edit 工具隔离验收（工具补全需求 v1.0 §4.1 / AC-3）
 *
 * 自起临时 dataRoot + 真实 SQLite，经真实 registry / invoke / Ajv / guard 执行。
 * 只把真实 tools 分片以 junction 挂到临时注册表根，避免并行开发中的其他分片影响本验收；
 * 不 mock edit、不跳过任何用例。结束关闭 DB，并删除整个临时工作区。
 *
 * 覆盖：唯一/全部/expected/零匹配/多匹配/空 old/越界/大文件/产物与审计保护/
 *       未找到/非法 UTF-8/失败哈希不变/幂等边界/真实 trace 与元数据。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS_DIR = path.join(APP_ROOT, 'packages/backend/src/tools');
const EDIT_TOOLS_DIR = path.join(TOOLS_DIR, 'tools');
const IS_CHILD = process.env.OPC_EDIT_SMOKE_CHILD === '1';
let passed = 0;

function ok(label) {
  passed++;
  console.log(`  ✓ ${label}`);
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function fileHash(file) {
  return sha256Buffer(fs.readFileSync(file));
}

function cleanupWorkspace(workspace) {
  const linkedTools = path.join(workspace, 'registry', 'tools');
  try {
    if (fs.lstatSync(linkedTools).isSymbolicLink()) fs.unlinkSync(linkedTools);
  } catch { /* 链接尚未创建或已清理 */ }
  fs.rmSync(workspace, { recursive: true, force: true });
}

function runParent() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-edit-smoke-'));
  const registryRoot = path.join(APP_ROOT, 'packages/backend/src/tools');

  const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], {
    cwd: APP_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      OPC_EDIT_SMOKE_CHILD: '1',
      OPC_EDIT_SMOKE_DATA_ROOT: path.join(workspace, 'data'),
      OPC_EDIT_SMOKE_REGISTRY_ROOT: registryRoot,
    },
  });

  try {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `edit smoke 子进程失败（status=${result.status}）`);
  } finally {
    cleanupWorkspace(workspace);
  }
}

async function runChild() {
  const dataRoot = process.env.OPC_EDIT_SMOKE_DATA_ROOT;
  const registryRoot = process.env.OPC_EDIT_SMOKE_REGISTRY_ROOT;
  assert.ok(dataRoot && registryRoot, '子进程缺少隔离目录环境变量');

  const dbModule = await import(pathToFileURL(path.join(APP_ROOT, 'packages/backend/src/data/db.ts')).href);
  const registry = await import(pathToFileURL(path.join(TOOLS_DIR, 'registry.ts')).href);
  const invokeModule = await import(pathToFileURL(path.join(TOOLS_DIR, 'invoke.ts')).href);
  const { initDb, getDb, closeDb } = dbModule;
  const { loadTools, getTool } = registry;
  const { invokeByName } = invokeModule;

  initDb(dataRoot);
  try {
    const loadedTools = await loadTools(registryRoot);
    const edit = loadedTools.get('edit') ?? getTool('edit');
    assert.ok(edit, `edit 应被真实 registry 注册；实际：${[...loadedTools.keys()].join(',') || '(空)'}`);
    assert.equal(getTool('edit')?.name, 'edit', 'getTool 与 loadTools 应共享同一注册表实例');

    // ---------- 契约与治理元数据 ----------
    assert.equal(edit.inputSchema.$schema, 'http://json-schema.org/draft-07/schema#');
    assert.equal(edit.outputSchema.$schema, 'http://json-schema.org/draft-07/schema#');
    assert.equal(edit.inputSchema.additionalProperties, false);
    assert.equal(edit.outputSchema.additionalProperties, false);
    assert.deepEqual([...edit.inputSchema.required].sort(), ['new_string', 'old_string', 'path']);
    assert.equal(edit.inputSchema.properties.old_string.minLength, 1);
    const expectedSchema = edit.inputSchema.properties.expected_occurrences;
    assert.equal(expectedSchema.minimum, 1);
    assert.equal(expectedSchema.maximum, 100);
    assert.equal(edit.retryable, false);
    assert.equal(edit.family, 'file');
    assert.equal(edit.risk, 'medium');
    assert.equal(edit.sideEffects, 'write');
    assert.equal(edit.idempotent, true);
    assert.equal(edit.approval, 'policy');
    assert.deepEqual([...edit.exposures].sort(), ['agent', 'http', 'internal']);
    assert.equal(edit.timeoutMs, 10_000);
    ok('draft-07 输入输出与 family/risk/sideEffects/idempotent/approval/exposures/timeout 正确');

    const tenant = `edit-smoke-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const sessionId = `edit-session-${Date.now()}`;
    const tenantRoot = path.join(dataRoot, 'tenants', tenant);
    fs.mkdirSync(tenantRoot, { recursive: true });

    const baseOpts = {
      sessionId,
      tenantId: tenant,
      tenantDir: tenantRoot,
      shard: 'tools',
      maxRetries: 0,
      backoffMs: 0,
      trustedInternal: true,
    };

    function traceCount(sid) {
      return Number(getDb().sqlite.prepare(
        "SELECT COUNT(*) AS c FROM traces WHERE session_id = ? AND tenant_id = ? AND tool = 'edit'",
      ).get(sid, tenant).c);
    }

    function lastTrace(sid) {
      return getDb().sqlite.prepare(`
        SELECT ok, output, error FROM traces
        WHERE session_id = ? AND tenant_id = ? AND tool = 'edit'
        ORDER BY id DESC LIMIT 1
      `).get(sid, tenant);
    }

    async function call(input, sid = sessionId) {
      const before = traceCount(sid);
      const result = await invokeByName('edit', input, { ...baseOpts, sessionId: sid });
      const after = traceCount(sid);
      assert.equal(after, before + 1, `每次 edit 调用必须恰好新增一条 trace（before=${before}, after=${after}）`);
      const row = lastTrace(sid);
      row.output = typeof row.output === 'string' ? JSON.parse(row.output) : row.output;
      assert.equal(Number(row.ok), result.ok ? 1 : 0, 'SQLite trace.ok 必须与 invoke 结果一致');
      if (result.ok) {
        assert.equal(row.error, null, '成功 trace 不得带 error');
        assert.ok(row.output, '成功 trace 必须保存输出摘要');
      } else {
        assert.equal(row.output, null, '失败 trace 的 output 必须为 null');
        assert.match(String(row.error), /^E_[A-Z0-9_]+/, '失败 trace.error 必须以归类错误码开头');
      }
      return result;
    }

    async function callOk(input, sid = sessionId) {
      const result = await call(input, sid);
      assert.equal(result.ok, true, `预期成功：${JSON.stringify(input.path)} / ${result.error?.code} / ${result.error?.message}`);
      return result.output;
    }

    async function expectFail(input, code, file, sid = sessionId) {
      const before = fs.existsSync(file) ? fileHash(file) : null;
      const result = await call(input, sid);
      assert.equal(result.ok, false, `${code} 必须失败`);
      assert.equal(result.error.code, code, `期望 ${code}，实际 ${result.error.code}: ${result.error.message}`);
      assert.equal(result.output, null);
      if (before === null) assert.equal(fs.existsSync(file), false, `${code} 不得创建文件`);
      else assert.equal(fileHash(file), before, `${code} 后文件哈希必须不变`);
      const dir = path.dirname(file);
      if (fs.existsSync(dir)) {
        const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.edit-') && name.endsWith('.tmp'));
        assert.deepEqual(leftovers, [], `${code} 后不得遗留临时文件`);
      }
      return result;
    }

    function seed(relativePath, content) {
      const file = path.join(tenantRoot, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
      return file;
    }

    // ---------- 唯一匹配、UTF-8 字节、diff 摘要 ----------
    const uniqueFile = seed('notes/unique.md', '第一行\n旧文本\n结尾\n');
    const uniqueBefore = fs.readFileSync(uniqueFile);
    const uniqueInput = { path: uniqueFile, old_string: '旧文本', new_string: '新文本更长' };
    const uniqueOut = await callOk(uniqueInput);
    assert.equal(fs.readFileSync(uniqueFile, 'utf8'), '第一行\n新文本更长\n结尾\n');
    assert.equal(uniqueOut.path, fs.realpathSync(uniqueFile));
    assert.equal(path.isAbsolute(uniqueOut.path), true);
    assert.equal(uniqueOut.replaced, 1);
    assert.equal(uniqueOut.bytes_before, uniqueBefore.byteLength);
    assert.equal(uniqueOut.bytes_after, Buffer.byteLength('第一行\n新文本更长\n结尾\n', 'utf8'));
    assert.deepEqual(uniqueOut.diff_summary, { lines_added: 1, lines_removed: 1 });
    assert.equal(uniqueOut.idempotent, false);
    const successRaw = JSON.stringify(uniqueOut);
    assert.equal(successRaw.includes('旧文本'), false, '输出不得回显 old_string 正文');
    assert.equal(successRaw.includes('新文本更长'), false, '输出不得回显 new_string 正文');
    ok('唯一匹配精确替换，路径/replaced/UTF-8 字节/增删行摘要正确且不回显正文');

    // ---------- 同指令幂等重放；跨 session / 改参数 / 后续修改不得误判 ----------
    const replayed = await callOk(uniqueInput);
    assert.equal(replayed.idempotent, true);
    assert.equal(replayed.replaced, 0);
    assert.equal(replayed.bytes_before, uniqueOut.bytes_after);
    assert.equal(replayed.bytes_after, uniqueOut.bytes_after);
    assert.deepEqual(replayed.diff_summary, { lines_added: 0, lines_removed: 0 });
    assert.equal(fileHash(uniqueFile), sha256Buffer(Buffer.from('第一行\n新文本更长\n结尾\n', 'utf8')));
    ok('同 session 同指令重放：old 已消失但结果哈希一致 → idempotent=true、replaced=0、文件不变');

    const otherSession = `${sessionId}-other`;
    await expectFail(uniqueInput, 'E_NO_MATCH', uniqueFile, otherSession);
    await expectFail({ ...uniqueInput, new_string: '另一个值' }, 'E_NO_MATCH', uniqueFile);
    ok('跨 session 或更换 new_string 的重放不得借用原成功回执，均为 E_NO_MATCH');

    const afterReplayChange = '第一行\n新文本更长\n结尾\n后续修改\n';
    fs.writeFileSync(uniqueFile, afterReplayChange, 'utf8');
    await expectFail(uniqueInput, 'E_NO_MATCH', uniqueFile);
    ok('成功结果被后续编辑改变后，旧指令重放不能判为幂等成功');

    const lookalike = seed('notes/lookalike.md', '新值已经存在，但从未执行过本次替换\n');
    await expectFail(
      { path: lookalike, old_string: '旧值', new_string: '新值' },
      'E_NO_MATCH',
      lookalike,
    );
    ok('仅凭 new_string 已存在不得猜测为已应用：另一次相同替换仍 E_NO_MATCH');

    // ---------- 零匹配 / 多匹配 / 次数校验 ----------
    const noMatchFile = seed('notes/no-match.md', 'abc\n');
    await expectFail(
      { path: noMatchFile, old_string: 'not-there', new_string: 'x' },
      'E_NO_MATCH',
      noMatchFile,
    );
    ok('零匹配 E_NO_MATCH 且哈希不变');

    const multiFile = seed('notes/multi.md', 'cat\ncat\ncat\n');
    await expectFail(
      { path: multiFile, old_string: 'cat', new_string: 'dog' },
      'E_MULTI_MATCH',
      multiFile,
    );
    await expectFail(
      { path: multiFile, old_string: 'cat', new_string: 'dog', expected_occurrences: 2 },
      'E_OCCURRENCE_MISMATCH',
      multiFile,
    );
    ok('默认多匹配 E_MULTI_MATCH；非 replace_all 期望非 1 也明确拒绝，文件均不变');

    await expectFail(
      { path: multiFile, old_string: 'cat', new_string: 'dog', replace_all: true, expected_occurrences: 2 },
      'E_OCCURRENCE_MISMATCH',
      multiFile,
    );
    const allExpected = await callOk(
      { path: multiFile, old_string: 'cat', new_string: 'dog', replace_all: true, expected_occurrences: 3 },
    );
    assert.equal(allExpected.replaced, 3);
    assert.equal(fs.readFileSync(multiFile, 'utf8'), 'dog\ndog\ndog\n');
    ok('replace_all + expected：实际 3 ≠ 2 时拒绝；严格等于 3 时全部替换');

    const allFile = seed('notes/all.md', 'x x x x\n');
    const allOut = await callOk({ path: allFile, old_string: 'x', new_string: 'y', replace_all: true });
    assert.equal(allOut.replaced, 4);
    assert.equal(fs.readFileSync(allFile, 'utf8'), 'y y y y\n');
    ok('replace_all 省略 expected_occurrences 时替换全部（不强制 expected=1）');

    // ---------- 输入契约边界 ----------
    const schemaFile = seed('notes/schema.md', 'old\n');
    await expectFail({ path: schemaFile, old_string: '', new_string: 'x' }, 'E_SCHEMA_INVALID', schemaFile);
    await expectFail(
      { path: schemaFile, old_string: 'old', new_string: 'x', expected_occurrences: 0 },
      'E_SCHEMA_INVALID',
      schemaFile,
    );
    await expectFail(
      { path: schemaFile, old_string: 'old', new_string: 'x', expected_occurrences: 101 },
      'E_SCHEMA_INVALID',
      schemaFile,
    );
    await expectFail(
      { path: schemaFile, old_string: 'old', new_string: 'x', unexpected: true },
      'E_SCHEMA_INVALID',
      schemaFile,
    );
    ok('空 old_string、expected=0/101、额外字段均被 draft-07 拒绝且文件不变');

    // ---------- 文件状态 / 路径隔离 / 保护目录 ----------
    const missing = path.join(tenantRoot, 'notes', 'missing.md');
    await expectFail({ path: missing, old_string: 'a', new_string: 'b' }, 'E_NOT_FOUND', missing);
    ok('不存在文件 E_NOT_FOUND 且不会被创建');

    const otherTenant = `${tenant}-other`;
    const outsideFile = path.join(dataRoot, 'tenants', otherTenant, 'outside.md');
    fs.mkdirSync(path.dirname(outsideFile), { recursive: true });
    fs.writeFileSync(outsideFile, 'outside\n', 'utf8');
    await expectFail(
      { path: outsideFile, old_string: 'outside', new_string: 'changed' },
      'E_PATH_OUT_OF_SCOPE',
      outsideFile,
    );
    const traversal = path.join(tenantRoot, '..', otherTenant, 'outside.md');
    await expectFail(
      { path: traversal, old_string: 'outside', new_string: 'changed' },
      'E_PATH_OUT_OF_SCOPE',
      outsideFile,
    );
    ok('跨租户与 ../ 路径均被 guardPath 拒绝，外部文件哈希不变');

    const artifact = seed('artifacts/session-1/report.md', 'artifact old\n');
    await expectFail(
      { path: artifact, old_string: 'artifact old', new_string: 'bypass' },
      'E_ARTIFACT_USE_WRITE_ARTIFACT',
      artifact,
    );
    const auditRule = seed('audit/rules.md', 'rule old\n');
    await expectFail(
      { path: auditRule, old_string: 'rule old', new_string: 'tampered' },
      'E_AUDIT_STORE_PROTECTED',
      auditRule,
    );
    const auditReport = seed('audit/reports/report-1.json', '{"old":true}\n');
    await expectFail(
      { path: auditReport, old_string: 'old', new_string: 'tampered' },
      'E_AUDIT_STORE_PROTECTED',
      auditReport,
    );
    ok('正式 artifacts 与 audit 规则/报告均禁止通用 edit，失败哈希不变');

    const staging = seed('audit/staging/session-1/draft.md', 'draft old\n');
    const stagingOut = await callOk({ path: staging, old_string: 'draft old', new_string: 'draft new' });
    assert.equal(stagingOut.replaced, 1);
    assert.equal(fs.readFileSync(staging, 'utf8'), 'draft new\n');
    ok('audit/staging 草稿允许 edit，保护范围未误伤草稿');

    const huge = seed('notes/huge.bin', '');
    fs.writeFileSync(huge, Buffer.alloc(5 * 1024 * 1024 + 1, 0x61));
    await expectFail({ path: huge, old_string: 'a', new_string: 'b' }, 'E_TOO_LARGE', huge);
    ok('超过 5MB 原文件 E_TOO_LARGE，且大文件哈希不变');

    const invalidUtf8 = seed('notes/invalid-utf8.txt', '');
    fs.writeFileSync(invalidUtf8, Buffer.from([0x6f, 0x6c, 0x64, 0xff, 0xfe]));
    await expectFail(
      { path: invalidUtf8, old_string: 'old', new_string: 'new' },
      'E_ENCODING_INVALID',
      invalidUtf8,
    );
    ok('非法 UTF-8 明确 E_ENCODING_INVALID，不按错误编码改写');

    // ---------- 真实 SQLite trace / 幂等回执 ----------
    const total = Number(getDb().sqlite.prepare(
      "SELECT COUNT(*) AS c FROM traces WHERE session_id = ? AND tenant_id = ? AND tool = 'edit'",
    ).get(sessionId, tenant).c);
    assert.ok(total >= 20, `edit trace 总数应 ≥20，实际 ${total}`);
    const badRows = getDb().sqlite.prepare(`
      SELECT error FROM traces
      WHERE session_id = ? AND tenant_id = ? AND tool = 'edit' AND ok = 0
    `).all(sessionId, tenant);
    assert.ok(badRows.length > 0, '应存在真实失败 trace');
    for (const row of badRows) {
      assert.match(String(row.error), /^E_[A-Z0-9_]+/, `失败 trace 错误码异常：${row.error}`);
    }
    const ledgerRows = Number(getDb().sqlite.prepare(
      'SELECT COUNT(*) AS c FROM edit_idempotency WHERE tenant_id = ? AND session_id = ?',
    ).get(tenant, sessionId).c);
    assert.ok(ledgerRows >= 3, `成功编辑应落独立幂等回执，实际 ${ledgerRows}`);
    const integrity = getDb().sqlite.prepare('PRAGMA integrity_check').get();
    assert.equal(integrity.integrity_check, 'ok');
    ok(`真实 SQLite trace 自洽（${total} 条，失败 ${badRows.length} 条），幂等回执 ${ledgerRows} 条，integrity_check=ok`);

    console.log(`[edit smoke] 全部通过（${passed} 项）`);
  } finally {
    closeDb();
  }
}

if (IS_CHILD) {
  runChild().catch((err) => {
    console.error('[edit smoke] 失败:', err);
    process.exitCode = 1;
  });
} else {
  try {
    runParent();
  } catch (err) {
    console.error('[edit smoke] 失败:', err);
    process.exit(1);
  }
}
