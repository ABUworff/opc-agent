/** 顺序执行全部 smoke；避免 Windows npm shim / && 差异。前置：后端 4317 在运行。 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const node = process.execPath;
const steps = [
  ['smoke.mjs', ['--import', 'tsx']],
  ['smoke-t2.mjs', []],
  ['smoke-t3.mjs', []],
  ['smoke-t4.mjs', []],
  ['smoke-t5.mjs', []],
  ['smoke-t6.mjs', []],
  ['smoke-t7.mjs', []],
  ['smoke-t8.mjs', []],
  // T9 自带隔离后端与本地桩端点，不依赖 4317 上运行的后端。
  ['smoke-t9.mjs', []],
  // 复核可重放与绑定验收同样自起隔离后端；前端 smoke 不在此列，避免打包验证误启 Electron。
  ['smoke-review.mjs', []],
];
for (const [file, prefix] of steps) {
  console.log(`\n===== ${file} =====`);
  const r = spawnSync(node, [...prefix, path.join(here, file)], {
    cwd: path.resolve(here, '..'), stdio: 'inherit', env: process.env,
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
console.log('\n[smoke:all] T1-T9 + review all passed');
