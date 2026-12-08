import type { BrowserHost } from '../tools/browserHost'
import { TabRegistry } from './tabRegistry'

/**
 * 十二-1：浏览器控制器——会话与标签的生命周期门面。
 *
 * 底层 WebContentsView 与 CDP 工具层仍由 BrowserHost 负责（复用不重写）；
 * 这里只做三件事：标签创建/关闭/切换、会话隔离、target=_blank 落成真实新标签。
 */
export class BrowserController {
  readonly registry = new TabRegistry()
  private sessionId = ''

  constructor(private readonly host: BrowserHost) {
    // 所有 window.open / target=_blank 都统一开成当前会话的新标签
    host.setOnWindowOpen((url) => {
      this.newTab(this.sessionId, url || 'about:blank')
    })
  }

  /** 启动时把 BrowserHost 预建的默认标签收养到当前会话 */
  bindSession(sessionId: string): void {
    this.sessionId = sessionId
    const activeId = this.host.activeTabId()
    if (!activeId) return
    this.host.setTabSession(activeId, sessionId)
    if (!this.registry.list(sessionId).length) {
      this.registry.adopt({ id: activeId, sessionId, url: 'about:blank', title: '' })
      this.registry.switch(activeId)
    }
  }

  newTab(sessionId: string, url = 'about:blank'): string {
    const record = this.registry.create(sessionId, url)
    this.host.createTab(record.id, sessionId, url)
    this.host.activateTab(record.id)
    this.registry.switch(record.id)
    return record.id
  }

  closeTab(id: string): void {
    this.host.closeTab(id)
    this.registry.close(id)
  }

  switchTab(id: string): void {
    this.host.activateTab(id)
    this.registry.switch(id)
  }

  /** 新会话：关掉旧会话的标签，再切到新会话 */
  disposeSession(sessionId: string): void {
    for (const tab of this.registry.list(sessionId)) this.registry.close(tab.id)
    this.host.disposeSession(sessionId)
  }

  /** 切换会话：恢复该会话已有的活动标签；没有则新建一个 */
  switchSession(sessionId: string): string {
    this.sessionId = sessionId
    const existing = this.registry.list(sessionId)
    if (existing.length) {
      const active = this.registry.active(sessionId) ?? existing[0]
      this.host.activateTab(active.id)
      return active.id
    }
    return this.newTab(sessionId, 'about:blank')
  }
}
