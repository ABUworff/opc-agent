import { app } from 'electron'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

export type WorkspaceMeta = {
  sessionId: string
  date: string
  title: string
  goal: string
  createdAt: number
  updatedAt: number
  status: string
}

export type Workspace = WorkspaceMeta & {
  dir: string
  dbPath: string
  contextPath: string
  handoffPath: string
  canvasPath: string
  sandboxDir: string
  evidenceDir: string
  exportDir: string
}

export type SessionSummary = WorkspaceMeta & { current: boolean }

const pad = (n: number): string => String(n).padStart(2, '0')
const today = (): string => {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * 每个会话一个独立目录：relay.db / context.jsonl / handoff.json / canvas.json / sandbox / evidence / exports。
 * 目录同时是文件与命令沙箱，旧会话永久保留，可检索。
 */
export class WorkspaceStore {
  readonly base: string
  private readonly currentFile: string

  constructor() {
    const root = join(app.getPath('userData'), 'workspaces')
    this.base = join(root, 'relay')
    this.currentFile = join(root, 'current.json')
    mkdirSync(this.base, { recursive: true })
  }

  private idOf(): string {
    return `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  }

  create(goal = ''): Workspace {
    const sessionId = this.idOf()
    const date = today()
    const dir = join(this.base, date, sessionId)
    const ws: Workspace = {
      sessionId,
      date,
      title: goal.slice(0, 60) || '新会话',
      goal,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'idle',
      dir,
      dbPath: join(dir, 'relay.db'),
      contextPath: join(dir, 'context.jsonl'),
      handoffPath: join(dir, 'handoff.json'),
      canvasPath: join(dir, 'canvas.json'),
      sandboxDir: join(dir, 'sandbox'),
      evidenceDir: join(dir, 'evidence'),
      exportDir: join(dir, 'exports')
    }
    for (const d of [ws.dir, ws.sandboxDir, ws.evidenceDir, ws.exportDir]) mkdirSync(d, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(ws, null, 2), 'utf8')
    writeFileSync(ws.contextPath, '', 'utf8')
    this.setCurrent(ws)
    return ws
  }

  private hydrate(dir: string): Workspace | null {
    try {
      const raw = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as WorkspaceMeta
      return {
        ...raw,
        dir,
        dbPath: join(dir, 'relay.db'),
        contextPath: join(dir, 'context.jsonl'),
        handoffPath: join(dir, 'handoff.json'),
        canvasPath: join(dir, 'canvas.json'),
        sandboxDir: join(dir, 'sandbox'),
        evidenceDir: join(dir, 'evidence'),
        exportDir: join(dir, 'exports')
      }
    } catch {
      return null
    }
  }

  setCurrent(ws: Workspace): void {
    writeFileSync(this.currentFile, JSON.stringify({ sessionId: ws.sessionId, dir: ws.dir }, null, 2), 'utf8')
  }

  current(): Workspace | null {
    try {
      const cur = JSON.parse(readFileSync(this.currentFile, 'utf8')) as { dir?: string }
      if (cur.dir && existsSync(join(cur.dir, 'meta.json'))) return this.hydrate(cur.dir)
    } catch {
      // 没有当前会话
    }
    const all = this.list()
    if (!all.length) return null
    return this.open(all[0].sessionId)
  }

  private currentId(): string {
    try {
      const cur = JSON.parse(readFileSync(this.currentFile, 'utf8')) as { sessionId?: string }
      return cur.sessionId ?? ''
    } catch {
      return ''
    }
  }

  open(sessionId: string): Workspace | null {
    for (const date of readdirSync(this.base, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      const dir = join(this.base, date.name, sessionId)
      if (existsSync(join(dir, 'meta.json'))) return this.hydrate(dir)
    }
    return null
  }

  list(): SessionSummary[] {
    const out: SessionSummary[] = []
    const curId = this.currentId()
    for (const date of readdirSync(this.base, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      for (const s of readdirSync(join(this.base, date.name), { withFileTypes: true }).filter((d) => d.isDirectory())) {
        const ws = this.hydrate(join(this.base, date.name, s.name))
        if (ws) out.push({ ...ws, current: ws.sessionId === curId })
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  update(ws: Workspace, patch: Partial<WorkspaceMeta>): Workspace {
    const next = { ...ws, ...patch, updatedAt: Date.now() }
    writeFileSync(join(next.dir, 'meta.json'), JSON.stringify(next, null, 2), 'utf8')
    return next
  }

  /** 删除进回收站，30 天内可手工恢复；context.jsonl 不物理删除 */
  trash(sessionId: string): boolean {
    const ws = this.open(sessionId)
    if (!ws) return false
    const trashDir = join(app.getPath('userData'), 'trash', `${ws.date}-${sessionId}`)
    mkdirSync(join(app.getPath('userData'), 'trash'), { recursive: true })
    try {
      renameSync(ws.dir, trashDir)
      return true
    } catch {
      return false
    }
  }

  readContext(sessionId: string, fromSeq = 0, toSeq = Number.MAX_SAFE_INTEGER): { seq: number; type: string; content: string; at: number }[] {
    const ws = this.open(sessionId)
    if (!ws || !existsSync(ws.contextPath)) return []
    const out: { seq: number; type: string; content: string; at: number }[] = []
    for (const line of readFileSync(ws.contextPath, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line) as { seq?: number; type?: string; content?: string; at?: number; thought?: string; tool?: string; observation?: string }
        const seq = row.seq ?? 0
        if (seq < fromSeq || seq > toSeq) continue
        out.push({
          seq,
          type: row.type ?? '',
          at: row.at ?? 0,
          content:
            row.content ??
            [row.tool ? `tool=${row.tool}` : '', row.thought ? `thought=${row.thought}` : '', row.observation ? `result=${row.observation}` : '']
              .filter(Boolean)
              .join(' ')
        })
      } catch {
        // 跳过坏行
      }
    }
    return out
  }

  search(query: string, limit = 20): { sessionId: string; seq: number; type: string; snippet: string }[] {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const out: { sessionId: string; seq: number; type: string; snippet: string }[] = []
    for (const s of this.list()) {
      const lines = this.readContext(s.sessionId)
      for (const l of lines) {
        if (!l.content.toLowerCase().includes(q)) continue
        const i = l.content.toLowerCase().indexOf(q)
        out.push({
          sessionId: s.sessionId,
          seq: l.seq,
          type: l.type,
          snippet: l.content.slice(Math.max(0, i - 40), i + q.length + 60)
        })
        if (out.length >= limit) return out
      }
    }
    return out
  }
}

/** 上下文日志：每轮 append，不覆盖；与账本互补（这里记模型看到/想了什么） */
export class ContextLog {
  private seq = 0

  constructor(private file: string) {
    try {
      const text = readFileSync(file, 'utf8')
      this.seq = text.split('\n').filter(Boolean).length
    } catch {
      this.seq = 0
    }
  }

  retarget(file: string): void {
    this.file = file
    this.seq = 0
  }

  append(entry: Record<string, unknown>): void {
    this.seq += 1
    try {
      appendFileSync(this.file, `${JSON.stringify({ at: Date.now(), seq: this.seq, ...entry })}\n`, 'utf8')
    } catch {
      // 日志失败不影响任务
    }
  }
}

export type Fact = {
  id: string
  content: string
  source: { sessionId: string; seq?: number }
  confidence: number
  createdAt: number
  lastUsedAt: number
  tags: string[]
  conflictWith?: string[]
}

/** 长期记忆池：facts.jsonl + index.json + summary.md，确定性关键词检索，不用向量 */
export class MemoryStore {
  private readonly dir: string
  private readonly factsFile: string
  private readonly indexFile: string
  private readonly summaryFile: string
  private facts: Fact[] = []

  constructor() {
    this.dir = join(app.getPath('userData'), 'memory')
    this.factsFile = join(this.dir, 'facts.jsonl')
    this.indexFile = join(this.dir, 'index.json')
    this.summaryFile = join(this.dir, 'summary.md')
    mkdirSync(this.dir, { recursive: true })
    this.load()
  }

  private load(): void {
    this.facts = []
    try {
      if (!existsSync(this.factsFile)) return
      for (const line of readFileSync(this.factsFile, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          this.facts.push(JSON.parse(line) as Fact)
        } catch {
          // 跳过坏行
        }
      }
    } catch {
      this.facts = []
    }
  }

  private persist(): void {
    writeFileSync(this.factsFile, this.facts.map((f) => JSON.stringify(f)).join('\n') + (this.facts.length ? '\n' : ''), 'utf8')
    const tokens: Record<string, string[]> = {}
    for (const f of this.facts) {
      for (const t of keywords(f.content)) {
        if (!tokens[t]) tokens[t] = []
        tokens[t].push(f.id)
      }
    }
    writeFileSync(this.indexFile, JSON.stringify({ at: Date.now(), tokens }, null, 2), 'utf8')
    const lines = ['# Relay 长期记忆', '', `共 ${this.facts.length} 条`, '']
    for (const f of this.facts.slice(-50)) lines.push(`- ${f.content}（来源 ${f.source.sessionId}）`)
    writeFileSync(this.summaryFile, lines.join('\n') + '\n', 'utf8')
  }

  all(): Fact[] {
    return [...this.facts]
  }

  remember(content: string, source: Fact['source'], tags: string[] = [], confidence = 0.8): Fact {
    const text = content.trim().slice(0, 500)
    const exist = this.facts.find((f) => f.content === text)
    if (exist) {
      exist.lastUsedAt = Date.now()
      this.persist()
      return exist
    }
    const conflicts = this.facts.filter((f) => conflictsWith(f.content, text)).map((f) => f.id)
    const fact: Fact = {
      id: `m_${createHash('sha1').update(`${text}:${Date.now()}`).digest('hex').slice(0, 10)}`,
      content: text,
      source,
      confidence,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      tags,
      conflictWith: conflicts.length ? conflicts : undefined
    }
    this.facts.push(fact)
    if (this.facts.length > 500) {
      this.facts.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      this.facts = this.facts.slice(this.facts.length - 500)
    }
    this.persist()
    return fact
  }

  query(text: string, limit = 5): Fact[] {
    const q = text.toLowerCase()
    const tokens = keywords(q)
    const scored = this.facts.map((f) => {
      const c = f.content.toLowerCase()
      let score = c.includes(q) ? 5 : 0
      for (const t of tokens) if (c.includes(t)) score += 1
      return { f, score }
    })
    const hits = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score)
    for (const h of hits.slice(0, limit)) h.f.lastUsedAt = Date.now()
    if (hits.length) this.persist()
    return hits.slice(0, limit).map((h) => h.f)
  }
}

function keywords(s: string): string[] {
  const lower = s.toLowerCase()
  const latin = lower.match(/[a-z0-9_]{2,}/g) ?? []
  const cjk = lower.match(/[\u4e00-\u9fa5]{2,}/g) ?? []
  return [...new Set([...latin, ...cjk])].slice(0, 40)
}

/** 极简冲突检测：同一主题词上出现“不要/改用/以后不用”即认为可能冲突 */
function conflictsWith(a: string, b: string): boolean {
  const neg = /不要|不用|别用|改用|以后不|停止/
  return neg.test(b) && !neg.test(a) && keywords(a).some((k) => b.includes(k))
}
