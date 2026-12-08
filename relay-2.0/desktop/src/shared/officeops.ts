/**
 * P2-8 共享 Sheet / Deck 模型与 op 应用层。
 *
 * 这里是唯一实现：Agent 工具（src/main/agent/officeTool.ts）、渲染层可编辑卡片
 * （SheetGrid.tsx / DeckEditor.tsx）、导入导出（src/main/office/import.ts / export.ts）
 * 都从这一份取模型与 op，不允许在别处再写第二套。
 *
 * 纯函数：不依赖 React / Electron / Node / 文件系统，node 与浏览器都能跑。
 *
 * 持久化（卡片 content）：
 *   sheet: {"kind":"sheet","sheets":[{"name":"Sheet1","rows":10,"cols":5,"cells":{"A1":1}}],
 *           "rev":3,"lastWrite":{"by":"user","at":1700000000000}}
 *          —— 与现有 xlsx 导入/导出路径完全同构（SheetBook）。
 *   slide: {"kind":"slide","slides":[{"layout":"title","title":"...","bullets":["..."],"notes":"..."}],
 *           "rev":3,"lastWrite":{...}}
 *   migration 兼容：
 *   - sheet 的 rows 为二维数组（旧 / 外部格式）→ 转成 cells；
 *   - slide 用 body（字符串或数组）代替 bullets → 转成 bullets；
 *   - 缺 rows/cols/cells/slides/title/bullets/layout 一律按空表 / 空页补齐；
 *   - 非 JSON（TSV / Markdown 分页）走文本迁移；
 *   - 任何结构异常都不抛到调用方（除显式 op 校验失败）。
 */

export type OfficeWriter = 'user' | 'agent'

export type OfficeWriteStamp = { by: OfficeWriter; at: number }

export type SheetCell = string | number | { f: string; v?: string | number }

export type Sheet = {
  name: string
  rows: number
  cols: number
  /** A1 → 值；数字保持 number，公式存 {f,v} */
  cells: Record<string, SheetCell>
  frozen?: number
}

export type SheetBook = {
  kind?: 'sheet'
  sheets: Sheet[]
  /** 内容版本号：每次真正变更 +1；并发写入靠它拒绝覆盖 */
  rev?: number
  lastWrite?: OfficeWriteStamp
}

export type SlideLayout = 'title' | 'content' | 'section'

export type Slide = {
  layout: SlideLayout
  title: string
  bullets: string[]
  notes?: string
}

export type Deck = {
  kind?: 'slide'
  slides: Slide[]
  rev?: number
  lastWrite?: OfficeWriteStamp
}

export const SHEET_MAX_ROWS = 2000
export const SHEET_MAX_COLS = 200
export const DECK_MAX_SLIDES = 60
export const TITLE_MAX = 200
export const BULLETS_MAX = 12
export const NOTES_MAX = 2000
export const SHEET_NAME_MAX = 28
export const HISTORY_LIMIT = 50

/** 与 officeTool 的 SHEET_OPS 保持同一份清单（顺序即文档顺序） */
export const SHEET_OPS = [
  'setCell',
  'setRange',
  'addSheet',
  'removeSheet',
  'renameSheet',
  'addPage',
  'import'
] as const

/** 与 officeTool 的 SLIDE_OPS 保持同一份清单 */
export const SLIDE_OPS = ['addSlide', 'removeSlide', 'updateSlide', 'moveSlide', 'setNotes', 'addPage', 'import'] as const

export type SheetOpName = (typeof SHEET_OPS)[number]
export type SlideOpName = (typeof SLIDE_OPS)[number]

/* ------------------------------------------------------------------ */
/* 基础工具                                                           */
/* ------------------------------------------------------------------ */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)

