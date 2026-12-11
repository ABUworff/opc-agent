/* 把多尺寸 PNG 打包成 Windows .ico（PNG 压缩条目，Vista+ 支持）
   用法：node pack-ico.cjs <pngDir> <out.ico> <size,size,...> */
const fs = require('node:fs');
const path = require('node:path');

const dir = path.resolve(process.argv[2]);
const out = path.resolve(process.argv[3]);
const sizes = (process.argv[4] || '16,24,32,48,64,128,256').split(',').map(Number);

const images = sizes.map((s) => {
  const file = path.join(dir, 'icon-' + s + '.png');
  if (!fs.existsSync(file)) throw new Error('缺少图标文件：' + file);
  return { size: s, data: fs.readFileSync(file) };
});

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);

const entries = Buffer.alloc(16 * images.length);
let offset = 6 + 16 * images.length;
images.forEach((img, i) => {
  const at = i * 16;
  entries[at] = img.size >= 256 ? 0 : img.size;
  entries[at + 1] = img.size >= 256 ? 0 : img.size;
  entries[at + 2] = 0;
  entries[at + 3] = 0;
  entries.writeUInt16LE(1, at + 4);
  entries.writeUInt16LE(32, at + 6);
  entries.writeUInt32LE(img.data.length, at + 8);
  entries.writeUInt32LE(offset, at + 12);
  offset += img.data.length;
});

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.concat([header, entries].concat(images.map((i) => i.data))));

const buf = fs.readFileSync(out);
const count = buf.readUInt16LE(4);
const list = [];
for (let i = 0; i < count; i++) {
  const at = 6 + i * 16;
  const w = buf[at] === 0 ? 256 : buf[at];
  const h = buf[at + 1] === 0 ? 256 : buf[at + 1];
  const len = buf.readUInt32LE(at + 8);
  const off = buf.readUInt32LE(at + 12);
  const isPng = buf[off] === 0x89 && buf[off + 1] === 0x50;
  list.push(w + 'x' + h + ' ' + len + 'B ' + (isPng ? 'PNG' : '?'));
}
console.log('[pack-ico] ' + path.basename(out) + ' ' + buf.length + 'B, 条目 ' + count + ': ' + list.join(', '));
