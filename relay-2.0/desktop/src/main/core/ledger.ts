import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import type { EventRecord, EventType, ActorId, ResourceRef } from '../../shared/protocol'
import type { SeedBlock } from '../../shared/document'

export function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

/** 规范化 digest 的前 8 位，作为块/资源的版本指纹 */
export function shortHash(input: string): string {
  return sha256(input).slice(0, 8)
}

export function blockHash(html: string): string {
  return shortHash(html.replace(/\s+$/g, ''))
}

export type BlockRow = {
  docId: string
  blockId: string
  kind: string
  html: string
  author: string | null
  rev: number
  hash: string
  hasUserContent: number
  position: number
  updatedAt: number
}

export type EventInput = {
  at: number
  type: EventType
  actor: ActorId
  taskId?: string
  resource?: ResourceRef
  opId?: string
  payload?: Record<string, unknown>
}

/**
 * 唯一写入者：所有事实（事件、块版本、幂等 journal、资源纪元）都落在这里。
 * 任何 op 的 "写入 + journal + events" 必须在同一个 SQLite 事务里提交。
 */
export class Ledger {
  readonly db: Database.Database

  constructor(file: string) {
    this.db = new Database(file)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.migrate()
  }

  /** 切换会话：关掉旧库、打开新库并保证表结构存在（实例不变，DocStore/Lease 共享引用） */
  reopen(file: string): void {
    try {
      this.db.close()
    } catch {
      // 已关闭时忽略
    }
    ;(this as unknown as { db: Database.Database }).db = new Database(file)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        type TEXT NOT NULL,
        actor TEXT NOT NULL,
        taskId TEXT,
        resourceKey TEXT,
        resourceJson TEXT,
        opId TEXT,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blocks (
        docId TEXT NOT NULL,
        blockId TEXT NOT NULL,
        kind TEXT NOT NULL,
        html TEXT NOT NULL,
        author TEXT,
        rev INTEGER NOT NULL,
        hash TEXT NOT NULL,
        hasUserContent INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY (docId, blockId)
      );
      CREATE TABLE IF NOT EXISTS ops (
        opId TEXT PRIMARY KEY,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS epochs (
        key TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
    `)
  }

  /** 每个新会话都从空白文档开始；账本本身仍是崩溃可重放的事件流 */
  reset(seed: SeedBlock[], docId: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM events').run()
      this.db.prepare('DELETE FROM blocks').run()
      this.db.prepare('DELETE FROM ops').run()
      this.db.prepare('DELETE FROM epochs').run()
      this.db.prepare('DELETE FROM meta').run()
      const now = Date.now()
      const insert = this.db.prepare(`
        INSERT INTO blocks (docId, blockId, kind, html, author, rev, hash, hasUserContent, position, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const b of seed) {
        insert.run(
          docId,
          b.id,
          b.kind,
          b.html,
          b.author,
          b.rev,
          b.rev === 0 ? '000000' : blockHash(b.html),
          b.author === 'user' ? 1 : 0,
          b.position,
          now
        )
      }
      this.db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('docRev', '0')
      this.db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('seededAt', String(now))
    })
    tx()
  }

