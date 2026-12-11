/**
 * 在独立临时目录验证打包后的后端 exe：
 *   - 默认仅复制 opc-agent-backend.exe；T4 所需 cu-server.exe 作为显式可选辅助文件复制到 bin/
 *   - 4519 端口、独立 OPC_DATA_DIR、独立 PKG_NATIVE_CACHE_PATH
 *   - 断言启动日志里注册工具数 ≥80 且含 create_agent/group_send/task_create/wait_for_event/
 *     swarm_spawn/skill_list/plugin_install（安装版顶层分片工具不能被漏打包）
 *   - 完整运行当前 smoke-all.mjs（T1–T9 + 复核 + 工具层 15 套，不固定断言总数、不复制旧 smoke）
 *   - 重启后运行现有 verify-t7-restart.mjs，并复查 T6 memory 持久化/幂等
 *   - 旧库迁移：复制 app/data/opc-agent.db(+WAL/SHM) 到隔离目录，用被测 exe 跑一次迁移，
 *     断言不丢表、既有业务表行数不减少（TR-13.2 / TR-1.3 的重复迁移无副作用）
 *   - 结果写 verificationRoot/verification-result.json，同一内容复制到 release/opc-agent-backend.verify.json
 *
 * 用法：
 *   node scripts/verify-packaged-backend.mjs
 *   node scripts/verify-packaged-backend.mjs --exe D:/path/opc-agent-backend.exe --port 4519
 *   node scripts/verify-packaged-backend.mjs --cu-binary E:/path/cu-server.exe
 *
 * 不按进程名清理，不连接 4317，不触碰 Electron。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const node = process.execPath;
/** 版本号单一事实源：被测 exe 的 /api/health 必须与它一致（构建时由 build-backend-exe 注入）。 */
const expectedAppVersion = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')).version;

function parseArgs(argv) {
  const options = {
    exe: path.join(appRoot, 'release/opc-agent-backend.exe'),
    port: 4519,
    cuBinary: process.env.OPC_VERIFY_CU_BINARY || defaultCuBinary,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--exe') options.exe = path.resolve(argv[++i]);
    else if (arg === '--port') options.port = Number(argv[++i]);
    else if (arg === '--cu-binary') options.cuBinary = path.resolve(argv[++i]);
    else if (arg === '--help' || arg === '-h') {
      console.log('用法: node scripts/verify-packaged-backend.mjs [--exe <path>] [--port 4519] [--cu-binary <path>]');
      process.exit(0);
    } else throw new Error(`未知参数：${arg}`);
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`非法端口：${options.port}`);
  }
  if (options.port === 4317) throw new Error('验证禁止使用 4317；请使用独立端口（默认 4519）');
  return options;
}

const releasedCu = path.join(appRoot, 'release', 'bin', process.platform === 'win32' ? 'cu-server.exe' : 'cu-server');
const developmentCu = path.resolve(appRoot, '..', 'relay-2.0', 'target', 'debug',
  process.platform === 'win32' ? 'cu-server.exe' : 'cu-server');
const defaultCuBinary = fs.existsSync(releasedCu) ? releasedCu : developmentCu;
const options = parseArgs(process.argv.slice(2));
const baseUrl = `http://127.0.0.1:${options.port}`;
const verificationRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-backend-verify-'));
const runtimeDir = path.join(verificationRoot, 'runtime');
const dataDir = path.join(runtimeDir, 'data');
const nativeCacheDir = path.join(verificationRoot, 'native-cache');
const logsDir = path.join(verificationRoot, 'logs');
const copiedExe = path.join(runtimeDir, 'opc-agent-backend.exe');
const copiedCu = path.join(runtimeDir, 'bin', 'cu-server.exe');
const resultFile = path.join(verificationRoot, 'verification-result.json');
// 同时留一份在 release/ 与 build.json 并列：临时目录会被系统清理，
// 交接/报告需要能直接指向一份可追溯的真实结果（内容与临时目录内的完全一致）。
const releaseResultFile = path.join(appRoot, 'release/opc-agent-backend.verify.json');

fs.mkdirSync(runtimeDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(nativeCacheDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true });

