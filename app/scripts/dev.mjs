/**
 * 一条命令启动双进程：后端（tsx dev）+ 前端（electron-vite dev）
 * 任一进程退出则一起收摊，避免僵尸进程。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.OPC_PORT ?? 4317);

const children = [];
let shuttingDown = false;

function launch(name, cmd, args, cwd, extraEnv = {}) {
  // 关键：必须清除 ELECTRON_RUN_AS_NODE，否则 Electron 以纯 Node 模式启动，
  // require('electron') 返回路径字符串而非 API 对象（报 electron.app undefined）
  const env = { ...process.env, ...extraEnv, FORCE_COLOR: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env,
  });
  child.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`[dev] ${name} 退出 (code=${code})，关闭其余进程`);
      shutdown(code ?? 1);
    }
  });
  children.push(child);
  return child;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) {
    if (!c.killed) c.kill('SIGTERM');
  }
  setTimeout(() => process.exit(code), 500);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log(`[dev] 启动后端 :${PORT} ...`);
launch('backend', process.execPath,
  ['--import', 'tsx', 'packages/backend/src/index.ts'], APP_ROOT);

// 后端 health 就绪后再起前端，避免前端首屏报未连接
const backendUrl = `http://127.0.0.1:${PORT}/api/health`;
const deadline = Date.now() + 30000;
const poll = setInterval(async () => {
  if (shuttingDown) { clearInterval(poll); return; }
  try {
    const res = await fetch(backendUrl);
    if (res.ok) {
      clearInterval(poll);
      console.log('[dev] 后端就绪，启动前端 Electron ...');
      launch('frontend', 'npm', ['run', 'dev', '-w', '@opc-agent/frontend'], APP_ROOT, {
        OPC_RENDERER_URL: `http://127.0.0.1:${process.env.OPC_RENDERER_PORT ?? 5273}`,
        OPC_BACKEND_URL: `http://127.0.0.1:${PORT}`,
      });
    }
  } catch { /* 尚未就绪，继续轮询 */ }
  if (Date.now() > deadline) {
    clearInterval(poll);
    console.error('[dev] 后端 30s 未就绪，放弃启动前端');
    shutdown(1);
  }
}, 400);
