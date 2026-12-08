/**
 * glob 工具（工具清单 §4.3）——只读，retryable=true
 * 原生 fs.glob（Node 22+），限定根目录 + 结果数上限。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolDefinition } from '@opc-agent/shared';
import { GlobInput, GlobOutput } from '@opc-agent/shared';
import { guardPath } from './guard.js';
import { tenantDir } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';

interface In { pattern: string; root: string; maxResults?: number }
interface Out { files: string[]; truncated: boolean }

export const tool: ToolDefinition<In, Out> = {
  name: 'glob',
  shard: 'tools',
  tier: 'specific',
  description: '按 glob 模式匹配文件，限定根目录内，结果数有上限',
  inputSchema: GlobInput,
  outputSchema: GlobOutput,
  errors: [
    { code: 'E_ROOT_OUT_OF_SCOPE', meaning: '根目录不在允许范围' },
    { code: 'E_PATH_OUT_OF_SCOPE', meaning: '根目录越出租户目录或模式匹配结果逃逸' },
    { code: 'E_BAD_PATTERN', meaning: 'glob 模式非法' },
  ],
  retryable: true,
  run: async (input, ctx) => {
    const tenantRoot = tenantDir(getDb().dataRoot, ctx.tenantId);
    const root = await guardPath(input.root, tenantRoot, true);
    const stat = await fs.stat(root).catch(() => null);
    if (!stat || !stat.isDirectory()) throw new Error('E_ROOT_OUT_OF_SCOPE: 根目录不存在或不是目录');

    const maxResults = input.maxResults ?? 100;
    const matches: string[] = [];
    let truncated = false;

    // Node 22+ fs.glob：返回相对 cwd 的路径，用 cwd 限定根目录
    const iter = fs.glob(input.pattern, { cwd: root, withFileTypes: false });
    try {
      for await (const entry of iter) {
        const rel = String(entry);
        const abs = path.resolve(root, rel);
        // 防 glob 结果逃逸（如 ../ 模式）
        try { await guardPath(abs, root); } catch { continue; }
        if (matches.length >= maxResults) { truncated = true; break; }
        matches.push(abs);
      }
    } catch (err) {
      throw new Error(`E_BAD_PATTERN: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { files: matches.sort(), truncated };
  },
};