export const colIndex = (letters: string): number => {
  let n = 0
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

export const colName = (index: number): string => {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const m = (n - 1) % 26
    out = String.fromCharCode(65 + m) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

const cellKey = (c: number, r: number): string => colName(c) + String(r + 1)

export type Range = { sheetName: string; r1: number; c1: number; r2: number; c2: number }

/** "A1:C9" → 0-based 闭区间；非法返回 null */
export function parseRange(input: string): { r1: number; c1: number; r2: number; c2: number } | null {
  const m = /^([A-Za-z]+)(\d+)(?::([A-Za-z]+)(\d+))?$/.exec(input.trim())
  if (!m) return null
  const c1 = colIndex(m[1])
  const r1 = Number(m[2]) - 1
  const c2 = m[3] ? colIndex(m[3]) : c1
  const r2 = m[4] ? Number(m[4]) - 1 : r1
  return { r1, c1, r2, c2 }
}

/* ------------------------------------------------------------------ */
/* Sheet 模型                                                         */
/* ------------------------------------------------------------------ */

export const emptySheet = (name = 'Sheet1', rows = 10, cols = 5): Sheet => ({
  name: name.slice(0, SHEET_NAME_MAX) || 'Sheet1',
  rows: clampInt(rows, 1, SHEET_MAX_ROWS, 10),
  cols: clampInt(cols, 1, SHEET_MAX_COLS, 5),
  cells: {}
})

export const emptySheetBook = (): SheetBook => ({ kind: 'sheet', sheets: [emptySheet()] })

/** 公式 / 数字 / 文本 → SheetCell；文案与 officeTool 旧实现一致 */
export function normalizeCellValue(value: unknown, formula?: unknown): SheetCell {
  const f = typeof formula === 'string' && formula.trim() ? formula.trim() : ''
  if (f) {
    const raw = value === undefined ? undefined : Number(value)
    return { f: f.startsWith('=') ? f : '=' + f, ...(raw !== undefined && Number.isFinite(raw) ? { v: raw } : {}) }
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : ''
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  const raw = String(value)
  const n = Number(raw)
  return raw.trim() !== '' && Number.isFinite(n) && String(n) === raw ? n : raw
}

const coerceCell = (value: unknown): SheetCell | null => {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (isRecord(value) && typeof value.f === 'string') {
    const v =
      typeof value.v === 'number' && Number.isFinite(value.v)
        ? value.v
        : typeof value.v === 'string'
          ? value.v
          : undefined
    return v === undefined ? { f: value.f } : { f: value.f, v }
  }
  return String(value)
}

const normalizeStamp = (value: unknown): OfficeWriteStamp | undefined => {
  if (!isRecord(value)) return undefined
  const by = value.by === 'user' || value.by === 'agent' ? value.by : null
  const at = typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : null
  if (!by || at === null) return undefined
  return { by, at }
}

const coerceSheet = (raw: unknown, index: number): Sheet => {
  const rec = isRecord(raw) ? raw : {}
  const fallbackName = 'Sheet' + String(index + 1)
  const name = text(rec.name, fallbackName).trim().slice(0, SHEET_NAME_MAX) || fallbackName
  const grid = Array.isArray(rec.rows) ? rec.rows : null
  const cells: Record<string, SheetCell> = {}

  let rows = clampInt(rec.rows, 1, SHEET_MAX_ROWS, 10)
  let cols = clampInt(rec.cols, 1, SHEET_MAX_COLS, 5)

  // 旧格式：{name, rows: [[...],[...]]}
  if (grid && grid.length) {
    rows = clampInt(grid.length, 1, SHEET_MAX_ROWS, 10)
    let width = 1
    for (const line of grid) {
      if (Array.isArray(line)) width = Math.max(width, line.length)
    }
    cols = clampInt(width, 1, SHEET_MAX_COLS, 5)
    for (let r = 0; r < rows; r += 1) {
      const line = grid[r]
      if (!Array.isArray(line)) continue
      for (let c = 0; c < cols && c < line.length; c += 1) {
        const cell = coerceCell(line[c])
        if (cell !== null && cell !== '') cells[cellKey(c, r)] = cell
      }
    }
  }

  // 常规格式：{cells: {"A1": ...}}；顺带把越界 key、非法 key 过滤掉
  if (isRecord(rec.cells)) {
    for (const [key, value] of Object.entries(rec.cells)) {
      const m = /^([A-Za-z]+)(\d+)$/.exec(key.trim())
      if (!m) continue
      const r = Number(m[2]) - 1
      const c = colIndex(m[1])
      if (r < 0 || c < 0 || r >= SHEET_MAX_ROWS || c >= SHEET_MAX_COLS) continue
      const cell = coerceCell(value)
      if (cell === null) continue
      cells[cellKey(c, r)] = cell
      rows = Math.max(rows, Math.min(r + 1, SHEET_MAX_ROWS))
      cols = Math.max(cols, Math.min(c + 1, SHEET_MAX_COLS))
    }
  }

  if (!grid && !isRecord(rec.cells)) {
    // 缺字段：按空表补齐
    rows = clampInt(rec.rows, 1, SHEET_MAX_ROWS, 10)
    cols = clampInt(rec.cols, 1, SHEET_MAX_COLS, 5)
  }

  const sheet: Sheet = { name, rows, cols, cells }
  if (typeof rec.frozen === 'number' && Number.isFinite(rec.frozen) && rec.frozen >= 0) {
    sheet.frozen = Math.trunc(rec.frozen)
  }
  return sheet
}

/** 任意旧数据 → 合法 SheetBook（永不抛） */
export function migrateSheetBook(raw: unknown): SheetBook {
  const rec = isRecord(raw) ? raw : {}
  const list = Array.isArray(rec.sheets) ? rec.sheets : []
  const sheets = (list.length ? list : [{}]).map(coerceSheet)
  const book: SheetBook = { kind: 'sheet', sheets }
  const rev = typeof rec.rev === 'number' && Number.isFinite(rec.rev) && rec.rev >= 0 ? Math.trunc(rec.rev) : undefined
  if (rev !== undefined) book.rev = rev
  const stamp = normalizeStamp(rec.lastWrite)
  if (stamp) book.lastWrite = stamp
  return book
}

const sheetFromTsv = (name: string, source: string): Sheet => {
  const sheet = emptySheet(name || 'Sheet1')
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const rows = Math.min(Math.max(lines.length, 1), SHEET_MAX_ROWS)
  const sep = lines.some((line) => line.includes('\t')) ? '\t' : ','
  let cols = 0
  for (let r = 0; r < rows; r += 1) {
    const parts = lines[r].split(sep)
    cols = Math.max(cols, parts.length)
    for (let c = 0; c < parts.length && c < SHEET_MAX_COLS; c += 1) {
      const value = parts[c].trim()
      if (value === '') continue
      sheet.cells[cellKey(c, r)] = normalizeCellValue(value)
    }
  }
  sheet.rows = rows
  sheet.cols = Math.min(Math.max(cols, 1), SHEET_MAX_COLS)
  return sheet
}

/** 空 → 空表；JSON → 迁移；其它文本 → TSV / CSV。永不抛。 */
export function parseSheetBook(content?: string | SheetBook | null): SheetBook {
  if (content === null || content === undefined) return emptySheetBook()
  if (typeof content !== 'string') return migrateSheetBook(content)
  const source = content.trim()
  if (!source) return emptySheetBook()
  if (source.startsWith('{') || source.startsWith('[')) {
    try {
      return migrateSheetBook(JSON.parse(source) as unknown)
    } catch {
      // 坏 JSON 退回文本迁移（与旧行为一致，不崩）
    }
  }
  return { kind: 'sheet', sheets: [sheetFromTsv('Sheet1', content)] }
}

export const serializeSheetBook = (book: SheetBook): string => JSON.stringify({ ...book, kind: 'sheet' })

export const revOf = (model: { rev?: number }): number =>
  typeof model.rev === 'number' && Number.isFinite(model.rev) && model.rev > 0 ? Math.trunc(model.rev) : 0

export const stampOf = (model: { lastWrite?: OfficeWriteStamp }): OfficeWriteStamp | undefined =>
  normalizeStamp(model.lastWrite)

/** name 为空取第一张；不存在抛错（保持旧调用方语义） */
export function getSheet(book: SheetBook, name?: string): Sheet {
  if (!book.sheets.length) book.sheets.push(emptySheet())
  if (!name) return book.sheets[0]
  const hit = book.sheets.find((sheet) => sheet.name === name)
  if (!hit) throw new Error('工作表 ' + name + ' 不存在')
  return hit
}

export function readGrid(sheet: Sheet, range: { r1: number; c1: number; r2: number; c2: number }): (SheetCell | null)[][] {
  const out: (SheetCell | null)[][] = []
  for (let r = range.r1; r <= range.r2; r += 1) {
    const line: (SheetCell | null)[] = []
    for (let c = range.c1; c <= range.c2; c += 1) {
      line.push(sheet.cells[cellKey(c, r)] ?? null)
    }
    out.push(line)
  }
  return out
}

export function setCell(sheet: Sheet, a1: string, value: SheetCell): void {
  const m = /^([A-Za-z]+)(\d+)$/.exec(a1.trim())
  if (!m) throw new Error('单元格地址不合法：' + a1)
  const c = colIndex(m[1])
  const r = Number(m[2]) - 1
  if (r < 0 || c < 0 || r >= SHEET_MAX_ROWS || c >= SHEET_MAX_COLS) throw new Error('单元格越界：' + a1)
  sheet.cells[cellKey(c, r)] = value
  sheet.rows = Math.max(sheet.rows, r + 1)
  sheet.cols = Math.max(sheet.cols, c + 1)
}

export function addRows(sheet: Sheet, rows = 20): void {
  const add = Math.max(1, Math.trunc(Number(rows) || 20))
  sheet.rows = Math.min(SHEET_MAX_ROWS, sheet.rows + add)
}

export function addSheet(book: SheetBook, name?: string): Sheet {
  const base = (name ?? '').trim().slice(0, SHEET_NAME_MAX) || 'Sheet' + String(book.sheets.length + 1)
  let candidate = base
  let i = 2
  while (book.sheets.some((sheet) => sheet.name === candidate)) {
    candidate = base + '-' + String(i)
    i += 1
  }
  const sheet = emptySheet(candidate)
  book.sheets.push(sheet)
  return sheet
}

export function renameSheet(book: SheetBook, from: string, to: string): void {
  const target = to.trim().slice(0, SHEET_NAME_MAX)
  if (!target) throw new Error('新表名不能为空')
  if (book.sheets.some((sheet) => sheet.name === target && sheet.name !== from)) throw new Error('表名重复：' + target)
  const sheet = book.sheets.find((item) => item.name === from)
  if (!sheet) throw new Error('工作表 ' + from + ' 不存在')
  sheet.name = target
}

export function removeSheet(book: SheetBook, name: string): void {
  if (book.sheets.length <= 1) throw new Error('至少保留一张工作表')
  const index = book.sheets.findIndex((sheet) => sheet.name === name)
  if (index < 0) throw new Error('工作表 ' + name + ' 不存在')
  book.sheets.splice(index, 1)
}

/* ------------------------------------------------------------------ */
/* Deck 模型                                                          */
/* ------------------------------------------------------------------ */

export const emptySlide = (): Slide => ({ layout: 'title', title: '新建幻灯片', bullets: [] })

export const emptyDeck = (): Deck => ({ kind: 'slide', slides: [emptySlide()] })

const coerceSlide = (raw: unknown, index: number): Slide => {
  const rec = isRecord(raw) ? raw : typeof raw === 'string' ? { title: raw } : {}
  const layout: SlideLayout =
    rec.layout === 'section' || rec.layout === 'content' || rec.layout === 'title'
      ? rec.layout
      : index === 0
        ? 'title'
        : 'content'
  const title = text(rec.title, '第 ' + String(index + 1) + ' 页').slice(0, TITLE_MAX) || '第 ' + String(index + 1) + ' 页'
  let bullets: string[] = []
  if (Array.isArray(rec.bullets)) {
    bullets = rec.bullets.map((item) => String(item)).slice(0, BULLETS_MAX)
  } else if (Array.isArray(rec.body)) {
    bullets = rec.body.map((item) => String(item)).slice(0, BULLETS_MAX)
  } else if (typeof rec.body === 'string') {
    bullets = rec.body
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/^[-*]\s*/, '').trim())
      .filter(Boolean)
      .slice(0, BULLETS_MAX)
  }
  const slide: Slide = { layout, title, bullets }
  if (typeof rec.notes === 'string') slide.notes = rec.notes.slice(0, NOTES_MAX)
  return slide
}

/** 任意旧数据 → 合法 Deck（永不抛） */
export function migrateDeck(raw: unknown): Deck {
  const rec = isRecord(raw) ? raw : {}
  const list = Array.isArray(rec.slides) ? rec.slides : []
  const deck: Deck = { kind: 'slide', slides: (list.length ? list : [{}]).slice(0, DECK_MAX_SLIDES).map(coerceSlide) }
  const rev = typeof rec.rev === 'number' && Number.isFinite(rec.rev) && rec.rev >= 0 ? Math.trunc(rec.rev) : undefined
  if (rev !== undefined) deck.rev = rev
  const stamp = normalizeStamp(rec.lastWrite)
  if (stamp) deck.lastWrite = stamp
  return deck
}

const deckFromText = (source: string): Deck => {
  const pages = source
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*---\s*\n/)
    .slice(0, DECK_MAX_SLIDES)
  const slides: Slide[] = pages.map((page, index) => {
    const lines = page
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const first = (lines[0] ?? '').replace(/^#+\s*/, '')
    const bullets = lines
      .slice(1)
      .map((line) => line.replace(/^[-*]\s*/, ''))
      .filter(Boolean)
      .slice(0, BULLETS_MAX)
    return {
      layout: index === 0 ? 'title' : 'content',
      title: first.slice(0, TITLE_MAX) || '第 ' + String(index + 1) + ' 页',
      bullets
    }
  })
  if (!slides.length) return emptyDeck()
  return { kind: 'slide', slides }
}

/** 空 → 一页空页；JSON（对象或数组）→ 迁移；其它文本 → Markdown 分页。永不抛。 */
export function parseDeck(content?: string | Deck | null): Deck {
  if (content === null || content === undefined) return emptyDeck()
  if (typeof content !== 'string') return migrateDeck(content)
  const source = content.trim()
  if (!source) return emptyDeck()
  if (source.startsWith('{') || source.startsWith('[')) {
    try {
      const parsed = JSON.parse(source) as unknown
      return migrateDeck(Array.isArray(parsed) ? { slides: parsed } : parsed)
    } catch {
      // 坏 JSON 退回文本迁移
    }
  }
  return deckFromText(content)
}

export const serializeDeck = (deck: Deck): string =>
  JSON.stringify({
    ...deck,
    kind: 'slide',
    // 兼容约定格式 { title, body }：body 是 bullets 的别名，读取时仍以 bullets 为准
    slides: deck.slides.map((slide) => ({ ...slide, body: slide.bullets }))
  })

export function addSlide(deck: Deck, slide?: Partial<Slide>, at?: number): Slide {
  if (deck.slides.length >= DECK_MAX_SLIDES) throw new Error('最多 ' + String(DECK_MAX_SLIDES) + ' 页')
  const index = at === undefined ? deck.slides.length : clampInt(at, 0, deck.slides.length, deck.slides.length)
  const layout: SlideLayout =
    slide?.layout === 'title' || slide?.layout === 'section' || slide?.layout === 'content' ? slide.layout : 'content'
  const rawTitle = slide && typeof slide.title === 'string' ? slide.title : ''
  const title = (rawTitle || '第 ' + String(deck.slides.length + 1) + ' 页').slice(0, TITLE_MAX)
  const bullets = Array.isArray(slide?.bullets)
    ? slide.bullets.map((item) => String(item)).slice(0, BULLETS_MAX)
    : []
  const created: Slide = { layout, title, bullets }
  if (typeof slide?.notes === 'string') created.notes = slide.notes.slice(0, NOTES_MAX)
  deck.slides.splice(index, 0, created)
  return created
}

export function removeSlide(deck: Deck, index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= deck.slides.length) throw new Error('页 ' + String(index + 1) + ' 不存在')
  if (deck.slides.length <= 1) throw new Error('至少保留一页')
  deck.slides.splice(index, 1)
}

