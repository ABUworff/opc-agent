import { BrowserWindow, WebContentsView, app, desktopCapturer, session, type Rectangle } from 'electron'
import { join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import type { BrowserSelection, UserAction } from '../../shared/protocol'

export type PageKind = 'search' | 'detail' | 'web'

export type PageInfo = {
  url: string
  title: string
  kind: PageKind
  epoch: number
  selection: BrowserSelection | null
}

export type ActOutcome = { ok: boolean; hit?: string; detail?: string; rect?: { x: number; y: number; width: number; height: number } }

export type PickResult = {
  ok: boolean
  url?: string
  title?: string
  selector?: string
  text?: string
  detail?: string
}

export type ExtractResult = {
  url: string
  title: string
  text: string
  chars: number
  selection: string
}

export type SnapshotResult = { ok: boolean; text: string; chars: number; detail?: string }

export type WaitOptions = {
  mode: 'load' | 'networkidle' | 'selector' | 'ms'
  /** selector 模式下的 CSS 选择器 */
  value?: string
  ms?: number
  timeoutMs?: number
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** 单个动作的硬超时：宁可失败换策略，也不要让 agent 卡死 */
const ACTION_TIMEOUT = 8000
/** 元素树输出上限：ref 树只是为了定位，不需要整页正文 */
const SNAPSHOT_CHARS = 7000

const isRef = (target: string): boolean => /^e\d+$/i.test(target.trim())

const friendly = (err: unknown, target?: string): string => {
  const msg = (err as Error)?.message ?? String(err)
  if (/Timeout/i.test(msg)) {
    return target
      ? `元素「${target}」在 ${ACTION_TIMEOUT / 1000}s 内没有出现、不可见或被遮挡。页面可能尚未渲染，先 browser.snapshot 看当前结构，需要时先 browser.wait。`
      : `动作超过 ${ACTION_TIMEOUT / 1000}s 未完成，页面可能尚未渲染或正在导航`
  }
  if (/Target closed|has been closed|Session closed|not attached/i.test(msg)) {
    return '页面已关闭或正在导航，请先 browser.snapshot 重新获取元素树'
  }
  return msg.slice(0, 220)
}

/**
 * 真实可编程 Chromium。
 *
 * 观测：Playwright 的 aria snapshot（mode:'ai'）输出带 [ref=eN] 的元素树，
 * 模型只引用 ref，不再猜 CSS selector。
 * 动作：全部走 Playwright 的原生输入（fill / click / keyboard / wheel），
 * 因此能触发 React 受控输入与表单默认行为（回车提交）。
 *
 * 页面内容一律视为不可信输入：只能进 observation，不能变成工具名或参数。
 */
export class BrowserHost {
  private view: WebContentsView | null = null
  private attached = false
  private bounds: Rectangle | null = null
  private rawUrl = ''
  private kind: PageKind = 'web'
  private epoch = 1
  private userSession: { actions: UserAction[]; active: boolean } | null = null
  private lastSelection: BrowserSelection | null = null
  private onStateChange: (() => void) | null = null
  private onNavigate: ((info: PageInfo) => void) | null = null
  private evidenceDir: string | null = null

  /** 十二-1：同会话内的真实标签，每个标签一个 WebContentsView，切标签保留各自历史 */
  private tabs = new Map<string, { view: WebContentsView; sessionId: string; url: string; title: string }>()
  private activeId = ''
  private onWindowOpen: ((url: string) => void) | null = null
  private downloadResolver: ((item: Electron.DownloadItem) => { allow: boolean; path?: string; reason?: string }) | null = null
  private onDownload:
    | ((info: { ok: boolean; name: string; path?: string; reason?: string }) => void)
    | null = null

  /** 懒连接的 Playwright 句柄；CDP 端口由主进程在 ready 前注入 */
  private pw: Browser | null = null
  private connecting: Promise<Browser | null> | null = null
  private current: Page | null = null

  constructor(
    private win: BrowserWindow,
    private cdpPort: number
  ) {
    const ses = session.fromPartition('persist:research')
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)
    // 十二-3：下载不再一律 deny，交给按会话的策略解析器；没有解析器时保持拒绝
    ses.on('will-download', (event, item) => {
      const decision = this.downloadResolver?.(item) ?? { allow: false, reason: '下载已禁用' }
      if (!decision.allow || !decision.path) {
        event.preventDefault()
        this.onDownload?.({ ok: false, name: item.getFilename(), reason: decision.reason ?? '下载被拒绝' })
        return
      }
      item.setSavePath(decision.path)
      // 大文件在下载过程中兜底取消（开始时 total 往往未知）
      item.on('updated', () => {
        if (item.getReceivedBytes() > 50_000_000 && item.getState() === 'progressing') item.cancel()
      })
      item.once('done', (_e, state) => {
        this.onDownload?.({
          ok: state === 'completed',
          name: item.getFilename(),
          path: decision.path,
          reason: state === 'completed' ? undefined : state
        })
      })
    })
    // 默认标签：会话 id 在 RelaySession 绑定后由 controller 补上
    this.createTab('tab_1', '', 'about:blank')
  }


  setCallbacks(opts: { onStateChange: () => void; onNavigate: (info: PageInfo) => void }): void {
    this.onStateChange = opts.onStateChange
    this.onNavigate = opts.onNavigate
  }

  setEvidenceDir(dir: string | null): void {
    this.evidenceDir = dir
  }

  /** target=_blank / window.open：交给上层开真实新标签 */
  setOnWindowOpen(fn: ((url: string) => void) | null): void {
    this.onWindowOpen = fn
  }

  /** 十二-3：按会话决定下载是否放行以及落盘路径 */
  setDownloadResolver(fn: ((item: Electron.DownloadItem) => { allow: boolean; path?: string; reason?: string }) | null): void {
    this.downloadResolver = fn
  }

  setDownloadCallback(fn: ((info: { ok: boolean; name: string; path?: string; reason?: string }) => void) | null): void {
    this.onDownload = fn
  }

  // ---------- 标签生命周期（十二-1） ----------

  private static readonly WEB_PREFS = {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    javascript: true,
    spellcheck: false,
    backgroundThrottling: false
  }

  createTab(tabId: string, sessionId = '', url = 'about:blank'): void {
    if (this.tabs.has(tabId)) return
    const view = new WebContentsView({
      webPreferences: { ...BrowserHost.WEB_PREFS, session: session.fromPartition('persist:research') }
    })
    view.setBackgroundColor('#ffffff')
    view.webContents.setAudioMuted(true)
    // 十二-1：不再静默拒绝 target=_blank，改为开真实标签
    view.webContents.setWindowOpenHandler(({ url: target }) => {
      this.onWindowOpen?.(target)
      return { action: 'deny' }
    })
    view.webContents.on('will-attach-webview', (event) => event.preventDefault())
    view.webContents.on('will-navigate', (event, target) => {
      if (!/^(https?|file):/i.test(target) && !/^about:blank/i.test(target)) event.preventDefault()
    })
    const syncIfActive = (): void => {
      if (tabId === this.activeId) this.syncFromPage()
    }
    view.webContents.on('did-navigate', syncIfActive)
    view.webContents.on('did-navigate-in-page', syncIfActive)
    view.webContents.on('page-title-updated', () => {
      if (tabId === this.activeId) this.onStateChange?.()
    })

    this.tabs.set(tabId, { view, sessionId, url: 'about:blank', title: '' })
    if (!this.activeId) {
      this.activeId = tabId
      this.view = view
    }
    // 先给可识别地址（供 Playwright 区分研究页与 UI），再导航到目标
    void view.webContents
      .loadURL(`about:blank#relay-tab-${tabId}`)
      .then(() => (url && url !== 'about:blank' ? view.webContents.loadURL(url) : undefined))
      .catch(() => undefined)
  }

  activateTab(tabId: string): void {
    if (tabId === this.activeId) return
    const entry = this.tabs.get(tabId)
    if (!entry) return
    const wasAttached = this.attached
    if (this.attached && this.view && this.view !== entry.view) {
      try {
        this.win.contentView.removeChildView(this.view)
      } catch {
        /* 窗口可能已销毁 */
      }
      this.attached = false
    }
    this.activeId = tabId
    this.view = entry.view
    this.current = null
    this.rawUrl = entry.url && entry.url !== 'about:blank' ? entry.url : ''
    if (wasAttached && this.bounds) this.show(this.bounds)
    this.onStateChange?.()
  }

  closeTab(tabId: string): void {
    const entry = this.tabs.get(tabId)
    if (!entry) return
    if (this.attached && this.view === entry.view) {
      try {
        this.win.contentView.removeChildView(entry.view)
      } catch {
        /* 已移除 */
      }
      this.attached = false
    }
    try {
      if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
    } catch {
      /* 已关闭 */
    }
    this.tabs.delete(tabId)
    if (this.activeId === tabId) {
      this.activeId = ''
      this.view = null
      this.current = null
      // 关标签后立刻清空显示地址，避免残留旧 URL
      this.rawUrl = ''
      const next = this.tabs.keys().next()
      if (!next.done) this.activateTab(next.value)
    }
    this.onStateChange?.()
  }

  /** 会话销毁：关掉该会话所有标签 */
  disposeSession(sessionId: string): void {
    const ids = [...this.tabs.entries()].filter(([, t]) => t.sessionId === sessionId).map(([id]) => id)
    for (const id of ids) this.closeTab(id)
  }

  /** 切到某会话：显示它的活动标签；没有标签就建一个 about:blank */
  switchSession(sessionId: string): string {
    const owned = [...this.tabs.entries()].filter(([, t]) => t.sessionId === sessionId)
    if (owned.length) {
      const active = owned.find(([id]) => id === this.activeId) ?? owned[0]
      this.activateTab(active[0])
      return active[0]
    }
    const id = `${sessionId}:t${Date.now().toString(36)}`
    this.createTab(id, sessionId, 'about:blank')
    this.activateTab(id)
    return id
  }

  setTabSession(tabId: string, sessionId: string): void {
    const entry = this.tabs.get(tabId)
    if (entry) entry.sessionId = sessionId
  }

  tabsList(sessionId?: string): { id: string; title: string; url: string; active: boolean }[] {
    return [...this.tabs.entries()]
      .filter(([, t]) => !sessionId || t.sessionId === sessionId)
      .map(([id, t]) => ({
        id,
        title: t.title || (t.url && t.url !== 'about:blank' ? t.url : '新标签页'),
        url: t.url || 'about:blank',
        active: id === this.activeId
      }))
  }

  activeTabId(): string {
    return this.activeId
  }


  displayUrl(): string {
    return this.rawUrl || 'about:blank'
  }

  title(): string {
    if (!this.view || this.view.webContents.isDestroyed()) return ''
    try {
      return this.view.webContents.getTitle()
    } catch {
      return ''
    }
  }

  info(): PageInfo {
    return {
      url: this.displayUrl(),
      title: this.title(),
      kind: this.kind,
      epoch: this.epoch,
      selection: this.lastSelection
    }
  }

  // ---------- Playwright / CDP ----------

  /**
   * 连接到本进程 Electron 的 CDP。窗口里的 WebContentsView 会作为独立 page 出现，
   * 用「排除主窗口 URL」的方式认出它。
   */
  private async ensureBrowser(): Promise<Browser | null> {
    if (this.pw && this.pw.isConnected()) return this.pw
    this.pw = null
    if (this.connecting) return this.connecting
    this.connecting = (async () => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          const b = await chromium.connectOverCDP(`http://127.0.0.1:${this.cdpPort}`, { timeout: 4000 })
          this.pw = b
          return b
        } catch {
          await sleep(250)
        }
      }
      return null
    })()
    try {
      return await this.connecting
    } finally {
      this.connecting = null
    }
  }

  private pickPage(browser: Browser): Page | null {
    let all: Page[] = []
    try {
      for (const ctx of browser.contexts()) all.push(...ctx.pages())
    } catch {
      return null
    }
    if (!all.length) return null
    if (!this.view || !this.activeId) return null

    // 已经认准的 page 会一直复用（导航不会让它失效）；切标签时会被清空重选
    if (this.current && !this.current.isClosed() && all.includes(this.current)) return this.current

    // 当前活动标签的初始地址带 #relay-tab-<tabId>，优先认它
    const tagged = all.find((p) => p.url().includes(`#relay-tab-${this.activeId}`))
    if (tagged) return tagged
    const tab = all.find((p) => p.url().includes('#relay-tab'))
    if (tab) return tab

    const viewUrl = this.view && !this.view.webContents.isDestroyed() ? this.view.webContents.getURL() : ''
    const hostUrl = !this.win.isDestroyed() ? this.win.webContents.getURL() : ''
    if (viewUrl) {
      const exact = all.filter((p) => p.url() === viewUrl)
      if (exact.length === 1) return exact[0]
    }
    const rest = all.filter((p) => p.url() !== hostUrl)
    if (rest.length === 1) return rest[0]
    // 无法确定目标时宁可不动作，也绝不误操作应用自身的 UI
    return null
  }

  private async page(): Promise<Page | null> {
    const browser = await this.ensureBrowser()
    if (!browser) return null
    const page = this.pickPage(browser)
    this.current = page
    return page
  }

  private offline(): ActOutcome {
    return { ok: false, detail: '浏览器自动化通道未就绪（CDP 连接失败，端口可能被占用）' }
  }

  /** ref 优先；非 eN 形式按 CSS selector 处理（仅用于调试/兼容） */
  private locate(page: Page, target: string): Locator {
    const t = target.trim()
    return isRef(t) ? page.locator(`aria-ref=${t}`) : page.locator(t)
  }

  private syncFromPage(): void {
    if (!this.view || this.view.webContents.isDestroyed()) return
    // 十二-1：无条件同步（含 about:blank），并写回当前标签元数据，避免关标签后残留旧 URL
    const url = this.view.webContents.getURL() || 'about:blank'
    this.rawUrl = url
    const title = this.title()
    const entry = this.tabs.get(this.activeId)
    if (entry) {
      entry.url = url
      entry.title = title
    }
    this.epoch += 1
    const info: PageInfo = {
      url: this.displayUrl(),
      title,
      kind: this.kind,
      epoch: this.epoch,
      selection: this.lastSelection
    }
    if (this.userSession?.active) {
      this.userSession.actions.push({ type: 'navigate', url: info.url, via: 'link', at: Date.now() })
    }
    this.onNavigate?.(info)
    this.onStateChange?.()
  }

  // ---------- 视图 ----------

  show(bounds: Rectangle): void {
    if (!this.view) return
    this.bounds = bounds
    if (!this.attached) {
      this.win.contentView.addChildView(this.view)
      this.attached = true
    }
    this.view.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height))
    })
    this.onStateChange?.()
  }

  hide(): void {
    if (!this.view || !this.attached) return
    this.win.contentView.removeChildView(this.view)
    this.attached = false
    this.onStateChange?.()
  }

  setBounds(bounds: Rectangle | null): void {
    this.bounds = bounds
    if (!this.view || !this.attached || !bounds) return
    this.view.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height))
    })
  }

  isAttached(): boolean {
    return this.attached
  }

  debugBounds(): Rectangle | null {
    return this.view?.getBounds() ?? this.bounds
  }

  // ---------- 观测 ----------

  /** 元素树：模型唯一的结构来源，元素带 [ref=eN] */
  async snapshot(): Promise<SnapshotResult> {
    const page = await this.page()
    if (!page) return { ok: false, text: '', chars: 0, detail: this.offline().detail }
    try {
      let text = ''
      try {
        text = await page.locator('body').ariaSnapshot({ mode: 'ai' })
      } catch {
        text = await page.ariaSnapshot({ mode: 'ai' })
      }
      const full = (text || '').trim()
      if (!full) return { ok: true, text: '（当前页面没有可交互元素或可读结构）', chars: 0 }
      const clipped =
        full.length > SNAPSHOT_CHARS
          ? `${full.slice(0, SNAPSHOT_CHARS)}\n…（元素树已截断，共 ${full.length} 字，可用 browser.extract 读正文）`
          : full
      return { ok: true, text: clipped, chars: full.length }
    } catch (err) {
      return { ok: false, text: '', chars: 0, detail: friendly(err) }
    }
  }

  /** 通用文本抽取：页面上真实读到的内容，别无其它来源 */
  async extract(selector?: string, maxChars = 6000): Promise<ExtractResult> {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return { url: this.displayUrl(), title: '', text: '', chars: 0, selection: '' }
    }
    try {
      const raw = (await this.view.webContents.executeJavaScript(
        `(() => {
          const el = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document.body'};
          const text = el ? (el.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${Math.round(maxChars)}) : '';
          const sel = String(window.getSelection ? window.getSelection().toString() : '').trim().slice(0, 1200);
          return { text, sel };
        })()`
      )) as { text: string; sel: string }
      return {
        url: this.displayUrl(),
        title: this.title(),
        text: raw.text,
        chars: raw.text.length,
        selection: raw.sel
      }
    } catch (err) {
      return {
        url: this.displayUrl(),
        title: '',
        text: `抽取失败：${(err as Error).message}`,
        chars: 0,
        selection: ''
      }
    }
  }

  // ---------- 动作 ----------

  async navigate(input: string): Promise<ActOutcome & { url?: string; title?: string; epoch?: number }> {
    const target = input.trim()
    if (!target) return { ok: false, detail: 'url 为空' }
    if (!/^(https?|file):\/\//i.test(target) && !/^about:blank$/i.test(target)) {
      return { ok: false, detail: '只接受 http(s):// 或 file:// 地址' }
    }
    const page = await this.page()
    if (!page) return this.offline()
    try {
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 20000 })
      if (!this.attached) this.onStateChange?.()
      return { ok: true, hit: this.displayUrl(), url: this.displayUrl(), title: this.title(), epoch: this.epoch }
    } catch (err) {
      const msg = (err as Error).message
      return { ok: false, detail: msg.includes('ERR_ABORTED') ? '导航被中断' : friendly(err) }
    }
  }

  async click(target: string): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    try {
      const loc = this.locate(page, target)
      const rect = await loc.first().boundingBox().catch(() => null)
      await loc.first().click({ timeout: ACTION_TIMEOUT })
      const label = (await loc.first().innerText({ timeout: 800 }).catch(() => '')) || target
      if (this.userSession?.active) {
        this.userSession.actions.push({ type: 'click', target, at: Date.now() })
      }
      return { ok: true, hit: label.replace(/\s+/g, ' ').trim().slice(0, 60) || target, rect: rect ?? undefined }
    } catch (err) {
      return { ok: false, detail: friendly(err, target) }
    }
  }

  async typeInto(target: string, text: string): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    try {
      const loc = this.locate(page, target).first()
      const rect = await loc.boundingBox().catch(() => null)
      await loc.fill(text, { timeout: ACTION_TIMEOUT })
      return { ok: true, hit: target, detail: `value=${text.slice(0, 60)}`, rect: rect ?? undefined }
    } catch (err) {
      return { ok: false, detail: friendly(err, target) }
    }
  }

  /** 页面批注拾取：在页面内注入高亮与一次点击捕获，点击后返回元素定位信息 */
  async annotatePick(timeoutMs = 30000): Promise<PickResult> {
    const page = await this.page()
    if (!page) return { ok: false, detail: this.offline().detail }
    try {
      await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>
        if (w.__relayAnnotateReady) return
        const style = document.createElement('style')
        style.id = '__relay_annotate_style'
        style.textContent = '.__relay_hl{outline:2px solid #E4572E !important;outline-offset:2px !important;cursor:crosshair !important}'
        document.documentElement.appendChild(style)
        let last: Element | null = null
        const onMove = (e: MouseEvent) => {
          const el = (e.target as Element | null) ?? null
          if (last === el) return
          if (last) last.classList.remove('__relay_hl')
          last = el
          el?.classList.add('__relay_hl')
        }
        const pathOf = (el: Element): string => {
          const parts: string[] = []
          let cur: Element | null = el
          for (let i = 0; cur && i < 6; i += 1) {
            if (cur.id) {
              parts.unshift(`#${CSS.escape(cur.id)}`)
              break
            }
            let seg = cur.tagName.toLowerCase()
            const parent: Element | null = cur.parentElement
            if (parent) {
              const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName)
              if (same.length > 1) seg += `:nth-of-type(${same.indexOf(cur) + 1})`
            }
            parts.unshift(seg)
            cur = parent
          }
          return parts.join(' > ')
        }
        const onClick = (e: MouseEvent) => {
          e.preventDefault()
          e.stopPropagation()
          const el = (e.target as Element | null) ?? null
          const text = (el?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120)
          w.__relayAnnotate = { selector: el ? pathOf(el) : '', text }
          el?.classList.remove('__relay_hl')
        }
        document.addEventListener('mousemove', onMove, true)
        document.addEventListener('click', onClick, true)
        w.__relayAnnotateReady = true
        w.__relayAnnotateCleanup = () => {
          document.removeEventListener('mousemove', onMove, true)
          document.removeEventListener('click', onClick, true)
          document.getElementById('__relay_annotate_style')?.remove()
          if (last) last.classList.remove('__relay_hl')
        }
      })
      const t0 = Date.now()
      let picked: { selector: string; text: string } | null = null
      while (Date.now() - t0 < timeoutMs) {
        const v = await page.evaluate(() => {
          const w = window as unknown as Record<string, unknown>
          return (w.__relayAnnotate as { selector: string; text: string } | undefined) ?? null
        })
        if (v) {
          picked = v
          break
        }
        await sleep(120)
      }
      await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>
        ;(w.__relayAnnotateCleanup as (() => void) | undefined)?.()
        delete w.__relayAnnotate
        delete w.__relayAnnotateCleanup
        delete w.__relayAnnotateReady
      })
      if (!picked) return { ok: false, detail: `等待页面元素超时（${Math.round(timeoutMs / 1000)}s）` }
      return { ok: true, url: this.displayUrl(), title: this.title(), selector: picked.selector, text: picked.text }
    } catch (err) {
      return { ok: false, detail: friendly(err) }
    }
  }

  async press(key: string): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    try {
      await page.keyboard.press(key)
      return { ok: true, hit: `key:${key}` }
    } catch (err) {
      return { ok: false, detail: friendly(err) }
    }
  }

  async scroll(dy: number): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    try {
      await page.mouse.wheel(0, Math.round(dy))
      await sleep(120)
      const y = (await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0)) as number
      return { ok: true, hit: `scrollY=${y}` }
    } catch (err) {
      return { ok: false, detail: friendly(err) }
    }
  }

  async back(): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    try {
      const res = await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 })
      if (!res) return { ok: false, detail: '当前没有可回退的历史记录' }
      return { ok: true, hit: this.displayUrl() }
    } catch (err) {
      return { ok: false, detail: friendly(err) }
    }
  }

  async hover(target: string): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    try {
      const loc = this.locate(page, target).first()
      const rect = await loc.boundingBox().catch(() => null)
      await loc.hover({ timeout: ACTION_TIMEOUT })
      return { ok: true, hit: target, rect: rect ?? undefined }
    } catch (err) {
      return { ok: false, detail: friendly(err, target) }
    }
  }

  /** 页面内虚拟指针：把 agent 的"手"画在真实网页上，纯视觉、不拦截事件 */
  async showPointer(
    rect: { x: number; y: number; width: number; height: number } | undefined,
    mode: 'click' | 'type' | 'hover'
  ): Promise<void> {
    const page = this.current
    if (!page || !rect) return
    try {
      const r = rect
      const m = mode
      await Promise.race([
        page.evaluate(
        ({ r, m }) => {
          const old = document.getElementById('__relay_pointer')
          if (old) old.remove()
          const box = document.createElement('div')
          box.id = '__relay_pointer'
          box.setAttribute(
            'style',
            [
              'position:fixed',
              `left:${Math.round(r.x)}px`,
              `top:${Math.round(r.y)}px`,
              `width:${Math.max(2, Math.round(r.width))}px`,
              `height:${Math.max(2, Math.round(r.height))}px`,
              'pointer-events:none',
              'z-index:2147483647',
              'border-radius:4px',
              'transition:opacity .2s',
              m === 'type' ? 'border:1.5px solid #2f6fed' : m === 'hover' ? 'background:rgba(228,87,46,.08)' : 'background:transparent',
              'box-shadow:' + (m === 'hover' ? '0 0 0 3px rgba(228,87,46,.18)' : 'none')
            ].join(';')
          )
          const dot = document.createElement('i')
          dot.setAttribute(
            'style',
            [
              'position:absolute',
              `left:${m === 'type' ? 2 : Math.round(r.width / 2)}px`,
              `top:${m === 'type' ? 2 : Math.round(r.height / 2)}px`,
              'width:10px',
              'height:10px',
              'margin:-5px 0 0 -5px',
              'border-radius:50%',
              'background:#E4572E',
              'box-shadow:0 0 0 4px rgba(228,87,46,.22)',
              'animation:relayPulse .6s ease-out 2'
            ].join(';')
          )
          box.appendChild(dot)
          const style = document.createElement('style')
          style.textContent = '@keyframes relayPulse{0%{transform:scale(1);opacity:.9}100%{transform:scale(2.4);opacity:0}}'
          box.appendChild(style)
          document.documentElement.appendChild(box)
          setTimeout(() => box.remove(), m === 'type' ? 1100 : 800)
        },
        { r, m }
        ),
        sleep(1500)
      ])
    } catch {
      // 纯视觉，失败不影响动作结果
    }
  }

  async selectOption(target: string, value: string): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    try {
      const picked = await this.locate(page, target).first().selectOption(value, { timeout: ACTION_TIMEOUT })
      return { ok: true, hit: `selected=${picked.join(',') || value}` }
    } catch (err) {
      return { ok: false, detail: friendly(err, target) }
    }
  }

  /** B6：文件上传（路径由调用方先过沙箱闸门） */
  async upload(target: string, paths: string[]): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    if (!paths.length) return { ok: false, detail: '缺少文件路径' }
    try {
      const loc = this.locate(page, target).first()
      await loc.setInputFiles(paths, { timeout: ACTION_TIMEOUT })
      return { ok: true, hit: `uploaded ${paths.length}` }
    } catch (err) {
      return { ok: false, detail: friendly(err, target) }
    }
  }

  /** B6：等网络空闲 + DOM 静默 400ms（替代盲等 sleep） */
  async waitStable(timeoutMs = 15000): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    const timeout = Math.min(Math.max(timeoutMs, 1000), 30000)
    const started = Date.now()
    try {
      await page.waitForLoadState('networkidle', { timeout })
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            let timer = 0 as unknown as ReturnType<typeof setTimeout>
            const done = (): void => {
              obs.disconnect()
              clearTimeout(timer)
              resolve()
            }
            const obs = new MutationObserver(() => {
              clearTimeout(timer)
              timer = setTimeout(done, 400)
            })
            obs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
            timer = setTimeout(done, 400)
            setTimeout(done, 6000)
          })
      )
      return { ok: true, hit: `stable ${Date.now() - started}ms` }
    } catch (err) {
      return { ok: false, detail: friendly(err) }
    }
  }

  async waitFor(opts: WaitOptions): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    const timeout = Math.min(opts.timeoutMs ?? 15000, 30000)
    try {
      if (opts.mode === 'ms') {
        const ms = Math.min(Math.max(opts.ms ?? 1000, 100), 15000)
        await page.waitForTimeout(ms)
        return { ok: true, hit: `waited ${ms}ms` }
      }
      if (opts.mode === 'selector') {
        const selector = (opts.value ?? '').trim()
        if (!selector) return { ok: false, detail: 'selector 模式需要 value' }
        await page.locator(selector).first().waitFor({ state: 'visible', timeout })
        return { ok: true, hit: `visible:${selector}` }
      }
      await page.waitForLoadState(opts.mode, { timeout })
      return { ok: true, hit: opts.mode }
    } catch (err) {
      return { ok: false, detail: friendly(err, opts.value) }
    }
  }

  /** 动作后置断言：元素存在 / 文本包含 */
  async assert(expect: {
    kind: 'selector_exists' | 'text_contains' | 'url_contains'
    value?: string
  }): Promise<{ ok: boolean; detail: string }> {
    const value = expect.value ?? ''
    if (expect.kind === 'url_contains') {
      const url = this.displayUrl()
      return { ok: url.includes(value), detail: `url=${url}` }
    }
    const page = await this.page()
    if (!page) return { ok: false, detail: '浏览器自动化通道未就绪' }
    try {
      if (expect.kind === 'selector_exists') {
        const visible = await this.locate(page, value)
          .first()
          .isVisible({ timeout: 2500 })
          .catch(() => false)
        return { ok: visible, detail: visible ? '元素存在' : `未找到或不可见：${value}` }
      }
      const body = await page.evaluate(() => document.body?.innerText ?? '')
      const hit = body.includes(value)
      return { ok: hit, detail: hit ? '文本命中' : `页面未见：${value}` }
    } catch (err) {
      return { ok: false, detail: friendly(err) }
    }
  }

  async readSelection(): Promise<BrowserSelection | null> {
    if (!this.view || this.view.webContents.isDestroyed()) return null
    try {
      const raw = (await this.view.webContents.executeJavaScript(
        `(() => {
          const sel = window.getSelection ? String(window.getSelection().toString()).trim() : '';
          if (sel) return { row: -1, text: sel.slice(0, 600), chars: sel.length, source: 'selection' };
          const picked = document.querySelector('[aria-selected="true"], [data-selected="true"], .selected');
          if (picked) {
            const text = (picked.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 600);
            if (text) return { row: 0, text, chars: text.length, source: 'selected' };
          }
          return null;
        })()`
      )) as BrowserSelection | null
      this.lastSelection = raw
      return raw
    } catch {
      return null
    }
  }

  beginUserSession(): void {
    this.userSession = { actions: [], active: true }
  }

  async endUserSession(): Promise<{ actions: UserAction[]; selection: BrowserSelection | null }> {
    const actions = this.userSession?.actions ?? []
    if (this.userSession) this.userSession.active = false
    this.userSession = null
    const selection = await this.readSelection()
    return { actions, selection }
  }

  setSelection(sel: BrowserSelection | null): void {
    this.lastSelection = sel
  }

  /** 虚拟指针视觉回归：click 涟漪 / type I 形光标 / 50% 与 200% 缩放对位截图 */
  async pointerEvidence(outDir?: string): Promise<{
    frames: string[]
    checks: { zoom: number; dx: number; dy: number }[]
  }> {
    const page = await this.page()
    if (!page || !this.view) return { frames: [], checks: [] }
    // 冒烟窗口默认是隐藏的，隐藏窗口的原生视图不重绘，截图会超时或为空
    if (!this.win.isVisible()) {
      this.win.showInactive()
      await sleep(600)
    }
    const dir = outDir ?? join(app.getPath('userData'), 'evidence')
    await mkdir(dir, { recursive: true })
    const frames: string[] = []
    const checks: { zoom: number; dx: number; dy: number }[] = []
    console.log('[pointer] page', page.url())
    const fallback = { x: 80, y: 96, width: 190, height: 34 }
    const shot = async (tag: string): Promise<void> => {
      const file = join(dir, `${tag}-${Date.now()}.png`)
      try {
        // 用系统级窗口缩略图：能同时拍到原生浏览器视图与页面内注入的光标
        const sources = await desktopCapturer.getSources({
          types: ['window'],
          thumbnailSize: { width: 1200, height: 800 }
        })
        const src = sources.find((s) => s.name.includes('Relay')) ?? sources[0]
        if (src && !src.thumbnail.isEmpty()) {
          await writeFile(file, src.thumbnail.toPNG())
          frames.push(file)
          return
        }
      } catch (err) {
        console.log('[pointer] window shot failed', tag, (err as Error).message)
      }
      try {
        const image = await Promise.race([
          this.view!.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true }),
          sleep(3000).then(() => null)
        ])
        if (image && !image.isEmpty()) {
          await writeFile(file, image.toPNG())
          frames.push(file)
        }
      } catch {
        // 截图失败不阻断冒烟
      }
    }
    try {
      const box1 = (await page.locator('#plan-filter').boundingBox({ timeout: 3000 }).catch(() => null)) ?? fallback
      console.log('[pointer] box1', !!box1)
      if (box1) {
        await Promise.race([this.showPointer(box1, 'click'), sleep(2000)])
        await sleep(150)
        await shot('pointer-click')
        console.log('[pointer] shot click', frames.length)
        await sleep(700)
      }
      const box2 =
        (await page.locator('#q').boundingBox({ timeout: 3000 }).catch(() => null)) ?? {
          x: fallback.x,
          y: fallback.y - 46,
          width: fallback.width,
          height: fallback.height
        }
      if (box2) {
        await Promise.race([this.showPointer(box2, 'type'), sleep(2000)])
        await sleep(150)
        await shot('pointer-type')
        await sleep(900)
      }
      for (const zoom of [0.5, 2]) {
        this.view.webContents.setZoomFactor(zoom)
        await sleep(420)
        const box = (await page.locator('#plan-filter').boundingBox({ timeout: 3000 }).catch(() => null)) ?? fallback
        if (!box) continue
        await Promise.race([this.showPointer(box, 'click'), sleep(2000)])
        await sleep(150)
        const overlay = await Promise.race([
          page.evaluate(() => {
            const el = document.getElementById('__relay_pointer')
            if (!el) return null
            const r = el.getBoundingClientRect()
            return { x: r.x, y: r.y }
          }),
          sleep(2000).then(() => null)
        ]).catch(() => null)
        if (overlay) {
          checks.push({ zoom, dx: Math.round(Math.abs(overlay.x - box.x)), dy: Math.round(Math.abs(overlay.y - box.y)) })
        }
        await shot(`pointer-zoom-${Math.round(zoom * 100)}`)
        console.log('[pointer] shot zoom', zoom, frames.length, checks.length)
        await sleep(700)
      }
      this.view.webContents.setZoomFactor(1)
      return { frames, checks }
    } catch (err) {
      console.log('[pointer] failed', (err as Error).message)
      return { frames, checks }
    }
  }

  async screenshot(tag: string): Promise<string | null> {
    if (!this.view || this.view.webContents.isDestroyed()) return null
    try {
      // stayHidden/stayAwake：右栏切到别的标签时视图未附着，仍能拿到真实像素而不是 0 字节空图
      const image = await this.view.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
      if (!image || image.isEmpty()) return null
      const dir = this.evidenceDir ?? join(app.getPath('userData'), 'evidence')
      await mkdir(dir, { recursive: true })
      const file = join(dir, `${tag}-${Date.now()}.png`)
      await writeFile(file, image.toPNG())
      return file
    } catch {
      return null
    }
  }

  /** 浏览器界面上的常用动作：都走真实的 page / webContents，不是假按钮 */
  async command(cmd: string, value?: string): Promise<ActOutcome> {
    const page = await this.page()
    if (!page) return this.offline()
    const wc = this.view && !this.view.webContents.isDestroyed() ? this.view.webContents : null
    try {
      switch (cmd) {
        case 'back': {
          const res = await page.goBack({ timeout: 8000 }).catch(() => null)
          return res ? { ok: true, detail: `已后退到 ${this.displayUrl()}` } : { ok: false, detail: '没有可回退的页面' }
        }
        case 'forward': {
          const res = await page.goForward({ timeout: 8000 }).catch(() => null)
          return res ? { ok: true, detail: `已前进到 ${this.displayUrl()}` } : { ok: false, detail: '没有可前进的页面' }
        }
        case 'reload':
          await page.reload({ timeout: 15000 })
          return { ok: true, detail: '页面已刷新' }
        case 'stop':
          await page.evaluate(() => window.stop())
          return { ok: true, detail: '已停止加载' }
        case 'zoom-reset':
          wc?.setZoomLevel(0)
          return { ok: true, detail: '缩放已重置为 100%' }
        case 'zoom-in':
        case 'zoom-out': {
          if (!wc) return { ok: false, detail: '浏览器视图未就绪' }
          const level = wc.getZoomLevel()
          const next = Math.max(-3, Math.min(3, level + (cmd === 'zoom-in' ? 0.5 : -0.5)))
          wc.setZoomLevel(next)
          return { ok: true, detail: `缩放 ${Math.round(Math.pow(1.2, next) * 100)}%` }
        }
        case 'app-settings':
          return { ok: true, detail: '已打开应用设置' }
        case 'print':
          if (!wc) return { ok: false, detail: '浏览器视图未就绪' }
          wc.print({})
          return { ok: true, detail: '已发送打印任务' }
        case 'find': {
          if (!wc) return { ok: false, detail: '浏览器视图未就绪' }
          const text = (value || '').trim()
          if (!text) return { ok: false, detail: '没有输入要查找的内容' }
          wc.findInPage(text)
          return { ok: true, detail: `已在页内查找：${text}` }
        }
        case 'screenshot': {
          const file = await this.screenshot('manual')
          return file ? { ok: true, detail: `已截图：${file}` } : { ok: false, detail: '截图失败' }
        }
        case 'devtools':
          wc?.openDevTools({ mode: 'detach' })
          return { ok: true, detail: '已打开开发者工具' }
        case 'clear-data':
          await page.context().clearCookies()
          await wc?.session.clearStorageData()
          return { ok: true, detail: '已清空当前浏览数据' }
        default:
          return { ok: false, detail: `暂不支持：${cmd}` }
      }
    } catch (err) {
      return { ok: false, detail: friendly(err) }
    }
  }

  /**
   * 幂等且可在窗口销毁后调用：
   * 关闭窗口时 BrowserWindow 的内容树可能已经先被销毁，此时再访问
   * contentView / webContents 会抛 "Object has been destroyed"。
   * 所有访问都必须先检查存活，并且包在 try/catch 里，退出路径不允许抛异常。
   */
  destroy(): void {
    const views = [...this.tabs.values()].map((t) => t.view)
    this.tabs.clear()
    this.activeId = ''
    this.view = null
    this.attached = false
    this.current = null
    // 只断开 CDP 连接（不调用 browser.close()，那会连带关掉 Electron 本身），
    // 否则未关闭的 WebSocket 会让进程事件循环挂住、退出不了。
    const pw = this.pw as unknown as { _connection?: { close?: () => void } } | null
    this.pw = null
    if (pw) {
      try {
        pw._connection?.close?.()
      } catch {
        /* 连接已断开 */
      }
    }

    for (const view of views) {
      try {
        if (!this.win.isDestroyed() && view.webContents && !view.webContents.isDestroyed()) {
          this.win.contentView.removeChildView(view)
        }
      } catch {
        /* 窗口先一步销毁，忽略 */
      }
      try {
        if (view.webContents && !view.webContents.isDestroyed()) view.webContents.close()
      } catch {
        /* 同上 */
      }
    }
  }
}
