/* 按任务单批量渲染最终资产（Electron 离屏，单进程）
   用法：node render-final.cjs  →  ../exports/final/png/ */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.disableHardwareAcceleration();
app.setPath('userData', path.join(__dirname, '..', '.runtime', 'render-userdata'));

const ROOT = path.join(__dirname, '..');
const SVG_DIR = path.join(ROOT, 'svg');
const FINAL = path.join(ROOT, 'exports', 'final');
const JOBS_FILE = process.argv[2] ? path.resolve(process.argv[2]) : path.join(FINAL, 'jobs.json');
const OUT_DIR = process.argv[3] ? path.resolve(process.argv[3]) : path.join(FINAL, 'png');
const TMP_DIR = path.join(ROOT, '.runtime');
let seq = 0;

/* Windows 对无边框窗口有最小尺寸（宽约 32px），小于它的离屏窗口会被撑开，
   截出来的图不是正方。所以统一用大窗口渲染，再按目标尺寸抓左上角区域。 */
async function render(svgName, outPath, w, h) {
  const svg = fs.readFileSync(path.resolve(SVG_DIR, svgName), 'utf8');
  const html = '<!doctype html><html><head><meta charset=utf-8><style>'
    + 'html,body{margin:0;padding:0;background:rgba(0,0,0,0);overflow:hidden}'
    + 'svg{position:absolute;left:0;top:0;display:block;width:' + w + 'px;height:' + h + 'px}'
    + '</style></head><body>' + svg + '</body></html>';
  const htmlPath = path.join(TMP_DIR, 'f-' + (seq++) + '.html');
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(htmlPath, html, 'utf8');
  const win = new BrowserWindow({
    width: Math.max(1200, w + 20), height: Math.max(800, h + 20), show: false, frame: false, transparent: true,
    backgroundColor: 'rgba(0,0,0,0)', resizable: false,
    webPreferences: { offscreen: true }
  });
  await win.loadFile(htmlPath);
  await new Promise((r) => setTimeout(r, 260));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: w, height: h });
  const got = img.getSize();
  if (got.width !== w || got.height !== h) {
    throw new Error('尺寸不对：期望 ' + w + 'x' + h + '，实际 ' + got.width + 'x' + got.height);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, img.toPNG());
}

app.whenReady().then(async () => {
  const jobs = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
  for (const job of jobs) {
    await render(job.svg, path.join(OUT_DIR, job.out), job.w, job.h);
  }
  console.log('[render-final] 渲染完成：', jobs.length);
  app.quit();
}).catch((e) => { console.error('[render-final] FAIL', e); app.quit(); });
