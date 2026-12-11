/* 批量把候选 mark 栅格化到多个尺寸（Electron 离屏，单进程）
   用法：node render-batch.cjs */
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

app.disableHardwareAcceleration();
app.setPath("userData", path.join(__dirname, "..", ".runtime", "render-userdata"));

const SVG_DIR = path.join(__dirname, "..", "svg");
const OUT_DIR = path.join(__dirname, "..", "exports", "png");
const TMP_DIR = path.join(__dirname, "..", ".runtime");
const SIZES = [16, 24, 32, 48, 128, 256, 512];
let seq = 0;

async function render(svgPath, outPath, size) {
  const svg = fs.readFileSync(svgPath, "utf8");
  const html = "<!doctype html><html><head><meta charset=\"utf-8\"><style>"
    + "html,body{margin:0;padding:0;background:rgba(0,0,0,0);overflow:hidden}"
    + "svg{display:block;width:" + size + "px;height:" + size + "px}"
    + "</style></head><body>" + svg + "</body></html>";
  const htmlPath = path.join(TMP_DIR, "r-" + (seq++) + ".html");
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(htmlPath, html, "utf8");
  const win = new BrowserWindow({
    width: size, height: size, show: false, frame: false,
    transparent: true, backgroundColor: "rgba(0,0,0,0)",
    resizable: false, webPreferences: { offscreen: true }
  });
  await win.loadFile(htmlPath);
  await new Promise((r) => setTimeout(r, 300));
  const img = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, img.toPNG());
}

app.whenReady().then(async () => {
  const files = fs.readdirSync(SVG_DIR).filter((f) => /-mark\.svg$/.test(f)).sort();
  for (const f of files) {
    const key = f.replace("concept-", "").replace("-mark.svg", "");
    for (const size of SIZES) {
      await render(path.join(SVG_DIR, f), path.join(OUT_DIR, "concept-" + key + "-" + size + ".png"), size);
    }
    console.log("[render-batch]", key, "ok");
  }
  app.quit();
}).catch((e) => { console.error("[render-batch] FAIL", e); app.quit(); });