let child = null;
let childExited = false;
let startCount = 0;
let currentLog = '';
const startedPids = [];
const result = {
  ok: false,
  exe: options.exe,
  copied_exe: copiedExe,
  bytes: 0,
  port: options.port,
  base_url: baseUrl,
  // 随产物发布的验证记录自带这条声明：本文件的 sha256 只证明「被测的就是发出去的那一份」，
  // 不证明「别人能重建出同一个字节」。详见 SECURITY.md「发布产物不可逐字节复现」。
  reproducibility: {
    byte_reproducible: false,
    reason: 'pkg SEA 打包会写入非确定内容：同一份源码连续重建得到不同 sha256，字节数一致',
    sha256_semantics: '用于校验下载完整性／证明被测产物与发布产物一致；不代表可重现构建',
    discipline: '构建一次 → 验证 → 打包 → 不再重建',
  },
  verification_root: verificationRoot,
  data_dir: dataDir,
  native_cache_dir: nativeCacheDir,
  cu_binary: null,
  smoke_all: false,
  t7_restart: false,
  t6_memory_restart: false,
  process_restart: false,
  missing_cu_mock: false,
  migration_existing_db: null,
  remote_model_in_exe: false,
  remote_model_requests: 0,
  native_addon_files: [],
};

function log(message) {
  console.log(`[verify-exe] ${message}`);
}

function backendEnv(extra = {}) {
  const env = { ...process.env };
  // 显式清空外部 CU 覆盖，防止继承环境把验证指向其他二进制。
  delete env.OPC_CU_BINARY;
  // 模型相关变量也清空：默认验证必须走 fake，不能让开发机的 Key 混进发布验证。
  for (const key of Object.keys(env)) {
    if (key.startsWith('OPC_MODEL_')) delete env[key];
  }
  env.OPC_PORT = String(options.port);
  env.OPC_HOST = '127.0.0.1';
  env.OPC_DATA_DIR = extra.OPC_DATA_DIR ?? dataDir;
  env.OPC_URL = baseUrl;
  env.PKG_NATIVE_CACHE_PATH = nativeCacheDir;
  return { ...env, ...extra };
}

function testEnv() {
  const env = backendEnv();
  // smoke 只作为 HTTP 客户端/数据文件检查器运行在 app 目录；不启动另一个后端。
  env.OPC_URL = baseUrl;
  return env;
}

function runNode(args, label, timeoutMs = 15 * 60 * 1000) {
  log(`${label}: ${path.basename(node)} ${args.map((a) => path.relative(appRoot, a) || a).join(' ')}`);
  const r = spawnSync(node, args, {
    cwd: appRoot,
    env: testEnv(),
    stdio: 'inherit',
    timeout: timeoutMs,
  });
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`${label} 超时 ${Math.round(timeoutMs / 60000)} 分钟`);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${label} 失败，退出码 ${r.status ?? r.signal}`);
}

function checkPortAvailable() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (err) => {
      reject(new Error(`端口 ${options.port} 不可用（${err.code}）；不会连接或终止占用进程`));
    });
    server.listen(options.port, '127.0.0.1', () => {
      server.close((err) => err ? reject(err) : resolve());
    });
  });
}

async function waitForHealth(timeoutMs = 90_000) {
  const started = Date.now();
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    if (childExited) {
      throw new Error(`后端提前退出；最近日志：\n${currentLog.slice(-12_000)}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (response.status === 200) {
        const body = await response.json();
        if (body.ok === true && body.service === 'opc-agent-backend') return body;
        lastError = `health 响应异常：${JSON.stringify(body)}`;
      } else {
        lastError = `health HTTP ${response.status}`;
      }
    } catch (err) {
      lastError = err.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`等待 health 超时：${lastError}\n最近日志：\n${currentLog.slice(-12_000)}`);
}

