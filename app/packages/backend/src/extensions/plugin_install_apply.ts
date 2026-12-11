import type { ToolDefinition } from '@opc-agent/shared';
import { defineExtensionTool, object, pluginInstallApplyOutput, str } from './contracts.js';
import { applyPluginInstall, type ApplyInstallResult } from './service.js';

export const tool: ToolDefinition<{ plugin_id: string; approval_id: string }, ApplyInstallResult> = defineExtensionTool({
  name: 'plugin_install_apply',
  description: '用已批准的 plugin.install 审批落地插件安装：原子认领审批执行权，重复调用幂等且不产生第二次副作用',
  inputSchema: object({
    plugin_id: str('插件 id'),
    approval_id: str('审批中心返回的审批 id（必须已批准且绑定该插件）'),
  }, ['plugin_id', 'approval_id']),
  outputSchema: pluginInstallApplyOutput,
  risk: 'high',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 20, concurrency: 1 },
  timeoutMs: 15_000,
  limits: { claim_once: true, code_executed: false },
  run: (input, ctx) => applyPluginInstall(ctx, input.plugin_id, input.approval_id),
});
