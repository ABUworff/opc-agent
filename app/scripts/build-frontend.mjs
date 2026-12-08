/**
 * 前端生产构建（不依赖 electron-vite/Forge 的配置合并）：
 * main/preload 分别打成 CJS，renderer 原样复制到 .vite/renderer/opc-agent-renderer。
 * --launch：构建后启动 Electron，供 `npm run dev` 使用（无 HMR，一条命令跑完整链）。
 */
import { spawn } from 'node:child_process';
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

fs.copyFileSync(path.join(frontendRoot, 'src/renderer/index.html'), path.join(rendererOut, 'index.html'));
const publicDir = path.join(frontendRoot, 'src/renderer/public');
if (fs.existsSync(publicDir)) fs.cpSync(publicDir, rendererOut, { recursive: true, force: true });

for (const file of ['main.cjs', 'preload.cjs']) {
  const stat = fs.statSync(path.join(buildRoot, file));
  if (stat.size < 1000) throw new Error(`${file} 构建结果异常`);
}
if (!fs.existsSync(path.join(rendererOut, 'office-floor.jpg'))) {
  throw new Error('renderer 静态资源 office-floor.jpg 未复制');
}
console.log(`[build-frontend] OK -> ${path.join(frontendRoot, '.vite')}`);

if (process.argv.includes('--launch')) {
  const electron = path.join(appRoot, 'node_modules/electron/dist/electron.exe');
  if (!fs.existsSync(electron)) throw new Error(`Electron 不存在：${electron}`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [frontendRoot], { cwd: appRoot, stdio: 'inherit', env });
  child.on('exit', (code) => process.exit(code ?? 0));
}
