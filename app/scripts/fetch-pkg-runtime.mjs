/**
 * 预热 @yao-pkg/pkg 的 Node 运行时缓存（国内网络直连 nodejs.org 常超时）。
 * 从 npmmirror 镜像下载后校验官方 dist 的 SHA-256，再放入 pkg 的 sea 缓存目录。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = '22.23.5';
const NAME = `node-v${VERSION}-win-x64`;
const CACHE_DIR = path.join(os.homedir(), '.pkg-cache', 'sea');
const ZIP = path.join(CACHE_DIR, `${NAME}.zip`);
const MIRRORS = [
  `https://npmmirror.com/mirrors/node/v${VERSION}/${NAME}.zip`,
  `https://nodejs.org/dist/v${VERSION}/${NAME}.zip`,
];
const SHASUMS = [
  `https://npmmirror.com/mirrors/node/v${VERSION}/SHASUMS256.txt`,
  `https://nodejs.org/dist/v${VERSION}/SHASUMS256.txt`,
];

async function getText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}

async function main() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  let expected = null;
  for (const url of SHASUMS) {
    try {
      const text = await getText(url);
      const line = text.split(/\r?\n/).find((l) => l.trim().endsWith(`${NAME}.zip`));
      if (line) { expected = line.trim().split(/\s+/)[0]; console.log(`[pkg-runtime] 校验值来源 ${url}`); break; }
    } catch (err) {
      console.log(`[pkg-runtime] 跳过 ${url}: ${err.message}`);
    }
  }
  if (!expected) throw new Error('无法获得官方 SHA-256，拒绝放置未校验的运行时');

  let buffer = null;
  for (const url of MIRRORS) {
    try {
      console.log(`[pkg-runtime] 下载 ${url}`);
      const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      buffer = Buffer.from(await res.arrayBuffer());
      break;
    } catch (err) {
      console.log(`[pkg-runtime] 失败 ${url}: ${err.message}`);
    }
  }
  if (!buffer) throw new Error('所有下载源均失败');

  const actual = crypto.createHash('sha256').update(buffer).digest('hex');
  if (actual !== expected) {
    throw new Error(`SHA-256 不匹配：expected ${expected} actual ${actual}`);
  }
  fs.writeFileSync(ZIP, buffer);
  fs.writeFileSync(`${ZIP}.ok`, '');
  const exe = path.join(CACHE_DIR, `${NAME}.exe`);
  if (fs.existsSync(exe)) fs.rmSync(exe, { force: true });
  console.log(`[pkg-runtime] 已放置 ${ZIP}（${buffer.length} 字节，SHA-256 校验通过）`);
}

main().catch((err) => {
  console.error('[pkg-runtime] 失败:', err.message);
  process.exit(1);
});
