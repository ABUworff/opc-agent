import type { ToolDefinition } from '@opc-agent/shared';
import { defineExtensionTool, object, pluginBindOutput, str } from './contracts.js';
import { bindPlugin, type BindPluginResult } from './service.js';

export const tool: ToolDefinition<{ plugin_id: string; agent_id: string }, BindPluginResult> = defineExtensionTool({
  name: 'plugin_bind',
  description: '把已安装/已信任/已启用的插件绑定到 Agent：只把它声明的工具写入 tool_grants（conditions 标记来源），不改动其他来源的授权',
  inputSchema: object({
    plugin_id: str('插件 id'),
    agent_id: str('目标 Agent id；必须存在、未归档且属于当前租户'),
  }, ['plugin_id', 'agent_id']),
  outputSchema: pluginBindOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 30, concurrency: 1 },
  limits: { grants_declared_tools_only: true, overwrites_other_grants: false },
  run: (input, ctx) => bindPlugin(ctx, input.plugin_id, input.agent_id),
});
