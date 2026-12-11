/* 启动真实 Electron 应用，用 CDP 截图验证标题栏标识与整体观感
   用法：node verify-brand.cjs <outPrefix> [theme] */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const APP_ROOT = path.join(__dirname, '..', '..', '..');
const ELECTRON = path.join(APP_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const FRONTEND = path.join(APP_ROOT, 'packages', 'frontend');
const OUT = path.resolve(process.argv[2] || path.join(__dirname, '..', 'exports', 'final', 'app-shot.png'));
const PORT = 9333;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function findPage() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch('http://127.0.0.1:' + PORT + '/json/list');
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (e) { /* 还没起来 */ }
    await sleep(500);
  }
  throw new Error('CDP 没连上页面');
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
  const child = spawn(ELECTRON, [FRONTEND, '--remote-debugging-port=' + PORT, '--user-data-dir=' + path.join(__dirname, '..', '.runtime', 'verify-profile')], {
    cwd: APP_ROOT, env: env, stdio: 'ignore', windowsHide: true
  });
  try {
    const page = await findPage();
    const cdp = await connect(page.webSocketDebuggerUrl);
    await sleep(3500);
    const theme = process.argv[3];
    const pre = process.argv[5];
    if (pre) { await cdp.send('Runtime.evaluate', { expression: pre }); await sleep(900); }
    if (theme) {
      await cdp.send('Runtime.evaluate', { expression: "document.documentElement.dataset.theme='" + theme + "'" });
      await sleep(600);
    }
    const clipArg = process.argv[4];
    const shotOpts = { format: 'png' };
    if (clipArg && /^\d/.test(clipArg)) {
      const c = clipArg.split(',').map(Number);
      shotOpts.clip = { x: c[0], y: c[1], width: c[2], height: c[3], scale: c[4] || 1 };
    }
    const shot = await cdp.send('Page.captureScreenshot', shotOpts);
    const data = shot.result && shot.result.data;
    if (!data) throw new Error('截图失败：' + JSON.stringify(shot).slice(0, 300));
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, Buffer.from(data, 'base64'));
    const probe = await cdp.send('Runtime.evaluate', {
      expression: "(async () => { const o = {}; const l = document.querySelector('link[rel=icon]'); o.faviconHref = l ? l.href : null; const i = new Image(); i.src = 'assets/brand/favicon.svg'; o.faviconLoaded = await new Promise(r => { i.onload = () => r(i.naturalWidth > 0); i.onerror = () => r(false); }); const m = document.querySelector('.win-mark img'); o.markSrc = m ? m.getAttribute('src') : null; o.markLoaded = m ? (m.complete && m.naturalWidth > 0) : false; o.markSize = m ? m.naturalWidth + 'x' + m.naturalHeight : null; o.title = document.title; return JSON.stringify(o); })()",
      awaitPromise: true,
      returnByValue: true
    });
    console.log('[verify-brand] 资源探测：', JSON.stringify(probe).slice(0, 600));
    console.log('[verify-brand] 截图已保存：', OUT);
    cdp.close();
  } finally {
    try { process.kill(child.pid); } catch (e) { /* 已退出 */ }
  }
}

main().catch((e) => { console.error('[verify-brand] FAIL', e); process.exit(1); });
