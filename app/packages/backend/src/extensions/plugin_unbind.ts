import type { ToolDefinition } from '@opc-agent/shared';
import { defineExtensionTool, object, pluginUnbindOutput, str } from './contracts.js';
import { unbindPlugin, type UnbindPluginResult } from './service.js';

export const tool: ToolDefinition<{ plugin_id: string; agent_id: string }, UnbindPluginResult> = defineExtensionTool({
  name: 'plugin_unbind',
  description: '解除插件与 Agent 的绑定：只撤销该插件授予的工具，其他来源授权的工具保持有效；重复解绑幂等',
  inputSchema: object({
    plugin_id: str('插件 id'),
    agent_id: str('目标 Agent id'),
  }, ['plugin_id', 'agent_id']),
  outputSchema: pluginUnbindOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 30, concurrency: 1 },
  limits: { revokes_plugin_grants_only: true },
  run: (input, ctx) => unbindPlugin(ctx, input.plugin_id, input.agent_id),
});
