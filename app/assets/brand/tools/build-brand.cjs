/* opc-agent 品牌标识生成器（候选 4 案）
   用法：node build-brand.cjs   →  写入 ../svg/
   设计令牌取自 design/前端设计方案.md §6.1：印泥朱红 / 冷灰 / 深墨底。 */
const fs = require("node:fs");
const path = require("node:path");

const SVG_DIR = path.join(__dirname, "..", "svg");

const C = {
  sealHi: "#E0523A",
  seal: "#C8402B",
  sealLo: "#A6331F",
  inkDark: "#D8DCE3",
  ink3Dark: "#8B94A2",
  panelDark: "#15181E"
};

function defs(id) {
  return '<defs>'
    + '<linearGradient id="' + id + '" x1="0" y1="0" x2="1" y2="1">'
    + '<stop offset="0" stop-color="' + C.sealHi + '"/>'
    + '<stop offset="0.62" stop-color="' + C.seal + '"/>'
    + '<stop offset="1" stop-color="' + C.sealLo + '"/>'
    + '</linearGradient>'
    + '<linearGradient id="' + id + '-gloss" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0" stop-color="#FFFFFF" stop-opacity="0.16"/>'
    + '<stop offset="0.5" stop-color="#FFFFFF" stop-opacity="0"/>'
    + '</linearGradient></defs>';
}

function plate(fill) {
  return '<rect x="0" y="0" width="1024" height="1024" rx="184" fill="' + fill + '"/>';
}

/* A 方印·O：朱红方印 + 负形 O（Owner），外缘留一道印泥磕口 */
function markA() {
  return defs("sa")
    + plate("url(#sa)")
    + '<rect x="0" y="0" width="1024" height="1024" rx="184" fill="url(#sa-gloss)"/>'
    + '<circle cx="512" cy="512" r="230" fill="none" stroke="#FFF6F2" stroke-width="112"/>';
}

/* B 链·梳形：深墨底，上方朱红拍板台，下挂三个 AI 员工工位 */
function markB() {
  return defs("sb")
    + plate(C.panelDark)
    + '<rect x="272" y="286" width="480" height="96" rx="48" fill="url(#sb)"/>'
    + '<g fill="' + C.ink3Dark + '">'
    + '<rect x="306" y="382" width="44" height="204" rx="22"/>'
    + '<rect x="490" y="382" width="44" height="204" rx="22"/>'
    + '<rect x="674" y="382" width="44" height="204" rx="22"/></g>'
    + '<g fill="' + C.inkDark + '">'
    + '<circle cx="328" cy="660" r="74"/>'
    + '<circle cx="512" cy="660" r="74"/>'
    + '<circle cx="696" cy="660" r="74"/></g>';
}

/* C 文稿+印（精修定稿）：深墨底三行稿（一层比一层暗），一枚朱红方印斜压在稿尾 */
function markC() {
  return '<defs>'
    + '<linearGradient id="sc" x1="0" y1="0" x2="1" y2="1">'
    + '<stop offset="0" stop-color="#E4583F"/>'
    + '<stop offset="0.58" stop-color="#C8402B"/>'
    + '<stop offset="1" stop-color="#A3301C"/>'
    + '</linearGradient>'
    + '<linearGradient id="sc-tile" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0" stop-color="#1A1F27"/>'
    + '<stop offset="1" stop-color="#0D1116"/>'
    + '</linearGradient>'
    + '<linearGradient id="sc-gloss" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0" stop-color="#FFFFFF" stop-opacity="0.10"/>'
    + '<stop offset="0.42" stop-color="#FFFFFF" stop-opacity="0"/>'
    + '</linearGradient>'
    + '<filter id="sc-shadow" x="-30%" y="-30%" width="160%" height="160%">'
    + '<feDropShadow dx="0" dy="16" stdDeviation="18" flood-color="#000000" flood-opacity="0.45"/>'
    + '</filter></defs>'
    + '<rect x="0" y="0" width="1024" height="1024" rx="200" fill="url(#sc-tile)"/>'
    + '<rect x="0" y="0" width="1024" height="1024" rx="200" fill="url(#sc-gloss)"/>'
    + '<rect x="0" y="0" width="1024" height="1024" rx="200" fill="none" stroke="#FFFFFF" stroke-opacity="0.07" stroke-width="3"/>'
    + '<g fill="#626C7A">'
    + '<rect x="160" y="278" width="520" height="50" rx="25"/>'
    + '<rect x="160" y="370" width="410" height="50" rx="25" fill="#525C6A"/>'
    + '<rect x="160" y="462" width="270" height="50" rx="25" fill="#454E5B"/></g>'
    + '<g transform="rotate(-7 648 552)" filter="url(#sc-shadow)">'
    + '<rect x="468" y="372" width="360" height="360" rx="74" fill="url(#sc)"/>'
    + '<rect x="498" y="402" width="300" height="300" rx="52" fill="none" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="9"/>'
    + '</g>';
}

/* D 一人印：深墨底，方印边框里刻着一个「1」——一人公司 */
function markD() {
  return defs("sd")
    + plate(C.panelDark)
    + '<rect x="176" y="176" width="672" height="672" rx="190" fill="none" stroke="url(#sd)" stroke-width="76"/>'
    + '<path d="M 454 452 L 570 352 L 570 700" fill="none" stroke="#FFF6F2" stroke-width="88" stroke-linecap="round" stroke-linejoin="round"/>';
}

const MARKS = { a: markA(), b: markB(), c: markC(), d: markD() };

function markSvg(key) {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">'
    + MARKS[key] + '</svg>';
}

function lockup(key, dark) {
  const ink = dark ? C.inkDark : "#15181E";
  const ink2 = dark ? "#A2ACBA" : "#4A515C";
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 880 320" width="880" height="320">'
    + '<g transform="translate(0,40) scale(0.234375)">' + MARKS[key] + '</g>'
    + '<text x="300" y="148" font-family="Segoe UI, Helvetica Neue, Arial, sans-serif" font-size="118" font-weight="700" letter-spacing="6" fill="' + ink + '">OPC</text>'
    + '<text x="300" y="240" font-family="Microsoft YaHei UI, Microsoft YaHei, PingFang SC, sans-serif" font-size="56" font-weight="500" letter-spacing="5" fill="' + ink2 + '">一人公司员工工作台</text>'
    + '</svg>';
}

fs.mkdirSync(SVG_DIR, { recursive: true });
for (const key of Object.keys(MARKS)) {
  fs.writeFileSync(path.join(SVG_DIR, "concept-" + key + "-mark.svg"), markSvg(key), "utf8");
  fs.writeFileSync(path.join(SVG_DIR, "concept-" + key + "-logo.svg"), lockup(key, false), "utf8");
  fs.writeFileSync(path.join(SVG_DIR, "concept-" + key + "-logo-dark.svg"), lockup(key, true), "utf8");
}
console.log("[build-brand] OK ->", SVG_DIR, Object.keys(MARKS).join(","));
