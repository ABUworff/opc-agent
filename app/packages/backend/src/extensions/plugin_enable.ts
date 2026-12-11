import type { ToolDefinition } from '@opc-agent/shared';
import { defineExtensionTool, object, pluginStateOutput, str } from './contracts.js';
import { setPluginEnabled, type PluginStateResult } from './service.js';

export const tool: ToolDefinition<{ plugin_id: string }, PluginStateResult> = defineExtensionTool({
  name: 'plugin_enable',
  description: '启用插件；必须同时满足已批准安装且被 owner 显式信任，否则明确拒绝，不放行任何声明外能力',
  inputSchema: object({ plugin_id: str('插件 id') }, ['plugin_id']),
  outputSchema: pluginStateOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 20, concurrency: 1 },
  limits: { requires_approved: true, requires_trusted: true, code_executed: false },
  run: (input, ctx) => setPluginEnabled(ctx, input.plugin_id, true),
});
