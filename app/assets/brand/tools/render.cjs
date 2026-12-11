/* SVG → PNG 栅格化（Electron 离屏渲染，无外部依赖）
   用法：node render.cjs <svg> <out.png> <size> [transparent|solid:#RRGGBB] */
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

app.disableHardwareAcceleration();
app.setPath("userData", path.join(__dirname, "..", ".runtime", "render-userdata"));

const args = process.argv.slice(2);
const svgPath = path.resolve(args[0]);
const outPath = path.resolve(args[1]);
const size = parseInt(args[2] || "256", 10);
const mode = args[3] || "transparent";

app.whenReady().then(async () => {
  const svg = fs.readFileSync(svgPath, "utf8");
  const transparent = mode === "transparent";
  const bg = transparent ? "rgba(0,0,0,0)" : mode.replace("solid:", "");
  const html = "<!doctype html><html><head><meta charset=\"utf-8\"><style>"
    + "html,body{margin:0;padding:0;background:" + bg + ";overflow:hidden}"
    + "svg{display:block;width:" + size + "px;height:" + size + "px}"
    + "</style></head><body>" + svg + "</body></html>";
  const htmlPath = path.join(__dirname, "..", ".runtime", "render-" + size + ".html");
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.writeFileSync(htmlPath, html, "utf8");

  const win = new BrowserWindow({
    width: size,
    height: size,
    show: false,
    frame: false,
    transparent: transparent,
    backgroundColor: bg,
    resizable: false,
    webPreferences: { offscreen: true }
  });
  await win.loadFile(htmlPath);
  await new Promise((r) => setTimeout(r, 400));
  const img = await win.webContents.capturePage();
  const png = img.toPNG();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, png);
  console.log("[render]", path.basename(outPath), size + "px", png.length + "B", "size=" + img.getSize().width + "x" + img.getSize().height);
  app.quit();
});
