/* 任意 HTML → PNG（Electron 离屏；按文档高度调整窗口后整屏抓取）
   用法：node shoot.cjs <html> <out.png> [width] */
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

app.disableHardwareAcceleration();
app.setPath("userData", path.join(__dirname, "..", ".runtime", "render-userdata"));

const args = process.argv.slice(2);
const htmlPath = path.resolve(args[0]);
const outPath = path.resolve(args[1]);
const width = parseInt(args[2] || "1440", 10);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: width, height: 1000, show: false, frame: false,
    backgroundColor: "#F5F6F8", webPreferences: { offscreen: true }
  });
  await win.loadFile(htmlPath);
  await new Promise((r) => setTimeout(r, 900));
  const docH = await win.webContents.executeJavaScript(
    "Math.ceil(Math.max(document.body.scrollHeight, document.documentElement.scrollHeight))"
  );
  win.setContentSize(width, docH);
  await new Promise((r) => setTimeout(r, 500));
  const img = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, img.toPNG());
  console.log("[shoot]", path.basename(outPath), img.getSize().width + "x" + img.getSize().height, "docH=" + docH);
  app.quit();
}).catch((e) => { console.error("[shoot] FAIL", e); app.quit(); });
