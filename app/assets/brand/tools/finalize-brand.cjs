/* 最终品牌资产组装：选定案 C（文稿+印 · 精修定稿）→ 正式 SVG（字标已转曲）
   用法：node finalize-brand.cjs
   产出：../svg/opc-agent-mark.svg、opc-agent-mark-bar.svg、
         opc-agent-logo.svg、opc-agent-logo-dark.svg、../exports/final/jobs.json */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SVG_DIR = path.join(ROOT, 'svg');
const FINAL_DIR = path.join(ROOT, 'exports', 'final');
const OUTLINE = path.join(__dirname, 'outline.json');

const CONCEPT = 'concept-c';
const INK = '#15181E';
const INK_D = '#D8DCE3';
const SEAL = '#C8402B';
const SEAL_D = '#E4583F';

function textPaths(info, fill) {
  const s = info.scale;
  let out = '';
  for (const p of info.paths) {
    out += '<path d="' + p.d + '" fill="' + fill + '" transform="translate(' + p.x + ',0) scale(' + s + ',-' + s + ')"/>';
  }
  return out;
}

/* 横版字标：方印 + 「OWNER」（Pirata One 哥特体，全部转曲）。
   accent=false 走墨色，accent=true 走朱红；两版都是正式资产。 */
function lockup(markBody, info, dark, accent) {
  const ink = dark ? INK_D : INK;
  const seal = dark ? SEAL_D : SEAL;
  const word = accent ? seal : ink;
  const own = info.own;
  const x = 220;
  const baseline = 162;
  const width = Math.ceil(x + own.width);
  const height = 220;
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + ' ' + height + '" width="' + width + '" height="' + height + '" role="img" aria-label="OWNER">'
    + '<g transform="translate(0,26) scale(0.1640625)">' + markBody + '</g>'
    + '<g transform="translate(' + x + ',' + baseline + ')">' + textPaths(own, word) + '</g>'
    + '</svg>';
}

fs.mkdirSync(FINAL_DIR, { recursive: true });

let info = null;
if (fs.existsSync(OUTLINE)) {
  info = JSON.parse(fs.readFileSync(OUTLINE, 'utf8'));
} else {
  execFileSync('python', [path.join(__dirname, 'outline_text.py')], { stdio: 'inherit' });
  info = JSON.parse(fs.readFileSync(OUTLINE, 'utf8'));
}

const conceptSvg = fs.readFileSync(path.join(SVG_DIR, CONCEPT + '-mark.svg'), 'utf8');
const inner = conceptSvg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');

const markSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024" role="img" aria-label="一人公司agent">'
  + inner
  + '</svg>';

/* 标题栏变体：稿线提亮、底板压平并加一道发丝描边，让方印在深色带上仍有轮廓 */
const barInner = inner
  .replace('fill="#626C7A"', 'fill="#7C8594"')
  .replace('fill="#525C6A"', 'fill="#6B7482"')
  .replace('fill="#454E5B"', 'fill="#5C6472"')
  .replace('<rect x="0" y="0" width="1024" height="1024" rx="200" fill="url(#sc-tile)"/>',
           '<rect x="0" y="0" width="1024" height="1024" rx="200" fill="#15181E"/>')
  .replace('<rect x="0" y="0" width="1024" height="1024" rx="200" fill="none" stroke="#FFFFFF" stroke-opacity="0.07" stroke-width="3"/>',
           '<rect x="0" y="0" width="1024" height="1024" rx="200" fill="none" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="6"/>');

fs.writeFileSync(path.join(SVG_DIR, 'opc-agent-mark.svg'), markSvg, 'utf8');
fs.writeFileSync(
  path.join(SVG_DIR, 'opc-agent-mark-bar.svg'),
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024" role="img" aria-label="一人公司agent">'
    + barInner
    + '</svg>',
  'utf8'
);
const logoLight = lockup(inner, info, false, false);
const logoDark = lockup(inner, info, true, false);
const logoRed = lockup(inner, info, false, true);
const logoRedDark = lockup(inner, info, true, true);
fs.writeFileSync(path.join(SVG_DIR, 'opc-agent-logo.svg'), logoLight, 'utf8');
fs.writeFileSync(path.join(SVG_DIR, 'opc-agent-logo-dark.svg'), logoDark, 'utf8');
fs.writeFileSync(path.join(SVG_DIR, 'opc-agent-logo-red.svg'), logoRed, 'utf8');
fs.writeFileSync(path.join(SVG_DIR, 'opc-agent-logo-red-dark.svg'), logoRedDark, 'utf8');

const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const jobs = [];
for (const s of sizes) {
  jobs.push({ svg: 'opc-agent-mark.svg', out: 'icon-' + s + '.png', w: s, h: s });
}
for (const s of [16, 32, 48]) {
  jobs.push({ svg: 'opc-agent-mark.svg', out: 'favicon-' + s + '.png', w: s, h: s });
}
const vb = logoLight.match(/viewBox="0 0 (\d+) (\d+)"/);
const lw = vb ? parseInt(vb[1], 10) : 700;
const lh = vb ? parseInt(vb[2], 10) : 220;
jobs.push({ svg: 'opc-agent-logo.svg', out: 'logo-light.png', w: Math.round(lw * 1.7), h: Math.round(lh * 1.7) });
jobs.push({ svg: 'opc-agent-logo-dark.svg', out: 'logo-dark.png', w: Math.round(lw * 1.7), h: Math.round(lh * 1.7) });
jobs.push({ svg: 'opc-agent-logo-red.svg', out: 'logo-red.png', w: Math.round(lw * 1.7), h: Math.round(lh * 1.7) });
jobs.push({ svg: 'opc-agent-logo-red-dark.svg', out: 'logo-red-dark.png', w: Math.round(lw * 1.7), h: Math.round(lh * 1.7) });

fs.writeFileSync(path.join(FINAL_DIR, 'jobs.json'), JSON.stringify(jobs, null, 2), 'utf8');
console.log('[finalize] SVG + jobs.json 写好，任务数：', jobs.length, '字标 viewBox：', lw + 'x' + lh);
