import type { ToolDefinition } from '@opc-agent/shared';
import {
  defineExtensionTool, nestedObject, nullableStr, object, pluginInstallOutput, str, stringArray,
} from './contracts.js';
import { installPlugin, type InstallPluginInput, type PluginInstallResult } from './service.js';

export const pluginInstallInput = object({
  name: str('插件名称，同租户内同名同版本唯一'),
  version: str('插件版本'),
  source: str('来源描述（本地路径/内置标识）；仅元数据，不会加载任何代码'),
  tools: stringArray(),
  permissions: stringArray(),
  manifest: nestedObject({
    description: nullableStr(),
    entry: nullableStr('入口文件标识；只作元数据，不会被 require/import'),
    capabilities: stringArray(),
  }),
}, ['name', 'version', 'source', 'tools']);

export const tool: ToolDefinition<InstallPluginInput, PluginInstallResult> = defineExtensionTool({
  name: 'plugin_install',
  description: '登记插件安装：只创建 pending_approval 记录并在审批中心登记 plugin.install 审批，不安装、不启用、不加载任何代码',
  inputSchema: pluginInstallInput,
  outputSchema: pluginInstallOutput,
  risk: 'high',
  sideEffects: 'write',
  idempotent: true,
  rateLimit: { per_minute: 10, concurrency: 1 },
  timeoutMs: 15_000,
  limits: {
    max_plugins_per_tenant: 100,
    max_declared_tools: 50,
    requires_owner_approval: true,
    code_executed: false,
  },
  examples: [{
    input: {
      name: 'git-helper',
      version: '1.0.0',
      source: 'local:./plugins/git-helper',
      tools: ['plugin_list', 'skill_list'],
      manifest: { description: '读取仓库状态并汇总', entry: 'index.js', capabilities: ['git'] },
    },
    output: {
      plugin_id: 'plugin_example', install_status: 'pending_approval',
      approval_id: 'approval_example', noop: false,
    },
    description: '必须在审批中心被 owner 批准并调用 plugin_install_apply 后才是 installed；默认不信任。',
  }],
  run: (input, ctx) => installPlugin(ctx, input),
});
