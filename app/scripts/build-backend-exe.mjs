/**
 * 可复现的 Windows x64 后端打包：
 *   shared/backend tsc -> esbuild ESM splitting -> @yao-pkg/pkg SEA
 *
 * 正式脚本只依赖 app/node_modules，不依赖任何 .verify 实验目录。
 * 产物：release/opc-agent-backend.exe
 * 中间文件：release/.backend-exe-work（可随时删除）
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const releaseRoot = path.join(appRoot, 'release');
const workRoot = path.join(releaseRoot, '.backend-exe-work');
const bundleRoot = path.join(workRoot, 'bundle');
const outputExe = path.join(releaseRoot, 'opc-agent-backend.exe');
// undici 8.14.1（真实模型 HTTP 客户端）要求 Node >= 22.19，故打包基线提升到 22.23.5。
const target = 'node22.23.5-win-x64';
const node = process.execPath;
const appVersion = readAppVersion();

function run(args, options = {}) {
  const pretty = [path.basename(node), ...args].join(' ');
  console.log(`[build-backend-exe] ${pretty}`);
  const result = spawnSync(node, args, {
    cwd: appRoot,
    stdio: 'inherit',
    env: process.env,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`命令失败（${result.status}）：${pretty}`);
  }
}

function copy(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, force: true });
}

function listJsFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listJsFiles(absolute));
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(absolute);
  }
  return files.sort();
}

function readPackageVersion(name) {
  const file = path.join(appRoot, 'node_modules', name, 'package.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')).version;
}

/** 版本号单一事实源：app/package.json。构建时注入后端，避免 exe 里的版本与安装包漂移。 */
function readAppVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  if (!pkg.version || typeof pkg.version !== 'string') {
    throw new Error('app/package.json 缺少 version，拒绝在没有版本号的情况下打包');
  }
  return pkg.version.trim();
}

// 固定构建基线，避免 npm install 意外升级后报告与实物不一致。
const expectedVersions = new Map([
  ['esbuild', '0.28.2'],
  ['@yao-pkg/pkg', '6.26.3'],
  ['better-sqlite3', '13.2.0'],
]);
for (const [name, expected] of expectedVersions) {
  const actual = readPackageVersion(name);
  if (actual !== expected) {
    throw new Error(`${name} 版本应为 ${expected}，实际 ${actual}；请同步锁定版本后再构建`);
  }
}

console.log(`[build-backend-exe] 版本号（来自 app/package.json）= ${appVersion}`);
console.log('[build-backend-exe] 1/4 重新编译 shared 与 backend（包含最新源码修改）');
run([path.join(appRoot, 'node_modules/typescript/bin/tsc'), '-p', 'packages/shared/tsconfig.json']);
run([path.join(appRoot, 'node_modules/typescript/bin/tsc'), '-p', 'packages/backend/tsconfig.json']);

const backendDist = path.join(appRoot, 'packages/backend/dist');
const reviewSource = fs.readFileSync(path.join(appRoot, 'packages/backend/src/agents/review.ts'));
const reviewCompiled = fs.readFileSync(path.join(backendDist, 'agents/review.js'));
const reviewJs = reviewCompiled.toString('utf8');
if (!reviewJs.includes("status='pending'") || !reviewJs.includes('claim.changes !== 1')) {
  throw new Error('编译产物未包含 review 原子抢占修复（pending 条件或 changes===1 检查）；停止打包');
}
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

fs.rmSync(workRoot, { recursive: true, force: true });
fs.mkdirSync(bundleRoot, { recursive: true });
fs.mkdirSync(releaseRoot, { recursive: true });

