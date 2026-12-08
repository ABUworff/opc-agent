/** 引导可用 npm：下载官方 tarball（校验 integrity）→ 解包到 scratchpad → 打印 npm-cli.js 路径 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const OUT = path.resolve(process.argv[2] ?? './npm-bootstrap');
const VERSION = '12.2.3';
const EXPECTED = 'sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==';
const URL = `https://registry.npmjs.org/npm/-/npm-${VERSION}.tgz`;

fs.mkdirSync(OUT, { recursive: true });
const tgz = path.join(OUT, `npm-${VERSION}.tgz`);

if (!fs.existsSync(tgz)) {
  console.log(`[bootstrap] 下载 ${URL}`);
  const res = await fetch(URL);
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
}

const buf = fs.readFileSync(tgz);
const digest = crypto.createHash('sha512').update(buf).digest('base64');
if (`sha512-${digest}` !== EXPECTED) throw new Error('[bootstrap] integrity 不匹配');
console.log(`[bootstrap] integrity OK (${buf.length} bytes)`);

const dir = path.join(OUT, `npm-${VERSION}`);
const marker = path.join(dir, 'bin', 'npm-cli.js');
if (!fs.existsSync(marker)) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // Windows 自带 tar（bsdtar）可直接解 .tgz；npm 包内统一为 package/ 前缀。
  execFileSync('tar', ['-xzf', tgz, '-C', dir, '--strip-components=1'], { stdio: 'inherit' });
}
if (!fs.existsSync(marker)) throw new Error('[bootstrap] 解包后仍找不到 bin/npm-cli.js');
console.log(marker);
