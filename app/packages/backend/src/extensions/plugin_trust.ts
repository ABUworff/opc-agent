import type { ToolDefinition } from '@opc-agent/shared';
import { bool, defineExtensionTool, object, pluginStateOutput, str } from './contracts.js';
import { setPluginTrust, type PluginStateResult } from './service.js';

export const tool: ToolDefinition<{ plugin_id: string; trusted?: boolean }, PluginStateResult> = defineExtensionTool({
  name: 'plugin_trust',
  description: '由 owner/admin 显式设置插件信任标志；未信任的插件不能启用或绑定，取消信任会同时停用并撤销其授予',
  inputSchema: object({
    plugin_id: str('插件 id'),
    trusted: bool('true=信任（默认），false=取消信任'),
  }, ['plugin_id']),
  outputSchema: pluginStateOutput,
  risk: 'medium',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 20, concurrency: 1 },
  permissions: ['extensions.trust'],
  limits: { owner_only: true, requires_installed: true },
  run: (input, ctx) => setPluginTrust(ctx, input.plugin_id, input.trusted !== false),
});
