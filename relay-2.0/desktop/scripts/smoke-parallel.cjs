/**
 * 并发冒烟：每个实例独立 userData / CDP 端口 / 截图与导出目录。
 * 用法：node scripts/smoke-parallel.cjs [并发数]
 */
const { spawn } = require('node:child_process')
const { mkdirSync, rmSync } = require('node:fs')
const { join } = require('node:path')

const N = Math.max(1, Number(process.argv[2]) || 4)
const root = join(__dirname, '..')
const baseDir = join(root, 'out', '.parallel-smoke')
rmSync(baseDir, { recursive: true, force: true })
mkdirSync(baseDir, { recursive: true })

const electron = join(root, 'node_modules', 'electron', 'cli.js')
const main = join(root, 'out', 'main', 'index.js')

const runOne = (i) =>
  new Promise((resolve) => {
    const dir = join(baseDir, `i${i}`)
    const started = Date.now()
    const child = spawn(process.execPath, [electron, main], {
      cwd: root,
      env: {
        ...process.env,
        RELAY_SMOKE: '1',
        RELAY_USERDATA: join(dir, 'data'),
        RELAY_SMOKE_DIR: join(dir, 'shots'),
        RELAY_EXPORT_DIR: join(dir, 'export'),
        RELAY_CDP_PORT: String(9710 + i)
      }
    })
    let out = ''
    child.stdout.on('data', (b) => (out += String(b)))
    child.stderr.on('data', (b) => (out += String(b)))
    child.on('close', (code) => {
      const verdict = /\[smoke\] verdict (.*)/.exec(out)
      let ok = false
      try {
        ok = verdict ? JSON.parse(verdict[1]).ok === true : false
      } catch {
        ok = false
      }
      resolve({ i, code, ok, ms: Date.now() - started, exportOk: /"ok":true[^\n]*已导出/.test(out), out })
    })
  })

;(async () => {
  const t0 = Date.now()
  const results = await Promise.all(Array.from({ length: N }, (_, i) => runOne(i)))
  const failed = results.filter((r) => r.code !== 0 || !r.ok)
  console.log(
    JSON.stringify(
      {
        concurrency: N,
        totalMs: Date.now() - t0,
        worstMs: Math.max(...results.map((r) => r.ms)),
        passed: results.filter((r) => r.ok).length,
        failed: failed.map((f) => ({ i: f.i, code: f.code, ok: f.ok, ms: f.ms })),
        busy: results.filter((r) => /SQLITE_BUSY|database is locked/.test(r.out)).map((r) => r.i),
        portErrors: results.filter((r) => /EADDRINUSE|DevTools listening on ws:.*97/.test(r.out) && /Error/.test(r.out)).map((r) => r.i)
      },
      null,
      2
    )
  )
  process.exit(failed.length ? 1 : 0)
})()
