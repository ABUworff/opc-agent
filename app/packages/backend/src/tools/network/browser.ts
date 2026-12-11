import path from 'node:path';
import fs from 'node:fs/promises';
import { Type } from '@sinclair/typebox';
import type { ToolDefinition } from '@opc-agent/shared';
import { getCuAdapter } from '../tools/cu-adapter.js';
import { networkPolicy, validateUrl } from '../../network/safety.js';
import { guardPath } from '../tools/guard.js';

const meta = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' as const, additionalProperties: false };

export const tool: ToolDefinition = {
  name: 'browser', shard: 'tools', tier: 'specific', family: 'network',
  description: '高层浏览器操作：打开/观察/点击/输入/按键/截图/提取/等待；复用 CU 权限、窗口围栏与急停',
  inputSchema: Type.Object({
    action: Type.Union([
      Type.Literal('open'), Type.Literal('observe'), Type.Literal('click'), Type.Literal('type'),
      Type.Literal('key'), Type.Literal('screenshot'), Type.Literal('extract'), Type.Literal('wait_for'),
    ]),
    url: Type.Optional(Type.String({ maxLength: 4000 })),
    selector: Type.Optional(Type.String({ maxLength: 1000 })),
    text: Type.Optional(Type.String({ maxLength: 20_000 })),
    timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 60_000 })),
    expected_window: Type.Optional(Type.String({ maxLength: 300 })),
    permission: Type.Optional(Type.Union([
      Type.Literal('disabled'), Type.Literal('readonly'), Type.Literal('manual'), Type.Literal('auto'),
    ])),
  }, meta),
  outputSchema: Type.Object({
    action: Type.String(), ok: Type.Boolean(), result: Type.Unknown(),
    screenshot_path: Type.Union([Type.String(), Type.Null()]), url: Type.Union([Type.String(), Type.Null()]),
  }, meta),
  errors: [
    { code: 'E_BROWSER_UNAVAILABLE', meaning: 'CU/browser 适配器不可用或不支持该动作' },
    { code: 'E_SSRF_BLOCKED', meaning: 'URL 指向内网或非允许域名' },
    { code: 'E_PERMISSION_DENIED', meaning: '浏览器/CU 权限不足' },
    { code: 'E_STOPPED', meaning: '已急停' },
    { code: 'E_BROWSER_SELECTOR_REQUIRED', meaning: '该动作需要 selector/target' },
  ],
  retryable: false, risk: 'high', sideEffects: 'external', idempotent: false, approval: 'required',
  exposures: ['agent', 'http', 'internal'], timeoutMs: 90_000,
  rateLimit: { per_minute: 12, concurrency: 1 },
  run: async (input, ctx) => {
    const i = input as {
      action: string; url?: string; selector?: string; text?: string; timeout_ms?: number;
      expected_window?: string; permission?: 'disabled' | 'readonly' | 'manual' | 'auto';
    };
    if (i.url) await validateUrl(i.url, networkPolicy());
    if (['click', 'type', 'key', 'wait_for'].includes(i.action) && !i.selector && i.action !== 'key') {
      throw new Error('E_BROWSER_SELECTOR_REQUIRED: click/type/wait_for 需要 selector 或元素引用');
    }
    const adapter = getCuAdapter();
    if (!adapter || adapter.name === 'mock') {
      throw new Error('E_BROWSER_UNAVAILABLE: 未连接真实 CU/浏览器适配器；不会用假截图或假提取冒充成功');
    }
    if (adapter.isStopped()) throw new Error('E_STOPPED: CU 已急停');
    const op = i.action === 'open' ? 'key'
      : i.action === 'extract' || i.action === 'wait_for' ? 'observe'
        : i.action === 'screenshot' ? 'screenshot'
          : i.action as 'observe' | 'click' | 'type' | 'key';
    if (i.permission === 'disabled') throw new Error('E_PERMISSION_DENIED: 浏览器已禁用');
    if (i.permission === 'readonly' && !['observe', 'screenshot', 'extract', 'wait_for'].includes(i.action)) {
      throw new Error('E_PERMISSION_DENIED: readonly 不允许浏览器写操作');
    }
    if (i.action === 'open' && !i.url) throw new Error('E_URL_INVALID: open 需要 url');
    if (['click', 'type', 'key'].includes(i.action) && !['manual', 'auto'].includes(i.permission ?? 'manual')) {
      throw new Error('E_PERMISSION_DENIED: 浏览器写操作需要 manual/auto 权限');
    }
    const response = await adapter.execute({
      op, target: i.selector, expectedWindow: i.expected_window,
      permission: i.permission ?? 'manual',
      args: { text: i.text, url: i.url, timeoutMs: i.timeout_ms ?? 15_000, action: i.action },
    });
    let screenshotPath: string | null = null;
    if (response.imagePath) {
      const shots = path.join(ctx.tenantDir, 'browser');
      await fs.mkdir(shots, { recursive: true });
      const target = await guardPath(path.join(shots, `${Date.now()}-${Math.random().toString(16).slice(2)}.png`), ctx.tenantDir);
      // 真实 adapter 若只返回已有图片路径，复制进租户目录；不删除源文件。
      await fs.copyFile(response.imagePath, target).catch((err) => {
        throw new Error(`E_BROWSER_SCREENSHOT_STORE_FAILED: ${err instanceof Error ? err.message : String(err)}`);
      });
      screenshotPath = target;
    }
    return { action: i.action, ok: true, result: response.result, screenshot_path: screenshotPath, url: i.url ?? null };
  },
};
