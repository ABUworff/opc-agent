#!/usr/bin/env node
/**
 * 统一工具层 smoke（Task 13 / TR-13.1）。
 *
 * 串行执行本轮新增的真实后端 smoke，任一失败立即非零退出；不 skip/xfail。
 * 每个子脚本使用独立临时 dataRoot；扩展与 swarm 的隔离注册根在各自脚本内清理。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const nodeArgs = ['--import', 'tsx'];

const suites = [
  ['edit', ['scripts/smoke-edit.mjs']],
  ['sensitive', ['scripts/smoke-sensitive.mjs']],
  ['org-chat', ['scripts/smoke-org-chat.mjs']],
  ['departments', ['scripts/smoke-departments.mjs']],
  ['tasks', ['scripts/smoke-tasks.mjs']],
  ['approvals', ['scripts/smoke-approvals.mjs']],
  ['pwsh-project', ['scripts/smoke-pwsh-project.mjs']],
  ['wait-heartbeat', ['scripts/smoke-wait-heartbeat.mjs']],
  ['wait-bridge', ['scripts/smoke-wait-bridge.mjs']],
  ['run-recovery', ['scripts/smoke-run-recovery.mjs']],
  ['platform-api', ['scripts/smoke-platform-api.mjs']],
  ['network', ['scripts/smoke-network.mjs']],
  ['cu-policy', ['scripts/smoke-cu-policy.mjs']],
  ['agent-loop', ['scripts/smoke-agent-loop.mjs']],
  ['real-model', ['scripts/smoke-real-model.mjs']],
  ['model-config', ['scripts/smoke-model-config.mjs']],
  ['extensions', ['scripts/smoke-extensions.mjs']],
  ['swarm', ['scripts/smoke-swarm.mjs']],
  ['data-root', ['--test', 'scripts/smoke-data-root.mjs']],
];

const failures = [];
for (const [name, extra] of suites) {
  console.log(`\n===== smoke:${name} =====`);
  const result = spawnSync(process.execPath, [...nodeArgs, ...extra], {
    cwd: appRoot,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.status !== 0) {
    failures.push({ name, status: result.status, signal: result.signal });
  }
}

if (failures.length) {
  console.error('\n[smoke-tool-layer] FAIL:', failures.map((f) => `smoke:${f.name}(status=${f.status})`).join(', '));
  process.exitCode = 1;
} else {
  console.log(`\n[smoke-tool-layer] PASS ${suites.length} 套真实后端 smoke`);
}
