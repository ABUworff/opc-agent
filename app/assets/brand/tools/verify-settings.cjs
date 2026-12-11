/* 真实打开设置窗口并截图：主窗口 → window.opc.openSettings() → 找到第二个窗口 → 截图 + 巡检
   用法：node verify-settings.cjs <outPrefix> [theme] */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const APP_ROOT = path.join(__dirname, '..', '..', '..');
const ELECTRON = path.join(APP_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const FRONTEND = path.join(APP_ROOT, 'packages', 'frontend');
const OUT = path.resolve(process.argv[2] || path.join(__dirname, '..', 'exports', 'final', 'settings.png'));
const PORT = 9344;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function listPages() {
  try {
    const res = await fetch('http://127.0.0.1:' + PORT + '/json/list');
    return await res.json();
  } catch (e) { return []; }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    let seq = 0;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    };
    ws.onerror = reject;
    ws.onopen = () => resolve({
      send(method, params) {
        return new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id: id, method: method, params: params || {} })); });
      },
      close() { ws.close(); }
    });
  });
}

async function main() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(ELECTRON, [FRONTEND, '--remote-debugging-port=' + PORT, '--user-data-dir=' + path.join(__dirname, '..', '.runtime', 'verify-settings-profile')], {
    cwd: APP_ROOT, env: env, stdio: 'ignore', windowsHide: true
  });
  try {
    let mainTarget = null;
    for (let i = 0; i < 60 && !mainTarget; i++) {
      const list = await listPages();
      mainTarget = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (!mainTarget) await sleep(500);
    }
    if (!mainTarget) throw new Error('主窗口没起来');
    const mainCdp = await connect(mainTarget.webSocketDebuggerUrl);
    await sleep(3000);
    await mainCdp.send('Runtime.evaluate', { expression: 'window.opc && window.opc.openSettings ? window.opc.openSettings() : null' });

    let settingsTarget = null;
    for (let i = 0; i < 40 && !settingsTarget; i++) {
      const list = await listPages();
      settingsTarget = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && t.webSocketDebuggerUrl !== mainTarget.webSocketDebuggerUrl && /settings/.test(t.url || ''));
      if (!settingsTarget) await sleep(400);
    }
    if (!settingsTarget) throw new Error('设置窗口没打开');
    const cdp = await connect(settingsTarget.webSocketDebuggerUrl);
    await sleep(1800);

    const probe = await cdp.send('Runtime.evaluate', {
      expression: "JSON.stringify({ title: document.title, theme: document.documentElement.dataset.theme, navItems: document.querySelectorAll('#navList .nav-item, #navList button, #navList a').length, pageTitle: (document.getElementById('phTitle')||{}).textContent, ver: (document.getElementById('navVer')||{}).textContent, conn: (document.getElementById('navConn')||{}).textContent, status: (document.getElementById('statusText')||{}).textContent, dir: (function(){var c=document.querySelector('code.mono'); return c?c.textContent:'';})(), icons: document.querySelectorAll('svg use').length, fallback: document.querySelectorAll('svg:not(:has(use))').length })",
      returnByValue: true
    });
    console.log('[verify-settings] 巡检：', probe.result && probe.result.result && probe.result.result.value);

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const data = shot.result && shot.result.data;
    if (!data) throw new Error('截图失败');
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, Buffer.from(data, 'base64'));
    console.log('[verify-settings] 截图已保存：', OUT);
    cdp.close();
    mainCdp.close();
  } finally {
    try { process.kill(child.pid); } catch (e) {}
  }
}

main().catch((e) => { console.error('[verify-settings] FAIL', e); process.exit(1); });
