/* 拼品牌候选对比预览页（HTML，2 列紧凑版），供 shoot.cjs 截图
   用法：node build-preview.cjs  →  ../preview/concepts.html */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SVG_DIR = path.join(ROOT, "svg");
const PREVIEW = path.join(ROOT, "preview");

const NAMES = { a: "A · 方印·O", b: "B · 链·梳形", c: "C · 文稿+印", d: "D · 一人印" };
const NOTES = {
  a: "朱红方印 + 负形 O（Owner / 一人公司）。印章就是这个产品的核心动作：拍板。",
  b: "深墨底：上方朱红拍板台，下挂三个 AI 员工工位，一眼看懂「一令三岗」。",
  c: "深墨底两行稿，一枚朱红方印斜压在右下：产出停在人工复核，批准不等于发布。小尺寸下印章是主视觉。",
  d: "深墨底，方印边框里刻着一个「1」：一人公司。16px 下依然清晰可辨。"
};
const SIZES = [16, 24, 32, 48];

function card(key) {
  const mark = fs.readFileSync(path.join(SVG_DIR, "concept-" + key + "-mark.svg"), "utf8");
  const logoL = fs.readFileSync(path.join(SVG_DIR, "concept-" + key + "-logo.svg"), "utf8");
  const logoD = fs.readFileSync(path.join(SVG_DIR, "concept-" + key + "-logo-dark.svg"), "utf8");
  let strip = "";
  for (const s of SIZES) {
    strip += "<div class=\"sz\"><img src=\"../exports/png/concept-" + key + "-" + s + ".png\" width=\"" + s + "\" height=\"" + s + "\"><span>" + s + "</span></div>";
  }
  return "<section class=\"card\">"
    + "<h2>" + NAMES[key] + "</h2><p class=\"note\">" + NOTES[key] + "</p>"
    + "<div class=\"row\">"
    + "<div class=\"tilewrap\"><span class=\"tlab\">浅底</span><div class=\"tile light\">" + mark + "</div></div>"
    + "<div class=\"tilewrap\"><span class=\"tlab\">深底</span><div class=\"tile dark\">" + mark + "</div></div>"
    + "<div class=\"locks\">"
    + "<div class=\"lock lightbox\">" + logoL + "</div>"
    + "<div class=\"lock darkbox\">" + logoD + "</div>"
    + "</div>"
    + "</div>"
    + "<div class=\"sizes\"><span class=\"sizelab\">真实栅格</span>" + strip + "</div>"
    + "</section>";
}

let body = "";
for (const key of Object.keys(NAMES)) body += card(key);

const html = "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>opc-agent 品牌候选</title><style>"
  + "*{box-sizing:border-box;margin:0;padding:0}"
  + "body{background:#F5F6F8;color:#15181E;font-family:'Microsoft YaHei UI','Segoe UI',sans-serif;padding:30px 34px;width:1440px;box-sizing:border-box;overflow:hidden}"
  + "h1{font-size:26px;font-weight:700}"
  + ".sub{margin-top:8px;font-size:13px;color:#5F6874;line-height:1.7}"
  + ".grid{margin-top:20px;display:grid;grid-template-columns:1fr 1fr;gap:18px}"
  + ".card{background:#fff;border:1px solid #E1E4E9;border-radius:16px;padding:20px 22px}"
  + ".card h2{font-size:17px;font-weight:700}"
  + ".note{margin-top:5px;font-size:12px;color:#5F6874;line-height:1.6;min-height:38px}"
  + ".row{margin-top:12px;display:flex;gap:14px;align-items:flex-start}"
  + ".tilewrap{display:flex;flex-direction:column;align-items:center;gap:6px;flex:0 0 auto}"+ ".tile{width:124px;height:124px;border-radius:14px;display:grid;place-items:center;flex:0 0 auto}"
  + ".tile.light{background:#FFFFFF;border:1px solid #E1E4E9}"
  + ".tile.dark{background:#15181E}"
  + ".tile svg{width:96px;height:96px}"
  + ".tlab{font-size:10px;color:#8A919C}"
  + ""
  + ".locks{flex:1;display:flex;flex-direction:column;gap:10px}"
  + ".lock{border-radius:10px;padding:10px 14px;display:flex;align-items:center}"
  + ".lightbox{background:#F5F6F8;border:1px solid #E1E4E9}"
  + ".darkbox{background:#15181E}"
  + ".lock svg{width:100%;height:auto;max-height:96px}"
  + ".sizes{margin-top:14px;display:flex;align-items:flex-end;gap:20px}"
  + ".sizelab{font-size:11px;color:#8A919C}"
  + ".sz{display:flex;flex-direction:column;align-items:center;gap:6px}"
  + ".sz span{font-size:10px;color:#8A919C}"
  + "</style></head><body>"
  + "<h1>opc-agent · 品牌标识候选（4 案）</h1>"
  + "<p class=\"sub\">字标统一「OPC 一人公司员工工作台」；用色取自前端设计令牌：印泥朱红 #C8402B / #E0523A、深墨 #15181E、冷灰 #4A515C。下方为真实栅格化尺寸（16 / 24 / 32 / 48 px），用于判断小图标可读性。</p>"
  + "<div class=\"grid\">" + body + "</div>"
  + "</body></html>";

fs.mkdirSync(PREVIEW, { recursive: true });
fs.writeFileSync(path.join(PREVIEW, "concepts.html"), html, "utf8");
console.log("[build-preview] OK");
