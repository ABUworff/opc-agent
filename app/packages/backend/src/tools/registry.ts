/**
 * 工具注册表（工具规范 v1.0 §2）
 * 显式声明分片与加载顺序 + 启动时目录扫描；不做运行时热插拔。
 * 加工具只加文件，不改本文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeGovernance, type ToolDefinition } from '@opc-agent/shared';
import { getDb } from '../data/db.js';

/** 显式分片与加载顺序（可控、可查） */
export const SHARD_ORDER = [
  'system', 'tools', 'platform', 'org', 'communication', 'tasks', 'runtime',
  'swarm', 'extensions', 'network', 'trigger', 'marketing', 'secretary', 'dev',
  'audit', 'review', 'memory',
] as const;

const registry = new Map<string, ToolDefinition>();

/** 启动时扫描各分片目录，动态导入导出 tool 的 .js/.ts 文件 */
export async function loadTools(baseDir: string): Promise<Map<string, ToolDefinition>> {
  registry.clear();
  const backendSrcRoot = path.resolve(baseDir, '..');
  for (const shard of SHARD_ORDER) {
    // 既有工具位于 src/tools/<shard>；业务垂直模块位于 src/<shard>。
    // 两者都只扫描该目录一级文件，不递归加载 service/common，避免副作用与重复注册。
    const candidates = [
      path.join(baseDir, shard),
      ...(path.resolve(baseDir) === path.join(backendSrcRoot, 'tools')
        ? [path.join(backendSrcRoot, shard)]
        : []),
    ];
    for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith('.d.ts'));
    for (const file of files.sort()) {
      const mod = await import(pathToFileURL(path.join(dir, file)).href) as { tool?: ToolDefinition; tools?: ToolDefinition[] };
      const definitions = mod.tools ?? (mod.tool ? [mod.tool] : []);
      for (const definition of definitions) {
        if (registry.has(definition.name)) {
          throw new Error(`E_TOOL_DUPLICATE: 工具名重复 ${definition.name}`);
        }
        validateDefinition(definition, file);
        const governance = normalizeGovernance(definition.name, definition, definition.tier);
        const legacyHttp = ['read', 'write', 'glob', 'grep', 'pwsh', 'cu'].includes(definition.name)
          && definition.exposures === undefined;
        registry.set(definition.name, {
          ...definition, ...governance,
          ...(legacyHttp ? { exposures: ['agent', 'http', 'internal'] } : {}),
        });
      }
    }
    }
  }
  try {
    const { setKnownToolNames } = await import('../org/service.js');
    setKnownToolNames([...registry.keys()]);
  } catch { /* 独立契约探针可以不加载 org 服务 */ }
  return registry;
}

export function getTool(name: string): ToolDefinition | undefined {
  return registry.get(name);
}

export function listTools(keyword?: string, shard?: string): ToolDefinition[] {
  return [...registry.values()].filter((t) =>
    (!keyword || t.name.includes(keyword) || t.description.includes(keyword)) &&
    (!shard || t.shard === shard)
  );
}

/** 只返回已授权给 Agent 的工具；未授权工具对模型完全不可见。 */
export function listGrantedTools(tenantId: string, agentId: string, keyword?: string): ToolDefinition[] {
  const rows = getDb().sqlite.prepare(`
    SELECT tool_name FROM tool_grants WHERE tenant_id = ? AND agent_id = ? AND allowed = 1
  `).all(tenantId, agentId) as Array<{ tool_name: string }>;
  const granted = new Set(rows.map((r) => r.tool_name));
  return listTools(keyword).filter((t) => granted.has(t.name));
}

export function toolNames(): string[] {
  return [...registry.keys()];
}

function validateDefinition(tool: ToolDefinition, file: string): void {
  if (!/^[a-z][a-z0-9_]{1,80}$/.test(tool.name)) throw new Error(`E_TOOL_CONTRACT_INVALID: ${file} 的 name 非法`);
  if (!tool.description || tool.description.length < 4) throw new Error(`E_TOOL_CONTRACT_INVALID: ${tool.name} 缺少 description`);
  for (const key of ['inputSchema', 'outputSchema'] as const) {
    const schema = tool[key] as Record<string, unknown> | undefined;
    if (!schema || typeof schema !== 'object') throw new Error(`E_TOOL_CONTRACT_INVALID: ${tool.name} 缺少 ${key}`);
    if (schema.$schema !== 'http://json-schema.org/draft-07/schema#') {
      throw new Error(`E_TOOL_CONTRACT_INVALID: ${tool.name}.${key} 必须显式使用 draft-07`);
    }
    if (schema.type !== 'object') throw new Error(`E_TOOL_CONTRACT_INVALID: ${tool.name}.${key} 必须是 object`);
  }
  if (!Array.isArray(tool.errors)) throw new Error(`E_TOOL_CONTRACT_INVALID: ${tool.name}.errors 必须是数组`);
  if (typeof tool.retryable !== 'boolean' || typeof tool.run !== 'function') {
    throw new Error(`E_TOOL_CONTRACT_INVALID: ${tool.name} 的 retryable/run 不完整`);
  }
}
