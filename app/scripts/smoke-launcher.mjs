/**
 * 后端拉起/探活 smoke（真实执行，不 skip/xfail）。
 *
 * 覆盖：
 *   1. checkBackendHealth / readBackendInfo：真实 http 桩的成功 / 200 但 ok:false / 只收不回超时 /
 *      拒绝连接 / 非法 URL；readBackendInfo 额外给出 service 与 data_root。
 *   2. 复用门槛：别的 200 服务（无 service）→ 不复用；service 不同 → 不复用；
 *      health 上报的 data_root 与期望不一致 → 不复用且不 spawn（且不动既有进程）；一致 → 复用。
 *   3. startBackend + 真实 release/opc-agent-backend.exe：spawned:true、health 通过、
 *      数据落盘到传入 dataRoot、stop 后进程退出且端口释放、再调一次复用（spawned:false）
 *   4. 端口被非后端进程占用：明确失败并带占用/退出原因，不假通过
 *   5. 并发 startBackend（Promise.all×2）：只起一个后端，任一结果的 stop() 都能整树回收
 *   6. 失败后重试：失败结果不污染下一次启动（单飞锁释放）
 *   7. OPC_SKIP_BACKEND_SPAWN=1 / 显式 OPC_BACKEND_URL：只检查，不 spawn
 *   8. 开发态（未传 backendExe、非安装包）：不擅自起 dev 后端
 *
 * 运行：node scripts/smoke-launcher.mjs
 * 前置：npm run pack:backend-exe（缺 exe 时本 smoke 明确失败，不跳过）
 * 清理：所有子进程只按本次拿到的 PID taskkill /T /F，绝不按进程名清理。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const backendExe = path.join(appRoot, 'release', 'opc-agent-backend.exe');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-launcher-smoke-'));

let passed = 0;
const startedPids = new Set();
const stubs = [];
const launched = [];

function ok(message) {
  passed += 1;
  console.log(`[launcher-smoke] ok ${passed} - ${message}`);
}
function log(message) {
  console.log(`[launcher-smoke] ${message}`);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 载入被测模块：用仓库内 esbuild 把 src/main/backend-launcher.ts 打成 ESM 再 import。
 * 与生产一致（Electron 主进程的 main.cjs 也是 esbuild 打包），同时不依赖 Node 版本的 TS type stripping。
 */
async function loadLauncher() {
  const entry = path.join(appRoot, 'packages/frontend/src/main/backend-launcher.ts');
  const { build } = await import(pathToFileURL(path.join(appRoot, 'node_modules/esbuild/lib/main.js')).href);
  const outfile = path.join(tempRoot, 'backend-launcher.mjs');
  await build({
    absWorkingDir: appRoot,
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'warning',
  });
  return await import(pathToFileURL(outfile).href);
}

/**
 * 真实 http 桩：
 *   ok=正常 health；degraded=200 但 ok:false；hang=只收不回；
 *   custom=返回调用方给的字面 payload（用来伪造"别的 200 服务""别的 service""别的 data_root"）。
 */
async function startHealthStub(mode, payload) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = String(req.url ?? '');
    if (mode === 'hang') return; // 故意不响应，用于验证探活超时
    if (!url.startsWith('/api/health')) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
      return;
    }
    const body = JSON.stringify(
      mode === 'degraded'
        ? { ok: false, service: 'opc-agent-backend', version: 'smoke' }
        : mode === 'custom'
          ? payload
          : { ok: true, service: 'opc-agent-backend', version: 'smoke', node: process.version, time: new Date().toISOString() },
    );
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const stub = {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
  stubs.push(stub);
  return stub;
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err) => resolve(err.code !== 'EADDRINUSE'));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(100);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

/** 记住本次 smoke 起出来的后端，finaly 里精确回收。 */
function track(result) {
  if (result?.pid) startedPids.add(result.pid);
  launched.push(result);
  return result;
}