export function moveSlide(deck: Deck, from: number, to: number): void {
  if (!Number.isInteger(from) || from < 0 || from >= deck.slides.length) throw new Error('页码越界')
  if (!Number.isInteger(to) || to < 0 || to >= deck.slides.length) throw new Error('页码越界')
  if (from === to) return
  const [page] = deck.slides.splice(from, 1)
  deck.slides.splice(to, 0, page)
}

/* ------------------------------------------------------------------ */
/* apply ops：Agent 与 UI 的唯一入口                                   */
/* ------------------------------------------------------------------ */

export type OfficeOpError = { code: string; message: string; op?: string }

export type SheetEffect =
  | { op: 'setCell'; sheet: string; a1: string; value: SheetCell }
  | { op: 'setRange'; sheet: string; a1: string; rows: number; cols: number }
  | { op: 'addSheet'; sheet: string; rowCount: number; colCount: number }
  | { op: 'removeSheet'; sheet: string }
  | { op: 'renameSheet'; sheet: string; to: string }
  | { op: 'addPage'; sheet: string; rows: number }

export type SlideEffect =
  | { op: 'addSlide'; index: number; page: number }
  | { op: 'removeSlide'; index: number; page: number }
  | { op: 'updateSlide'; index: number; page: number; changed: string[] }
  | { op: 'moveSlide'; from: number; to: number; fromPage: number; toPage: number }
  | { op: 'setNotes'; index: number; page: number }
  | { op: 'addPage'; index: number; page: number }

