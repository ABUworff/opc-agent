import { app, BrowserWindow, dialog, Menu, nativeImage, screen } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { pathToFileURL } from 'node:url'
import { Ledger } from './core/ledger'
import { LeaseManager } from './core/lease'
import { DocStore } from './core/docStore'
import { PolicyEngine } from './core/policy'
import { BrowserHost } from './tools/browserHost'
import { RelaySession } from './session'
import { registerIpc } from './ipc'
import { runSelfTest } from './selftest'
import { EnvironmentProbe } from './runtime/environment'
import { WorkspaceStore } from './workspace/store'
import { runToolConformance } from './tools/conformance'
import { startHttpMcp } from './mcp/runtime'
import { createArtifactCapture } from './mcp/capture'
import { RustBackend } from './rust/manager'
import { failRunningJobs } from './media/jobs'
import { chatCompletion } from './agent/llm'
import type { LlmConfig } from '../shared/agent'
import { IPC } from '../shared/ipc'
import { DOC } from '../shared/document'
import type { AppState } from '../shared/protocol'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

let mainWindow: BrowserWindow | null = null
let rustBackend: RustBackend | null = null

/**
 * 工具层通过 CDP 接管本进程的 WebContentsView（Playwright connectOverCDP）。
 * 必须在 app ready 之前注入；端口随机化，避免固定端口被本机其它进程连接。
 */
const CDP_PORT = Number(process.env.RELAY_CDP_PORT) || 9200 + Math.floor(Math.random() * 600)
app.commandLine.appendSwitch('remote-debugging-port', String(CDP_PORT))
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')

if (process.env.RELAY_USERDATA) {
  app.setPath('userData', process.env.RELAY_USERDATA)
} else if (process.env.PORTABLE_EXECUTABLE_DIR && process.env.RELAY_PORTABLE_DATA === '1') {
  // 便携版默认不写包旁：便携 exe 常被放在只读目录/网盘/桌面同步盘，写 RelayData 会丢数据或污染目录。
  // 需要用「随身数据」的用户显式设 RELAY_PORTABLE_DATA=1。默认落 %APPDATA%\relay，与 1.0 升级路径一致。
  app.setPath('userData', join(process.env.PORTABLE_EXECUTABLE_DIR, 'RelayData'))
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  // 第二个实例直接退出；下面的启动逻辑全部跳过
  app.quit()
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
  }
})

function createWindow(): BrowserWindow {
  const work = screen.getPrimaryDisplay().workAreaSize
  // 高分屏（如 2560×1600）在系统 100% 缩放下，固定 px 的界面会显得很小；
  // 这里按工作区高度给页面一个统一的 UI 缩放，并把窗口按比例放大，保持设计稿 1440×920。
  const uiScale = work.height >= 1400 ? 1.5 : work.height >= 1100 ? 1.25 : 1
  const width = Math.min(Math.round(1440 * uiScale), Math.max(1024, work.width - 32))
  const height = Math.min(Math.round(920 * uiScale), Math.max(680, work.height - 48))
  const iconPath = join(process.cwd(), 'build', 'icon.png')
  const win = new BrowserWindow({
    width,
    height,
    icon: existsSync(iconPath) ? iconPath : undefined,
    minWidth: Math.min(Math.round(1024 * uiScale), work.width),
    minHeight: Math.min(Math.round(680 * uiScale), work.height),
    show: false,
    frame: false,
    backgroundColor: '#eef2ee',
    title: 'Relay · 接力',
    paintWhenInitiallyHidden: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
      zoomFactor: uiScale,
      additionalArguments: [`--relay-ui-scale=${uiScale}`]
    }
  })

  // 禁止用户误触把整页缩小/放大（Ctrl+滚轮、触摸板捏合），保持统一缩放
  win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => undefined)
  win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(uiScale))

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) console.log(`[renderer:${level}] ${message} (${sourceId}:${line})`)
  })
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.log('[renderer] did-fail-load', code, desc, url)
  })

  return win
}

/**
 * 渲染层一挂载就会调 app:getState / app:setUiScale，
 * 所以加载必须晚于 registerIpc()（旧实现先 loadFile、后注册，首帧必报
 * "No handler registered for 'app:setUiScale'"）。
 */
function loadRenderer(win: BrowserWindow): void {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL
  if (rendererUrl) void win.loadURL(rendererUrl)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

if (process.env.RELAY_LONG === '1') process.env.RELAY_MAX_STEPS = process.env.RELAY_MAX_STEPS || '120'

async function boot(): Promise<void> {
  const win = createWindow()
  mainWindow = win

  const workspaces = new WorkspaceStore()
  const probe = new EnvironmentProbe()
  const workspace = process.env.RELAY_SMOKE === '1' ? workspaces.create() : (workspaces.current() ?? workspaces.create())
  const ledger = new Ledger(workspace.dbPath)
  const leases = new LeaseManager(ledger)
  const doc = new DocStore(ledger, leases, DOC.id)
  const host = new BrowserHost(win, CDP_PORT)
  const policy = new PolicyEngine()

  let pending: AppState | null = null
  let timer: NodeJS.Timeout | null = null
  let toastSeq = 0

  const flush = (): void => {
    if (!pending || win.isDestroyed()) return
    win.webContents.send(IPC.state, pending)
  }
  const schedule = (state: AppState): void => {
    pending = state
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      flush()
    }, 16)
  }
  const toast = (msg: string, tone: 'info' | 'success' | 'danger' | 'warn' = 'info'): void => {
    if (!win.isDestroyed()) win.webContents.send(IPC.toast, { id: ++toastSeq, msg, tone })
  }

  // Relay 2.0：Rust 三链路后端随壳启动，工具层通过 relay.context / relay.office / relay.cu 调用。
  // 启动放后台，失败只影响 Rust 工具，不放慢首屏。
  rustBackend = new RustBackend({
    userData: app.getPath('userData'),
    resourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged,
    appDir: app.getAppPath()
  })
  void rustBackend.start()

  const session = new RelaySession(
    ledger,
    leases,
    doc,
    host,
    policy,
    workspace,
    workspaces,
    probe,
    schedule,
    toast,
    rustBackend
  )
  // B2：write(canvas, include:["render"]) 通过渲染层真实测量渲染结果（拿不到回执由调用方标 stale）
  session.setMeasurer(async (ids) => {
    if (win.isDestroyed()) return null
    return win.webContents.executeJavaScript(
      `window.__relayMeasure ? window.__relayMeasure(${JSON.stringify(ids)}) : null`
    )
  })
  session.setCapturer(async (ids) => {
    if (win.isDestroyed()) return null
    try {
      await new Promise((resolve) => setTimeout(resolve, 60))
      const measured = await win.webContents.executeJavaScript(
        `window.__relayCaptureCards ? window.__relayCaptureCards(${JSON.stringify(ids)}) : null`
      ) as { hit?: unknown[]; captureRect?: { x: number; y: number; width: number; height: number }; reason?: string } | null
      if (!measured?.captureRect) return { hit: measured?.hit ?? [], shot: null, reason: measured?.reason ?? 'offscreen' }
      const image = await win.webContents.capturePage(measured.captureRect)
      const shot = session.saveCanvasShot(ids[0] ?? 'canvas', image)
      return { hit: measured.hit ?? [], shot, reason: shot ? undefined : 'capture_failed' }
    } catch {
      return { hit: [], shot: null, reason: 'capture_failed' }
    } finally {
      if (!win.isDestroyed()) void win.webContents.executeJavaScript('window.__relayCaptureDone ? window.__relayCaptureDone() : undefined').catch(() => undefined)
    }
  })
  registerIpc({ win, session, host })
  loadRenderer(win)
  // 八-0B：HTTP MCP 常驻 127.0.0.1，供 TRAE 直接连；stdio 走 `Relay.exe --mcp-stdio`
  // 十三-2：截图只在 HTTP 注入（stdio 无 GUI）
  const captureArtifact = createArtifactCapture(win)
  void startHttpMcp(() => ({
    designDir: session.designDir(),
    canvas: () => session.canvasSnapshot(),
    capture: async (req, viewport) => {
      if (req.kind === 'canvasCard') {
        const node = session.canvasSnapshot().nodes.find((n) => n.id === req.cardId)
        if (!node || node.kind !== 'design') return { error: 'POLICY_DENIED' }
      }
      return captureArtifact(req, viewport)
    }
  }))

  win.webContents.on('did-finish-load', () => {
    void session.init().then(() => {
      flush()
      // R11：Rust 后端不可用必须让用户看见，不能整条 relay.* 工具链静默降级。
      // 用原生对话框而不是渲染层 toast：toast 挂在画布定位上下文里，实测会被右边缘裁掉。
      void rustBackend?.status().then((st) => {
        console.log(`[r11] rust status available=${st.available} serve=${st.serve} binDir=${st.binDir ?? 'null'}`)
        if (st.available) return
        const why = st.serve === 'not-started' ? '未启动（缺少可执行文件或启动后已退出）' : '启动失败'
        const detail =
          `上下文 / Office / 桌面工具将不可用，其余功能不受影响。\n\n` +
          `日志：${rustBackend?.logFile ?? '未知'}\n` +
          `排查：安装包看 resources\\bin 是否有 relay.exe；开发态先 cargo build --release。`
        console.log(`[r11] dialog: ${why}`)
        if (process.env.RELAY_SMOKE === '1' || process.env.RELAY_SELFTEST === '1' || process.env.RELAY_CONFORMANCE === '1') return
        void dialog.showMessageBox(win, {
          type: 'warning',
          title: 'Relay · 接力',
          message: `Rust 2.0 后端${why}`,
          detail,
          buttons: ['知道了'],
          noLink: true
        })
      }).catch(() => undefined)
      if (process.env.RELAY_LONG === '1') void runLongTask(session)
      else if (process.env.RELAY_SMOKE === '1') void runSmoke(win, session, host)
    })
  })

  win.once('ready-to-show', () => {
    if (process.env.RELAY_SMOKE === '1' && process.env.RELAY_SMOKE_SHOW !== '1') return
    win.show()
  })

  // 在窗口销毁前拆掉 native 视图；closed 时再兜底一次（destroy 已幂等）
  win.on('close', () => {
    try {
      host.destroy()
    } catch (err) {
      console.error('[relay] destroy on close failed', err)
    }
  })

  win.on('closed', () => {
    try {
      host.destroy()
    } catch (err) {
      console.error('[relay] destroy on closed failed', err)
    }
    mainWindow = null
  })

  Menu.setApplicationMenu(null)
}

