import type { ToolDefinition } from '@opc-agent/shared';
import { bool, defineExtensionTool, enumOf, integer, object, pluginListOutput, str } from './contracts.js';
import { listPlugins, type ListPluginsInput } from './service.js';

export const tool: ToolDefinition<ListPluginsInput, unknown> = defineExtensionTool({
  name: 'plugin_list',
  description: '分页查询当前租户插件（安装状态、批准、信任、启用、声明工具与权限）；跨租户不可见',
  inputSchema: object({
    plugin_id: str(),
    name: str(),
    install_status: enumOf(['pending_approval', 'installed', 'rejected']),
    enabled: bool(),
    trusted: bool(),
    approved: bool(),
    include_archived: bool(),
    limit: integer(1, 100),
    offset: integer(0),
  }),
  outputSchema: pluginListOutput,
  read: true,
  rateLimit: { per_minute: 60, concurrency: 1 },
  limits: { max_page_size: 100 },
  run: (input, ctx) => listPlugins(ctx, input),
});