export type ApplyOptions = {
  /** 谁在写；默认 agent（UI 必须传 user） */
  by?: OfficeWriter
  /** 写入时间戳；默认 Date.now()，测试传固定值 */
  at?: number
  /** 调用方看到的 rev；与当前 rev 不一致 → 拒绝并返回 conflict */
  expectedRev?: number
}

export type ApplyResult<TModel, TEffect> = {
  ok: boolean
  /** 成功时是应用后的副本；失败时是原模型（原子：全部 op 不生效） */
  model: TModel
  /** 成功时是规范化后的持久化字符串；失败时是原模型序列化（调用方不得保存） */
  content: string
  changed: boolean
  applied: string[]
  errors: OfficeOpError[]
  warnings: string[]
  effects: TEffect[]
  conflict: boolean
  rev: number
  lastWrite?: OfficeWriteStamp
}

type OpFailure = { __officeFailure: true; code: string; message: string }

const failOp: (code: string, message: string) => never = (code, message) => {
  throw { __officeFailure: true, code, message } satisfies OpFailure
}

const asFailure = (value: unknown): OpFailure | null =>
  isRecord(value) && value.__officeFailure === true && typeof value.code === 'string' && typeof value.message === 'string'
    ? (value as unknown as OpFailure)
    : null

const asRecord = (value: unknown): Record<string, unknown> | null => (isRecord(value) ? value : null)

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

