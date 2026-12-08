/**
 * 生产式启动：跑编译产物（需先 npm run build）
 * 后端 dist + 前端 out（electron-vite build 产物），不开 dev server。
 * dev 调试请用 npm run dev。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const BACKEND_ENTRY = path.join(APP_ROOT, 'packages/backend/dist/index.js');
const FRONTEND_MAIN = path.join(APP_ROOT, 'packages/frontend/.vite/build/main.cjs');
const PORT = Number(process.env.OPC_PORT ?? 4317);

const children = [];
let shuttingDown = false;

function fail(msg) {
  console.error(`[start] ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(BACKEND_ENTRY)) fail('后端产物不存在，先执行 npm run build');
if (!fs.existsSync(FRONTEND_MAIN)) fail('前端产物不存在，先执行 npm run build -w @opc-agent/frontend');

function launch(name, cmd, args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE; // 见 HANDOFF：该变量会让 Electron 以 Node 模式启动
  const child = spawn(cmd, args, { cwd: APP_ROOT, stdio: 'inherit', env });
  child.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`[start] ${name} 退出 (code=${code})`);
      shutdown(code ?? 1);
    }
  });
  children.push(child);
  return child;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) if (!c.killed) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log(`[start] 后端 :${PORT} ...`);
launch('backend', process.execPath, [BACKEND_ENTRY], { OPC_PORT: String(PORT) });

// 等 health 就绪再起前端
const deadline = Date.now() + 30000;
const poll = setInterval(async () => {
  if (shuttingDown) return clearInterval(poll);
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/health`);
    if (res.ok) {
      clearInterval(poll);
      console.log('[start] 后端就绪，启动 Electron ...');
      const electronBin = path.join(APP_ROOT, 'node_modules/electron/dist/electron.exe');
      launch('frontend', electronBin, [APP_ROOT + '/packages/frontend'],
        { OPC_BACKEND_URL: `http://127.0.0.1:${PORT}` });
    }
  } catch { /* 未就绪继续等 */ }
  if (Date.now() > deadline) { clearInterval(poll); fail('后端 30s 未就绪'); }
}, 400);
