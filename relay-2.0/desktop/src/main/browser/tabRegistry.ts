/**
 * 十二-1：标签登记表。
 *
 * 只保存「标签属于哪个会话 / 当前哪个是活动标签」这类元数据，
 * 真正的 WebContentsView 生命周期由 BrowserHost 负责。
 * 所有标签的创建都经由 BrowserController，保证这里与视图层一致。
 */

export type TabRecord = {
  id: string
  sessionId: string
  url: string
  title: string
}

export class TabRegistry {
  private tabs = new Map<string, TabRecord>()
  private activeBySession = new Map<string, string>()
  private seq = 0

  /** id = 会话 id + 序号，不引入全局状态 */
  create(sessionId: string, url = 'about:blank', explicitId?: string): TabRecord {
    const id = explicitId ?? `${sessionId}:t${(++this.seq).toString(36)}`
    const record: TabRecord = { id, sessionId, url: url || 'about:blank', title: '' }
    this.tabs.set(id, record)
    if (!this.activeBySession.has(sessionId)) this.activeBySession.set(sessionId, id)
    return record
  }

  adopt(record: TabRecord): TabRecord {
    this.tabs.set(record.id, { ...record })
    if (!this.activeBySession.has(record.sessionId)) this.activeBySession.set(record.sessionId, record.id)
    return this.tabs.get(record.id)!
  }

  update(id: string, patch: Partial<Pick<TabRecord, 'url' | 'title'>>): void {
    const record = this.tabs.get(id)
    if (record) Object.assign(record, patch)
  }

  close(id: string): TabRecord | null {
    const record = this.tabs.get(id)
    if (!record) return null
    this.tabs.delete(id)
    if (this.activeBySession.get(record.sessionId) === id) {
      const next = [...this.tabs.values()].find((t) => t.sessionId === record.sessionId)
      this.activeBySession.delete(record.sessionId)
      if (next) this.activeBySession.set(record.sessionId, next.id)
    }
    return record
  }

  list(sessionId: string): TabRecord[] {
    return [...this.tabs.values()].filter((t) => t.sessionId === sessionId)
  }

  active(sessionId: string): TabRecord | null {
    const id = this.activeBySession.get(sessionId)
    return id ? this.tabs.get(id) ?? null : null
  }

  switch(id: string): TabRecord | null {
    const record = this.tabs.get(id)
    if (!record) return null
    this.activeBySession.set(record.sessionId, id)
    return record
  }
}
