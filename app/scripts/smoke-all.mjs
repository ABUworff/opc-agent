/**
 * 后端全量 smoke 聚合器（顺序执行，前面失败立即非零退出；避免 Windows npm shim / && 差异）。
 *
 * 覆盖范围与 `npm run smoke:all` 的**后端部分**等价：
 *   1. 旧业务链 T1–T9 + 复核专项（直接跑各脚本）
 *   2. 本轮新增真实后端 smoke 15 套（`smoke-tool-layer.mjs`：
 *      edit/sensitive/org-chat/tasks/approvals/wait-heartbeat/wait-bridge/run-recovery/
 *      platform-api/network/cu-policy/agent-loop/extensions/swarm/data-root）
 *
 * 为什么不在本文件里跑 `smoke:frontend` / `smoke:platform-ui`：
 *   这两套是真实 Electron + CDP 的前端验收，自带桩后端与独立 dataRoot，与“被测后端进程”无关。
 *   `verify-packaged-backend.mjs` 用本文件验证安装版 exe，若在此拉起 Electron 会让结论与 exe 脱钩，
 *   并在打包验证环境里误启窗口。它们仍由 `npm run smoke:all`（本地）/ `npm run smoke:frontend` /
 *   `npm run smoke:platform-ui` 覆盖，不是 skip：本文件只负责后端与工具层。
 *
 * 前置：T1–T8 需要后端已在运行（默认 4317，可用 OPC_URL 覆盖）；T9/复核/工具层自起隔离后端。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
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
  // 复核可重放与绑定验收同样自起隔离后端。
  ['smoke-review.mjs', []],
  // 本轮新增工具层 15 套真实后端 smoke（Task 13 / TR-13.1）；其内部只在失败时整体非零退出。
  ['smoke-tool-layer.mjs', []],
];

for (const [file, prefix] of steps) {
  console.log(`\n===== ${file} =====`);
  const r = spawnSync(node, [...prefix, path.join(here, file)], {
    cwd: appRoot, stdio: 'inherit', env: process.env,
  });
  if (r.status !== 0) {
    console.error(`\n[smoke:all] FAIL 于 ${file}（status=${r.status ?? r.signal}）；后续步骤未执行`);
    process.exit(r.status ?? 1);
  }
}
console.log('\n[smoke:all] T1-T9 + review + tool-layer(17 套) all passed');