  appendEvent(input: EventInput): EventRecord {
    const resource = input.resource
    const info = this.db
      .prepare(
        `INSERT INTO events (at, type, actor, taskId, resourceKey, resourceJson, opId, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.at,
        input.type,
        input.actor,
        input.taskId ?? null,
        resource ? resourceKeyOf(resource) : null,
        resource ? JSON.stringify(resource) : null,
        input.opId ?? null,
        JSON.stringify(input.payload ?? {})
      )
    return {
      seq: Number(info.lastInsertRowid),
      at: input.at,
      type: input.type,
      actor: input.actor,
      taskId: input.taskId,
      resource,
      opId: input.opId,
      payload: input.payload ?? {}
    }
  }

  events(limit = 4000): EventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM events ORDER BY seq ASC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      seq: Number(r.seq),
      at: Number(r.at),
      type: r.type as EventType,
      actor: r.actor as ActorId,
      taskId: (r.taskId as string) || undefined,
      resource: r.resourceJson ? (JSON.parse(String(r.resourceJson)) as ResourceRef) : undefined,
      opId: (r.opId as string) || undefined,
      payload: JSON.parse(String(r.payload || '{}')) as Record<string, unknown>
    }))
  }

  block(docId: string, blockId: string): BlockRow | null {
    const row = this.db
      .prepare('SELECT * FROM blocks WHERE docId = ? AND blockId = ?')
      .get(docId, blockId) as BlockRow | undefined
    return row ?? null
  }

  blocks(docId: string): BlockRow[] {
    return this.db
      .prepare('SELECT * FROM blocks WHERE docId = ? ORDER BY position ASC')
      .all(docId) as BlockRow[]
  }

  /** 为新增文档写入空白骨架，不动已有文档与事件流（多 Word 文档） */
  seedDoc(seed: SeedBlock[], docId: string): void {
    const now = Date.now()
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO blocks (docId, blockId, kind, html, author, rev, hash, hasUserContent, position, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const tx = this.db.transaction(() => {
      for (const b of seed) {
        insert.run(docId, b.id, b.kind, b.html, b.author, b.rev, b.rev === 0 ? '000000' : blockHash(b.html), b.author === 'user' ? 1 : 0, b.position, now)
      }
    })
    tx()
  }

  upsertBlock(row: BlockRow): void {
    this.db
      .prepare(
        `INSERT INTO blocks (docId, blockId, kind, html, author, rev, hash, hasUserContent, position, updatedAt)
         VALUES (@docId, @blockId, @kind, @html, @author, @rev, @hash, @hasUserContent, @position, @updatedAt)
         ON CONFLICT(docId, blockId) DO UPDATE SET
           kind = excluded.kind, html = excluded.html, author = excluded.author, rev = excluded.rev,
           hash = excluded.hash, hasUserContent = excluded.hasUserContent, position = excluded.position,
           updatedAt = excluded.updatedAt`
      )
      .run(row)
  }

  /** 在 afterBlockId 之后插入新块，position 取相邻间隙的中点 */
  insertBlockAfter(docId: string, afterBlockId: string, row: Omit<BlockRow, 'position'>): BlockRow {
    const after = this.block(docId, afterBlockId)
    if (!after) throw new Error('RESOURCE_NOT_FOUND: afterBlockId')
    const next = this.db
      .prepare('SELECT position FROM blocks WHERE docId = ? AND position > ? ORDER BY position ASC LIMIT 1')
      .get(docId, after.position) as { position: number } | undefined
    const position = next ? Math.floor((after.position + next.position) / 2) : after.position + 10
    const full: BlockRow = { ...row, position }
    this.upsertBlock(full)
    return full
  }

  opApplied(opId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM ops WHERE opId = ?').get(opId)
  }

  markOp(opId: string, at: number): void {
    this.db.prepare('INSERT OR REPLACE INTO ops (opId, at) VALUES (?, ?)').run(opId, at)
  }

  epoch(key: string): number {
    const row = this.db.prepare('SELECT epoch FROM epochs WHERE key = ?').get(key) as { epoch: number } | undefined
    return row?.epoch ?? 0
  }

  setEpoch(key: string, epoch: number): void {
    this.db
      .prepare('INSERT INTO epochs (key, epoch) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET epoch = excluded.epoch')
      .run(key, epoch)
  }

  meta(key: string): string | null {
    const row = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(key) as { v: string } | undefined
    return row?.v ?? null
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(key, value)
  }

  docRev(): number {
    return Number(this.meta('docRev') ?? '0')
  }

  bumpDocRev(): number {
    const next = this.docRev() + 1
    this.setMeta('docRev', String(next))
    return next
  }

  eventCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }
    return Number(row.n)
  }

  close(): void {
    this.db.close()
  }
}

export function resourceKeyOf(r: ResourceRef): string {
  if (r.kind === 'doc') return r.blockId ? `doc:${r.id}#${r.blockId}` : `doc:${r.id}#*`
  return `${r.kind}:${r.id}`
}

export function blockViewHash(html: string): string {
  return blockHash(html)
}