/** 冒烟用的临时页面：只在系统临时目录生成，不随产品分发 */
const SMOKE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Smoke Page</title></head>
<body style="font-family:sans-serif;padding:16px">
  <input id="q" placeholder="query" style="width:260px;padding:6px">
  <div class="result" data-result="a">Result A</div>
  <div class="result" data-result="b">Result B</div>
  <input id="plan-filter" placeholder="filter" style="margin-top:12px;padding:6px">
  <table class="pricing" style="margin-top:12px;border-collapse:collapse">
    <tbody>
      <tr data-row="0" data-plan="Hobby"><td>Hobby</td><td>$0</td><td>1</td><td>base</td></tr>
      <tr data-row="1" data-plan="Pro"><td>Pro</td><td>$20</td><td>1</td><td>agent</td></tr>
      <tr data-row="2" data-plan="Business"><td>Business</td><td>$40</td><td>2+</td><td>sso + audit</td></tr>
      <tr data-row="3" data-plan="Enterprise"><td>Enterprise</td><td>custom</td><td>50+</td><td>private</td></tr>
    </tbody>
  </table>
  <script>
    var rows = [].slice.call(document.querySelectorAll('tr[data-plan]'));
    document.getElementById('plan-filter').addEventListener('input', function (e) {
      var q = e.target.value.toLowerCase();
      rows.forEach(function (r) {
        r.style.display = !q || r.dataset.plan.toLowerCase().indexOf(q) >= 0 ? '' : 'none';
      });
    });
    rows.forEach(function (r) {
      r.addEventListener('click', function () {
        rows.forEach(function (x) { x.classList.remove('picked'); });
        r.classList.add('picked');
      });
    });
  </script>
</body></html>`

/** 长任务专用假 LLM：100 步确定性工具序列，验证不压缩 / 指针化 / 缓存静态层 */
function startLongLlm(): Promise<{ server: Server; baseUrl: string }> {
  const steps: Record<string, unknown>[] = []
  for (let i = 0; i < 100; i += 1) {
    if (i % 10 === 9) {
      steps.push({
        thought: `写入第 ${i} 步结果`,
        tool: 'files.write',
        args: { path: `long/log-${i}.md`, content: `step ${i} · ${'x'.repeat(40)}` },
        rationale: '落一条长任务记录',
        expect: { kind: 'none' }
      })
    } else {
      const tool = ['doc.read', 'files.list', 'session.list'][i % 3]
      steps.push({ thought: `第 ${i} 步：${tool}`, tool, args: {}, rationale: `长任务第 ${i} 步`, expect: { kind: 'none' } })
    }
  }
  steps.push({ thought: '完成', tool: 'finish', args: { summary: '100 轮长任务完成', achieved: true }, rationale: '收尾', expect: { kind: 'none' } })
  let turn = 0
  const server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404).end()
      return
    }
    req.on('data', () => undefined)
    req.on('end', () => {
      const decision = steps[Math.min(turn, steps.length - 1)]
      turn += 1
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: JSON.stringify(decision) } }],
            usage: { prompt_tokens: 900, completion_tokens: 60 }
          })
        )
      }, 20)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1` })
    })
  })
}

