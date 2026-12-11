/* 字体方案对比：同一标记 + 四种字标字体（哥特体两种读法 + 楷体搭配）
   用法：node build-gothic-variants.cjs
   产出：../svg/variants/*.svg、../exports/variants/jobs.json、../preview/gothic.html */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SVG_DIR = path.join(ROOT, 'svg');
const VAR_DIR = path.join(SVG_DIR, 'variants');
const EXP_DIR = path.join(ROOT, 'exports', 'variants');
const PREVIEW = path.join(ROOT, 'preview');

const VARIANTS = [
  { key: 'pirata', cn: 'cn', en: 'en_pirata', label: '雅黑粗 + Pirata One', desc: '哥特体（古英文黑体字），最接近「哥特式」的本意' },
  { key: 'kaipirata', cn: 'cn_kai', en: 'en_pirata', label: '楷体 + Pirata One', desc: '楷体与产品「印章用楷体」的既有规则一致，中西都偏人文' },
  { key: 'uni', cn: 'cn', en: 'en_uni', label: '雅黑粗 + UnifrakturCook Bold', desc: '重黑体，笔画最厚，印章感强、辨识度最高' },
  { key: 'ger', cn: 'cn', en: 'en_ger', label: '雅黑粗 + Germania One', desc: '哥特体，收口更紧，更接近传统招牌字' },
  { key: 'cg', cn: 'cn', en: 'en_cgothic', label: '雅黑粗 + Century Gothic', desc: '几何无衬线哥特（另一种「哥特」读法），单层 a，工具感强' },
  { key: 'century', cn: 'cn', en: 'en_century', label: '雅黑粗 + Century（衬线）', desc: '历史风格衬线体，不是哥特，仅作对照' },
  { key: 'fg', cn: 'cn', en: 'en_fg', label: '雅黑粗 + Franklin Gothic Medium', desc: '美式哥特，中性稳重，适合长期品牌' }
];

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

function lockup(markBody, info, cnKey, enKey, dark) {
  const ink = dark ? INK_D : INK;
  const seal = dark ? SEAL_D : SEAL;
  const cn = info[cnKey];
  const en = info[enKey];
  const gap = 14;
  const enX = cn.width + gap;
  const width = Math.ceil(220 + enX + en.width);
  const height = 220;
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + ' ' + height + '" width="' + width + '" height="' + height + '" role="img" aria-label="一人公司agent">'
    + '<g transform="translate(0,26) scale(0.1640625)">' + markBody + '</g>'
    + '<g transform="translate(220,128)">' + textPaths(cn, ink) + '</g>'
    + '<g transform="translate(' + (220 + enX) + ',128)">' + textPaths(en, seal) + '</g>'
    + '</svg>';
}

const info = JSON.parse(fs.readFileSync(path.join(__dirname, 'outline.json'), 'utf8'));
const markSvg = fs.readFileSync(path.join(SVG_DIR, 'opc-agent-mark.svg'), 'utf8');
const inner = markSvg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');

fs.mkdirSync(VAR_DIR, { recursive: true });
fs.mkdirSync(EXP_DIR, { recursive: true });

const jobs = [];
let rows = '';
for (const v of VARIANTS) {
  const light = lockup(inner, info, v.cn, v.en, false);
  const dark = lockup(inner, info, v.cn, v.en, true);
  fs.writeFileSync(path.join(VAR_DIR, 'logo-' + v.key + '.svg'), light, 'utf8');
  fs.writeFileSync(path.join(VAR_DIR, 'logo-' + v.key + '-dark.svg'), dark, 'utf8');
  const vb = light.match(/viewBox="0 0 (\d+) (\d+)"/);
  const w = vb ? parseInt(vb[1], 10) : 720;
  const h = vb ? parseInt(vb[2], 10) : 220;
  jobs.push({ svg: '../svg/variants/logo-' + v.key + '.svg', out: 'logo-' + v.key + '.png', w: Math.round(w * 1.7), h: Math.round(h * 1.7) });
  jobs.push({ svg: '../svg/variants/logo-' + v.key + '-dark.svg', out: 'logo-' + v.key + '-dark.png', w: Math.round(w * 1.7), h: Math.round(h * 1.7) });
  rows += '<section class="row"><div class="meta"><b>' + v.label + '</b><span>' + v.desc + '</span></div>'
    + '<div class="box light">' + light + '</div>'
    + '<div class="box dark">' + dark + '</div></section>';
}

fs.writeFileSync(path.join(EXP_DIR, 'jobs.json'), JSON.stringify(jobs, null, 2), 'utf8');

const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>字标字体方案</title><style>'
  + '*{box-sizing:border-box;margin:0;padding:0}'
  + 'body{background:#F5F6F8;color:#15181E;font-family:\'Microsoft YaHei UI\',\'Segoe UI\',sans-serif;padding:34px 38px;width:1360px;box-sizing:border-box;overflow:hidden}'
  + 'h1{font-size:24px;font-weight:700}'
  + '.sub{margin-top:8px;font-size:13px;color:#5F6874}'
  + '.row{margin-top:18px;background:#fff;border:1px solid #E1E4E9;border-radius:14px;padding:16px 20px;display:flex;align-items:center;gap:20px}'
  + '.meta{width:280px;flex:0 0 auto}'
  + '.meta b{font-size:14px;display:block}'
  + '.meta span{font-size:12px;color:#8A919C;display:block;margin-top:5px;line-height:1.6}'
  + '.box{flex:1;border-radius:10px;padding:12px 16px;display:flex;align-items:center}'
  + '.box.light{background:#F5F6F8;border:1px solid #E1E4E9}'
  + '.box.dark{background:#15181E}'
  + '.box svg{width:100%;height:auto;max-height:130px}'
  + '</style></head><body>'
  + '<h1>字标字体方案（同一套标记）</h1>'
  + '<p class="sub">左：浅底；右：深底。中文与拉丁的字号都按光学高度对齐，不是按字号数值对齐。</p>'
  + rows
  + '</body></html>';

fs.mkdirSync(PREVIEW, { recursive: true });
fs.writeFileSync(path.join(PREVIEW, 'gothic.html'), html, 'utf8');
console.log('[gothic-variants] 方案数：', VARIANTS.length, '→ ../svg/variants, ../preview/gothic.html');