const int = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Math.trunc(Number(value))
  return undefined
}

/** ref / a1 / cell 里取出表名 */
const targetSheetName = (spec: Record<string, unknown>): string | undefined => {
  const direct = str(spec.sheet)
  if (direct) return direct
  const ref = str(spec.ref)
  if (!ref) return undefined
  const body = ref.startsWith('sheet:') ? ref.slice('sheet:'.length) : ref
  const bang = body.indexOf('!')
  const name = bang >= 0 ? body.slice(0, bang) : body
  // 纯 A1（"B2"）当作区域，不当作表名
  return name && !/^[A-Za-z]+\d+$/.test(name) ? name : undefined
}

const a1FromSpec = (spec: Record<string, unknown>): string => {
  const ref = str(spec.ref)
  const bang = ref ? ref.indexOf('!') : -1
  if (ref && bang >= 0) return ref.slice(bang + 1)
  return str(spec.a1) ?? str(spec.cell) ?? ''
}

const slideIndexFromSpec = (spec: Record<string, unknown>): number | undefined => {
  const direct = int(spec.index) ?? int(spec.no)
  if (direct !== undefined) return direct
  const ref = str(spec.ref)
  if (!ref) return undefined
  const m = /^slide:(\d+)$/.exec(ref)
  return m ? Number(m[1]) - 1 : undefined
}