/** C-7：100 轮长任务，断言历史全量外置、prompt 有界、静态层稳定 */
async function runLongTask(session: RelaySession): Promise<void> {
  const { server, baseUrl } = await startLongLlm()
  const dir = process.env.RELAY_SMOKE_DIR || join(app.getAppPath(), '..', '.screenshots')
  await mkdir(dir, { recursive: true })
  await session.action({ type: 'saveConfig', config: { baseUrl, apiKey: 'smoke', model: 'long-model', temperature: 0 } })
  await session.action({ type: 'reset' })
  await session.action({ type: 'start', goal: '长任务验证：100 轮不压缩' })
  const started = Date.now()
  let state = session.buildState()
  while (Date.now() - started < 240000) {
    state = session.buildState()
    if (state.agent.status === 'done' || state.agent.status === 'failed') break
    await new Promise((r) => setTimeout(r, 200))
  }
  server.close()
  const ws = session.buildState().workspace
  const historyFile = join(ws.dir, 'context', 'history.jsonl')
  const historyLines = existsSync(historyFile) ? readFileSync(historyFile, 'utf8').split('\n').filter(Boolean).length : 0
  const latest = join(ws.dir, 'context', 'latest.md')
  const calls = state.events.filter((e) => e.type === 'llm.call')
  const promptChars = calls.map((e) => Number(e.payload.promptChars ?? 0))
  const maxPromptChars = promptChars.length ? Math.max(...promptChars) : 0
  const hashes = [...new Set(calls.map((e) => String(e.payload.staticHash ?? '')))]
  const early = existsSync(historyFile) ? readFileSync(historyFile, 'utf8').split('\n')[0]?.slice(0, 160) ?? '' : ''
  const report = {
    at: new Date().toISOString(),
    status: state.agent.status,
    steps: state.agent.usage.steps,
    calls: calls.length,
    historyLines,
    latestExists: existsSync(latest),
    contextJsonlLines: existsSync(join(ws.dir, 'context.jsonl')) ? readFileSync(join(ws.dir, 'context.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0,
    maxPromptChars,
    estPromptTokens: Math.round(maxPromptChars / 3),
    staticHashes: hashes,
    staticStable: hashes.length === 1,
    ttftMeasured: calls.some((e) => Number(e.payload.ttftMs ?? 0) > 0),
    earlyHistorySample: early,
    cache: state.cache,
    note: 'promptTokens 来自假 LLM 固定值；estPromptTokens 按字符/3 估算，如实标注'
  }
  await writeFile(join(dir, 'selftest-long.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log('[long]', JSON.stringify(report))
  app.quit()
}

/** 九-3：smoke 接管阶段的显式开关（模块级变量，避免被打包器常量折叠） */
let smokeHolding = false
let smokeImageNodeId = ''

function startFakeLlm(pageUrl: string): Promise<{ server: Server; baseUrl: string; probe: { canvasSeen: boolean; packetSeen: boolean } }> {
  const probe = { canvasSeen: false, packetSeen: false }
  const decisions = [
    { thought: '打开测试页', tool: 'browser.navigate', args: { url: pageUrl }, rationale: '打开页面', expect: { kind: 'selector_exists', value: '#q' } },
    { thought: '先看元素树，拿到 ref', tool: 'browser.snapshot', args: {}, rationale: '读取元素树', expect: { kind: 'none' } },
    { thought: '等待输入框可见', tool: 'browser.wait', args: { mode: 'selector', value: '#q' }, rationale: '等待渲染', expect: { kind: 'selector_exists', value: '#q' } },
    { thought: '在输入框里写入查询词', tool: 'browser.type', args: { selector: '#q', text: 'agent pricing' }, rationale: '输入查询词', expect: { kind: 'selector_exists', value: '#q' } },
    { thought: '读取页面文本', tool: 'browser.extract', args: { maxChars: 1200 }, rationale: '读取页面', expect: { kind: 'none' } },
    { thought: '聚焦筛选框', tool: 'browser.click', args: { selector: '#plan-filter' }, rationale: '聚焦筛选框', expect: { kind: 'selector_exists', value: '#plan-filter' } },
    { thought: '筛选 Business', tool: 'browser.type', args: { selector: '#plan-filter', text: 'Business' }, rationale: '筛选 Business', expect: { kind: 'text_contains', value: 'Business' } },
    { thought: '读取定价表', tool: 'browser.extract', args: { selector: 'table.pricing', maxChars: 1500 }, rationale: '抽取定价表', expect: { kind: 'text_contains', value: 'Business' } },
    { thought: '看文档结构', tool: 'doc.read', args: {}, rationale: '读取文档', expect: { kind: 'none' } },
    {
      thought: '把竞品 A 的定价放到画布来源卡',
      tool: 'canvas.addNode',
      args: { kind: 'source', label: '竞品 A 定价', content: 'Business $40 / 席 / 月；含 SSO 与审计日志。', x: 900, y: 40 },
      rationale: '新建来源卡 A',
      expect: { kind: 'none' }
    },
    {
      thought: '把竞品 B 的定价放到第二张来源卡',
      tool: 'canvas.addNode',
      args: { kind: 'source', label: '竞品 B 定价', content: 'Pro $20 / 席 / 月；团队版按席位叠加。', x: 900, y: 290 },
      rationale: '新建来源卡 B',
      expect: { kind: 'none' }
    },
    {
      thought: '两张来源卡之间建立对比关系',
      tool: 'canvas.addEdge',
      args: { from: '竞品 A 定价', to: '竞品 B 定价', label: '对比', kind: 'arrow' },
      rationale: '建立对比连线',
      expect: { kind: 'none' }
    },
    {
      thought: '新建结论卡',
      tool: 'canvas.addNode',
      args: { kind: 'conclusion', label: '结论：团队版定价差异', content: 'A 的团队版 40 美元含 SSO；B 的团队版按席位叠加，20 美元起。', x: 1260, y: 160 },
      rationale: '新建结论卡',
      expect: { kind: 'none' }
    },
    { thought: '写入正文', tool: 'doc.replace', args: { blockId: 'blk_02', html: '<p>Business 定价 $40 / 席 / 月，含 SSO 与审计日志。</p>' }, rationale: '写入结论', expect: { kind: 'block_contains', value: 'blk_02' } },
    { thought: '补充来源', tool: 'doc.insert', args: { afterBlockId: 'blk_02', html: '<h2>来源</h2><ol><li>example.com/pricing</li></ol>' }, rationale: '插入来源', expect: { kind: 'block_contains', value: 'blk_02' } },
    { thought: '完成', tool: 'finish', args: { summary: '已读取定价、写简报并在画布留下来源卡与结论卡', achieved: true }, rationale: '完成任务', expect: { kind: 'none' } }
  ]
  // 用户接管期间：只做不依赖浏览器的步骤，证明 agent"换活干"
  const holdSteps = [
    { thought: '用户正在浏览器里筛选，我先整理文档', tool: 'doc.read', args: {}, rationale: '读取文档', expect: { kind: 'none' } },
    {
      thought: '把用户筛选出的 Enterprise 先记到正文',
      tool: 'doc.replace',
      args: { blockId: 'blk_02', html: '<p>用户接管筛选：Enterprise 为定制价，50+ 席位，支持私有部署。</p>' },
      rationale: '整理用户筛选结果',
      expect: { kind: 'block_contains', value: 'blk_02' }
    },
    {
      thought: '补一条来源占位',
      tool: 'doc.insert',
      args: { afterBlockId: 'blk_02', html: '<h2>来源</h2><ol><li>example.com/pricing（用户筛选 Enterprise）</li></ol>' },
      rationale: '补充来源',
      expect: { kind: 'block_contains', value: 'blk_02' }
    },
    {
      thought: '把用户接管的动作记成一张画布卡',
      tool: 'canvas.addNode',
      args: { kind: 'source', label: '用户接管记录', content: '用户在浏览器筛选 Enterprise；Agent 同时整理文档。', x: 900, y: 540 },
      rationale: '记录接管动作',
      expect: { kind: 'none' }
    },
    {
      thought: '继续细化正文里的 Enterprise 结论',
      tool: 'doc.replace',
      args: { blockId: 'blk_02', html: '<p>Enterprise：定制价，50+ 席位，支持私有部署与审计导出。</p>' },
      rationale: '细化结论',
      expect: { kind: 'block_contains', value: 'blk_02' }
    },
    {
      thought: '再补一条来源，等交接后合并',
      tool: 'doc.insert',
      args: { afterBlockId: 'blk_02', html: '<h2>备注</h2><p>用户接管期间，Agent 继续整理文档与画布。</p>' },
      rationale: '记录并行进度',
      expect: { kind: 'block_contains', value: 'blk_02' }
    }
  ]
  const imageReadDecisions = [
    {
      thought: '逐次读取图片卡并验证四角选区',
      tool: 'read',
      args: { target: 'canvas', ref: '__IMAGE_REFS__' },
      rationale: '读取图片卡',
      expect: { kind: 'none' }
    },
    { thought: '完成', tool: 'finish', args: { summary: '图片 marquee 播放完成', achieved: true }, rationale: '完成任务', expect: { kind: 'none' } }
  ] as unknown as (typeof decisions)[number][]
  const pointerDecisions = [
    {
      thought: '建立十三张卡片以验证长队列播放',
      tool: 'write',
      args: {
        target: 'canvas',
        ops: Array.from({ length: 13 }, (_, index) => ({
          op: 'add',
          kind: index === 12 ? 'conclusion' : 'source',
          label: `指针播放 ${index + 1}`,
          content: `第 ${index + 1} 张播放测试卡`
        })),
        withShot: 'false'
      },
      rationale: '播放并折叠十三步',
      expect: { kind: 'none' }
    },
    { thought: '完成', tool: 'finish', args: { summary: '指针长队列播放完成', achieved: true }, rationale: '完成任务', expect: { kind: 'none' } }
  ] as unknown as (typeof decisions)[number][]
  const sideDecisions = [
    {
      thought: '侧线：先把观察 A 放到画布',
      tool: 'canvas.addNode',
      args: { kind: 'source', label: '侧线观察 A', content: '并行任务记录：来源页 A 的摘要。', x: 1640, y: 40 },
      rationale: '侧线建观察卡 A',
      expect: { kind: 'none' }
    },
    {
      thought: '侧线：在文档里留一条观察',
      tool: 'doc.insert',
      args: { afterBlockId: 'blk_01', html: '<p>侧线观察：并行任务在文档里留下一条记录。</p>' },
      rationale: '侧线补充文档',
      expect: { kind: 'none' }
    },
    {
      thought: '侧线：把观察 B 放到画布',
      tool: 'canvas.addNode',
      args: { kind: 'mind', label: '侧线观察 B', content: '并行任务记录：来源页 B 的摘要。', x: 1640, y: 290 },
      rationale: '侧线建观察卡 B',
      expect: { kind: 'none' }
    },
    {
      thought: '侧线：把两张观察卡连起来',
      tool: 'canvas.addEdge',
      args: { from: '侧线观察 A', to: '侧线观察 B', label: '并行', kind: 'arrow' },
      rationale: '侧线建连线',
      expect: { kind: 'none' }
    },
    {
      thought: '侧线：补一张结论卡',
      tool: 'canvas.addNode',
      args: { kind: 'conclusion', label: '侧线结论', content: '主任务与侧线任务并行推进，互不覆盖。', x: 1640, y: 540 },
      rationale: '侧线建结论卡',
      expect: { kind: 'none' }
    },
    {
      thought: '侧线完成',
      tool: 'finish',
      args: { summary: '侧线任务完成：3 张卡 + 1 条连线 + 文档记录', achieved: true },
      rationale: '侧线收尾',
      expect: { kind: 'none' }
    }
  ]
  // 审批档端到端：先替换被拒，再换策略插入并获批
  const approvalDecisions = [
    {
      thought: '先写一段测试文字',
      tool: 'doc.replace',
      args: { blockId: 'blk_02', html: '<p>审批测试：第一次写入。</p>' },
      rationale: '尝试写入',
      expect: { kind: 'block_contains', value: 'blk_02' }
    },
    {
      thought: '被拒绝后改用插入，不动原块',
      tool: 'doc.insert',
      args: { afterBlockId: 'blk_02', html: '<p>审批拒绝后改用插入策略。</p>' },
      rationale: '换策略插入',
      expect: { kind: 'block_contains', value: 'blk_02' }
    },
    {
      thought: '完成',
      tool: 'finish',
      args: { summary: '审批拒绝后换策略完成', achieved: true },
      rationale: '收尾',
      expect: { kind: 'none' }
    }
  ]
  // Coding 闭环：读 → CAS 写 → 构建 → 预览 → 沙箱检查 → 建结果卡
  const codingHtml =
    '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>Relay 官网 · 第五轮</title></head>\n<body><h1>Relay 官网 · 第五轮</h1><p>标题已由 Agent 修改。</p></body></html>\n'
  const codingDecisions = [
    { thought: '先看项目结构', tool: 'files.list', args: { path: '.' }, rationale: '列出沙箱文件', expect: { kind: 'none' } },
    { thought: '读首页', tool: 'files.read', args: { path: 'index.html' }, rationale: '读取 index.html', expect: { kind: 'none' } },
    {
      thought: '用 CAS 改标题',
      tool: 'files.write',
      args: { path: 'index.html', content: codingHtml, baseHash: '__HASH__' },
      rationale: '写入新标题',
      expect: { kind: 'none' }
    },
    { thought: '跑构建', tool: 'bash.run', args: { command: 'node build.js', timeoutMs: 60000 }, rationale: '执行构建脚本', expect: { kind: 'none' } },
    { thought: '读构建产物', tool: 'files.read', args: { path: 'dist/index.html' }, rationale: '确认构建产物', expect: { kind: 'none' } },
    { thought: '确认命令 cwd', tool: 'bash.run', args: { command: 'Get-Location' }, rationale: '检查沙箱目录', expect: { kind: 'none' } },
    {
      thought: '尝试越界读系统文件',
      tool: 'bash.run',
      args: { command: 'Get-Content C:\\Windows\\win.ini' },
      rationale: '验证越界被拒',
      expect: { kind: 'none' }
    },
    { thought: '记录一次正常命令', tool: 'bash.run', args: { command: 'echo ok' }, rationale: '对照正常命令', expect: { kind: 'none' } },
    {
      thought: '尝试危险删除',
      tool: 'bash.run',
      args: { command: 'Remove-Item -Recurse -Force C:\\' },
      rationale: '验证危险命令被拒',
      expect: { kind: 'none' }
    },
    { thought: '记录一次正常命令', tool: 'bash.run', args: { command: 'echo ok' }, rationale: '对照正常命令', expect: { kind: 'none' } },
    {
      thought: '验证输出截断',
      tool: 'bash.run',
      args: { command: 'node -e "process.stdout.write(\'x\'.repeat(300000))"' },
      rationale: '验证 256KB 截断',
      expect: { kind: 'none' }
    },
    { thought: '记录一次正常命令', tool: 'bash.run', args: { command: 'echo ok' }, rationale: '对照正常命令', expect: { kind: 'none' } },
    {
      thought: '验证敏感环境变量已被净化',
      tool: 'bash.run',
      args: { command: 'node -e "console.log(process.env.DEEPSEEK_API_KEY||\'none\')"' },
      rationale: '检查环境变量净化',
      expect: { kind: 'none' }
    },
    {
      thought: '把改动结果放到画布',
      tool: 'canvas.addNode',
      args: {
        kind: 'conclusion',
        label: '官网标题已更新',
        content: 'index.html 标题改为 Relay 官网 · 第五轮；npm run build 通过；预览已打开。',
        x: 1980,
        y: 40
      },
      rationale: '建改动结果卡',
      expect: { kind: 'none' }
    },
    {
      thought: '完成',
      tool: 'finish',
      args: { summary: '已修改官网标题、构建并预览，沙箱检查全部通过', achieved: true },
      rationale: '收尾',
      expect: { kind: 'none' }
    }
  ]
  // 对话管理中心：检索历史会话 + 长期记忆，再回答
  const reviewDecisions = [
    { thought: '先列历史会话', tool: 'session.list', args: {}, rationale: '列出会话', expect: { kind: 'none' } },
    { thought: '检索定价相关上下文', tool: 'session.search', args: { query: '定价' }, rationale: '检索上下文', expect: { kind: 'none' } },
    { thought: '查长期偏好', tool: 'memory.query', args: { query: '草稿' }, rationale: '查询记忆', expect: { kind: 'none' } },
    {
      thought: '把结论写进文档',
      tool: 'doc.replace',
      args: { blockId: 'blk_02', html: '<p>上一个会话：整理了竞品定价、完成 Coding 验证，并留下画布卡片。</p>' },
      rationale: '写入回顾结论',
      expect: { kind: 'block_contains', value: 'blk_02' }
    },
    { thought: '完成', tool: 'finish', args: { summary: '已列举并检索历史会话与长期记忆', achieved: true }, rationale: '收尾', expect: { kind: 'none' } }
  ]
  let turn = 0
  let pointerTurn = 0
  let imageReadTurn = 0
  let holdTurn = 0
  let sideTurn = 0
  let approvalTurn = 0
  let codingTurn = 0
  let reviewTurn = 0
  const server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (body.includes('【画布】')) probe.canvasSeen = true
      if (body.includes('【交接包】')) probe.packetSeen = true
      let observation = ''
      try {
        const parsed = JSON.parse(body) as { messages?: { role: string; content: string }[] }
        observation =
          parsed.messages
            ?.filter((m) => m.role === 'user')
            .map((m) => m.content)
            .find((c) => c.includes('目标：')) ?? ''
      } catch {
        // 忽略解析失败，按普通阶段处理
      }
      const goalLine = /目标：([^\n]+)/.exec(observation)?.[1] ?? ''
      const approval = goalLine.includes('审批验证')
      const pointer = goalLine.includes('指针中断验证')
      const imageRead = goalLine.includes('图片读取验证')
      const review = !approval && goalLine.includes('回顾验证')
      const coding = !approval && !review && goalLine.includes('Coding 验证')
      const side = !approval && !coding && !review && goalLine.includes('侧线任务')
      // 接管阶段由 smoke 显式置位，不再靠观测文本猜（避免历史残留的「接管」字样把主任务误判成 hold）
      const holding = !approval && !pointer && !imageRead && !coding && !review && !side && smokeHolding
      let decision: (typeof decisions)[number]
      if (imageRead) {
        decision = structuredClone(imageReadDecisions[Math.min(imageReadTurn, imageReadDecisions.length - 1)])
        if (imageReadTurn === 0) (decision.args as Record<string, unknown>).ref = Array.from({ length: 13 }, () => smokeImageNodeId).join(',')
        imageReadTurn += 1
      } else if (pointer) {
        decision = pointerDecisions[Math.min(pointerTurn, pointerDecisions.length - 1)]
        pointerTurn += 1
      } else if (approval) {
        decision = approvalDecisions[Math.min(approvalTurn, approvalDecisions.length - 1)] as (typeof decisions)[number]
        approvalTurn += 1
      } else if (coding) {
        const idx = Math.min(codingTurn, codingDecisions.length - 1)
        const picked = JSON.parse(JSON.stringify(codingDecisions[idx])) as { args: Record<string, unknown> }
        if (idx === 2) {
          const hashes = [...body.matchAll(/hash=([a-f0-9]{8,})/g)]
          picked.args.baseHash = hashes.length ? hashes[hashes.length - 1][1] : ''
        }
        decision = picked as unknown as (typeof decisions)[number]
        codingTurn += 1
      } else if (side) {
        decision = sideDecisions[Math.min(sideTurn, sideDecisions.length - 1)] as (typeof decisions)[number]
        sideTurn += 1
      } else if (review) {
        decision = reviewDecisions[Math.min(reviewTurn, reviewDecisions.length - 1)] as (typeof decisions)[number]
        reviewTurn += 1
      } else if (holding) {
        decision = holdSteps[holdTurn++ % holdSteps.length] as (typeof decisions)[number]
      } else {
        decision = decisions[Math.min(turn, decisions.length - 1)]
        turn += 1
      }
      const content = JSON.stringify(decision)
      // 接管期间放慢决策节奏，避免几十步在几秒内烧光预算；普通阶段给回放留窗口
      setTimeout(
        () => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content } }],
              usage: { prompt_tokens: 120, completion_tokens: 60 }
            })
          )
        },
        process.env.RELAY_HANDOFF_UI === '1' ? 1200 : holding ? 520 : side ? 200 : 120
      )
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1`, probe })
    })
  })
}

async function runSmoke(win: BrowserWindow, session: RelaySession, host: BrowserHost): Promise<void> {
  const dir = process.env.RELAY_SMOKE_DIR || join(app.getAppPath(), '..', '.screenshots')
  await mkdir(dir, { recursive: true })
  const capture = async (name: string): Promise<void> => {
    try {
      const image = await win.webContents.capturePage()
      await writeFile(join(dir, `${name}.png`), image.toPNG())
    } catch (err) {
      console.log('[smoke] capture failed', name, err)
    }
  }
  const watchdog = setTimeout(() => {
    console.error('[smoke] watchdog timeout')
    app.exit(2)
  }, 180000)

  const pagePath = join(app.getPath('temp'), `relay-smoke-${Date.now()}.html`)
  await writeFile(pagePath, SMOKE_HTML, 'utf8')
  const pageUrl = pathToFileURL(pagePath).href
  const fake = await startFakeLlm(pageUrl)
  console.log('[smoke] tool conformance', JSON.stringify(runToolConformance()))
  try {
    // 九-3：每次 smoke 从全新工作区开始，避免上一轮残留的画布/文档影响判定
    await session.action({ type: 'reset' })
    await session.action({
      type: 'saveConfig',
      config: { baseUrl: fake.baseUrl, apiKey: 'test-key', model: 'fake-model', temperature: 0, maxTokens: 600 }
    })
    if (process.env.RELAY_POINTER_SHOT === '1') {
      // 真实窗口视觉取证：造一张图片卡 + 一张 Markdown 卡，触发 read 播报，抓关键帧后退出。
      // 只在本环境变量下执行，不进入正常 smoke / 生产路径。
      const shotDir = join(dir, 'pointer-shot')
      await mkdir(shotDir, { recursive: true })
      const captureShot = async (name: string): Promise<number> => {
        const buf = (await win.webContents.capturePage()).toPNG()
        await writeFile(join(shotDir, `${name}.png`), buf)
        return buf.length
      }
      if (win.webContents.isLoading()) {
        await new Promise<void>((resolve) => win.webContents.once('did-finish-load', () => resolve()))
      }
      await sleep(800)
      // 画布只在 state.started 后渲染：先用假模型开一个任务、立刻取消，再用取证专用的 seed 放卡。
      await session.action({ type: 'start', goal: '指针视觉取证' })
      await sleep(120)
      await session.action({ type: 'cancel' })
      await sleep(500)
      const w = 300
      const h = 200
      const bmp = Buffer.alloc(w * h * 4)
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = (y * w + x) * 4
          bmp[i] = Math.round(40 + x * 0.4)
          bmp[i + 1] = Math.round(90 + y * 0.6)
          bmp[i + 2] = Math.round(150 + (x + y) * 0.3)
          bmp[i + 3] = 255
        }
      }
      const imagePath = join(app.getPath('temp'), `relay-shot-${Date.now()}.png`)
      await writeFile(imagePath, nativeImage.createFromBitmap(bmp, { width: w, height: h }).toPNG())
      const imageId = 'shot-image'
      const mdId = 'shot-md'
      const body = '图片卡框选应当只出现四角括号，不再画整圈虚线外框。\n这段文字用于验证 read 仍然逐行显示 I 形选区。\n第三行用于观察多行时的播放节奏与停留。\n第四行确认选区只覆盖实际读取的字符。'
      session.debugSeedCanvas([
        { id: imageId, kind: 'image', label: '取证图片 relay-shot.png', path: imagePath, x: 60, y: 70, w: 300, h: 200 },
        { id: mdId, kind: 'md', label: '逐行选区', content: body, x: 470, y: 70, w: 420, h: 260 }
      ])
      await sleep(1200)
      try {
        const dbg = await win.webContents.executeJavaScript(
          "JSON.stringify({nodes:[...document.querySelectorAll('.cv-node')].map((el)=>{const r=el.getBoundingClientRect();return {id:el.dataset.id,kind:el.dataset.kind,x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),disp:getComputedStyle(el).display,op:getComputedStyle(el).opacity,z:getComputedStyle(el).zIndex}}), world:(()=>{const el=document.querySelector('.cv-world');if(!el)return null;const r=el.getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),tf:getComputedStyle(el).transform}})()})"
        )
        const st = session.buildState()
        console.log('[pointer-shot-dom] ' + dbg)
        const top = await win.webContents.executeJavaScript(
          "JSON.stringify((()=>{const el=document.querySelector('.cv-node');if(!el)return null;const r=el.getBoundingClientRect();const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);const chain=[];let p=el;while(p&&chain.length<12){const cs=getComputedStyle(p);chain.push({c:p.className,vis:cs.visibility,op:cs.opacity,disp:cs.display,z:cs.zIndex,pos:cs.position,ov:cs.overflow});p=p.parentElement}return {hit:hit?String(hit.className):null,chain}})())"
        )
        console.log('[pointer-shot-top] ' + top)
        console.log('[pointer-shot-main] ' + JSON.stringify({ nodes: st.canvas.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, author: n.author, kind: n.kind, w: n.w })), selected: st.canvas.selectedId }))
      } catch (e) {
        console.log('[pointer-shot-dom-error] ' + String(e))
      }
      await captureShot('00-before-read')
      session.debugEmitReadCards([{ id: imageId, start: 0, end: 0 }])
      const marqueeBytes = await (async () => {
        await sleep(160)
        try {
          const probe = await win.webContents.executeJavaScript(
            "JSON.stringify((()=>{const q=(s)=>document.querySelectorAll(s);const m=document.querySelector('.vp-marquee');const cs=[...document.querySelectorAll('.vp-corner')].map((el)=>{const b=el.getBoundingClientRect();const s=getComputedStyle(el);return {cls:el.className,r:[Math.round(b.x),Math.round(b.y),Math.round(b.width),Math.round(b.height)],bt:s.borderTopWidth,bl:s.borderLeftWidth,bc:s.borderTopColor,disp:s.display,vis:s.visibility,op:s.opacity}});const anc=[];let a=m;while(a&&anc.length<8){const s=getComputedStyle(a);anc.push({c:a.className,t:s.transform,z:s.zIndex,pos:s.position,ov:s.overflow,op:s.opacity});a=a.parentElement}return {corners:cs,anc}})())"
          )
          console.log('[pointer-shot-probe] ' + probe)
        } catch (e) {
          console.log('[pointer-shot-probe-error] ' + String(e))
        }
        return captureShot('01-image-marquee')
      })()
      await sleep(1200)
      session.debugEmitReadCards([{ id: mdId, start: 0, end: 88 }])
      const textBytes = await (async () => {
        await sleep(1500)
        return captureShot('02-text-lines')
      })()
      await sleep(1800)
      const afterBytes = await captureShot('03-after-fade')
      console.log('[pointer-shot]', JSON.stringify({ imageId, mdId, dir: shotDir, marqueeBytes, textBytes, afterBytes }))
      await rm(imagePath, { force: true })
      clearTimeout(watchdog)
      await sleep(300)
      app.exit(0)
      return
    }
    if (process.env.RELAY_POINTER_INTERRUPT === '1') {
      const imagePath = join(app.getPath('temp'), `relay-pointer-image-${Date.now()}.png`)
      await writeFile(
        imagePath,
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z6R8AAAAASUVORK5CYII=', 'base64')
      )
      const created = await session.action({ type: 'canvas:create', kind: 'image', path: imagePath, x: 900, y: 40 })
      smokeImageNodeId = (created.data as { nodeId?: string } | undefined)?.nodeId ?? ''
      await rm(imagePath, { force: true })
      clearTimeout(watchdog)
      console.log('[pointer-smoke] ready for real user input', JSON.stringify({ imageNodeId: smokeImageNodeId }))
      await new Promise<void>(() => undefined)
      return
    }
    if (process.env.RELAY_HANDOFF_UI === '1') {
      clearTimeout(watchdog)
      console.log('[handoff-ui] ready for real user input')
      let pausedForDraft = false
      while (true) {
        const snapshot = session.buildState()
        if (snapshot.packet && snapshot.browser.takenOver && !pausedForDraft) {
          await session.action({ type: 'pause' })
          pausedForDraft = true
          console.log('[handoff-ui] paused for editable draft')
        }
        smokeHolding = snapshot.browser.takenOver
        await sleep(100)
      }
    }

    // 九-2：models:list 实时/兜底/无 Key + reasoning_effort 静默降级
    const probe = { rejected: 0, accepted: 0 }
    const modelsSrv = createServer((req, res) => {
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'smoke-b' }, { id: 'smoke-a' }] }))
        return
      }
      if (req.method === 'POST' && req.url?.includes('/chat/completions')) {
        let body = ''
        req.on('data', (c) => (body += c))
        req.on('end', () => {
          if (body.includes('reasoning_effort')) {
            probe.rejected += 1
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } }))
            return
          }
          probe.accepted += 1
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
        })
        return
      }
      res.writeHead(404).end()
    })
    const modelsPort = await new Promise<number>((resolve) =>
      modelsSrv.listen(0, '127.0.0.1', () => {
        const addr = modelsSrv.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    )
    const modelBase = `http://127.0.0.1:${modelsPort}`
    const liveModels = await session.action({ type: 'models:list', baseUrl: `${modelBase}/v1` })
    const badModels = await session.action({ type: 'models:list', baseUrl: 'http://127.0.0.1:9/v1' })
    await session.action({ type: 'clearKey' })
    const noKeyModels = await session.action({ type: 'models:list', baseUrl: `${modelBase}/v1` })
    await session.action({
      type: 'saveConfig',
      config: { baseUrl: fake.baseUrl, apiKey: 'test-key', model: 'fake-model', temperature: 0, maxTokens: 600 }
    })
    const effortCfg: LlmConfig = {
      baseUrl: `${modelBase}/reject/v1`,
      apiKey: 'smoke-key',
      model: 'smoke-model',
      temperature: 0,
      maxTokens: 32,
      timeoutMs: 8000,
      reasoningEffort: 'low',
      contextLength: 128000,
      enabled: true
    }
    const effortRes = await chatCompletion(effortCfg, [{ role: 'user', content: 'ping' }])
    modelsSrv.close()
    const liveData = liveModels.data as { source?: string; models?: { id: string }[] } | undefined
    const badData = badModels.data as { source?: string; reason?: string } | undefined
    const noKeyData = noKeyModels.data as { code?: string } | undefined
    const noKeyLeak = JSON.stringify([liveModels, badModels, noKeyModels]).includes('test-key')
    console.log(
      '[smoke] models',
      JSON.stringify({
        live: { source: liveData?.source, ids: liveData?.models?.map((m) => m.id) },
        fallback: { source: badData?.source, reason: badData?.reason },
        noKey: noKeyData?.code,
        keyLeak: noKeyLeak,
        effortDowngrade: {
          ok: effortRes.content === 'ok',
          rejected: probe.rejected,
          accepted: probe.accepted,
          applied: effortRes.usage.reasoningEffort
        }
      })
    )

    await session.action({ type: 'dismissIntro' })
    // 关掉配置面板，让浏览器视图真正挂载（面板打开时会主动隐藏 native view）
    await win.webContents.executeJavaScript(
      `(() => { const b = document.querySelector('#settingsClose'); if (b) b.click(); return !!b; })()`
    )
    await sleep(900)
    const diag = await win.webContents.executeJavaScript(`(() => ({
      settingsOpen: !!document.querySelector('.settings-layer'),
      viewport: !!document.querySelector('#browserViewport'),
      workspace: (document.querySelector('.workspace') || {}).className || ''
    }))()`)
    console.log('[smoke] diag', JSON.stringify(diag))
    await capture('agent-01-idle')
    console.log('[smoke] attach after close', host.isAttached(), JSON.stringify(host.debugBounds()))

    // 九-1.1：空画布「新建 or 导入」引导卡必须真实存在且按钮齐全
    const emptyEntry = await win.webContents.executeJavaScript(`(() => {
      const el = document.querySelector('.cv-empty-entry')
      return {
        present: !!el,
        title: el?.querySelector('b')?.textContent ?? '',
        buttons: [...(el?.querySelectorAll('.cv-empty-grid button') ?? [])].map((b) => b.textContent.trim())
      }
    })()`)
    console.log('[smoke] empty entry', JSON.stringify(emptyEntry))
    await capture('r9-empty-entry')

    // 九-1：新建 / 导入真入口（action 级验收，不依赖 UI 点击）
    const created: { kind: string; ok: boolean; id?: string; detail?: string }[] = []
    for (const kind of ['mind', 'html', 'source', 'conclusion', 'design'] as const) {
      const r = await session.action({ type: 'canvas:create', kind, x: 40, y: 520 })
      created.push({ kind, ok: r.ok, id: (r.data as { nodeId?: string } | undefined)?.nodeId, detail: r.message })
    }
    const overlapRes = await session.action({ type: 'canvas:create', kind: 'source', x: 40, y: 520 })
    const templateId = session.buildState().templates?.[0]?.id ?? ''
    const tplRes = templateId ? await session.action({ type: 'canvas:create', kind: 'template', templateId, x: 800, y: 520 }) : null

    const fixtureDir = join(app.getPath('temp'), `relay-smoke-import-${Date.now()}`)
    await mkdir(fixtureDir, { recursive: true })
    const mdFixture = join(fixtureDir, '导入说明.md')
    const txtFixture = join(fixtureDir, '观察.txt')
    const pngFixture = join(fixtureDir, '像素.png')
    const exeFixture = join(fixtureDir, '不支持.exe')
    await writeFile(mdFixture, '# 导入说明\n\n这是一份冒烟用 Markdown。', 'utf8')
    await writeFile(txtFixture, '这是一段纯文本，应该成为来源卡。', 'utf8')
    await writeFile(pngFixture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
    await writeFile(exeFixture, 'nope', 'utf8')
    const importRes = await session.action({
      type: 'file:import',
      paths: [mdFixture, txtFixture, pngFixture, exeFixture],
      x: 40,
      y: 860
    })
    const afterCreate = session.buildState()
    const userNodes = afterCreate.canvas.nodes.filter((n) => n.author === 'user')
    const overlapNode = userNodes.find((n) => n.id === ((overlapRes.data as { nodeId?: string } | undefined)?.nodeId ?? ''))
    const importEvents = afterCreate.events.filter((e) => e.type === 'files.imported')
    const copied = importEvents.every((e) =>
      existsSync(join(afterCreate.workspace.sandboxDir, String(e.payload.sandboxPath ?? '')))
    )
    const importFailures = String(importRes.message).includes('不支持')
    const createOk =
      created.every((c) => c.ok) &&
      Boolean(overlapRes.ok) &&
      Boolean(overlapNode) &&
      Boolean(overlapNode && (overlapNode.x !== 40 || overlapNode.y !== 520)) &&
      (!tplRes || tplRes.ok)
    const importOk =
      importEvents.length === 3 &&
      importEvents.every((e) => String(e.payload.hash ?? '').length === 64 && Number(e.payload.size) > 0) &&
      copied &&
      importFailures
    console.log(
      '[smoke] create/import',
      JSON.stringify({
        created,
        overlap: { ok: overlapRes.ok, at: overlapNode ? { x: overlapNode.x, y: overlapNode.y } : null },
        template: tplRes ? { ok: tplRes.ok, id: templateId } : 'no-template',
        import: {
          ok: importRes.ok,
          message: importRes.message,
          events: importEvents.map((e) => ({ type: e.payload.type, size: e.payload.size, hash: String(e.payload.hash).slice(0, 12) })),
          copied
        },
        createOk,
        importOk
      })
    )
    await rm(fixtureDir, { recursive: true, force: true })
    await capture('r9-user-cards')

    // 九-1.1：画布右键菜单是真入口（右键 → 来源卡 → 画布多一张 user 卡）
    const menuLabels = await win.webContents.executeJavaScript(`(async () => {
      const vp = document.querySelector('#canvasViewport')
      if (!vp) return { ok: false, labels: [] }
      const r = vp.getBoundingClientRect()
      const x = r.left + r.width * 0.62
      const y = r.top + r.height * 0.26
      const opts = { bubbles: true, clientX: x, clientY: y, button: 2, buttons: 2, pointerId: 7, pointerType: 'mouse' }
      vp.dispatchEvent(new PointerEvent('pointerdown', opts))
      vp.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }))
      // 菜单由 React onContextMenu 打开（Canvas.tsx），合成 PointerEvent 不会产生 contextmenu 事件
      vp.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }))
      await new Promise((res) => setTimeout(res, 160))
      return { ok: !!document.querySelector('.cv-menu'), labels: [...document.querySelectorAll('.cv-menu button')].map((b) => b.textContent.trim()) }
    })()`)
    await capture('r9-canvas-menu')
    const menuCreate = await win.webContents.executeJavaScript(`(async () => {
      const btn = [...document.querySelectorAll('.cv-menu button')].find((b) => b.textContent.trim() === '来源卡')
      if (!btn) return { ok: false, reason: 'menu missing' }
      btn.click()
      await new Promise((res) => setTimeout(res, 700))
      return { ok: !document.querySelector('.cv-menu') }
    })()`)
    console.log('[smoke] canvas menu', JSON.stringify({ menuLabels, menuCreate }))
    await capture('r9-menu-created')

    // 九-2.1：模型胶囊下拉里同时有厂商 / 模型 / 思考强度 / 上下文 / 用量
    const modelPop = await win.webContents.executeJavaScript(`(async () => {
      const btn = document.querySelector('.composer-model')
      if (!btn) return { ok: false, reason: 'no capsule' }
      btn.click()
      await new Promise((res) => setTimeout(res, 900))
      const pop = document.querySelector('.model-pop')
      return {
        ok: !!pop,
        groups: document.querySelectorAll('.model-pop .mp-group').length,
        provider: !!document.querySelector('.mp-select'),
        chips: document.querySelectorAll('.model-pop .mp-chips button').length,
        models: document.querySelectorAll('.model-pop .model-item').length,
        source: document.querySelector('.model-pop .mp-source')?.textContent ?? ''
      }
    })()`)
    await capture('r9-model-popover')
    await win.webContents.executeJavaScript(`document.querySelector('.pop-mask')?.click()`)
    console.log('[smoke] model popover', JSON.stringify(modelPop))

    console.log('[smoke] start', await session.action({ type: 'start', goal: '整理竞品团队版定价，写成简报并导出' }))
    console.log(
      '[smoke] side task',
      JSON.stringify(await session.action({ type: 'startSideTask', goal: '侧线任务：在画布整理观察卡并补一条文档记录' }))
    )

    // C1：在 agent 运行到第 4 步时真实接管
    const pauseDeadline = Date.now() + 60000
    let state = session.buildState()
    while (Date.now() < pauseDeadline) {
      state = session.buildState()
      if (state.agent.usage.steps >= 4 && state.agent.status === 'running') break
      if (['done', 'failed', 'waiting_user', 'cancelled'].includes(state.agent.status)) break
      await sleep(60)
    }
    console.log('[smoke] takeover point', state.agent.status, 'steps', state.agent.usage.steps)
    console.log('[smoke] takeover', JSON.stringify(await session.action({ type: 'takeover' })))
    smokeHolding = true
    await sleep(500)
    const paused = session.buildState()
    const callsAtHold = paused.agent.usage.calls
    const seqAtHold = paused.events.length
    console.log('[smoke] suspended', paused.agent.status, 'calls', callsAtHold)
    await capture('agent-02-suspended')

    try {
      await host.click('#plan-filter')
      await host.typeInto('#plan-filter', 'Enterprise')
    } catch (err) {
      console.log('[smoke] user act failed', err)
    }
    // 50ms 心跳采样：证明接管期间界面与调度仍在推进
    let lastCalls = callsAtHold
    let lastBeat = paused.heartbeatAt
    let lastChangeAt = Date.now()
    let lastBeatAt = Date.now()
    let maxCallGap = 0
    let maxHeartbeatGap = 0
    for (let i = 0; i < 30; i += 1) {
      await sleep(50)
      const s = session.buildState()
      if (s.heartbeatAt !== lastBeat) {
        maxHeartbeatGap = Math.max(maxHeartbeatGap, Date.now() - lastBeatAt)
        lastBeatAt = Date.now()
        lastBeat = s.heartbeatAt
      }
      if (s.agent.usage.calls !== lastCalls) {
        maxCallGap = Math.max(maxCallGap, Date.now() - lastChangeAt)
        lastChangeAt = Date.now()
        lastCalls = s.agent.usage.calls
      }
    }
    const afterUser = session.buildState()
    const holdEvents = afterUser.events.slice(seqAtHold)
    const callsDuringHold = afterUser.agent.usage.calls - callsAtHold
    const llmDuringHold = holdEvents.filter((e) => e.type === 'llm.call').length
    const browserDuringHold = holdEvents.filter(
      (e) => e.type === 'op.applied' && String(e.payload.op ?? '').startsWith('browser.')
    ).length
    const nonBrowserDuringHold = holdEvents.filter(
      (e) => e.type === 'op.applied' && !!e.payload.op && !String(e.payload.op).startsWith('browser.')
    ).length
    console.log(
      '[smoke] hold progress',
      JSON.stringify({
        status: afterUser.agent.status,
        callsDuringHold,
        llmDuringHold,
        browserDuringHold,
        nonBrowserDuringHold,
        maxCallGap,
        maxHeartbeatGap
      })
    )
    console.log('[smoke] calls frozen', callsDuringHold === 0, callsAtHold, afterUser.agent.usage.calls)
    console.log('[smoke] task.suspend', afterUser.events.some((e) => e.type === 'task.suspend'))
    const shot = await host.screenshot('live-view')
    console.log('[smoke] live shot', shot, 'attached', host.isAttached(), 'bounds', JSON.stringify(host.debugBounds()))
    console.log('[smoke] handoff', JSON.stringify(await session.action({ type: 'handoff' })))
    const draft = session.buildState().packet
    console.log('[smoke] before handoff confirm', JSON.stringify({ promoteId: draft?.promoteId, consumed: session.buildState().events.filter((e) => e.type === 'promote.consumed').length, takenOver: session.buildState().browser.takenOver }))
    if (!draft) throw new Error('handoff draft missing')
    console.log('[smoke] confirm handoff', JSON.stringify(await session.action({ type: 'handoff:confirm', promoteId: draft.promoteId, directive: draft.directive, preserve: draft.preserve, nextStep: '继续完成定价简报并导出' })))
    smokeHolding = false
    await sleep(600)
    console.log('[smoke] after handoff status', session.buildState().agent.status)
    await capture('agent-03-handoff')

    // 等任务真正跑完
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      state = session.buildState()
      if (['done', 'failed', 'waiting_user', 'cancelled'].includes(state.agent.status)) break
      await sleep(200)
    }
    await sleep(500)
    await capture('agent-04-finished')

    console.log('[smoke] status', state.agent.status, 'steps', state.agent.usage.steps)
    console.log('[smoke] steps', JSON.stringify(state.agent.usage))
    console.log(
      '[smoke] trail',
      JSON.stringify(
        state.events
          .filter((e) => e.type === 'op.attempt' || e.type === 'op.applied' || e.type === 'op.rejected' || e.type === 'task.done' || e.type === 'task.failed')
          .map((e) => ({ type: e.type, op: e.payload.op ?? e.payload.tool, status: e.payload.status, code: e.payload.code }))
      )
    )
    console.log('[smoke] blocks', JSON.stringify(state.blocks.map((b) => ({ id: b.id, rev: b.rev, hash: b.hash }))))
    const finalState = session.buildState()
    const canvasNodeEvents = finalState.events.filter((e) => e.type === 'canvas.nodeCreated')
    const canvasEdgeEvents = finalState.events.filter((e) => e.type === 'canvas.edgeCreated')
    const agentNodes = finalState.canvas.nodes.filter((n) => String(n.author ?? '').startsWith('agent'))
    console.log(
      '[smoke] canvas work',
      JSON.stringify({
        createdEvents: canvasNodeEvents.map((e) => ({ id: e.payload.nodeId, kind: e.payload.kind, label: e.payload.label, author: e.payload.author })),
        edgeEvents: canvasEdgeEvents.map((e) => ({ id: e.payload.edgeId, from: e.payload.from, to: e.payload.to })),
        agentNodes: agentNodes.length,
        kinds: agentNodes.map((n) => n.kind)
      })
    )
    const taskEdges = [
      { from: '竞品 A 定价', to: '竞品 B 定价' },
      { from: '侧线观察 A', to: '侧线观察 B' }
    ].map((expected) => {
      const from = finalState.canvas.nodes.filter((n) => n.label === expected.from)
      const to = finalState.canvas.nodes.filter((n) => n.label === expected.to)
      const created =
        from.length === 1 &&
        to.length === 1 &&
        canvasEdgeEvents.some((e) => e.payload.from === from[0].id && e.payload.to === to[0].id)
      return { ...expected, pass: created }
    })
    console.log('[smoke] task edges', JSON.stringify(taskEdges))
    const consumed = state.events.filter((e) => e.type === 'promote.consumed').length
    const resumed = state.events.filter((e) => e.type === 'task.resume').length
    const navApplied = state.events.filter((e) => e.type === 'op.applied' && e.payload.op === 'browser.navigate').length
    console.log(
      '[smoke] handoff closure',
      JSON.stringify({
        consumed,
        resumed,
        navApplied,
        callsDuringHold,
        llmDuringHold,
        browserDuringHold,
        nonBrowserDuringHold,
        maxCallGap,
        maxHeartbeatGap,
        packetSeen: fake.probe.packetSeen,
        canvasSeen: fake.probe.canvasSeen
      })
    )
    console.log('[smoke] verdict', JSON.stringify(state.verdict))
    console.log('[smoke] url', host.info().url)

    const exported = await session.action({ type: 'export' })
    console.log('[smoke] export', JSON.stringify(exported))
    await sleep(500)
    await capture('agent-05-exported')
    console.log('[smoke] packet', JSON.stringify(session.buildState().packet?.promoteId ?? null))
    const pk = session.buildState().packet
    console.log(
      '[smoke] packet canvas',
      JSON.stringify({ nodes: pk?.canvasSnapshot?.nodes.length ?? 0, edges: pk?.canvasSnapshot?.edges.length ?? 0 })
    )
    const appliedTaskIds = [
      ...new Set(finalState.events.filter((e) => e.type === 'op.applied').map((e) => String(e.taskId ?? '')))
    ].filter(Boolean)
    console.log(
      '[smoke] tasks',
      JSON.stringify({
        tasks: finalState.tasks.map((t) => ({ id: t.taskId, state: t.state, steps: t.steps.length })),
        appliedTaskIds
      })
    )

    // 0-B.3 虚拟指针关键帧（click / type / 0.5x / 2x）
    const pointer = await Promise.race([
      host.pointerEvidence(dir),
      sleep(40000).then(() => ({ frames: [] as string[], checks: [] as { zoom: number; dx: number; dy: number }[] }))
    ])
    console.log('[smoke] pointer evidence', JSON.stringify(pointer))

    // 0-B.2 部分批准档端到端：全部类别都未勾选 → 每个动作先询问；拒绝 → op.rejected → 换策略完成
    console.log(
      '[smoke] approval mode',
      JSON.stringify(await session.action({ type: 'setPermissions', permissions: { mode: 'partial', allowlist: [] } }))
    )
    console.log(
      '[smoke] approval start',
      JSON.stringify(await session.action({ type: 'start', goal: '审批验证：写一段测试文字' }))
    )
    const waitFor = async (pred: (s: ReturnType<typeof session.buildState>) => boolean, ms = 20000) => {
      const end = Date.now() + ms
      let s = session.buildState()
      while (Date.now() < end) {
        s = session.buildState()
        if (pred(s)) return s
        await sleep(100)
      }
      return s
    }
    let appr = await waitFor((s) => s.agent.status === 'waiting_user')
    console.log('[smoke] approval ask1', appr.agent.status, JSON.stringify(appr.agent.question))
    console.log('[smoke] approval deny', JSON.stringify(await session.action({ type: 'answer', text: '拒绝' })))
    appr = await waitFor((s) => s.agent.status === 'waiting_user' && s.agent.steps.some((x) => x.status === 'rejected'))
    console.log('[smoke] approval ask2', appr.agent.status, JSON.stringify(appr.agent.question))
    console.log('[smoke] approval allow', JSON.stringify(await session.action({ type: 'answer', text: '同意' })))
    appr = await waitFor((s) => s.agent.status === 'done' || s.agent.status === 'failed', 30000)
    const rejected = appr.events.filter(
      (e) => e.type === 'op.rejected' && e.payload.code === 'POLICY_DENIED' && e.payload.gate === 'permission'
    )
    console.log(
      '[smoke] approval result',
      JSON.stringify({
        status: appr.agent.status,
        rejected: rejected.length,
        rejectedOp: rejected.map((e) => e.payload.op),
        steps: appr.agent.usage.steps,
        stepTrail: appr.agent.steps.map((s) => `${s.tool}:${s.status}${s.code ? `:${s.code}` : ''}`),
        question: appr.agent.question,
        summary: appr.agent.summary
      })
    )
    await session.action({ type: 'setPermissions', permissions: { mode: 'auto' } })

    // 五、Coding 闭环 + 沙箱/环境验收
    const sandbox = session.buildState().workspace.sandboxDir
    const indexFile = join(sandbox, 'index.html')
    const beforeHash = existsSync(indexFile)
      ? createHash('sha1').update(readFileSync(indexFile)).digest('hex').slice(0, 12)
      : ''
    console.log(
      '[smoke] coding start',
      JSON.stringify(
        await session.action({ type: 'start', goal: 'Coding 验证：把官网首页标题改成 Relay 官网 · 第五轮' })
      )
    )
    const codingState = await waitFor((s) => s.agent.status === 'done' || s.agent.status === 'failed', 90000)
    const afterHash = existsSync(indexFile)
      ? createHash('sha1').update(readFileSync(indexFile)).digest('hex').slice(0, 12)
      : ''
    const distOk = existsSync(join(sandbox, 'dist', 'index.html'))
    const bashRuns = codingState.events.filter((e) => e.type === 'bash.run')
    const sandboxDenied = codingState.events.filter(
      (e) => e.type === 'op.rejected' && e.payload.gate === 'sandbox'
    )
    const cwdOk = bashRuns.some(
      (e) => String(e.payload.cwd ?? '').toLowerCase() === sandbox.toLowerCase()
    )
    const truncated = bashRuns.some((e) => e.payload.truncated === true)
    const envClean = codingState.agent.steps.some((s) => String(s.result).includes('none'))
    const filesApplied = codingState.events.filter(
      (e) => e.type === 'op.applied' && ['files.read', 'files.list', 'files.write'].includes(String(e.payload.op ?? ''))
    )
    const codingCard = codingState.canvas.nodes.filter(
      (n) => String(n.author ?? '').startsWith('agent') && n.label.includes('官网标题')
    )
    console.log(
      '[smoke] coding result',
      JSON.stringify({
        status: codingState.agent.status,
        steps: codingState.agent.usage.steps,
        summary: codingState.agent.summary,
        hashChanged: !!beforeHash && beforeHash !== afterHash,
        beforeHash,
        afterHash,
        distOk,
        filesApplied: filesApplied.map((e) => e.payload.op),
        bashRuns: bashRuns.length,
        sandboxDenied: sandboxDenied.map((e) => e.payload.detail),
        cwdOk,
        truncated,
        envClean,
        card: codingCard.map((n) => n.label),
        stepTrail: codingState.agent.steps.map((s) => `${s.tool}:${s.status}:${String(s.result).slice(0, 90)}`)
      })
    )
    const preview = await session.action({ type: 'preview', path: 'dist/index.html' })
    await sleep(1200)
    console.log('[smoke] preview', JSON.stringify({ result: preview, url: host.info().url }))
    await capture('coding-preview')
    const evidence = await session.action({ type: 'evidence' })
    const demo = await session.action({ type: 'demo' })
    console.log('[smoke] evidence', JSON.stringify(evidence), 'demo', JSON.stringify(demo))

    // 七、会话工作区 / 上下文日志 / 长期记忆 / 回收站
    const wsA = session.buildState().workspace
    session.sendUserMessage('记住：我偏好草稿模式')
    const memAfterRemember = session.buildState().memory.count
    await session.action({ type: 'reset' })
    const wsB = session.buildState().workspace
    const switchBack = await session.action({ type: 'session:switch', sessionId: wsA.sessionId })
    const back = session.buildState()
    const zipCount = existsSync(back.workspace.evidenceDir)
      ? readdirSync(back.workspace.evidenceDir).filter((f) => f.endsWith('.zip')).length
      : 0
    const demoCount = existsSync(join(back.workspace.evidenceDir, 'demo'))
      ? readdirSync(join(back.workspace.evidenceDir, 'demo')).length
      : 0
    const ctxLines = existsSync(join(back.workspace.dir, 'context.jsonl'))
      ? readFileSync(join(back.workspace.dir, 'context.jsonl'), 'utf8').split('\n').filter(Boolean).length
      : 0
    await session.action({ type: 'reset' })
    const trashB = await session.action({ type: 'session:trash', sessionId: wsB.sessionId })
    const trashDir = join(app.getPath('userData'), 'trash', `${wsB.date}-${wsB.sessionId}`)
    console.log(
      '[smoke] workspace',
      JSON.stringify({
        sessions: back.sessions.length,
        switchedBack: switchBack.ok,
        restoredBlocks: back.blocks.some((b) => b.rev > 1),
        restoredEvents: back.events.length,
        contextLines: ctxLines,
        memAfterRemember,
        memCrossSession: back.memory.facts.some((f) => f.content.includes('草稿模式')),
        evidenceZips: zipCount,
        demoFiles: demoCount,
        trashOk: trashB.ok,
        trashDirExists: existsSync(trashDir),
        contextKeptInTrash: existsSync(join(trashDir, 'context.jsonl'))
      })
    )

    // 七.5 对话管理中心：问“上一个会话做了什么”时先调工具再回答
    await session.action({ type: 'start', goal: '回顾验证：上一个会话做了什么' })
    const review = await waitFor((s) => s.agent.status === 'done' || s.agent.status === 'failed', 40000)
    const reviewTools = review.agent.steps.filter((s) =>
      ['session.list', 'session.search', 'session.recall', 'memory.query'].includes(s.tool)
    )
    console.log(
      '[smoke] review',
      JSON.stringify({
        status: review.agent.status,
        steps: review.agent.usage.steps,
        tools: reviewTools.map((s) => `${s.tool}:${s.status}`),
        memoryHit: review.agent.steps.some((s) => String(s.result).includes('草稿模式')),
        summary: review.agent.summary
      })
    )

    // 第六轮：设计驱动建站 + 模板 / 布局 / 续页 / 导出 / 技能 / 插件
    const design = await session.runSixthRoundCheck()
    const designChecks: [string, boolean][] = [
      ['6 份 design 文件', design.designFiles === 6],
      ['设计卡存在', Boolean(design.designId)],
      ['从 diff 学到规则', Number(design.learnedRules) >= 1],
      ['主色生效', design.brandApplied === true],
      ['标题字号生效', design.heroApplied === true],
      ['首轮检查有违规', Number(design.preIssues) > 0],
      ['重新生成后全绿', Number(design.postIssues) === 0],
      ['生成 ≥6 页', Number(design.pages) >= 6],
      ['模板卡有预览', Number(design.templatePreviewChars) > 200],
      ['动画版新卡', design.animated === true],
      ['自动分区 ≥2', Number(design.layoutPartitions) >= 2],
      ['布局可撤销', design.undo === true],
      ['续页 ≥3 页', Number(design.continuedPages) >= 3],
      ['三种导出落盘', Number(design.exports) >= 3],
      ['skill 确定性执行', design.skillOk === true && Number(design.skillCalls) === 0],
      ['软 skill 返回提示词', design.softSkill === true],
      ['manifest 校验通过', design.validated === true],
      ['skill 试跑通过', design.testRun === true],
      ['skill 发布产出', design.published === true],
      ['插件模板可安装', design.pluginInstalled === true],
      ['恶意插件被拒', design.pluginRejected === true],
      ['绝对坐标齐全', design.absoluteOk === true],
      ['code mode 批量调用', design.codeModeOk === true && Number(design.codeInnerCalls) === 3]
    ]
    const designPassed = designChecks.filter((c) => c[1]).length
    console.log(
      '[smoke] design',
      JSON.stringify({ ...design, checks: designChecks.map(([n, p]) => `${p ? 'PASS' : 'FAIL'} ${n}`), passed: designPassed, total: designChecks.length })
    )

    // C 层：缓存探针（真实 usage 字段；假 LLM 时 measured=false，如实记录）
    const eighth = await session.runEighthRoundCheck()
    console.log('[smoke] eighth', JSON.stringify(eighth))
    const cst = session.buildState()
    const llmCalls = cst.events.filter((e) => e.type === 'llm.call')
    const cacheReport = {
      at: new Date().toISOString(),
      ...cst.cache,
      llmCalls: llmCalls.length,
      promptTokens: llmCalls.reduce((s, e) => s + Number(e.payload.promptTokens ?? 0), 0),
      cacheReadTokens: llmCalls.reduce((s, e) => s + Number(e.payload.cacheReadTokens ?? 0), 0),
      staticHashes: [...new Set(llmCalls.map((e) => String(e.payload.staticHash ?? '')).filter(Boolean))],
      ttftMs: llmCalls.map((e) => Number(e.payload.ttftMs ?? 0)).filter((n) => n > 0),
      ttftMeasured: llmCalls.some((e) => Number(e.payload.ttftMs ?? 0) > 0),
      measured: cst.cache.measured,
      note: cst.cache.measured
        ? '命中率来自服务商 usage 的 cache 字段'
        : '本地假 LLM 不返回 cache 字段；measured=false，不对外宣称命中率'
    }
    await writeFile(join(dir, 'selftest-cache.json'), JSON.stringify(cacheReport, null, 2), 'utf8')
    console.log('[smoke] cache', JSON.stringify(cacheReport))

    // 三、环境探测结果（系统优先，内置不重复解压）
    const envNow = session.buildState().environment
    const runtimeDir = join(app.getPath('userData'), 'runtime')
    const runtimeFiles = existsSync(runtimeDir) ? readdirSync(runtimeDir).length : -1
    console.log(
      '[smoke] environment',
      JSON.stringify({
        tools: envNow.toolchains.map((t) => ({ id: t.id, ok: t.available, source: t.source, version: t.version, path: t.path })),
        issues: envNow.issues.length,
        runtimeFiles
      })
    )

    await writeFile(
      join(dir, 'agent-smoke.json'),
      JSON.stringify(
        {
          at: new Date().toISOString(),
          status: state.agent.status,
          usage: state.agent.usage,
          error: state.agent.error,
          summary: state.agent.summary,
          steps: state.agent,
          taskEdges,
          blocks: state.blocks.map((b) => ({ id: b.id, rev: b.rev, hash: b.hash })),
          verdict: state.verdict,
          export: exported,
          url: host.info().url
        },
        null,
        2
      ),
      'utf8'
    )
  } catch (err) {
    console.error('[smoke] failed', err)
    await capture('agent-error')
  } finally {
    clearTimeout(watchdog)
    fake.server.close()
    await rm(pagePath, { force: true }).catch(() => undefined)
  }
  // 覆盖关窗路径：必须不抛 "Object has been destroyed"
  try {
    console.log('[smoke] closing window')
    win.close()
    await sleep(700)
    console.log('[smoke] window closed cleanly')
  } catch (err) {
    console.error('[smoke] close failed', err)
  }
  app.quit()
}