async function startBackend(expectedAdapter = 'relay-mcp', envExtra = {}) {
  startCount++;
  const logFile = path.join(logsDir, `backend-${startCount}.log`);
  const fd = fs.openSync(logFile, 'a');
  currentLog = '';
  childExited = false;
  result.log_files = [...(result.log_files ?? []), logFile];
  log(`启动被测 exe（第 ${startCount} 次），日志 ${logFile}`);
  child = spawn(copiedExe, [], {
    cwd: runtimeDir,
    env: backendEnv(envExtra),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pid = child.pid;
  if (!pid) throw new Error('无法取得后端子进程 PID');
  startedPids.push(pid);
  log(`后端 PID=${pid}；OPC_DATA_DIR=${envExtra.OPC_DATA_DIR ?? dataDir}；OPC_CU_BINARY=<unset>`);

  const consume = (chunk) => {
    const text = chunk.toString();
    currentLog = (currentLog + text).slice(-30_000);
    fs.writeSync(fd, chunk);
    process.stdout.write(text);
  };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  child.on('error', (err) => {
    consume(Buffer.from(`[verify] spawn error: ${err.stack ?? err.message}\n`));
  });
  child.on('exit', (code, signal) => {
    childExited = true;
    consume(Buffer.from(`[verify] backend exit code=${code} signal=${signal}\n`));
  });
  child.on('close', () => {
    fs.closeSync(fd);
  });

  const health = await waitForHealth();
  // 版本号唯一来源校验：exe 里的版本必须等于 app/package.json（注入没生效会报 0.0.0-unknown）。
  if (health.version !== expectedAppVersion) {
    throw new Error(`打包后端版本与 app/package.json 不一致：health=${health.version} package.json=${expectedAppVersion}`
      + '（检查 build-backend-exe 的 esbuild define 注入）');
  }
  result.health_version = health.version;
  // 校验日志里的 dataRoot 与本次实际注入的一致（模型验证会换成独立 dataRoot）。
  const expectedDataRoot = envExtra.OPC_DATA_DIR ?? dataDir;
  if (!currentLog.includes(`[backend] dataRoot=${expectedDataRoot}`)) {
    throw new Error(`启动日志未确认隔离 dataRoot=${expectedDataRoot}`);
  }
  if (!currentLog.includes(`CU adapter = ${expectedAdapter}`)) {
    throw new Error(`启动日志未确认 CU adapter=${expectedAdapter}；拒绝在意外 mock/其他二进制上运行 T4`);
  }
  // 安装版必须真的带上顶层业务分片工具，不能只打包 tools/**。
  const toolsLine = /\[backend\] tools=(.+)/.exec(currentLog)?.[1] ?? '';
  const registeredTools = toolsLine.split(',').map((s) => s.trim()).filter(Boolean);
  const requiredTools = ['create_agent', 'group_send', 'task_create', 'wait_for_event', 'swarm_spawn', 'skill_list', 'plugin_install'];
  const missingTools = requiredTools.filter((name) => !registeredTools.includes(name));
  if (registeredTools.length < 80 || missingTools.length) {
    throw new Error(`安装版工具层不完整：count=${registeredTools.length} missing=${missingTools.join(',') || 'none'}`);
  }
  // 工具层完整性写进 verify JSON，供报告与回归对比（不是只为打印）。
  result.registered_tools = {
    count: registeredTools.length,
    required_present: Object.fromEntries(requiredTools.map((name) => [name, true])),
    missing: missingTools,
    sample: registeredTools.slice(0, 20),
  };
  // 只有“同一 dataRoot 的第二次启动”才算进程重启验证；模型验证用独立 dataRoot，不计入。
  const sameDataRoot = (envExtra.OPC_DATA_DIR ?? dataDir) === dataDir;
  if (sameDataRoot && startCount > 1) result.process_restart = true;
  return health;
}

async function stopBackend() {
  if (!child || childExited) return;
  const pid = child.pid;
  log(`停止本次后端 PID=${pid} 及其直接子进程树（taskkill /T，仅精确 PID）`);
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      cwd: runtimeDir,
      stdio: 'inherit',
      timeout: 30_000,
    });
    if (r.error) log(`taskkill 调用异常：${r.error.message}`);
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
  }

  const deadline = Date.now() + 15_000;
  while (!childExited && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!childExited) {
    try { child.kill('SIGKILL'); } catch {}
    throw new Error(`后端 PID=${pid} 未能在 15 秒内退出`);
  }
  child = null;
}

