/**
 * 一条命令启动双进程：后端（tsx dev）+ 前端（build-frontend.mjs 构建后启动 Electron）
 * 任一进程退出则一起收摊，避免僵尸进程。
 *
 * 前端不走 dev server：现行方案是 esbuild 产出静态 .vite，Electron 用 loadFile 打开。
 * 因此这里不注入任何 renderer 地址，只传后端地址；曾注入的 OPC_RENDERER_URL
 * 指向一个从未监听的 5273，会让 main 去 loadURL 一个死地址导致白屏。
 */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.OPC_PORT ?? 4317);
// 与 Electron 使用同一数据根；显式 OPC_DATA_DIR 优先，源码默认 app/data。
if (!process.env.OPC_DATA_DIR) process.env.OPC_DATA_DIR = path.join(APP_ROOT, 'data');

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
    // 不经过 shell：两端都是 node 可执行文件，而本机 node 路径含空格（local node install），
    // shell 拼接命令会让路径被空格截断。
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

function killTree(child) {
  if (!child || child.killed || !child.pid) return;
  if (process.platform === 'win32') {
    // 前端子树是 Node(build-frontend) -> Electron -> renderer/GPU；必须整树回收，
    // 否则只杀中间进程会留下连不上后端的白色死窗口。
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) killTree(c);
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
      console.log('[dev] 后端就绪，构建并启动前端 Electron ...');
      // 直接用 node 跑构建脚本：不依赖 npm shim，也不经过一层 npm run。
      // build-frontend.mjs --launch 会先产出静态 .vite，再启动 Electron（loadFile）。
      launch('frontend', process.execPath, ['scripts/build-frontend.mjs', '--launch'], APP_ROOT, {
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