async function runCheckBackendHealth(api) {
  const healthy = await startHealthStub('ok');
  assert.equal(await api.checkBackendHealth(healthy.baseUrl, 800), true, '健康桩必须返回 true');
  ok('checkBackendHealth：真实 health 桩 200 + ok:true → true');

  const degraded = await startHealthStub('degraded');
  assert.equal(await api.checkBackendHealth(degraded.baseUrl, 800), false, '200 但 ok:false 不能算健康');
  ok('checkBackendHealth：200 但 ok:false → false（不把任意 200 当后端）');

  const hang = await startHealthStub('hang');
  const hangStart = Date.now();
  const hangResult = await api.checkBackendHealth(hang.baseUrl, 300);
  const hangElapsed = Date.now() - hangStart;
  assert.equal(hangResult, false, '只收不回必须判失败');
  assert.ok(hangElapsed < 3_000, `超时探活应在 3s 内返回，实际 ${hangElapsed}ms`);
  ok(`checkBackendHealth：只收不回在 ${hangElapsed}ms 内判定超时 → false`);

  const refusedPort = await freePort();
  const refusedStart = Date.now();
  assert.equal(await api.checkBackendHealth(`http://127.0.0.1:${refusedPort}`, 500), false, '未监听端口必须判失败');
  ok(`checkBackendHealth：拒绝连接（127.0.0.1:${refusedPort}）→ false，${Date.now() - refusedStart}ms`);

  assert.equal(await api.checkBackendHealth('not-a-url', 100), false, '非法 URL 必须判失败');
  ok('checkBackendHealth：非法 baseUrl → false（不抛异常）');

  // readBackendInfo：比 bool 多出 service / data_root，供 startBackend 做严格复用判定。
  const detailed = await api.readBackendInfo(healthy.baseUrl, 800);
  assert.equal(detailed.ok, true, JSON.stringify(detailed));
  assert.equal(detailed.service, 'opc-agent-backend');
  assert.equal(detailed.status, 200);
  assert.equal(detailed.data_root, undefined, '桩没上报 data_root 时应为 undefined（未知）');
  ok('readBackendInfo：返回 ok/service/status，data_root 缺失时为 undefined');
}

/**
 * 复用门槛（P1 核心）：200 + ok:true 不再等于「可复用」。
 * 必须 service === 'opc-agent-backend'，且 health 上报的 data_root 与期望一致（缺失按未知放行）。
 */