async function api(pathname, init) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

async function verifyT6MemoryAfterRestart() {
  const stateFile = path.join(dataDir, 't6-restart-state.json');
  assert.ok(fs.existsSync(stateFile), '缺少 t6-restart-state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(path.resolve(state.DATA_ROOT), path.resolve(dataDir), 'T6 状态必须指向隔离 dataRoot');
  assert.equal(state.BASE, baseUrl, 'T6 状态必须指向 4519 验证实例');

  const query = `/api/memory?session_id=${encodeURIComponent(state.sid)}`
    + `&tenant_id=${encodeURIComponent(state.t)}&key=${encodeURIComponent(state.key)}`;
  const before = await api(query);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.equal(before.body.memories.length, 1, '重启后 T6 memory 应仍可读取');
  const memory = before.body.memories[0];
  assert.equal(memory.version, 2, '重启后应保留 T6 更新后的版本 2');
  assert.match(memory.value, /审核未过不能批准/);

  const replay = await api('/api/memory', {
    method: 'POST',
    body: JSON.stringify({
      session_id: state.sid,
      tenant_id: state.t,
      input: {
        type: 'memory.write.request',
        payload: {
          category: memory.category,
          key: memory.key,
          value: memory.value,
        },
        source_session_id: state.sid,
      },
    }),
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.output.result.idempotent, true, '重启后 memory 同值写入应命中幂等');

  const after = await api(query);
  assert.equal(after.status, 200);
  assert.equal(after.body.memories.length, 1);
  assert.equal(after.body.memories[0].version, 2, '幂等重放不得新增 memory 版本');
  result.t6_memory_restart = true;
  log('T6 memory 重启复查通过：读取、版本 2、同值幂等均持久化');
}

/**
 * exe 内真实模型调用：undici 是 external 打包的 CJS，只有运行时才能证明可用。
 * 用 127.0.0.1 桩端点避免依赖外部 Key，同时校验密钥不落盘（独立临时 dataRoot）。
 */
async function verifyRemoteModelInExe() {
  const { startStubServer } = await import('./stub-openai-server.mjs');
  const apiKey = 'sk-verify-exe-secret-0987654321';
  const stub = await startStubServer({ apiKey });
  const modelDataDir = path.join(verificationRoot, 'data-model');
  fs.mkdirSync(modelDataDir, { recursive: true });
  try {
    log(`真实模型调用验证：桩端点 ${stub.base_url}`);
    // 必须先在同一个端口上换进程：否则新旧实例抢 4519，新实例 EADDRINUSE 直接退出。
    await stopBackend();
    await startBackend('relay-mcp', {
      OPC_DATA_DIR: modelDataDir,
      OPC_MODEL_BASE_URL: stub.base_url,
      OPC_MODEL_API_KEY: apiKey,
      OPC_MODEL_NAME: 'stub-model-v1',
      OPC_MODEL_CONTENT_EGRESS_ACK: '1',
      OPC_MODEL_MAX_RETRIES: '0',
      OPC_MODEL_TIMEOUT_MS: '20000',
    });
    if (!/model = openai-compatible:stub-model-v1@127\.0\.0\.1:\d+/.test(currentLog)) {
      throw new Error(`exe 未启用真实模型：${currentLog.slice(-2000)}`);
    }
    if (currentLog.includes(apiKey)) throw new Error('exe 启动日志出现密钥');

    const tenant = `verify-model-${Date.now()}`;
    const injected = await api('/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: tenant, kind: 'lead.inbound', actor: 'customer',
        payload: { name: '打包验证客户', channel: 'verify', intent: '验证 exe 内真实模型调用', source: 'inbound' },
      }),
    });
    assert.equal(injected.status, 201, JSON.stringify(injected.body));
    const sid = injected.body.session_id;
    const events = await api(`/api/events?session_id=${sid}&tenant_id=${tenant}`);
    assert.equal(events.status, 200);
    assert.deepEqual(events.body.events.map((e) => e.kind), [
      'lead.inbound', 'marketing.plan_ready', 'secretary.dispatched', 'dev.artifact_ready', 'review.requested',
    ]);
    assert.ok(events.body.events.every((e) => e.status === 'processed'), 'exe 内真实模型链应全部成功');
    assert.ok(stub.requests.length >= 3, `桩端点应收到方案/派活/产物/审核请求，实际 ${stub.requests.length}`);
    assert.ok(stub.requests.every((r) => r.authorization === `Bearer ${apiKey}`));

    const audit = await api(`/api/audit?session_id=${sid}&tenant_id=${tenant}`);
    assert.equal(audit.status, 200);
    const conclusion = audit.body.records.at(-1).conclusion;
    assert.equal(conclusion.passed, true);
    assert.match(conclusion.model, /^openai-compatible:stub-model-v1@127\.0\.0\.1:\d+$/);
    const modelLayer = conclusion.layers.find((l) => l.layer === 'model');
    assert.equal(modelLayer.metrics.semantic_judgement, true);

    const leaked = findFiles(modelDataDir, () => true)
      .filter((file) => { try { return fs.readFileSync(file, 'utf8').includes(apiKey); } catch { return false; } });
    assert.equal(leaked.length, 0, `exe 内密钥落盘：${leaked.join(', ')}`);

    result.remote_model_in_exe = true;
    result.remote_model_requests = stub.requests.length;
    log(`exe 内真实模型调用通过：${stub.requests.length} 次请求，密钥未落盘`);
  } finally {
    await stopBackend();
    await stub.close();
  }
}

