/**
 * 组装可交付运行目录（不是单文件 exe 打包器）。
 * 产物：release/opc-agent/{frontend,backend,shared,node_modules,bin,start-backend.cmd,start-frontend.cmd}
 * 选择复制生产依赖而非捆绑器：better-sqlite3 是原生 N-API 模块，保留 prebuilds 最稳。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const releaseRoot = path.join(appRoot, 'release', 'opc-agent');
const node = process.execPath;

function run(args, cwd = appRoot) {
  const r = spawnSync(node, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`命令失败: node ${args.join(' ')}`);
}
function copy(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
}

console.log('[pack] build shared/backend/frontend');
run(['node_modules/typescript/bin/tsc', '-p', 'packages/shared/tsconfig.json']);
run(['node_modules/typescript/bin/tsc', '-p', 'packages/backend/tsconfig.json']);
run(['scripts/build-frontend.mjs']);

fs.rmSync(releaseRoot, { recursive: true, force: true });
fs.mkdirSync(releaseRoot, { recursive: true });

copy(path.join(appRoot, 'packages/backend/dist'), path.join(releaseRoot, 'backend'));
copy(path.join(appRoot, 'packages/shared/dist'), path.join(releaseRoot, 'shared'));
copy(path.join(appRoot, 'packages/frontend/.vite'), path.join(releaseRoot, 'frontend', '.vite'));
copy(path.join(appRoot, 'packages/frontend/package.json'), path.join(releaseRoot, 'frontend', 'package.json'));

// 从后端直接依赖出发，递归复制 dependencies 闭包；optionalDependencies 中
// 与平台相关的 prebuilds 已包含在 better-sqlite3 包内，不额外拉开发依赖。
const copied = new Set();
function copyPackage(name) {
  if (name === '@opc-agent/shared' || copied.has(name)) return;
  const source = path.join(appRoot, 'node_modules', name);
  const pkgFile = path.join(source, 'package.json');
  if (!fs.existsSync(pkgFile)) throw new Error(`生产依赖缺失: ${name}`);
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  copy(source, path.join(releaseRoot, 'node_modules', name));
  copied.add(name);
  for (const dep of Object.keys(pkg.dependencies ?? {})) copyPackage(dep);
}
const backendPkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'packages/backend/package.json'), 'utf8'));
for (const name of Object.keys(backendPkg.dependencies ?? {})) {
  if (name !== '@opc-agent/shared') copyPackage(name);
}
// TypeBox 由 shared 使用，也必须随 shared 一起交付。
copyPackage('@sinclair/typebox');
// npm workspaces 的 @opc-agent/shared 链接不能以符号链接交付，复制真实目录。
copy(path.join(appRoot, 'packages/shared'), path.join(releaseRoot, 'node_modules', '@opc-agent', 'shared'));

const cuCandidates = [
  process.env.OPC_CU_BINARY,
  path.resolve(appRoot, '..', 'relay-2.0', 'target', 'debug', process.platform === 'win32' ? 'cu-server.exe' : 'cu-server'),
].filter(Boolean);
const cu = cuCandidates.find((p) => fs.existsSync(p));
if (cu) copy(cu, path.join(releaseRoot, 'bin', path.basename(cu)));

// 后端单文件（若已构建）与 CU 一起放入运行目录；启动脚本与前端 bootBackend 都按这个相对布局找它。
// 安装版前端会从 resources/ 拉起 exe；本目录属于“外部脚本先起后端”的布局，脚本里的相对路径必须真实存在。
const backendExe = path.join(appRoot, 'release/opc-agent-backend.exe');
const hasBackendExe = fs.existsSync(backendExe);
if (hasBackendExe) copy(backendExe, path.join(releaseRoot, 'opc-agent-backend.exe'));
const packagedBin = path.join(appRoot, 'release/bin');
if (fs.existsSync(packagedBin)) copy(packagedBin, path.join(releaseRoot, 'bin'));

const launchers = {
  // 数据根与前端一致：%~dp0data；前端只探活不 spawn（有 OPC_BACKEND_URL）。
  'start-backend.cmd': '@echo off\r\nsetlocal\r\nset "OPC_DATA_DIR=%~dp0data"\r\nif not defined OPC_PORT set "OPC_PORT=4317"\r\nset "OPC_HOST=127.0.0.1"\r\nif exist "%~dp0opc-agent-backend.exe" (\r\n  "%~dp0opc-agent-backend.exe"\r\n) else if exist "%~dp0runtime\\node.exe" (\r\n  "%~dp0runtime\\node.exe" "%~dp0backend\\index.js"\r\n) else (\r\n  node "%~dp0backend\\index.js"\r\n)\r\npause\r\n',
  'start-frontend.cmd': '@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE="\r\nset "OPC_DATA_DIR=%~dp0data"\r\nif not defined OPC_PORT set "OPC_PORT=4317"\r\nset "OPC_BACKEND_URL=http://127.0.0.1:%OPC_PORT%"\r\nstart "" "%~dp0electron\\electron.exe" "%~dp0frontend"\r\n',
  'README-运行.txt': [
    'opc-agent 运行目录（T1-T8 功能验收后组装）',
    '',
    '1. 先运行 start-backend.cmd；本目录含 opc-agent-backend.exe 时无需系统 Node。',
    '   若使用 backend/ 下的 JS 产物且没有独立 exe，才需要 Node.js 22.19+。',
    '2. 再运行 start-frontend.cmd；前端使用随目录 Electron。',
    '   前端只探活不 spawn（start-frontend.cmd 已设置 OPC_BACKEND_URL），后端必须由第 1 步先起。',
    '3. 前后端数据根都是本目录 data/（两个 .cmd 都设置 OPC_DATA_DIR=%~dp0data），不会写入源码目录。',
    '4. CU 二进制存在时使用 relay-cu；不存在时后端明确降级 mock。',
    '5. 前端另有未签名 Squirrel Setup.exe 与 zip，位于 packages/frontend/out/make；',
    '   安装版自带 resources/opc-agent-backend.exe，由主进程自己拉起后端。',
    '6. 后端单 exe 运行时会释放 better-sqlite3 原生模块到缓存；并非零磁盘写入。',
    '',
  ].join('\r\n'),
};
for (const [name, content] of Object.entries(launchers)) {
  fs.writeFileSync(path.join(releaseRoot, name), content, 'utf8');
}

// Electron 运行时随前端交付（体积较大，但避免要求用户另装 Node/Electron）。
const electronDist = path.join(appRoot, 'node_modules/electron/dist');
if (fs.existsSync(electronDist)) copy(electronDist, path.join(releaseRoot, 'electron'));

console.log(`[pack] done: ${releaseRoot}`);
if (hasBackendExe) {
  console.log('[pack] backend = 随目录单 exe（运行时释放 better-sqlite3 原生模块）。');
  if (fs.existsSync(path.join(releaseRoot, 'bin', 'cu-server.exe'))) {
    console.log('[pack] CU helper = bin/cu-server.exe');
  } else {
    console.log('[pack] CU helper 缺失：后端运行时将明确降级 mock。');
  }
} else {
  // 不假通过：发布目录缺后端 exe 时，交付物就是“打得开但没数据”的残品。
  console.error(`[pack] 失败：未找到 ${backendExe}`);
  console.error('[pack] 请先运行 npm run pack:backend-exe 再组装发布目录。');
  process.exitCode = 1;
}
console.log('[pack] 前端 Setup/zip 见 release/installers（需另行 make）；均未代码签名。');
