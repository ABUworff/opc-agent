/**
 * 前端真实启动验收（真实 Electron + CDP，不是源码文本断言）。
 *
 * 覆盖：
 *  1. 静态 build 后 Electron loadFile 启动（页面 URL 必须是 file://，不是 dev server），
 *     preload 桥接与后端 health 真正连通，demo UI 正常渲染。
 *  2. 15 秒定时刷新重建列表时，正在填写的打回理由与焦点不丢。
 *  3. 复核列表、打回动作反馈可用；反馈不写进审核摘要。
 *  4. 打开/定位失败反馈独立于审核摘要。
 *  5. audit 失败不隐藏 reviews；reviews 失败不清空已有列表。
 *  6. 刷新按钮同时刷新 health（面板连接状态跟随后端真实状态）。
 *  7. preload 对非 JSON 响应与超时给出可理解反馈；200 零字节响应同样归类
 *     E_BRIDGE_NOT_JSON（空响应），health/reviews/audit 不得把 null 当成功。
 *  8. contextBridge 结构化 rejection：直接调用一个 404 API，renderer 侧
 *     必须拿到 code=E_SESSION_NOT_FOUND 与 status=404，而不是只剩 message。
 *  9. 连接被掐断时给出可理解反馈，且列表保留。
 * 10. 切换视图前面板高度重算；切换前 Page.bringToFront 并确认 document.visibilityState=visible，
 *     hidden 文档不应触发 View Transition 异常（全程零异常断言不放宽）。
 * 11. dev.mjs 冷启动：后端就绪后构建并拉起 Electron，且不再向任何 renderer 端口注入地址。
 * 12. 主窗消息页主体接真实数据（/api/sessions | /api/artifacts | /api/reviews）：默认打开最近会话、
 *     左栏有会话条目、产物卡片带复核状态；有数据时主区不再出现空态文案；产物卡片数必须等于
 *     /api/artifacts 对该 session 返回的产物条数（接口数与 DOM 数直接比，条目也要一一对应）；
 *     点开另一个会话显示它自己的产物/空态；加载中 / 请求失败 / 后端未连三种状态各用一段文案，不能是同一句。
 *
 * 隔离要求：独立 dataRoot、后端端口、CDP 端口与 Electron profile；不写主检出 app/data。
 * 故障注入用本地代理制造真实 HTTP 故障（500 / 非 JSON / 慢响应 / 越界路径），
 * 不修改也不 stub renderer 侧的 window.opc。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const frontendRoot = path.join(appRoot, 'packages/frontend');
const node = process.execPath;
const electronExe = path.join(appRoot, 'node_modules/electron/dist/electron.exe');
const REQUEST_TIMEOUT_MS = 3000;

let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function readReqBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

async function req(base, pathname, init) {
  const res = await fetch(`${base}${pathname}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, text };
}

async function waitFor(label, fn, timeout = 15_000, interval = 200) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) { last = err; }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}（最后一次：${last instanceof Error ? last.message : JSON.stringify(last)}）`);
}

async function waitHealth(base, child, logRef, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`后端提前退出：\n${logRef.text.slice(-4000)}`);
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (r.status === 200) return;
    } catch { /* 继续等 */ }
    await sleep(300);
  }
  throw new Error(`等待后端健康检查超时：\n${logRef.text.slice(-4000)}`);
}