/**
 * 旧库迁移复验（TR-13.2「数据库迁移」/ TR-1.3 的重复迁移无副作用）：
 * 复制现有 `app/data/opc-agent.db`（含 WAL/SHM）到隔离目录，用**安装版 exe** 打开一次，
 * 断言：迁移后不丢表、既有业务表行数不减少。真实源码库只读复制，绝不改动。
 * 源库不存在时如实记 checked:false，不当作已通过（也不隐藏成 skip）。
 */
async function verifyMigrationOnExistingDb() {
  const sourceDb = path.join(appRoot, 'data/opc-agent.db');
  const migrationDir = path.join(verificationRoot, 'data-migration');
  const targetDb = path.join(migrationDir, 'opc-agent.db');
  if (!fs.existsSync(sourceDb)) {
    result.migration_existing_db = { checked: false, reason: 'source_db_missing', source_db: sourceDb };
    log(`未找到 ${sourceDb}；本轮不声称旧库迁移已验证`);
    return;
  }
  fs.rmSync(migrationDir, { recursive: true, force: true });
  fs.mkdirSync(migrationDir, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(`${sourceDb}${suffix}`)) {
      fs.copyFileSync(`${sourceDb}${suffix}`, `${targetDb}${suffix}`);
    }
  }
  const readCounts = async () => {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(targetDb, { readonly: true, fileMustExist: true });
    try {
      const tables = db.prepare(
        "select name from sqlite_master where type='table' and name not like 'sqlite_%'",
      ).all().map((row) => row.name);
      const counts = {};
      for (const table of tables) {
        counts[table] = db.prepare(`select count(*) as n from "${table}"`).get().n;
      }
      return counts;
    } finally {
      db.close();
    }
  };

  const before = await readCounts();
  log(`旧库副本 ${Object.keys(before).length} 张表；用被测 exe 打开并执行迁移：${targetDb}`);
  await stopBackend();
  await startBackend('relay-mcp', { OPC_DATA_DIR: migrationDir });
  await stopBackend();
  const after = await readCounts();

  const missingTables = Object.keys(before).filter((table) => !(table in after));
  const decreased = Object.keys(before).filter((table) => (after[table] ?? 0) < before[table]);
  assert.equal(missingTables.length, 0, `迁移后丢失表：${missingTables.join(',')}`);
  assert.equal(decreased.length, 0,
    `迁移后行数减少：${decreased.map((t) => `${t}:${before[t]}->${after[t]}`).join(', ')}`);
  const rowsBefore = Object.values(before).reduce((a, b) => a + b, 0);
  const rowsAfter = Object.values(after).reduce((a, b) => a + b, 0);
  result.migration_existing_db = {
    checked: true, source_db: sourceDb, copy: targetDb,
    tables_before: Object.keys(before).length, tables_after: Object.keys(after).length,
    rows_before: rowsBefore, rows_after: rowsAfter,
  };
  log(`旧库迁移复验通过：${Object.keys(after).length} 张表，业务行数 ${rowsBefore} -> ${rowsAfter}（未减少、未丢表）`);
}