function runSheetOp(book: SheetBook, spec: Record<string, unknown>, effects: SheetEffect[], warnings: string[]): void {
  const op = text(spec.op)
  if (op === 'setCell') {
    const sheet = getSheet(book, targetSheetName(spec))
    const a1 = a1FromSpec(spec)
    if (!a1) failOp('POLICY_DENIED', 'setCell 需要 ref:"sheet:表!B2" 或 a1:"B2"')
    const value = normalizeCellValue(spec.value, spec.formula)
    setCell(sheet, a1, value)
    effects.push({ op, sheet: sheet.name, a1, value })
    return
  }
  if (op === 'setRange') {
    const sheet = getSheet(book, targetSheetName(spec))
    const a1 = a1FromSpec(spec)
    const raw = spec.values
    if (!a1 || !Array.isArray(raw) || !raw.length) {
      failOp('POLICY_DENIED', 'setRange 需要 ref:"sheet:表!A1" 与 values 二维数组')
    }
    const start = parseRange(a1)
    if (!start) failOp('POLICY_DENIED', '起点不合法：' + a1)
    const values = raw as unknown[]
    const rows = Math.min(values.length, 200)
    let widest = 0
    for (const line of values) {
      if (Array.isArray(line)) widest = Math.max(widest, line.length)
    }
    const cols = Math.min(widest, 30)
    if (!rows || !cols) failOp('POLICY_DENIED', 'setRange 的 values 为空')
    if (values.length > rows) warnings.push('setRange 超过 200 行，已截断为 ' + String(rows) + ' 行')
    if (widest > cols) warnings.push('setRange 超过 30 列，已截断为 ' + String(cols) + ' 列')
    for (let r = 0; r < rows; r += 1) {
      const line = values[r]
      if (!Array.isArray(line)) continue
      for (let c = 0; c < cols; c += 1) {
        setCell(sheet, cellKey(start.c1 + c, start.r1 + r), normalizeCellValue(line[c]))
      }
    }
    effects.push({ op, sheet: sheet.name, a1, rows, cols })
    return
  }
  if (op === 'addSheet') {
    const sheet = addSheet(book, str(spec.name))
    effects.push({ op, sheet: sheet.name, rowCount: sheet.rows, colCount: sheet.cols })
    return
  }
  if (op === 'removeSheet') {
    const name = targetSheetName(spec)
    if (!name) failOp('POLICY_DENIED', 'removeSheet 需要 sheet 或 ref:"sheet:表名"')
    removeSheet(book, name)
    effects.push({ op, sheet: name })
    return
  }
  if (op === 'renameSheet') {
    const from = targetSheetName(spec) ?? str(spec.from)
    if (!from) failOp('POLICY_DENIED', 'renameSheet 需要 sheet / ref 指定原表名')
    const to = str(spec.to) ?? str(spec.newName) ?? str(spec.name) ?? ''
    renameSheet(book, from, to)
    effects.push({ op, sheet: from, to: to.trim().slice(0, SHEET_NAME_MAX) })
    return
  }
  if (op === 'addPage') {
    const sheet = getSheet(book, targetSheetName(spec))
    const rows = int(spec.rows) ?? 20
    addRows(sheet, rows)
    effects.push({ op, sheet: sheet.name, rows: sheet.rows })
    return
  }
  if (op === 'import') {
    failOp('UNSUPPORTED', 'import 走文件通道（officeWrite import），不经过 applySheetOps')
  }
  failOp('UNKNOWN_OP', 'sheet 不支持 ' + (op || '(空 op)') + '；可用：' + SHEET_OPS.join(', '))
}

