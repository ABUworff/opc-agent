/**
 * 前端生产构建（不依赖 electron-vite/Forge 的配置合并）：
 * main/preload 分别打成 CJS，renderer 原样复制到 .vite/renderer/opc-agent-renderer。
 * --launch：构建后启动 Electron，供 `npm run dev` 使用（无 HMR，一条命令跑完整链）。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const frontendRoot = path.join(appRoot, 'packages/frontend');
const buildRoot = path.join(frontendRoot, '.vite/build');
const rendererOut = path.join(frontendRoot, '.vite/renderer/opc-agent-renderer');
const esbuild = await import(pathToFileURL(path.join(appRoot, 'node_modules/esbuild/lib/main.js')).href);

fs.rmSync(path.join(frontendRoot, '.vite'), { recursive: true, force: true });
fs.mkdirSync(buildRoot, { recursive: true });
fs.mkdirSync(rendererOut, { recursive: true });

for (const [entry, outfile] of [
  ['src/main/index.ts', 'main.cjs'],
  ['src/preload/index.ts', 'preload.cjs'],
  ['src/preload/settings.ts', 'settings-preload.cjs'],
]) {
  await esbuild.build({
    absWorkingDir: frontendRoot,
    entryPoints: [path.join(frontendRoot, entry)],
    outfile: path.join(buildRoot, outfile),
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    bundle: true,
    external: ['electron'],
    sourcemap: false,
    minify: false,
    logLevel: 'warning',
  });
}

const rendererSrc = path.join(frontendRoot, 'src/renderer');
for (const file of ['index.html', 'styles.css', 'app.js', 'icons.js', 'data.js', 'platform.js', 'platform.css', 'office3d.js']) {
  fs.copyFileSync(path.join(rendererSrc, file), path.join(rendererOut, file));
}
fs.cpSync(path.join(rendererSrc, 'assets'), path.join(rendererOut, 'assets'), { recursive: true, force: true });
/* 立体办公室的 three.js：整目录复制，不要漏 */
fs.cpSync(path.join(rendererSrc, 'vendor'), path.join(rendererOut, 'vendor'), { recursive: true, force: true });
/* 设置窗口：独立页面 + 自己的 data/app/css */
fs.cpSync(path.join(rendererSrc, 'settings'), path.join(rendererOut, 'settings'), { recursive: true, force: true });
const publicDir = path.join(rendererSrc, 'public');
if (fs.existsSync(publicDir)) fs.cpSync(publicDir, rendererOut, { recursive: true, force: true });

for (const file of ['main.cjs', 'preload.cjs']) {
  const stat = fs.statSync(path.join(buildRoot, file));
  if (stat.size < 1000) throw new Error(`${file} 构建结果异常`);
}
if (!fs.existsSync(path.join(rendererOut, 'assets/office-floor.svg'))) {
  throw new Error('renderer 静态资源 assets/office-floor.svg 未复制');
}
for (const rel of ['office3d.js', 'vendor/three.min.js']) {
  if (!fs.existsSync(path.join(rendererOut, rel))) {
    throw new Error('renderer 立体办公室资源未复制：' + rel);
  }
}
console.log(`[build-frontend] OK -> ${path.join(frontendRoot, '.vite')}`);

if (process.argv.includes('--launch')) {
  const electron = path.join(appRoot, 'node_modules/electron/dist/electron.exe');
  if (!fs.existsSync(electron)) throw new Error(`Electron 不存在：${electron}`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [frontendRoot], { cwd: appRoot, stdio: 'inherit', env });
  let stopping = false;

  // Windows 下 Electron 还会派生 renderer/GPU 子进程；只杀中间的 Node 会留下
  // 没有后端可连的孤儿窗口。这里必须按进程树回收。
  function killElectronTree() {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } }
    }
  }
  function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    killElectronTree();
    setTimeout(() => process.exit(code), 300);
  }

  // dev/start 用 SIGTERM 收摊时，Node 默认直接退出；必须转发给 Electron 进程树。
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('exit', () => { if (!stopping) killElectronTree(); });
  child.on('exit', (code) => {
    stopping = true;
    process.exit(code ?? 0);
  });
}
