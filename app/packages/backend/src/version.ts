/**
 * 版本号单一事实源：**以 `app/package.json` 的 `version` 为准**，源码里不再写死任何数字。
 *
 * 取值（进程启动时算一次，之后是常量，没有热路径文件读取）：
 * 1. 打包态：`scripts/build-backend-exe.mjs` 用 esbuild `define` 把 package.json 的 version
 *    注入 `__OPC_VERSION__` 字面量 → 运行期零文件读取（SEA 快照里也没有 app/package.json 可读）。
 * 2. 开发态（tsx / tsc 直跑）：读一次 `app/package.json`（约 1KB）；读不到就退到 `0.0.0-unknown`
 *    并在启动日志里说明原因，绝不悄悄报一个看起来正常的旧版本号。
 *
 * 为什么不生成 `version.generated.ts`：那种文件要么提交进仓库（会过期 —— 正是这次要根治的毛病），
 * 要么被 gitignore（新 clone / CI 里 `tsc --noEmit` 直接找不到模块）。define 注入没有这个两难。
 */
import fs from 'node:fs';

/** 由构建脚本注入；未注入时（开发态）为 undefined。 */
declare const __OPC_VERSION__: string | undefined;

function injectedVersion(): string | null {
  // 打包态被常量替换后这里就是 `typeof "0.3.0"`，开发态则是 `typeof undefined`，两种都安全。
  return typeof __OPC_VERSION__ === 'string' && __OPC_VERSION__.trim()
    ? __OPC_VERSION__.trim()
    : null;
}

function versionFromPackageJson(): string | null {
  // 源码态：app/packages/backend/src/version.ts → app/package.json（向上三级）
  // 编译态：app/packages/backend/dist/version.js → app/package.json（同样向上三级）
  const candidates = [
    new URL('../../../package.json', import.meta.url),
    new URL('package.json', `file://${process.cwd().replace(/\\/g, '/').replace(/\/+$/, '')}/`),
  ];
  for (const url of candidates) {
    try {
      const parsed = JSON.parse(String(fs.readFileSync(url, 'utf8'))) as { name?: unknown; version?: unknown };
      // 只认 opc-agent 自己的 package.json，避免在别的 cwd 下读到无关项目的版本。
      if (parsed.name === 'opc-agent' && typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // 继续尝试下一个候选路径。
    }
  }
  return null;
}

const fromBuild = injectedVersion();
const fromPackage = fromBuild ? null : versionFromPackageJson();

/** 当前后端版本；未知时是 `0.0.0-unknown`（会被启动日志点名）。 */
export const VERSION: string = fromBuild ?? fromPackage ?? '0.0.0-unknown';

/** 版本来源，便于排障（不对外暴露内部路径）。 */
export const VERSION_SOURCE: 'build' | 'package.json' | 'unknown' =
  fromBuild ? 'build' : fromPackage ? 'package.json' : 'unknown';

if (VERSION === '0.0.0-unknown') {
  console.warn('[backend] 无法确定版本号：构建未注入 __OPC_VERSION__ 且读不到 app/package.json；'
    + '打包产物请确认 build-backend-exe 的 define 注入生效');
}