function runSlideOp(deck: Deck, spec: Record<string, unknown>, effects: SlideEffect[]): void {
  const op = text(spec.op)
  if (op === 'import') {
    failOp('UNSUPPORTED', 'import 走文件通道（officeWrite import），不经过 applySlideOps')
  }
  if (op === 'addSlide' || op === 'addPage') {
    if (op === 'addPage') {
      const slide = addSlide(deck, { title: '第 ' + String(deck.slides.length + 1) + ' 页' })
      const index = deck.slides.indexOf(slide)
      effects.push({ op, index, page: index + 1 })
      return
    }
    const payload = asRecord(spec.slide) ?? spec
    const title = str(payload.title)
    const bullets = Array.isArray(payload.bullets)
      ? payload.bullets.map(String)
      : typeof payload.body === 'string'
        ? payload.body
            .replace(/\r\n?/g, '\n')
            .split('\n')
            .map((line) => line.replace(/^[-*]\s*/, '').trim())
            .filter(Boolean)
        : undefined
    const slide = addSlide(
      deck,
      {
        ...(title ? { title } : {}),
        ...(bullets ? { bullets } : {}),
        ...(typeof payload.notes === 'string' ? { notes: payload.notes } : {}),
        ...(payload.layout === 'title' || payload.layout === 'section' || payload.layout === 'content'
          ? { layout: payload.layout }
          : {})
      },
      int(spec.index)
    )
    const index = deck.slides.indexOf(slide)
    effects.push({ op, index, page: index + 1 })
    return
  }

  const index = slideIndexFromSpec(spec)
  if (index === undefined) failOp('POLICY_DENIED', '幻灯片 op 需要 ref:"slide:N" 或 index（0-based）')
  if (!Number.isInteger(index) || index < 0 || index >= deck.slides.length) {
    failOp('RESOURCE_NOT_FOUND', '第 ' + String(index + 1) + ' 页不存在（共 ' + String(deck.slides.length) + ' 页）')
  }
  const slide = deck.slides[index]

  if (op === 'removeSlide') {
    removeSlide(deck, index)
    effects.push({ op, index, page: index + 1 })
    return
  }
  if (op === 'updateSlide') {
    const patch = asRecord(spec.patch) ?? spec
    if (patch.html !== undefined || patch.content !== undefined) {
      failOp('POLICY_DENIED', 'updateSlide 只允许改 title / bullets / notes，不接受任意 HTML')
    }
    const changed: string[] = []
    if (typeof patch.title === 'string') {
      slide.title = patch.title.slice(0, TITLE_MAX)
      changed.push('title')
    }
    if (Array.isArray(patch.bullets)) {
      slide.bullets = patch.bullets.map(String).slice(0, BULLETS_MAX)
      changed.push('bullets')
    } else if (typeof patch.body === 'string' || Array.isArray(patch.body)) {
      slide.bullets = (Array.isArray(patch.body) ? patch.body.map(String) : patch.body.replace(/\r\n?/g, '\n').split('\n'))
        .map((line) => line.replace(/^[-*]\s*/, '').trim())
        .filter(Boolean)
        .slice(0, BULLETS_MAX)
      changed.push('bullets')
    }
    if (typeof patch.notes === 'string') {
      slide.notes = patch.notes.slice(0, NOTES_MAX)
      changed.push('notes')
    }
    if (patch.layout === 'title' || patch.layout === 'section' || patch.layout === 'content') {
      slide.layout = patch.layout
      changed.push('layout')
    }
    if (!changed.length) failOp('POLICY_DENIED', 'updateSlide 没有可改字段（title / bullets / notes）')
    effects.push({ op, index, page: index + 1, changed })
    return
  }
  if (op === 'moveSlide') {
    const from = index
    const to = int(spec.to)
    if (to === undefined) failOp('POLICY_DENIED', 'moveSlide 需要 to（0-based 目标页）')
    moveSlide(deck, from, to)
    effects.push({ op, from, to, fromPage: from + 1, toPage: to + 1 })
    return
  }
  if (op === 'setNotes') {
    slide.notes = String(spec.notes ?? '').slice(0, NOTES_MAX)
    effects.push({ op, index, page: index + 1 })
    return
  }
  failOp('UNKNOWN_OP', 'slide 不支持 ' + (op || '(空 op)') + '；可用：' + SLIDE_OPS.join(', '))
}

