/**
 * 本机一次性写令牌（设置页保存/测试/清密钥接口的二次鉴权）。
 *
 * 生成：后端进程启动时生成 32 字节随机值；进程重启即换新，旧令牌立即失效。
 * 传递：写入 `<dataRoot>/local-token`（尽力收到 0600），由 Electron 主进程读取后经 preload
 *       交给 renderer，请求时放在 `x-opc-local-token` 头里。
 *       不进 `/api/health`、不写日志、不进 trace、不进 settings 表——任何持久化记录里都不留它。
 *
 * 威胁模型（一句话）：挡的是“本机任意网页通过 127.0.0.1 匿名驱动设置接口”（网页读不到本地文件），
 * 但挡不住已在同一 Windows 用户下运行的本地进程（它能读同一份文件——不过那种进程本来也能读环境变量
 * 与后端内存，令牌无法也不应解决这个问题）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { getDb } from '../data/db.js';

export const LOCAL_TOKEN_HEADER = 'x-opc-local-token';
export const LOCAL_TOKEN_FILE = 'local-token';

let cachedToken: string | null = null;
let cachedFile: string | null = null;

export function localTokenPath(dataRoot?: string): string {
  return path.join(dataRoot ?? getDb().dataRoot, LOCAL_TOKEN_FILE);
}

/**
 * 确保本进程有令牌并落到约定文件。
 * 落盘失败不降级为“无令牌”（那会让写接口裸奔）：内存令牌仍生效，但会打印错误让人来修。
 */
export function ensureLocalToken(dataRoot?: string): { token: string; file: string } {
  const file = localTokenPath(dataRoot);
  if (cachedToken && cachedFile === file) return { token: cachedToken, file };
  const token = crypto.randomBytes(32).toString('base64url');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, token, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* Windows 上 chmod 语义有限，尽力而为 */ }
  } catch (err) {
    // 只打印路径与原因，绝不打印令牌本身。
    console.error(`[local-token] 无法写入 ${file}：${err instanceof Error ? err.message : String(err)}；`
      + '写接口仍要求令牌，但 Electron 主进程可能读不到，请检查数据目录权限');
  }
  cachedToken = token;
  cachedFile = file;
  return { token, file };
}

/** 当前进程令牌（smoke/主进程同进程场景用）；未生成时返回 null，不会隐式创建。 */
export function currentLocalToken(): string | null {
  return cachedToken;
}

export type LocalTokenCheck =
  | { ok: true }
  | { ok: false; status: 401 | 403; code: 'E_LOCAL_TOKEN_REQUIRED' | 'E_LOCAL_TOKEN_INVALID'; message: string };

/** 校验写请求的一次性令牌：缺失 401，不匹配 403；两者都不透露正确值。 */
export function verifyLocalToken(req: IncomingMessage, dataRoot?: string): LocalTokenCheck {
  let expected = cachedToken;
  if (!expected) {
    try {
      expected = ensureLocalToken(dataRoot).token;
    } catch {
      expected = null;
    }
  }
  const header = req.headers?.[LOCAL_TOKEN_HEADER];
  const provided = (Array.isArray(header) ? header[0] : header ?? '').trim();
  if (!provided) {
    return {
      ok: false, status: 401, code: 'E_LOCAL_TOKEN_REQUIRED',
      message: `写接口需要本机一次性令牌（${LOCAL_TOKEN_HEADER}），由 Electron 主进程从数据目录的 ${LOCAL_TOKEN_FILE} 读取`,
    };
  }
  if (!expected || !timingSafeEqual(provided, expected)) {
    return {
      ok: false, status: 403, code: 'E_LOCAL_TOKEN_INVALID',
      message: '本机一次性令牌无效或已随进程重启失效',
    };
  }
  return { ok: true };
}

/** 模拟进程重启（smoke 用）：清掉内存令牌，下次 ensure 会生成新值并覆盖文件。 */
export function resetLocalToken(): void {
  cachedToken = null;
  cachedFile = null;
}

function timingSafeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
