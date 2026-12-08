/* 生成 Windows 图标：用 Electron 渲染 256x256 PNG，再封装成 PNG-ICO */
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

app.disableHardwareAcceleration()
app.setPath('userData', path.join(__dirname, '..', '.runtime', 'icon-userdata'))

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 256,
    height: 256,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    webPreferences: { offscreen: true }
  })
  await win.loadFile(path.join(__dirname, 'icon.html'))
  await new Promise((r) => setTimeout(r, 350))
  const image = await win.webContents.capturePage()
  const png = image.toPNG()
  const build = path.join(__dirname, '..', 'build')
  fs.mkdirSync(build, { recursive: true })
  fs.writeFileSync(path.join(build, 'icon.png'), png)

  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(1, 4)
  const entry = Buffer.alloc(16)
  entry[0] = 0
  entry[1] = 0
  entry.writeUInt16LE(1, 4)
  entry.writeUInt16LE(32, 6)
  entry.writeUInt32LE(png.length, 8)
  entry.writeUInt32LE(22, 12)
  fs.writeFileSync(path.join(build, 'icon.ico'), Buffer.concat([header, entry, png]))
  console.log('[icon] png bytes', png.length)
  app.quit()
})