async function runStrictReuse(api) {
  const dataRoot = path.join(tempRoot, 'data-strict');

  // a) 别的 200 服务（没有 service 标识）：既不能算健康，也不能被复用/被当成后端启动。
  const foreign = await startHealthStub('custom', { ok: true, version: 'someone-else' });
  assert.equal(await api.checkBackendHealth(foreign.baseUrl, 800), false, '无 service 标识的 200 服务不能算健康');
  const foreignReuse = await api.startBackend({ baseUrl: foreign.baseUrl, dataRoot, backendExe });
  assert.equal(foreignReuse.spawned, false, `别的 200 服务不得被当后端复用：${JSON.stringify(foreignReuse)}`);
  assert.equal(foreignReuse.pid, undefined, '拒绝复用时不得带 pid（即没有 spawn）');
  assert.match(String(foreignReuse.reason ?? ''), /不是 opc-agent-backend|没有 service/, `原因需说明不是本服务：${foreignReuse.reason}`);
  ok(`startBackend：别的 200 服务（无 service）不被复用、不 spawn（${String(foreignReuse.reason).slice(0, 90)}…）`);

  // b) service 不同（另一个有名有姓的本地服务）。
  const other = await startHealthStub('custom', { ok: true, service: 'some-other-service', version: '1.0.0' });
  assert.equal(await api.checkBackendHealth(other.baseUrl, 800), false, 'service 不同不能算健康');
  const otherReuse = await api.startBackend({ baseUrl: other.baseUrl, dataRoot, backendExe });
  assert.equal(otherReuse.spawned, false, 'service 不同不得复用');
  assert.equal(otherReuse.pid, undefined, 'service 不同时不得 spawn');
  assert.match(String(otherReuse.reason ?? ''), /some-other-service/, `原因需指出实际 service：${otherReuse.reason}`);
  ok(`startBackend：service 不同（some-other-service）不被复用、不 spawn（${String(otherReuse.reason).slice(0, 90)}…）`);

  // c) data_root 不一致：明确拒绝，且不 spawn（这是"安装版静默复用开发版 app/data"的防线）。
  const foreignRoot = path.join(tempRoot, 'another-data-root');
  const mismatched = await startHealthStub('custom', {
    ok: true, service: 'opc-agent-backend', version: 'smoke', data_root: foreignRoot,
  });
  const mismatchedReuse = await api.startBackend({ baseUrl: mismatched.baseUrl, dataRoot, backendExe });
  assert.equal(mismatchedReuse.spawned, false, `data_root 不一致不得复用：${JSON.stringify(mismatchedReuse)}`);
  assert.equal(mismatchedReuse.pid, undefined, 'data_root 不一致时也不得 spawn（避免两个后端抢同一端口）');
  const mismatchReason = String(mismatchedReuse.reason ?? '');
  assert.match(mismatchReason, /数据根/, `原因需说明数据根不一致：${mismatchReason}`);
  assert.match(mismatchReason, /another-data-root/, `原因需列出实际数据根：${mismatchReason}`);
  // 拒绝复用不等于去杀别人的进程：桩必须还活着。
  const stillAlive = await fetch(`${mismatched.baseUrl}/api/health`, { signal: AbortSignal.timeout(2_000) })
    .then((r) => r.ok).catch(() => false);
  assert.equal(stillAlive, true, '拒绝复用的分支不得终止占用端口的既有后端');
  ok(`startBackend：data_root 不一致（${foreignRoot}）→ 不复用、不 spawn、不动既有进程`);

  // d) data_root 一致：正常复用（严格判定不能把合法复用一起挡掉）。
  const matched = await startHealthStub('custom', {
    ok: true, service: 'opc-agent-backend', version: 'smoke', data_root: dataRoot,
  });
  const matchedReuse = await api.startBackend({ baseUrl: matched.baseUrl, dataRoot, backendExe });
  assert.equal(matchedReuse.spawned, false, '同一数据根的健康后端应复用');
  assert.match(String(matchedReuse.reason ?? ''), /复用/, `原因需说明复用：${matchedReuse.reason}`);
  ok('startBackend：service 相同且 data_root 一致 → 复用（spawned:false）');
}

/** 并发调用同一个端口：只能起一个后端，且两个调用方都拿得到可用的 stop 句柄。 */
async function runConcurrentStart(api) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataRoot = path.join(tempRoot, 'data-concurrent');

  const [a, b] = await Promise.all([
    api.startBackend({ baseUrl, dataRoot, backendExe }),
    api.startBackend({ baseUrl, dataRoot, backendExe }),
  ]);
  track(a);
  track(b);
  assert.equal(a.spawned, true, `并发里的第一个必须真正启动后端：${a.reason ?? ''}`);
  assert.equal(b.spawned, true, `并发里的第二个必须共享同一份结果（不是失败的败者）：${b.reason ?? ''}`);
  assert.equal(a.pid, b.pid, `并发调用只能起一个后端，实际 pid ${a.pid} vs ${b.pid}`);
  assert.equal(await api.checkBackendHealth(baseUrl, 2_000), true, '并发启动后 health 必须通过');
  ok(`并发 startBackend×2：只起一个后端（pid=${a.pid}），两个调用方共享同一句柄`);

  // 用"败者"那份结果的 stop 回收：句柄没丢才停得掉。
  await b.stop();
  await waitUntil(() => !pidAlive(a.pid), 15_000, `并发启动的 PID ${a.pid} 退出`);
  await waitUntil(() => portIsFree(port), 15_000, `并发启动的端口 ${port} 释放`);
  ok('并发 startBackend×2：任一结果的 stop() 都能整树回收（无孤儿、无丢失句柄）');
}