/** 隔离后端：独立 dataRoot / 端口，不碰主检出 app/data。 */
async function startBackend({ dataDir, port }) {
  const logRef = { text: '' };
  const child = spawn(node, ['--import', 'tsx', path.join(appRoot, 'packages/backend/src/index.ts')], {
    cwd: appRoot,
    env: {
      ...process.env,
      OPC_PORT: String(port),
      OPC_HOST: '127.0.0.1',
      OPC_DATA_DIR: dataDir,
      OPC_CU_BINARY: path.join(dataDir, 'no-cu-here'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const consume = (chunk) => { logRef.text = (logRef.text + chunk.toString()).slice(-60_000); };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  const base = `http://127.0.0.1:${port}`;
  await waitHealth(base, child, logRef);
  return {
    base, child, logRef,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      if (process.platform === 'win32') spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else child.kill('SIGTERM');
      setTimeout(resolve, 8000);
    }),
  };
}

/** 故障代理：所有请求真实转发到后端，按 mode 制造真实 HTTP 故障。 */
async function startFaultProxy(upstream) {
  const state = { mode: 'ok', slowMs: 5000, hits: 0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/__ctl') {
      const body = JSON.parse((await readReqBody(req)) || '{}');
      if (body.mode) state.mode = body.mode;
      if (body.slowMs) state.slowMs = body.slowMs;
      state.hits = 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: state.mode }));
      return;
    }
    state.hits++;
    const raw = await readReqBody(req);
    const mode = state.mode;
    const send = (status, contentType, text) => {
      res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(text);
    };
    if (mode === 'audit500' && url.pathname === '/api/audit') {
      send(500, 'application/json', JSON.stringify({ error: { code: 'E_TEST_AUDIT_DOWN', message: '审核存储不可用' } }));
      return;
    }
    if (mode === 'health500' && url.pathname === '/api/health') {
      send(503, 'application/json', JSON.stringify({ error: { code: 'E_TEST_HEALTH_DOWN', message: 'health 探针失败' } }));
      return;
    }
    if (mode === 'reviewsHtml' && url.pathname === '/api/reviews') {
      send(200, 'text/html; charset=utf-8', '<html><body>gateway ok</body></html>');
      return;
    }
    if (mode === 'emptyBody' && ['/api/health', '/api/reviews', '/api/audit'].includes(url.pathname)) {
      // 真实 HTTP 200 但零字节 body：renderer 不得把 null 当成功
      send(200, 'application/json', '');
      return;
    }
    if (mode === 'dropAudit' && url.pathname === '/api/audit') {
      // 直接掐断连接：fetch 抛网络错误，而不是超时或 HTTP 错误
      req.socket.destroy();
      return;
    }
    // 主窗主体（真实数据）三态断言用：慢响应 / 会话列表 5xx / 会话列表连不上 / 5xx + 探针也不通
    if (mode === 'sessions500' && url.pathname === '/api/sessions') {
      send(500, 'application/json', JSON.stringify({ error: { code: 'E_TEST_SESSIONS_DOWN', message: '会话存储不可用' } }));
      return;
    }
    if (mode === 'sessionsDown' && url.pathname === '/api/sessions') {
      // 后端整个没起来的样子：连接直接被掐断
      req.socket.destroy();
      return;
    }
    if (mode === 'sessions500HealthDown') {
      if (url.pathname === '/api/health') { req.socket.destroy(); return; }
      if (url.pathname === '/api/sessions') {
        send(500, 'application/json', JSON.stringify({ error: { code: 'E_TEST_SESSIONS_DOWN', message: '会话存储不可用' } }));
        return;
      }
    }
    // 慢到能被看见「加载中」，但必须短于桥接超时（冒烟里 OPC_REQUEST_TIMEOUT_MS=3000）
    if (mode === 'slowSessions' && url.pathname === '/api/sessions') await sleep(1500);
    if (mode === 'slowAudit' && url.pathname === '/api/audit') await sleep(state.slowMs);
    try {
      const upstreamRes = await fetch(`${upstream}${url.pathname}${url.search}`, {
        method: req.method,
        headers: { 'content-type': req.headers['content-type'] || 'application/json' },
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : raw,
        signal: AbortSignal.timeout(20_000),
      });
      let text = await upstreamRes.text();
      const contentType = upstreamRes.headers.get('content-type') || 'application/json';
      if (mode === 'fakePath' && url.pathname === '/api/reviews' && upstreamRes.ok) {
        const parsed = JSON.parse(text);
        parsed.reviews = (parsed.reviews || []).map((r) => ({ ...r, review_path: 'C:\\Windows\\win.ini' }));
        text = JSON.stringify(parsed);
      }
      send(upstreamRes.status, contentType, text);
    } catch (err) {
      send(502, 'text/plain; charset=utf-8', `proxy error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return {
    base: `http://127.0.0.1:${port}`,
    async setMode(mode) { await req(`http://127.0.0.1:${port}`, '/__ctl', { method: 'POST', body: JSON.stringify({ mode }) }); },
    hits: () => state.hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 最小 CDP 客户端：Node 22+ 自带 WebSocket。 */
class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    this.done = false;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${msg.error.message}${msg.error.data ? `: ${msg.error.data}` : ''}`));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) this.events.push(msg);
    };
    ws.onclose = () => { this.done = true; };
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`CDP WebSocket 连接失败：${wsUrl}`));
    });
    const client = new CdpClient(ws);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    return client;
  }

  send(method, params = {}) {
    if (this.done) return Promise.reject(new Error('CDP 已断开'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (result.exceptionDetails) {
      const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`页面脚本异常：${desc}`);
    }
    return result.result.value;
  }

  consoleErrors() {
    const out = [];
    for (const ev of this.events) {
      if (ev.method === 'Runtime.exceptionThrown') {
        out.push(ev.params.exceptionDetails?.exception?.description || ev.params.exceptionDetails?.text || 'exception');
      } else if (ev.method === 'Runtime.consoleAPICalled' && ev.params.type === 'error') {
        out.push((ev.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
      }
    }
    return out;
  }

  close() { this.ws.close(); }
}

async function findPageTarget(cdpPort, timeout = 40_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && /index\.html/.test(t.url ?? ''));
        if (page && page.webSocketDebuggerUrl) return page;
      }
    } catch { /* 继续等 */ }
    await sleep(300);
  }
  throw new Error('等待 Electron 页面 CDP target 超时（Electron 可能未启动或远程调试未开启）');
}

function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve();
    if (process.platform === 'win32') {
      spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
        .once('exit', () => resolve());
      setTimeout(resolve, 8000);
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
      resolve();
    }
  });
}

async function main() {
  console.log('[frontend smoke] 开始');
  assert.ok(fs.existsSync(electronExe), `Electron 不存在：${electronExe}`);

  // ---------- 0. 真实静态构建 ----------
  const build = spawnSync(node, [path.join(appRoot, 'scripts/build-frontend.mjs')], {
    cwd: appRoot, stdio: 'inherit', env: process.env,
  });
  assert.equal(build.status, 0, '前端静态构建失败');
  const rendererHtml = path.join(frontendRoot, '.vite/renderer/opc-agent-renderer/index.html');
  assert.ok(fs.existsSync(rendererHtml), '静态构建应产出 renderer index.html');
  assert.ok(fs.statSync(path.join(frontendRoot, '.vite/build/main.cjs')).size > 1000, 'main.cjs 构建结果异常');
  assert.ok(fs.statSync(path.join(frontendRoot, '.vite/build/preload.cjs')).size > 1000, 'preload.cjs 构建结果异常');
  ok('esbuild 静态构建产出 .vite（main/preload/renderer）');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-ui7-smoke-'));
  const dataDir = path.join(root, 'data');
  const profileDir = path.join(root, 'electron-profile');
  const devDataDir = path.join(root, 'dev-data');
  const devProfileDir = path.join(root, 'dev-electron-profile');
  for (const dir of [dataDir, profileDir, devDataDir, devProfileDir]) fs.mkdirSync(dir, { recursive: true });

  let backend = null;
  let proxy = null;
  let electron = null;
  let cdp = null;
  let devChild = null;
  let probeServer = null;
  const electronLog = { text: '' };

  try {
    // ---------- 1. 隔离后端 + 两个 pending 复核 ----------
    const backendPort = await freePort();
    backend = await startBackend({ dataDir, port: backendPort });
    const tenant = 'local';
    const inbound = await req(backend.base, '/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: tenant, kind: 'lead.inbound', actor: 'customer',
        payload: { name: 'UI7 启动验收', channel: '小红书', intent: '验证前端启动与刷新', source: 'inbound' },
      }),
    });
    assert.equal(inbound.status, 201, JSON.stringify(inbound.body));
    const sid = inbound.body.session_id;
    const second = await req(backend.base, '/api/events', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: tenant, session_id: sid, kind: 'lead.inbound', actor: 'customer',
        payload: { name: 'UI7 刷新验收', channel: '即刻', intent: '验证刷新不丢草稿', source: 'inbound' },
      }),
    });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const seeded = await waitFor('种子复核就位', async () => {
      const r = await req(backend.base, `/api/reviews?session_id=${sid}&tenant_id=${tenant}`);
      return r.body.reviews?.length >= 2 ? r.body.reviews : null;
    }, 20_000);
    assert.equal(seeded.length, 2, '需要两条 pending 复核才能验证列表重建');
    assert.ok(seeded.every((r) => r.status === 'pending'));
    ok('隔离后端跑出完整链，同一 session 有 2 条 pending 复核');

    // ---------- 2. 故障代理 + 真实 Electron 启动 ----------
    proxy = await startFaultProxy(backend.base);
    const cdpPort = await freePort();
    const env = {
      ...process.env,
      OPC_BACKEND_URL: proxy.base,
      OPC_DATA_DIR: dataDir,
      OPC_REQUEST_TIMEOUT_MS: String(REQUEST_TIMEOUT_MS),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    electron = spawn(electronExe, [
      frontendRoot,
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      // 验收窗口可能被其他窗口遮挡：Windows 的遮挡计算会把 document 判为 hidden，
      // 让 View Transition 被中断，标准 smoke 就会偶发失败。关掉后台化/遮挡判定，
      // 使 Page.bringToFront 后 document.visibilityState 真的是 visible。
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--disable-features=CalculateNativeWinOcclusion',
    ], { cwd: appRoot, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const consume = (chunk) => { electronLog.text = (electronLog.text + chunk.toString()).slice(-40_000); };
    electron.stdout.on('data', consume);
    electron.stderr.on('data', consume);

    const target = await findPageTarget(cdpPort);
    cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
    ok('真实 Electron 已启动，CDP 已连到页面');

    // ---------- 3. 静态启动：file:// + 桥接 + health + UI ----------
    const loadedUrl = await cdp.eval('location.href');
    assert.match(loadedUrl, /^file:\/\/\/.*\.vite\/renderer\/opc-agent-renderer\/index\.html(#.*)?$/i, `必须 loadFile 静态页面，实际 ${loadedUrl}`);
    assert.equal(new URL(loadedUrl).port, '', '不得连接任何 dev server 端口');
    ok('页面来自静态 build（file:// …/.vite/renderer/opc-agent-renderer/index.html）');

    const bridge = await cdp.eval(`(() => {
      const keys = ['health','reviews','audit','decideReview','openPath','revealPath','latestSession','injectLead','resume'];
      return { has: !!window.opc, missing: keys.filter((k) => typeof window.opc?.[k] !== 'function') };
    })()`);
    assert.equal(bridge.has, true, 'preload 未暴露 window.opc');
    assert.deepEqual(bridge.missing, [], `桥接缺少方法：${bridge.missing}`);
    const health = await cdp.eval('window.opc.health().then((h) => ({ ok: h.ok, version: h.version }))');
    assert.equal(health.ok, true);
    assert.match(health.version, /^\d+\.\d+\.\d+$/);
    ok('preload 桥接完整，health 真实连通（v' + health.version + '）');

    // ---------- 3.1 结构化 rejection：contextBridge 不能只留下 message ----------
    const rejection = await cdp.eval(`window.opc.reviews('00000000-0000-0000-0000-000000000000', 'local').then(
      () => ({ resolved: true }),
      (e) => ({ resolved: false, message: String(e && e.message), code: e && e.code, status: e && e.status, name: e && e.name })
    )`);
    assert.equal(rejection.resolved, false, '不存在的 session 应 reject');
    assert.equal(rejection.code, 'E_SESSION_NOT_FOUND', `renderer 侧应保留后端错误码，实际 ${JSON.stringify(rejection)}`);
    assert.equal(rejection.status, 404, `renderer 侧应保留 HTTP 状态，实际 ${JSON.stringify(rejection)}`);
    assert.match(rejection.message, /E_SESSION_NOT_FOUND/);
    assert.match(rejection.message, /HTTP 404/);
    ok('404 API 的 rejection 跨 contextBridge 保留 code=E_SESSION_NOT_FOUND、status=404，message 仍可读');

    // ---------- 3.2 200 零字节响应不得当成功 ----------
    await proxy.setMode('emptyBody');
    const empty = await cdp.eval(`(async () => {
      const calls = {
        health: () => window.opc.health(),
        reviews: () => window.opc.reviews('00000000-0000-0000-0000-000000000000', 'local'),
        audit: () => window.opc.audit('00000000-0000-0000-0000-000000000000', 'local'),
      };
      const out = {};
      for (const [name, fn] of Object.entries(calls)) {
        try { out[name] = { resolved: true, value: await fn() }; }
        catch (e) { out[name] = { resolved: false, message: String(e && e.message), code: e && e.code, status: e && e.status }; }
      }
      return out;
    })()`);
    for (const name of ['health', 'reviews', 'audit']) {
      assert.equal(empty[name].resolved, false, `${name} 把 200 零字节响应当成了成功：${JSON.stringify(empty[name])}`);
      assert.equal(empty[name].code, 'E_BRIDGE_NOT_JSON', `${name} 错误码不符：${JSON.stringify(empty[name])}`);
      assert.equal(empty[name].status, 200, `${name} 应保留 HTTP 200：${JSON.stringify(empty[name])}`);
      assert.match(empty[name].message, /空响应/, `${name} 提示应说明空响应：${JSON.stringify(empty[name])}`);
    }
    await proxy.setMode('ok');
    ok('200 零字节响应：health/reviews/audit 全部 reject E_BRIDGE_NOT_JSON（status=200、提示空响应）');

    await waitFor('demo UI 渲染', () => cdp.eval(`document.querySelectorAll('#railNav .ib').length >= 4`));
    assert.equal(await cdp.eval(`document.title`), 'OWNER');
    ok('demo UI（导航/会话/主区）在真实窗口内渲染');

    await waitFor('session 自动恢复', async () => {
      const text = await cdp.eval(`document.getElementById('opc-sid').textContent`);
      return /^[0-9a-f-]{36}$/.test(text) ? text : null;
    }, 20_000);
    assert.equal(await cdp.eval(`document.getElementById('opc-sid').textContent`), sid, '应自动选中最近一个 session');
    ok('真实工作区自动恢复最近 session');

    // ---------- 3.3 主窗主体接真实数据：左栏会话条目 + 产物卡片 + 复核状态 ----------
    const stateOf = () => cdp.eval(`(() => {
      const el = document.querySelector('#stream [data-live]');
      return el ? { kind: el.dataset.live, text: el.textContent.replace(/\\s+/g, ' ').trim() } : null;
    })()`);
    const cardsOf = () => cdp.eval(`document.querySelectorAll('#stream [data-live-card]').length`);
    const cardNamesOf = () => cdp.eval(`Array.from(document.querySelectorAll('#stream [data-live-card]')).map((el) => el.getAttribute('data-live-card')).sort()`);
    const apiBase = (p) => String(p || '').split(/[\\/]/).pop();
    // 3.1/3.2 故意制造过 200 空响应，启动那一刻的读取可能正好落在故障窗口里：先让主区重读一次再断言
    await cdp.eval(`document.querySelector('#chatHead [data-act="live-reload"]').click()`);
    const liveMain = await waitFor('主区真实数据就位', async () => {
      const snap = await cdp.eval(`(() => {
        const st = document.getElementById('stream');
        const row = document.querySelector('#rows [data-live-sid].on');
        return {
          rows: document.querySelectorAll('#rows [data-live-sid]').length,
          selected: row ? row.getAttribute('data-live-sid') : '',
          cards: st.querySelectorAll('[data-live-card]').length,
          text: st.textContent.replace(/\\s+/g, ' ').trim(),
          head: document.getElementById('chatHead').textContent.replace(/\\s+/g, ' ').trim(),
        };
      })()`);
      return snap.cards >= 1 && snap.selected ? snap : null;
    }, 25_000);
    assert.ok(liveMain.rows >= 1, `左栏没有真实会话条目：${JSON.stringify(liveMain)}`);
    assert.equal(liveMain.selected, sid, `主区应默认打开最近的真实 session：${JSON.stringify(liveMain)}`);
    assert.equal(liveMain.text.includes('还没有内容'), false, `有数据时主区仍出现空态文案：${liveMain.text}`);
    assert.match(liveMain.text, /待复核|已批准|已打回/, `没有展示复核状态：${liveMain.text}`);
    ok(`主窗主体默认打开最近会话（左栏 ${liveMain.rows} 条、产物卡片 ${liveMain.cards} 张、带复核状态、无空态文案）`);

    // ---------- 3.3b 卡片数必须等于 /api/artifacts 对该 session 返回的产物条数（接口与 DOM 两个数直接比） ----------
    const artApi = await req(backend.base, `/api/artifacts?session_id=${sid}&tenant_id=${tenant}`);
    assert.equal(artApi.status, 200, `/api/artifacts 不是 200：${JSON.stringify(artApi.body).slice(0, 300)}`);
    const apiFiles = (artApi.body.result && artApi.body.result.manifest && artApi.body.result.manifest.files) || [];
    assert.ok(apiFiles.length >= 1, `种子会话的 /api/artifacts 没有产物，这条断言会变成空比较：${JSON.stringify(artApi.body).slice(0, 300)}`);
    const domCount = await cardsOf();
    assert.equal(domCount, apiFiles.length, `主体产物卡片 ${domCount} 张 ≠ /api/artifacts 返回 ${apiFiles.length} 条产物`);
    const apiNames = apiFiles.map((f) => apiBase(f.path)).sort();
    assert.deepEqual(await cardNamesOf(), apiNames, '产物卡片的具体条目与 /api/artifacts 的清单不是一一对应');
    ok(`产物卡片数与 /api/artifacts 一致：接口 ${apiFiles.length} 条 / DOM ${domCount} 张，条目也一一对应`);

    // ---------- 3.4 点开另一个会话：该 session 自己的产物；没产物才出该会话的空态 ----------
    const blank = await req(backend.base, '/api/sessions', { method: 'POST', body: JSON.stringify({ tenant_id: tenant }) });
    assert.equal(blank.status, 201, `建空会话失败：${JSON.stringify(blank.body)}`);
    const blankSid = blank.body.session_id;
    await cdp.eval(`document.querySelector('#chatHead [data-act="live-reload"]').click()`);
    await waitFor('左栏出现两条真实会话', () => cdp.eval(`document.querySelectorAll('#rows [data-live-sid]').length === 2`), 20_000);
    await cdp.eval(`document.querySelector('#rows [data-live-sid="${blankSid}"]').click()`);
    const blankState = await waitFor('切到无产物会话', async () => {
      const s = await stateOf();
      return s && s.kind === 'empty-session' ? s : null;
    }, 20_000);
    assert.match(blankState.text, /这个会话还没有产物/, `无产物会话的空态不对：${blankState.text}`);
    assert.equal(await cardsOf(), 0, '无产物会话仍渲染了上一会话的产物卡片');
    /* 空会话也不能凑数：它的 /api/artifacts 是 404（没有产物），卡片数同样是 0 */
    const blankArt = await req(backend.base, `/api/artifacts?session_id=${blankSid}&tenant_id=${tenant}`);
    assert.equal(blankArt.status, 404, `空会话的 /api/artifacts 应是 404：${JSON.stringify(blankArt.body).slice(0, 200)}`);
    assert.equal(blankArt.body.error && blankArt.body.error.code, 'E_ARTIFACT_NOT_FOUND', `空会话 404 错误码不对：${JSON.stringify(blankArt.body)}`);
    await cdp.eval(`document.querySelector('#rows [data-live-sid="${sid}"]').click()`);
    await waitFor('切回有产物会话', () => cardsOf().then((n) => n === apiFiles.length), 20_000);
    assert.deepEqual(await cardNamesOf(), apiNames, '切回后有产物会话的卡片与接口清单不一致');
    ok('点开会话切换主体：另一会话显示它自己的空态（不是加载/失败文案），切回来产物与复核状态复原且条目与接口一致');

    // ---------- 3.5 三态不能是同一段文案：加载中 / 请求失败 / 后端未连 ----------
    await proxy.setMode('slowSessions');
    await cdp.eval(`document.querySelector('#chatHead [data-act="live-reload"]').click()`);
    const loadingMain = await waitFor('主区 loading 占位', async () => {
      const s = await stateOf();
      return s && s.kind === 'loading' ? s : null;
    }, 10_000);
    await proxy.setMode('ok');
    await waitFor('慢响应后主区回到有数据', () => cardsOf().then((n) => n === apiFiles.length), 25_000);
    await proxy.setMode('sessions500');
    await cdp.eval(`document.querySelector('#chatHead [data-act="live-reload"]').click()`);
    const errorMain = await waitFor('主区请求失败态', async () => {
      const s = await stateOf();
      return s && s.kind === 'error' && s.text.includes('E_TEST_SESSIONS_DOWN') ? s : null;
    }, 20_000);
    await proxy.setMode('sessionsDown');
    await cdp.eval(`document.querySelector('#chatHead [data-act="live-reload"]').click()`);
    const offlineMain = await waitFor('主区后端未连态', async () => {
      const s = await stateOf();
      return s && s.kind === 'offline' ? s : null;
    }, 20_000);
    /* 5xx 但连接探针也不通：仍然按「后端未连接」报，不冒充接口错误 */
    await proxy.setMode('sessions500HealthDown');
    await cdp.eval(`document.querySelector('#chatHead [data-act="live-reload"]').click()`);
    const offlineProbe = await waitFor('探针也不通时按未连报', async () => {
      const s = await stateOf();
      return s && s.kind === 'offline' && s.text.includes('无法连接后端') ? s : null;
    }, 20_000);
    await proxy.setMode('ok');
    await cdp.eval(`document.querySelector('#chatHead [data-act="live-reload"]').click()`);
    await waitFor('主区从故障恢复', () => cardsOf().then((n) => n === apiFiles.length), 25_000);
    assert.match(loadingMain.text, /正在读取真实数据/, `加载态文案不对：${loadingMain.text}`);
    assert.match(errorMain.text, /加载失败/, `失败态文案不对：${errorMain.text}`);
    assert.match(offlineMain.text, /后端未连接/, `未连态文案不对：${offlineMain.text}`);
    assert.equal(offlineProbe.kind, 'offline', `探针也不通时没有按未连报：${JSON.stringify(offlineProbe)}`);
    assert.notEqual(loadingMain.text, errorMain.text, '加载中与请求失败用了同一段文案');
    assert.notEqual(errorMain.text, offlineMain.text, '请求失败与后端未连用了同一段文案');
    assert.notEqual(loadingMain.text, offlineMain.text, '加载中与后端未连用了同一段文案');
    ok('三态各自一段文案：loading「正在读取真实数据…」/ error「真实数据加载失败」/ offline「后端未连接」，恢复后回到产物卡片');

    // 面板默认收起：展开后才能走 15s 定时刷新
    await cdp.eval(`(() => { const p = document.getElementById('opc-live'); if (p.classList.contains('min')) document.getElementById('opc-toggle').click(); return !p.classList.contains('min'); })()`);
    await waitFor('复核卡片出现', () => cdp.eval(`document.querySelectorAll('#opc-reviews .opc-card').length === 2`), 20_000);
    assert.equal(await cdp.eval(`document.querySelectorAll('#opc-reviews textarea.opc-input').length`), 2);
    ok('复核列表渲染 2 条 pending，并给出理由输入框');

    const keys = seeded.map((r) => r.item_key);
    const draftKey = keys[0];
    const otherKey = keys[1];

    // ---------- 4. 15 秒刷新重建列表：打回理由与焦点不丢 ----------
    const draft = '打回理由草稿：引用超出 7 天窗口，下次先锚定本周内容';
    await cdp.eval(`(() => {
      const ta = document.getElementById('reason-${draftKey}');
      ta.focus(); ta.value = ${JSON.stringify(draft)};
      ta.setSelectionRange(ta.value.length, ta.value.length);
      return document.activeElement === ta;
    })()`);
    // 另一条在刷新前被决定：下一次轮询必须真正重建列表（签名变化），用来验证草稿搬运
    const approved = await req(backend.base, '/api/reviews/decide', {
      method: 'POST',
      body: JSON.stringify({ session_id: sid, tenant_id: tenant, item_key: otherKey, decision: 'approved', reason: 'UI7 刷新验证' }),
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const badgeSel = `.opc-card[data-item-key="${otherKey}"] .opc-badge`;
    await waitFor('15s 定时刷新完成列表重建', async () => {
      const status = await cdp.eval(`(document.querySelector('${badgeSel}') || {}).textContent`);
      return status === 'approved' ? status : null;
    }, 25_000, 250);
    assert.equal(await cdp.eval(`document.getElementById('reason-${draftKey}')?.value`), draft, '定时刷新后打回理由丢失');
    assert.equal(await cdp.eval(`document.activeElement && document.activeElement.id`), `reason-${draftKey}`, '定时刷新后焦点丢失');
    const selection = await cdp.eval(`(() => { const ta = document.getElementById('reason-${draftKey}'); return [ta.selectionStart, ta.selectionEnd]; })()`);
    assert.deepEqual(selection, [draft.length, draft.length], '定时刷新后光标位置丢失');
    ok('15s 定时刷新重建列表，打回理由/焦点/光标位置均保留');

    // ---------- 5. 复核动作：打回反馈与审核摘要分离 ----------
    await cdp.eval(`document.querySelector('.opc-card[data-item-key="${draftKey}"] [data-act="rejected"]').click()`);
    await waitFor('打回动作反馈', async () => {
      const text = await cdp.eval(`document.getElementById('opc-action').textContent`);
      return text.includes('已打回') ? text : null;
    }, 15_000);
    await waitFor('打回状态落地', async () => {
      const status = await cdp.eval(`document.querySelector('.opc-card[data-item-key="${draftKey}"] .opc-badge')?.textContent`);
      return status === 'rejected' ? status : null;
    }, 15_000);
    const summaryAfterDecide = await cdp.eval(`document.getElementById('opc-summary').textContent`);
    assert.match(summaryAfterDecide, /^审核：/u, `审核摘要被操作反馈污染：${summaryAfterDecide}`);
    ok('打回动作反馈独立显示，审核摘要仍是审核结论');

    // ---------- 6. 打开/定位失败反馈独立于审核摘要 ----------
    await proxy.setMode('fakePath');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    await waitFor('越界复核路径生效', async () => {
      const p = await cdp.eval(`document.querySelector('#opc-reviews .opc-path')?.textContent`);
      return p && p.includes('win.ini') ? p : null;
    }, 15_000);
    await cdp.eval(`document.querySelector('#opc-reviews .opc-card [data-act="open"]').click()`);
    await waitFor('打开失败反馈', async () => {
      const text = await cdp.eval(`document.getElementById('opc-action').textContent`);
      return text.includes('打开失败') && text.includes('E_PATH_OUT_OF_SCOPE') ? text : null;
    }, 15_000);
    const summaryAfterOpen = await cdp.eval(`document.getElementById('opc-summary').textContent`);
    assert.match(summaryAfterOpen, /^审核：/u, `打开失败污染了审核摘要：${summaryAfterOpen}`);
    ok('打开失败（越界路径被 IPC 拒绝）只进操作反馈，审核摘要不变');

    // ---------- 7. audit 失败不隐藏 reviews ----------
    await proxy.setMode('audit500');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    await waitFor('audit 失败反馈', async () => {
      const text = await cdp.eval(`document.getElementById('opc-summary').textContent`);
      return text.includes('审核结论读取失败') && text.includes('E_TEST_AUDIT_DOWN') ? text : null;
    }, 15_000);
    const cardsWhileAuditDown = await cdp.eval(`document.querySelectorAll('#opc-reviews .opc-card').length`);
    assert.ok(cardsWhileAuditDown >= 1, 'audit 失败后复核列表被隐藏');
    ok(`audit 失败时保留复核列表（${cardsWhileAuditDown} 条）并明确报错`);

    // ---------- 7.1 连接被掐断：反馈可理解，列表保留 ----------
    await proxy.setMode('dropAudit');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    await waitFor('连接错误反馈', async () => {
      const text = await cdp.eval(`document.getElementById('opc-summary').textContent`);
      return text.includes('审核结论读取失败') && text.includes('无法连接后端') ? text : null;
    }, 15_000);
    assert.ok((await cdp.eval(`document.querySelectorAll('#opc-reviews .opc-card').length`)) >= 1, '连接错误后列表被清空');
    ok('连接被掐断时反馈“无法连接后端”，复核列表保留');

    // ---------- 8. reviews 非 JSON：不清空列表，反馈可理解 ----------
    await proxy.setMode('reviewsHtml');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    await waitFor('非 JSON 反馈', async () => {
      const text = await cdp.eval(`document.getElementById('opc-action').textContent`);
      return text.includes('不是 JSON') && text.includes('HTTP 200') ? text : null;
    }, 15_000);
    assert.ok((await cdp.eval(`document.querySelectorAll('#opc-reviews .opc-card').length`)) >= 1, 'reviews 读取失败时清空了已有列表');
    ok('reviews 返回非 JSON 时给出“不是 JSON（HTTP 200）”反馈，已有列表保留');

    // ---------- 8.1 200 零字节：UI 明确报错，不当成功 ----------
    await proxy.setMode('emptyBody');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    await waitFor('零字节 UI 反馈', async () => {
      const summary = await cdp.eval(`document.getElementById('opc-summary').textContent`);
      const actionText = await cdp.eval(`document.getElementById('opc-action').textContent`);
      return summary.includes('空响应') && actionText.includes('空响应') ? { summary, actionText } : null;
    }, 15_000);
    assert.ok((await cdp.eval(`document.querySelectorAll('#opc-reviews .opc-card').length`)) >= 1, '零字节响应后列表被清空');
    await proxy.setMode('ok');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    await waitFor('零字节后恢复', async () => {
      const text = await cdp.eval(`document.getElementById('opc-summary').textContent`);
      return text.startsWith('审核：') ? text : null;
    }, 15_000);
    ok('200 零字节在 UI 上明确报“空响应”，列表保留');

    // ---------- 9. 刷新按钮同时刷新 health ----------
    await proxy.setMode('health500');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    await waitFor('health 失败反馈', async () => {
      const text = await cdp.eval(`document.getElementById('opc-backend-status').textContent`);
      return text.includes('未连接') && text.includes('E_TEST_HEALTH_DOWN') ? text : null;
    }, 15_000);
    await proxy.setMode('ok');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    await waitFor('health 恢复', async () => {
      const text = await cdp.eval(`document.getElementById('opc-backend-status').textContent`);
      return text.includes('已连接') ? text : null;
    }, 15_000);
    ok('刷新按钮同时刷新 health：后端故障→恢复能实时反映');

    // ---------- 10. 超时：有限时间内给出可理解反馈 ----------
    await proxy.setMode('slowAudit');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    const timeoutText = await waitFor('超时反馈', async () => {
      const text = await cdp.eval(`document.getElementById('opc-summary').textContent`);
      return text.includes('请求超时') && text.includes(`${REQUEST_TIMEOUT_MS}ms`) ? text : null;
    }, 15_000);
    assert.ok((await cdp.eval(`document.querySelectorAll('#opc-reviews .opc-card').length`)) >= 1, '超时后列表被清空');
    await proxy.setMode('ok');
    await cdp.eval(`document.getElementById('opc-refresh').click()`);
    await waitFor('超时后恢复', async () => {
      const text = await cdp.eval(`document.getElementById('opc-summary').textContent`);
      return text.startsWith('审核：') ? text : null;
    }, 15_000);
    ok('慢响应按 ' + REQUEST_TIMEOUT_MS + 'ms 超时并明确提示，列表保留');

    // ---------- 11. 视图切换后面板高度重算 ----------
    // 标准 smoke 不能依赖窗口恰好在前台：先恢复窗口状态并 bringToFront，
    // 再确认可见性，让 View Transition 在真实可见文档里走，而不是被 hidden 状态中断。
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: target.id });
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    } catch {
      // 个别平台不支持窗口恢复；bringToFront + 可见性断言仍会给出明确结果
    }
    await cdp.send('Page.bringToFront');
    await waitFor('页面可见', async () => (await cdp.eval('document.visibilityState')) === 'visible', 8000);
    const heightInChat = Number.parseFloat(await cdp.eval(`document.getElementById('opc-live').style.maxHeight`));
    assert.ok(heightInChat > 0, `聊天视图面板高度异常：${heightInChat}`);
    await cdp.eval(`document.querySelector('#railNav .ib[data-nav="设置"]').click()`);
    await waitFor('切到设置视图', async () => (await cdp.eval(`document.getElementById('app').dataset.page`)) === 'settings');
    await waitFor('设置视图上面板高度重算', async () => {
      const h = Number.parseFloat(await cdp.eval(`document.getElementById('opc-live').style.maxHeight`));
      return h > heightInChat + 20 ? h : null;
    }, 8000);
    await cdp.eval(`document.querySelector('#railNav .ib[data-nav="消息"]').click()`);
    await waitFor('切回消息视图', async () => (await cdp.eval(`document.getElementById('app').dataset.page`)) === 'chat');
    ok('页面可见（Page.bringToFront）下切换视图，面板高度按停靠区重算（' + heightInChat + 'px → 更高）');

    // ---------- 11.1 hidden 文档：跳过 View Transition 直接更新 ----------
    const hiddenRun = await cdp.eval(`(async () => {
      const orig = document.startViewTransition;
      let calls = 0;
      document.startViewTransition = function (...args) { calls++; return orig.apply(document, args); };
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.querySelector('#railNav .ib[data-nav="看板"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const after = document.getElementById('app').dataset.page;
      document.startViewTransition = orig;
      delete document.hidden;
      delete document.visibilityState;
      return { calls, after, visibleAgain: document.visibilityState };
    })()`);
    assert.equal(hiddenRun.after, 'board', `hidden 文档切换视图未生效：${JSON.stringify(hiddenRun)}`);
    assert.equal(hiddenRun.calls, 0, `hidden 文档不应启动 View Transition：${JSON.stringify(hiddenRun)}`);
    assert.equal(hiddenRun.visibleAgain, 'visible', '恢复可见性失败');
    await cdp.eval(`document.querySelector('#railNav .ib[data-nav="消息"]').click()`);
    await waitFor('切回消息视图', async () => (await cdp.eval(`document.getElementById('app').dataset.page`)) === 'chat');
    ok('document.hidden 时跳过 View Transition 直接更新（0 次调用），恢复可见后切换正常');

    // ---------- 12. 无控制台异常 ----------
    const consoleErrors = cdp.consoleErrors();
    assert.deepEqual(consoleErrors, [], `页面出现控制台错误：\n${consoleErrors.join('\n')}`);
    ok('全程无未捕获异常 / console.error');

    cdp.close(); cdp = null;
    await killTree(electron.pid); electron = null;
    await proxy.close(); proxy = null;
    await backend.stop(); backend = null;

    // ---------- 13. dev.mjs 冷启动：不注入死 renderer 地址 ----------
    const devPort = await freePort();
    const rendererProbePort = await freePort();
    let probeHits = 0;
    probeServer = http.createServer((_req, res) => { probeHits++; res.writeHead(500); res.end('no dev server expected'); });
    await new Promise((resolve, reject) => {
      probeServer.once('error', reject);
      probeServer.listen(rendererProbePort, '127.0.0.1', resolve);
    });
    const devLog = { text: '' };
    const devEnv = {
      ...process.env,
      OPC_PORT: String(devPort),
      OPC_DATA_DIR: devDataDir,
      // 旧实现会把这个端口注入成 OPC_RENDERER_URL；新实现必须完全不碰它
      OPC_RENDERER_PORT: String(rendererProbePort),
    };
    delete devEnv.ELECTRON_RUN_AS_NODE;
    devChild = spawn(node, [path.join(appRoot, 'scripts/dev.mjs')], {
      cwd: appRoot, env: devEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const consumeDev = (chunk) => { devLog.text = (devLog.text + chunk.toString()).slice(-40_000); };
    devChild.stdout.on('data', consumeDev);
    devChild.stderr.on('data', consumeDev);
    await waitFor('dev.mjs 后端就绪并启动前端', async () => {
      if (devChild.exitCode !== null) throw new Error(`dev.mjs 提前退出（${devChild.exitCode}）：\n${devLog.text.slice(-4000)}`);
      return /后端就绪，构建并启动前端 Electron/.test(devLog.text);
    }, 90_000, 300);
    const devHealth = await req(`http://127.0.0.1:${devPort}`, '/api/health');
    assert.equal(devHealth.status, 200, 'dev.mjs 拉起的后端 health 不通');
    await sleep(4000);
    assert.equal(probeHits, 0, `dev.mjs 仍向 renderer 端口 ${rendererProbePort} 注入地址（收到 ${probeHits} 次请求）`);
    assert.equal(devChild.exitCode, null, `前端启动后 dev.mjs 主进程退出：\n${devLog.text.slice(-4000)}`);
    assert.equal(/\[dev\] frontend 退出/.test(devLog.text), false, `前端进程启动失败：\n${devLog.text.slice(-4000)}`);
    ok('dev.mjs 冷启动：后端就绪→静态构建→Electron 启动，且未向任何 renderer 端口注入地址');

    console.log(`[frontend smoke] 全部通过（${passed} 项）`);
  } finally {
    if (cdp) { try { cdp.close(); } catch { /* 已断开 */ } }
    if (electron) await killTree(electron.pid);
    if (proxy) { try { await proxy.close(); } catch { /* 已关闭 */ } }
    if (backend) { try { await backend.stop(); } catch { /* 已停止 */ } }
    if (devChild) await killTree(devChild.pid);
    if (probeServer) await new Promise((resolve) => probeServer.close(resolve));
    // Windows 上 Electron 退出后短暂仍持有句柄；清理失败不应让已通过的验收变成失败。
    for (let i = 0; i < 8; i++) {
      try { fs.rmSync(root, { recursive: true, force: true }); break; }
      catch { await sleep(500); }
    }
    if (electronLog.text) console.log('--- Electron 输出尾部 ---\n' + electronLog.text.slice(-3000));
  }
}

main().catch((err) => {
  console.error('[frontend smoke] 失败:', err);
  process.exit(1);
});