console.log('[build-backend-exe] 2/4 esbuild 打包后端及全部分片工具入口');
const esbuild = await import(pathToFileURL(path.join(appRoot, 'node_modules/esbuild/lib/main.js')).href);
const entryPoints = [
  path.join(backendDist, 'index.js'),
  ...listJsFiles(path.join(backendDist, 'tools')),
];
// registry 用计算式动态 import 扫描业务分片，esbuild 无法静态发现；
// 必须显式列为入口，否则安装版 exe 只带 tools/**，Agent/组织/任务/Swarm/扩展全部缺失。
const topLevelShards = [
  'org', 'communication', 'tasks', 'runtime', 'swarm', 'extensions',
  'network', 'trigger', 'marketing', 'secretary', 'dev', 'audit', 'review', 'memory',
];
for (const shard of topLevelShards) {
  const dir = path.join(backendDist, shard);
  if (fs.existsSync(dir)) entryPoints.push(...listJsFiles(dir));
}
await esbuild.build({
  absWorkingDir: appRoot,
  entryPoints,
  outdir: bundleRoot,
  outbase: backendDist,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  bundle: true,
  splitting: true,
  sourcemap: false,
  minify: false,
  // 原生模块保留给 pkg 收集；undici 是 CJS 且内部有动态 require，
  // 内联进 ESM bundle 会在 pkg 快照中抛 "Dynamic require of node:assert is not supported"，
  // 因此一并 external，作为 pkg 快照内的独立包加载。
  external: ['better-sqlite3', 'undici'],
  // 版本号唯一来源：把 app/package.json 的 version 注入成字面量，
  // 后端运行期不再读文件（SEA 快照里也没有 app/package.json），也就不会与安装包漂移。
  define: { __OPC_VERSION__: JSON.stringify(appVersion) },
  logLevel: 'warning',
});

// 注入是否真的进了 bundle：没有它，安装版的 /api/health 会报 0.0.0-unknown。
const bundledVersionOk = listJsFiles(bundleRoot)
  .some((file) => fs.readFileSync(file, 'utf8').includes(JSON.stringify(appVersion)));
if (!bundledVersionOk) {
  throw new Error(`esbuild bundle 中未找到注入的版本号 ${appVersion}；安装版 health 会报错版本`);
}

const bundledReview = listJsFiles(bundleRoot)
  .map((file) => fs.readFileSync(file, 'utf8'))
  .some((code) => code.includes("status='pending'") && code.includes('claim.changes !== 1'));
if (!bundledReview) {
  throw new Error('esbuild bundle 中未找到 review 原子抢占修复；停止 pkg 打包');
}

// 安装版工具层完整性：顶层业务分片的工具文件必须真的进入 bundle。
const bundleFiles = listJsFiles(bundleRoot).map((file) => path.relative(bundleRoot, file).replaceAll('\\', '/'));
for (const required of [
  'org/create_agent.js',
  'communication/group_send.js',
  'tasks/create_task.js',
  'tools/runtime/wait-tools.js',
  'swarm/swarm-spawn.js',
  'extensions/skill_list.js',
]) {
  if (!bundleFiles.includes(required)) {
    throw new Error(`esbuild bundle 缺少顶层分片工具 ${required}；安装版会丢失工具能力`);
  }
}

// pkg 需要从入口所在目录解析 external 模块；只复制运行所需包，
// 不复制整个 app/node_modules，也不依赖 monorepo 的符号链接。
// undici 在 backend workspace 内是 8.14.1（根目录的是打包工具链用的 7.x）。
const undiciSource = path.join(appRoot, 'packages/backend/node_modules/undici');
if (!fs.existsSync(path.join(undiciSource, 'package.json'))) {
  throw new Error(`缺少后端 undici：${undiciSource}；请运行 npm install -w @opc-agent/backend`);
}
for (const [packageName, source] of [
  ['better-sqlite3', path.join(appRoot, 'node_modules/better-sqlite3')],
  ['node-addon-api', path.join(appRoot, 'node_modules/node-addon-api')],
  ['undici', undiciSource],
]) {
  copy(source, path.join(bundleRoot, 'node_modules', packageName));
}
const nativeAddon = path.join(
  bundleRoot, 'node_modules/better-sqlite3/prebuilds/win32-x64.node',
);
if (!fs.existsSync(nativeAddon)) {
  throw new Error(`缺少 Windows x64 原生模块：${nativeAddon}`);
}