/** 失败后重试：失败结果不得污染下一次调用（主进程的失败自愈依赖这一点）。 */
async function runRetryAfterFailure(api) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataRoot = path.join(tempRoot, 'data-retry');
  const missingExe = path.join(tempRoot, 'not-there', 'opc-agent-backend.exe');

  const failed = await api.startBackend({ baseUrl, dataRoot, backendExe: missingExe });
  assert.equal(failed.spawned, false, 'exe 不存在时必须失败');
  assert.equal(failed.pid, undefined);
  assert.match(String(failed.reason ?? ''), /不存在/, `原因需说明 exe 缺失：${failed.reason}`);
  assert.equal(await portIsFree(port), true, '失败分支不得留下监听进程');
  ok(`startBackend：exe 缺失 → spawned:false（${String(failed.reason).slice(0, 80)}…）`);

  const retried = track(await api.startBackend({ baseUrl, dataRoot, backendExe }));
  assert.equal(retried.spawned, true, `失败后重试必须能成功（单飞锁要释放）：${retried.reason ?? ''}`);
  assert.equal(await api.checkBackendHealth(baseUrl, 2_000), true, '重试成功后 health 必须通过');
  await retried.stop();
  await waitUntil(() => !pidAlive(retried.pid), 15_000, `重试启动的 PID ${retried.pid} 退出`);
  await waitUntil(() => portIsFree(port), 15_000, `重试启动的端口 ${port} 释放`);
  ok(`startBackend：失败后重试成功（pid=${retried.pid}），并能正常回收`);
}

async function runRealBackend(api) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  // 故意不预建目录：能落库即证明 OPC_DATA_DIR 真被注入并生效。
  const dataRoot = path.join(tempRoot, 'data-real');

  log(`真实 exe 启动：${backendExe}；port=${port}；dataRoot=${dataRoot}`);
  const startedAt = Date.now();
  const first = track(await api.startBackend({ baseUrl, dataRoot, backendExe }));
  assert.equal(first.spawned, true, `应真正拉起后端；reason=${first.reason ?? ''}`);
  assert.equal(typeof first.pid, 'number', 'spawned:true 必须带 pid');
  assert.equal(first.baseUrl, baseUrl);
  ok(`startBackend：spawned:true，pid=${first.pid}，baseUrl=${first.baseUrl}（${Date.now() - startedAt}ms 就绪）`);

  assert.equal(await api.checkBackendHealth(baseUrl, 2_000), true, 'spawn 后 health 必须通过');
  const healthResponse = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2_000) });
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.ok, true);
  assert.equal(health.service, 'opc-agent-backend');
  ok('startBackend：spawn 后 /api/health 通过（service=opc-agent-backend）');

  await waitUntil(() => fs.existsSync(path.join(dataRoot, 'opc-agent.db')), 10_000, 'dataRoot/opc-agent.db');
  ok(`startBackend：数据落到传入 dataRoot（${dataRoot}\\opc-agent.db）`);

  // 复用：已在跑时再调一次，必须 spawned:false，绝不第二个进程。
  const second = track(await api.startBackend({ baseUrl, dataRoot, backendExe }));
  assert.equal(second.spawned, false, '已有健康后端时必须复用，不得再 spawn');
  assert.equal(second.pid, undefined, '复用分支不应带 pid');
  assert.match(String(second.reason ?? ''), /复用/, `复用原因应说明复用：${second.reason}`);
  ok(`startBackend：已有健康后端 → spawned:false（${second.reason}）`);

  await second.stop();
  assert.equal(await api.checkBackendHealth(baseUrl, 2_000), true, '复用分支的 stop() 必须是空操作');
  assert.equal(pidAlive(first.pid), true, '复用分支的 stop() 不得终止已有进程');
  ok('startBackend：复用结果的 stop() 为空操作，已有后端仍存活');

  // 停止：进程退出 + 端口释放。
  await first.stop();
  await waitUntil(() => !pidAlive(first.pid), 15_000, `PID ${first.pid} 退出`);
  await waitUntil(() => portIsFree(port), 15_000, `端口 ${port} 释放`);
  assert.equal(await api.checkBackendHealth(baseUrl, 500), false, 'stop 后 health 必须失败');
  ok(`stop()：PID ${first.pid} 已退出、端口 ${port} 已释放、health 已不可用`);

  await first.stop();
  await first.stop();
  ok('stop()：重复调用幂等（不抛错）');

  // 端口释放后可再次拉起（同端口复用链路正确）。
  const third = track(await api.startBackend({ baseUrl, dataRoot, backendExe }));
  assert.equal(third.spawned, true, `端口释放后应能再次拉起；reason=${third.reason ?? ''}`);
  assert.equal(await api.checkBackendHealth(baseUrl, 2_000), true);
  ok(`startBackend：端口 ${port} 释放后可再次拉起（pid=${third.pid}）`);
  await third.stop();
  await waitUntil(() => !pidAlive(third.pid), 15_000, `PID ${third.pid} 退出`);
  await waitUntil(() => portIsFree(port), 15_000, `端口 ${port} 二次释放`);
  ok('stop()：第二次拉起也能整树回收，端口再次释放');
}