function applyModel<TModel extends { rev?: number; lastWrite?: OfficeWriteStamp }, TEffect>(
  input: string | TModel | null | undefined,
  ops: readonly unknown[],
  options: ApplyOptions,
  parse: (raw: unknown) => TModel,
  serialize: (model: TModel) => string,
  snapshot: (model: TModel) => string,
  run: (model: TModel, spec: Record<string, unknown>, effects: TEffect[], warnings: string[]) => void
): ApplyResult<TModel, TEffect> {
  const base = parse(input)
  const expected = options.expectedRev
  const baseStamp = stampOf(base)
  if (expected !== undefined && expected !== revOf(base)) {
    return {
      ok: false,
      model: base,
      content: serialize(base),
      changed: false,
      applied: [],
      errors: [
        {
          code: 'BASE_REV_MISMATCH',
          message:
            '版本不一致：期望 rev ' +
            String(expected) +
            '，当前 rev ' +
            String(revOf(base)) +
            '；为免覆盖对方改动，本次未写入'
        }
      ],
      warnings: [],
      effects: [],
      conflict: true,
      rev: revOf(base),
      ...(baseStamp ? { lastWrite: baseStamp } : {})
    }
  }

  const model = JSON.parse(JSON.stringify(base)) as TModel
  const before = snapshot(base)
  const applied: string[] = []
  const errors: OfficeOpError[] = []
  const warnings: string[] = []
  const effects: TEffect[] = []

  for (const raw of ops) {
    const spec = asRecord(raw)
    if (!spec) {
      errors.push({ code: 'INVALID_INPUT', message: 'op 必须是对象' })
      break
    }
    const opName = text(spec.op)
    try {
      run(model, spec, effects, warnings)
      applied.push(opName)
    } catch (error) {
      const failure = asFailure(error)
      errors.push({
        code: failure?.code ?? 'POLICY_DENIED',
        message: failure?.message ?? (error instanceof Error ? error.message : String(error)),
        ...(opName ? { op: opName } : {})
      })
      break
    }
  }

  if (errors.length) {
    return {
      ok: false,
      model: base,
      content: serialize(base),
      changed: false,
      applied: [],
      errors,
      warnings: [],
      effects: [],
      conflict: errors.some((error) => error.code === 'BASE_REV_MISMATCH'),
      rev: revOf(base),
      ...(baseStamp ? { lastWrite: baseStamp } : {})
    }
  }

  const changed = snapshot(model) !== before
  if (changed) {
    model.rev = revOf(base) + 1
    model.lastWrite = { by: options.by ?? 'agent', at: options.at ?? Date.now() }
  } else {
    model.rev = base.rev
    model.lastWrite = base.lastWrite
  }
  const modelStamp = stampOf(model)
  return {
    ok: true,
    model,
    content: serialize(model),
    changed,
    applied,
    errors: [],
    warnings,
    effects: changed ? effects : [],
    conflict: false,
    rev: revOf(model),
    ...(modelStamp ? { lastWrite: modelStamp } : {})
  }
}

export function applySheetOps(
  input: string | SheetBook | null | undefined,
  ops: readonly unknown[],
  options: ApplyOptions = {}
): ApplyResult<SheetBook, SheetEffect> {
  return applyModel<SheetBook, SheetEffect>(
    input,
    ops,
    options,
    (raw) => parseSheetBook(raw as string | SheetBook | null | undefined),
    serializeSheetBook,
    (model) => JSON.stringify(model.sheets),
    runSheetOp
  )
}

export function applySlideOps(
  input: string | Deck | null | undefined,
  ops: readonly unknown[],
  options: ApplyOptions = {}
): ApplyResult<Deck, SlideEffect> {
  return applyModel<Deck, SlideEffect>(
    input,
    ops,
    options,
    (raw) => parseDeck(raw as string | Deck | null | undefined),
    serializeDeck,
    (model) => JSON.stringify(model.slides),
    runSlideOp
  )
}

/* ------------------------------------------------------------------ */
/* 撤销栈（UI 用；纯数据，便于单测）                                    */
/* ------------------------------------------------------------------ */

export type HistoryStack = { past: string[]; limit: number }

export function createHistory(limit = HISTORY_LIMIT): HistoryStack {
  return { past: [], limit: Math.max(20, Math.min(200, Math.trunc(Number(limit) || HISTORY_LIMIT))) }
}

export function pushHistory(stack: HistoryStack, content: string): void {
  if (!content) return
  if (stack.past[stack.past.length - 1] === content) return
  stack.past.push(content)
  while (stack.past.length > stack.limit) stack.past.shift()
}

/** 取出上一步并返回；空栈返回 undefined */
export function popHistory(stack: HistoryStack): string | undefined {
  return stack.past.pop()
}

export const canUndo = (stack: HistoryStack): boolean => stack.past.length > 0

export const undoDepth = (stack: HistoryStack): number => stack.past.length
