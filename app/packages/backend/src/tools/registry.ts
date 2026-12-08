/**
 * 工具注册表（工具规范 v1.0 §2）
 * 显式声明分片与加载顺序 + 启动时目录扫描；不做运行时热插拔。
 * 加工具只加文件，不改本文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ToolDefinition } from '@opc-agent/shared';

/** 显式分片与加载顺序（可控、可查） */
export const SHARD_ORDER = ['system', 'tools', 'trigger', 'marketing', 'secretary', 'dev', 'audit', 'review', 'memory'] as const;

const registry = new Map<string, ToolDefinition>();

/** 启动时扫描各分片目录，动态导入导出 tool 的 .js/.ts 文件 */
export async function loadTools(baseDir: string): Promise<Map<string, ToolDefinition>> {
  registry.clear();
  for (const shard of SHARD_ORDER) {
    const dir = path.join(baseDir, shard);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith('.d.ts'));
    for (const file of files.sort()) {
      const mod = await import(pathToFileURL(path.join(dir, file)).href) as { tool?: ToolDefinition };
      if (!mod.tool) continue;
      if (registry.has(mod.tool.name)) {
        throw new Error(`E_TOOL_DUPLICATE: 工具名重复 ${mod.tool.name}`);
      }
      registry.set(mod.tool.name, mod.tool);
    }
  }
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

export function toolNames(): string[] {
  return [...registry.keys()];
}
