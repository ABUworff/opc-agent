import type { ToolDefinition } from '@opc-agent/shared';
import { defineExtensionTool, object, pluginStateOutput, str } from './contracts.js';
import { setPluginEnabled, type PluginStateResult } from './service.js';

export const tool: ToolDefinition<{ plugin_id: string }, PluginStateResult> = defineExtensionTool({
  name: 'plugin_disable',
  description: '停用插件并撤销它授予的全部工具（只撤销 conditions 标记为本插件的行）；重复停用幂等',
  inputSchema: object({ plugin_id: str('插件 id') }, ['plugin_id']),
  outputSchema: pluginStateOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 20, concurrency: 1 },
  limits: { revokes_plugin_grants_only: true },
  run: (input, ctx) => setPluginEnabled(ctx, input.plugin_id, false),
});
