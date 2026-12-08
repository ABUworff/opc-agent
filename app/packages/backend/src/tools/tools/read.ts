/**
 * read 工具（工具清单 §4.1）——只读，retryable=true
 * 路径双重校验 + 行范围 + 大小上限 + 归类错误码。
 */
import fs from 'node:fs/promises';
import type { ToolDefinition } from '@opc-agent/shared';
import { ReadInput, ReadOutput } from '@opc-agent/shared';
import { guardPath, MAX_FILE_BYTES } from './guard.js';
import { tenantDir } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';

interface In { path: string; offset?: number; limit?: number }
interface Out { content: string; totalLines: number; truncated: boolean }

export const tool: ToolDefinition<In, Out> = {
  name: 'read',
  shard: 'tools',
  tier: 'specific',
  description: '读取文本文件，支持行范围（offset/limit），路径限定 dataRoot 内',
  inputSchema: ReadInput,
  outputSchema: ReadOutput,
  errors: [
    { code: 'E_PATH_OUT_OF_SCOPE', meaning: '路径不在允许目录内' },
    { code: 'E_NOT_FOUND', meaning: '文件不存在' },
    { code: 'E_TOO_LARGE', meaning: '文件超过大小上限' },
  ],
  retryable: true,
  run: async (input, ctx) => {
    const root = tenantDir(getDb().dataRoot, ctx.tenantId);
    const target = await guardPath(input.path, root);
    let stat;
    try { stat = await fs.stat(target); }
    catch { throw new Error('E_NOT_FOUND: 文件不存在或不可读'); }
    if (!stat.isFile()) throw new Error('E_NOT_FOUND: 目标不是文件');
    if (stat.size > MAX_FILE_BYTES) throw new Error(`E_TOO_LARGE: 文件 ${stat.size} 字节超过上限 ${MAX_FILE_BYTES}`);

    const raw = await fs.readFile(target, 'utf8');
    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 2000;
    const slice = lines.slice(offset, offset + limit);
    return {
      content: slice.join('\n'),
      totalLines,
      truncated: offset + slice.length < totalLines,
    };
  },
};
