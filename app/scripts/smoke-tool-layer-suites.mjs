/**
 * 工具层 smoke 套件清单的**唯一来源**。
 *
 * 为什么单独抽出来：`smoke-tool-layer.mjs` 按它顺序执行，`smoke-all.mjs` 的汇总行
 * 也用它算套数。之前汇总行写死「17 套」，清单后来加到 19 套，打印就和事实不符。
 * 清单变动时只改这里，两处输出自动跟上。
 */
export const toolLayerSuites = [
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
