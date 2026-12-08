/**
 * grep 工具（工具清单 §4.4）——只读，retryable=true
 * 自写：glob 找文件 + 正则匹配 + 超时保护 + 结果上限。
 * 二进制文件跳过；单行超长截断，防内存爆炸。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolDefinition } from '@opc-agent/shared';
import { GrepInput, GrepOutput } from '@opc-agent/shared';
import { guardPath } from './guard.js';
import { MAX_FILE_BYTES } from './guard.js';
import { tenantDir } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';

interface In { pattern: string; root: string; glob?: string; maxResults?: number; timeoutMs?: number }
interface Match { file: string; line: number; text: string }
interface Out { matches: Match[]; truncated: boolean }

const MAX_LINE_CHARS = 2000;

export const tool: ToolDefinition<In, Out> = {
  name: 'grep',
  shard: 'tools',
  tier: 'specific',
  description: '在根目录内按正则搜索文件内容，支持 glob 限定文件类型，带超时与结果上限',
  inputSchema: GrepInput,
  outputSchema: GrepOutput,
  errors: [
    { code: 'E_BAD_REGEX', meaning: '正则表达式非法' },
    { code: 'E_TIMEOUT', meaning: '搜索超时' },
    { code: 'E_ROOT_OUT_OF_SCOPE', meaning: '根目录不在允许范围' },
    { code: 'E_PATH_OUT_OF_SCOPE', meaning: '根目录越出租户目录' },
  ],
  retryable: true,
  run: async (input, ctx) => {
    let re: RegExp;
    try { re = new RegExp(input.pattern); }
    catch { throw new Error('E_BAD_REGEX: 正则表达式非法'); }

    const tenantRoot = tenantDir(getDb().dataRoot, ctx.tenantId);
    const root = await guardPath(input.root, tenantRoot, true);
    const stat = await fs.stat(root).catch(() => null);
    if (!stat || !stat.isDirectory()) throw new Error('E_ROOT_OUT_OF_SCOPE: 根目录不存在或不是目录');

    const maxResults = input.maxResults ?? 100;
    const timeoutMs = input.timeoutMs ?? 5000;
    const deadline = Date.now() + timeoutMs;
    const matches: Match[] = [];
    let truncated = false;

    // 用 fs.glob 枚举候选文件（限定 glob 模式或全部）
    const filePattern = input.glob ? `**/${input.glob}` : '**/*';
    const iter = fs.glob(filePattern, { cwd: root, withFileTypes: true });

    for await (const entry of iter) {
      if (Date.now() > deadline) throw new Error('E_TIMEOUT: 搜索超时');
      if (!entry.isFile()) continue;
      // fs.glob withFileTypes 返回 Dirent：parentPath 已是绝对路径，直接拼 name。
      const parent = (entry as unknown as { parentPath?: string }).parentPath;
      const filePath = parent
        ? path.join(parent, String(entry.name))
        : path.resolve(root, String(entry.name));
      const safePath = await guardPath(filePath, root).catch(() => null);
      if (!safePath) continue;

      const fstat = await fs.stat(safePath).catch(() => null);
      if (!fstat || !fstat.isFile() || fstat.size > MAX_FILE_BYTES) continue;

      const content = await fs.readFile(safePath, 'utf8').catch(() => null);
      if (content === null) continue; // 二进制/不可读，跳过

      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        if (!re.test(lines[i])) continue;
        const text = lines[i].length > MAX_LINE_CHARS ? lines[i].slice(0, MAX_LINE_CHARS) + '…' : lines[i];
        matches.push({ file: safePath, line: i + 1, text });
        if (matches.length >= maxResults) { truncated = true; break; }
      }
      if (truncated) break;
    }
    return { matches, truncated };
  },
};