async function runPortOccupied(api) {
  // 用“只收不回”的桩占住端口：health 永不通过，后端也无法 bind。
  const squatter = await startHealthStub('hang');
  const result = track(await api.startBackend({
    baseUrl: squatter.baseUrl,
    dataRoot: path.join(tempRoot, 'data-occupied'),
    backendExe,
    waitMs: 25_000,
  }));
  assert.equal(result.spawned, false, `端口被占用时不得报成功；reason=${result.reason ?? ''}`);
  const reason = String(result.reason ?? '');
  assert.match(reason, /已被占用|已退出|EADDRINUSE|超时/, `原因需说明占用/退出：${reason}`);
  ok(`startBackend：端口被非后端进程占用 → spawned:false（${reason.slice(0, 140)}）`);

  // 占用者不是本次 spawn 的进程，stop() 不得误杀它。
  const healthBefore = await fetch(`http://127.0.0.1:${squatter.port}/api/health`, { signal: AbortSignal.timeout(200) })
    .then(() => 'responded').catch(() => 'hang');
  await result.stop();
  const healthAfter = await fetch(`http://127.0.0.1:${squatter.port}/api/health`, { signal: AbortSignal.timeout(200) })
    .then(() => 'responded').catch(() => 'hang');
  assert.equal(healthBefore, healthAfter, '失败分支的 stop() 不能影响占用端口的其他进程');
  ok('startBackend：失败分支 stop() 不误杀非本次启动的占用进程');
}