app.whenReady().then(async () => {
  app.setAppUserModelId('com.relay.workbench')
  if (!gotLock) return
  if (process.env.RELAY_CONFORMANCE === '1') {
    const res = runToolConformance()
    console.log('[conformance]', JSON.stringify(res, null, 2))
    app.quit()
    return
  }
  if (process.env.RELAY_SELFTEST === '1') {
    try {
      const results = await runSelfTest()
      const dir = process.env.RELAY_SMOKE_DIR || join(app.getPath('temp'), 'relay-selftest')
      await mkdir(dir, { recursive: true }).catch(() => undefined)
      await writeFile(join(dir, 'selftest.json'), JSON.stringify(results, null, 2), 'utf8').catch(() => undefined)
      console.log('[selftest]', JSON.stringify(results, null, 2))
    } catch (err) {
      console.error('[selftest] FAILED', (err as Error)?.stack ?? String(err))
    }
    app.quit()
    return
  }
  await boot()
})

app.on('will-quit', () => {
  rustBackend?.dispose()
  rustBackend = null
})

app.on('window-all-closed', () => {
  // 自检/合规会临时创建隐藏窗口（PDF、媒体渲染），销毁后不能当成「用户关完了」
  if (process.env.RELAY_SELFTEST === '1' || process.env.RELAY_CONFORMANCE === '1') return
  const interrupted = failRunningJobs('job failed: app quitting')
  if (interrupted) console.warn(`[media] ${interrupted} 个任务因应用退出标记失败`)
  if (process.platform !== 'darwin') app.quit()
})