function findFiles(dir, predicate) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(absolute, predicate));
    else if (entry.isFile() && predicate(absolute)) found.push(absolute);
  }
  return found;
}

function snapshotNativeAddon() {
  const files = findFiles(nativeCacheDir, (file) => file.endsWith('.node'));
  result.native_addon_files = files.map((file) => ({
    path: file,
    bytes: fs.statSync(file).size,
  }));
  const sidecars = findFiles(runtimeDir, (file) => file.endsWith('.node'));
  result.runtime_sidecar_node_files = sidecars;
  log(`pkg 原生缓存 .node 文件 ${files.length} 个；exe 旁 .node sidecar ${sidecars.length} 个`);
  for (const file of files) log(`  native cache: ${path.relative(verificationRoot, file)}`);
}

try {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('当前验证脚本的目标是 Windows x64');
  }
  if (!fs.existsSync(options.exe)) throw new Error(`找不到待验证 exe：${options.exe}`);
  await checkPortAvailable();

  fs.copyFileSync(options.exe, copiedExe);
  result.bytes = fs.statSync(copiedExe).size;

  // T4 不是 mock 可满足的断言集：需要真实 relay MCP observation。
  // 清空 OPC_CU_BINARY 后，仅通过发布布局 bin/ 提供该辅助程序。
  if (!options.cuBinary || !fs.existsSync(options.cuBinary)) {
    throw new Error(`T1-T7 的 T4 需要真实 cu-server；未找到 ${options.cuBinary ?? '<未指定>'}。`
      + '请用 --cu-binary 显式提供，或设置 OPC_VERIFY_CU_BINARY；不会降级/跳过 T4。');
  }
  fs.mkdirSync(path.dirname(copiedCu), { recursive: true });
  fs.copyFileSync(options.cuBinary, copiedCu);
  result.cu_binary = copiedCu;

  const buildReport = path.join(appRoot, 'release/opc-agent-backend.build.json');
  const isDefaultArtifact = path.resolve(options.exe)
    === path.resolve(appRoot, 'release/opc-agent-backend.exe');
  if (isDefaultArtifact && fs.existsSync(buildReport)) {
    result.build_report = JSON.parse(fs.readFileSync(buildReport, 'utf8'));
    if (result.build_report.sha256) {
      const crypto = await import('node:crypto');
      const hash = crypto.createHash('sha256').update(fs.readFileSync(copiedExe)).digest('hex');
      assert.equal(hash, result.build_report.sha256, '复制后的 exe 与构建报告 SHA-256 不一致');
      const reviewSource = fs.readFileSync(path.join(appRoot, 'packages/backend/src/agents/review.ts'));
      const reviewHash = crypto.createHash('sha256').update(reviewSource).digest('hex');
      assert.equal(reviewHash, result.build_report.review_source_sha256,
        '当前 review.ts 与构建时不同；请重新运行 pack:backend-exe，避免验证旧包');
      result.sha256 = hash;
      result.review_source_sha256 = reviewHash;
    }
  }

  log(`独立目录：${verificationRoot}`);
  log(`复制后端 exe：${copiedExe}（${result.bytes} bytes）`);
  log(`CU 辅助程序：${copiedCu}（OPC_CU_BINARY 保持未设置）`);

  const health1 = await startBackend('relay-mcp');
  result.first_health = health1;

  // 始终执行 app/scripts 当前版本；smoke-all 会逐个等待退出码，不依赖固定打印总数。
  // smoke-all 现在包含旧 T1–T9 + 复核 + 工具层 15 套（org/任务/Swarm/扩展等），
  // 单次串跑可能超过 15 分钟，故整体放宽到 45 分钟；仍按真实退出码判定，不跳过任何套件。
  runNode([path.join(here, 'smoke-all.mjs')], '完整 T1-T9 + 工具层 smoke', 45 * 60 * 1000);
  result.smoke_all = true;
  assert.ok(fs.existsSync(path.join(dataDir, 't7-restart-state.json')), 'T7 未写出重启状态');
  assert.ok(fs.existsSync(path.join(dataDir, 't6-restart-state.json')), 'T6 未写出重启状态');

  await stopBackend();
  log('第一次进程已停止；使用同一 dataRoot 重启');
  const health2 = await startBackend('relay-mcp');
  result.second_health = health2;

  runNode([path.join(here, 'verify-t7-restart.mjs')], 'T7 重启持久化');
  result.t7_restart = true;

  await verifyT6MemoryAfterRestart();
  fs.unlinkSync(path.join(dataDir, 't6-restart-state.json'));

  // exe 内真实模型调用（undici 为 external CJS，必须在 exe 运行时证明可用）。
  await verifyRemoteModelInExe();

  // 额外验证发布目录没有 CU 时的安全降级。只改隔离副本，不碰开发目录二进制。
  await stopBackend();
  const hiddenCu = `${copiedCu}.verify-hidden`;
  fs.renameSync(copiedCu, hiddenCu);
  try {
    await startBackend('mock');
    result.missing_cu_mock = true;
    log('缺少发布 bin/cu-server.exe 时明确降级 mock，health 正常');
  } finally {
    await stopBackend();
    fs.renameSync(hiddenCu, copiedCu);
  }

  // 旧库迁移：用现有 app/data 库的只读副本让安装版 exe 跑一次迁移，断言行数不减少。
  await verifyMigrationOnExistingDb();

  snapshotNativeAddon();
  if (result.native_addon_files.length === 0) {
    throw new Error(`未在 ${nativeCacheDir} 找到 pkg 释放的 .node；无法如实证明原生模块加载位置`);
  }
  assert.equal(result.runtime_sidecar_node_files.length, 0, '不应在 exe 旁外置 .node');

  result.ok = true;
  result.completed_at = new Date().toISOString();
  fs.writeFileSync(resultFile, JSON.stringify(result, null, 2));
  fs.writeFileSync(releaseResultFile, JSON.stringify(result, null, 2));
  log('全部验证通过：T1-T7、重启持久化、旧库迁移、无 CU 明确 mock、原生缓存');
  log(`验证结果：${resultFile}`);
  log(`结果副本：${releaseResultFile}`);
} catch (err) {
  result.error = err.stack ?? err.message;
  result.completed_at = new Date().toISOString();
  try { fs.writeFileSync(resultFile, JSON.stringify(result, null, 2)); } catch {}
  try { fs.writeFileSync(releaseResultFile, JSON.stringify(result, null, 2)); } catch {}
  console.error(`[verify-exe] 失败：${err.stack ?? err.message}`);
  console.error(`[verify-exe] 现场保留：${verificationRoot}`);
  console.error(`[verify-exe] 最近后端日志：\n${currentLog.slice(-12_000)}`);
  process.exitCode = 1;
} finally {
  try { await stopBackend(); } catch (err) {
    console.error(`[verify-exe] 清理后端失败：${err.message}`);
    process.exitCode = 1;
  }
  try {
    result.native_addon_files ||= [];
    fs.writeFileSync(resultFile, JSON.stringify(result, null, 2));
  } catch {}
  // 成功才清理：失败时保留现场供排查（runtime/ data/ logs/ native-cache/ 是唯一证据，
  // release 里的 verify.json 只有摘要，替代不了）。判断放在 stopBackend() 之后，因为它可能把 exitCode 置 1。
  if (process.exitCode !== 1 && result.ok === true) {
    try { fs.rmSync(verificationRoot, { recursive: true, force: true }); } catch { /* 临时目录清理由 OS 兜底 */ }
  } else {
    console.error(`[verify-exe] 现场保留：${verificationRoot}`);
  }
}