const manifest = {
  name: 'opc-agent-backend',
  version: appVersion,
  private: true,
  type: 'module',
  main: 'index.js',
  bin: 'index.js',
  pkg: {
    scripts: ['**/*.js'],
    assets: ['node_modules/better-sqlite3/prebuilds/win32-x64.node'],
    targets: [target],
    outputPath: path.join(workRoot, 'pkg-output'),
  },
};
fs.writeFileSync(path.join(bundleRoot, 'package.json'), JSON.stringify(manifest, null, 2));

console.log(`[build-backend-exe] 3/4 @yao-pkg/pkg SEA -> ${target}`);
const pkgCli = path.join(appRoot, 'node_modules/@yao-pkg/pkg/lib-es5/bin.js');
run([
  pkgCli,
  path.join(bundleRoot, 'package.json'),
  '--sea',
  '--targets', target,
  '--output', outputExe,
  '--no-native-build',
], { cwd: bundleRoot });

if (!fs.existsSync(outputExe) || fs.statSync(outputExe).size < 50 * 1024 * 1024) {
  throw new Error(`exe 未生成或大小异常：${outputExe}`);
}

const hash = crypto.createHash('sha256').update(fs.readFileSync(outputExe)).digest('hex');

// CU 是可选辅助程序：存在时随发布目录放到 exe 同级 bin/；不存在时后端会明确降级 mock。
const cuName = process.platform === 'win32' ? 'cu-server.exe' : 'cu-server';
const cuCandidates = [
  process.env.OPC_CU_BINARY,
  path.resolve(appRoot, '..', 'relay-2.0', 'target', 'debug', cuName),
].filter(Boolean);
const cuSource = cuCandidates.find((file) => fs.existsSync(file));
let cuReport = null;
if (cuSource) {
  const cuOutput = path.join(releaseRoot, 'bin', cuName);
  copy(cuSource, cuOutput);
  cuReport = {
    path: cuOutput,
    bytes: fs.statSync(cuOutput).size,
    sha256: sha256(fs.readFileSync(cuOutput)),
  };
  console.log(`[build-backend-exe] CU helper=${cuOutput}`);
} else {
  console.log('[build-backend-exe] 未找到 CU helper；后端启动时将明确使用 mock（T4 真实验收需另行提供）');
}

const report = {
  artifact: outputExe,
  // 版本号与 esbuild define 注入、pkg manifest 同源，便于事后核对这份报告打的是哪个版本。
  version: appVersion,
  bytes: fs.statSync(outputExe).size,
  sha256: hash,
  target,
  node: process.version,
  built_at: new Date().toISOString(),
  entry_count: entryPoints.length,
  review_atomic_claim: true,
  review_source_sha256: sha256(reviewSource),
  review_compiled_sha256: sha256(reviewCompiled),
  cu_helper: cuReport,
  native_addon: {
    package: 'better-sqlite3@13.2.0',
    platform_file: 'prebuilds/win32-x64.node',
    packaging: 'pkg VFS asset；运行时由 pkg 释放到 PKG_NATIVE_CACHE_PATH 后 dlopen',
  },
};
const buildReportPath = path.join(releaseRoot, 'opc-agent-backend.build.json');
fs.writeFileSync(buildReportPath, JSON.stringify(report, null, 2));

// 报告写盘后回读断言，避免“报告版本”与 app/package.json 漂移（不是只比内存里的那个变量）。
const writtenVersion = JSON.parse(fs.readFileSync(buildReportPath, 'utf8')).version;
if (writtenVersion !== readAppVersion()) {
  throw new Error(`build.json.version=${writtenVersion} 与 app/package.json=${readAppVersion()} 不一致`);
}

console.log('[build-backend-exe] 4/4 完成');
console.log(`[build-backend-exe] path=${outputExe}`);
console.log(`[build-backend-exe] size=${report.bytes} bytes (${(report.bytes / 1024 / 1024).toFixed(1)} MiB)`);
console.log(`[build-backend-exe] sha256=${hash}`);