async function runNoSpawnBranches(api) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataRoot = path.join(tempRoot, 'data-skip');

  process.env.OPC_SKIP_BACKEND_SPAWN = '1';
  try {
    const skipped = track(await api.startBackend({ baseUrl, dataRoot, backendExe }));
    assert.equal(skipped.spawned, false, 'OPC_SKIP_BACKEND_SPAWN=1 不得 spawn');
    assert.match(String(skipped.reason ?? ''), /OPC_SKIP_BACKEND_SPAWN/, `原因需说明跳过：${skipped.reason}`);
    assert.equal(await portIsFree(port), true, '跳过分支不得留下监听进程');
    assert.equal(fs.existsSync(dataRoot), false, '跳过分支不得创建数据目录');
    ok(`OPC_SKIP_BACKEND_SPAWN=1：spawned:false，端口 ${port} 仍空闲，未创建数据目录`);
  } finally {
    delete process.env.OPC_SKIP_BACKEND_SPAWN;
  }

  process.env.OPC_BACKEND_URL = baseUrl;
  try {
    const explicit = track(await api.startBackend({ baseUrl, dataRoot, backendExe }));
    assert.equal(explicit.spawned, false, '显式 OPC_BACKEND_URL 时只检查不 spawn');
    assert.match(String(explicit.reason ?? ''), /OPC_BACKEND_URL/, `原因需说明显式地址：${explicit.reason}`);
    assert.equal(await portIsFree(port), true, '显式地址分支不得留下监听进程');
    ok('显式 OPC_BACKEND_URL：spawned:false（只检查不 spawn）');
  } finally {
    delete process.env.OPC_BACKEND_URL;
  }

  // 开发态：纯 Node / electron .（defaultApp）都不是打包态，不应由前端擅自起后端。
  const dev = track(await api.startBackend({ baseUrl, dataRoot }));
  assert.equal(dev.spawned, false, '开发态且后端不在线时不得 spawn');
  assert.match(String(dev.reason ?? ''), /开发态/, `原因需说明开发态：${dev.reason}`);
  assert.equal(await portIsFree(port), true, '开发态分支不得留下监听进程');
  ok(`开发态（非安装包、未传 backendExe）：spawned:false（${dev.reason}）`);
}

async function cleanup() {
  for (const result of launched) {
    try { await result.stop?.(); } catch { /* 已退出 */ }
  }
  for (const stub of stubs) {
    try { await stub.close(); } catch { /* 已关闭 */ }
  }
  let residue = 0;
  for (const pid of startedPids) {
    if (pidAlive(pid)) {
      killTree(pid);
      await sleep(300);
    }
    if (pidAlive(pid)) {
      residue += 1;
      console.error(`[launcher-smoke] 残留进程 PID=${pid}`);
    }
  }
  if (residue > 0) throw new Error(`仍有 ${residue} 个后端进程未退出`);
  console.log(`[launcher-smoke] 清理完成：本次启动的 ${startedPids.size} 个后端 PID 全部退出`);
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch (err) {
    console.warn(`[launcher-smoke] 临时目录未能删除（不影响结论）：${err.message}`);
  }
}

async function main() {
  if (!fs.existsSync(backendExe)) {
    console.error(`[launcher-smoke] 失败：找不到后端 exe ${backendExe}`);
    console.error('[launcher-smoke] 请先运行 npm run pack:backend-exe，再执行 node scripts/smoke-launcher.mjs');
    process.exitCode = 1;
    return;
  }

  // 让结果可复现：清掉可能改变分支判断的外部环境变量，结束后恢复。
  const savedEnv = new Map();
  for (const key of ['OPC_SKIP_BACKEND_SPAWN', 'OPC_BACKEND_URL']) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }

  const api = await loadLauncher();
  assert.equal(typeof api.checkBackendHealth, 'function', 'backend-launcher 必须导出 checkBackendHealth');
  assert.equal(typeof api.readBackendInfo, 'function', 'backend-launcher 必须导出 readBackendInfo');
  assert.equal(typeof api.startBackend, 'function', 'backend-launcher 必须导出 startBackend');
  ok('backend-launcher 导出 checkBackendHealth / readBackendInfo / startBackend');

  try {
    await runCheckBackendHealth(api);
    await runStrictReuse(api);
    await runRealBackend(api);
    await runPortOccupied(api);
    await runConcurrentStart(api);
    await runRetryAfterFailure(api);
    await runNoSpawnBranches(api);
  } finally {
    try {
      await cleanup();
    } finally {
      for (const [key, value] of savedEnv) {
        if (value !== undefined) process.env[key] = value;
      }
    }
  }
}

try {
  await main();
  if (process.exitCode) throw new Error('smoke 失败（见上）');
  console.log(`[launcher-smoke] PASS：${passed} 项真实检查全部通过`);
} catch (err) {
  process.exitCode = 1;
  console.error(`[launcher-smoke] FAIL：${err?.stack ?? err}`);
}
