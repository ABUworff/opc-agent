/**
 * 三个新面板共用的后端访问层。
 *
 * 契约来源：crates/context::StatusView、crates/office::StoredFile 的 serde 形状。
 * agent 端点在施工中，响应可能包一层 { ok, data } / { status_view } 之类的壳，
 * 因此这里做容错解析：找不到可识别字段时抛 `ApiError('shape')`，由面板显示明确提示，
 * 绝不让页面崩溃。
 */

export type ApiErrorKind = 'unreachable' | 'shape'

export class ApiError extends Error {
  readonly kind: ApiErrorKind

  constructor(kind: ApiErrorKind, message: string) {
    super(message)
    this.name = 'ApiError'
    this.kind = kind
  }
}

const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '')

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readMessage(raw: unknown): string | null {
  if (!isObject(raw)) return null
  for (const key of ['error', 'message', 'detail', 'reason']) {
    const value = raw[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  if (isObject(raw.data)) return readMessage(raw.data)
  return null
}

/** 请求 JSON；失败统一转成中文 `ApiError`，面板只需展示 message。 */
export async function fetchJson(path: string, timeoutMs = 8000): Promise<unknown> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
      cache: 'no-store'
    })
    if (!response.ok) {
      let detail = ''
      try {
        const text = await response.text()
        const parsed: unknown = JSON.parse(text)
        detail = readMessage(parsed) ?? text.slice(0, 200)
      } catch {
        // 503 的 body 可能是纯文本；读不到就只报状态码。
      }
      throw new ApiError('unreachable', `后端未连接（HTTP ${response.status}）${detail ? `：${detail}` : ''}`)
    }
    return (await response.json()) as unknown
  } catch (err) {
    if (err instanceof ApiError) throw err
    const name = isObject(err) ? asText(err.name) : ''
    if (name === 'AbortError') throw new ApiError('unreachable', '后端未连接（请求超时）')
    throw new ApiError('unreachable', `后端未连接（${err instanceof Error ? err.message : String(err)}）`)
  } finally {
    window.clearTimeout(timer)
  }
}

export function errorTitle(err: unknown): string {
  return err instanceof ApiError && err.kind === 'shape' ? '响应格式不符' : '后端未连接'
}

export function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ---------------------------------------------------------------------------
// 容错遍历
// ---------------------------------------------------------------------------

const WRAPPER_KEYS = [
  'data',
  'view',
  'status_view',
  'statusView',
  'payload',
  'result',
  'context',
  'body',
  'state',
  'files'
]

/** 广度遍历响应里的对象（浅层全走，深层只走已知包装键），用于容忍外层包装。 */
function collectObjects(raw: unknown, maxDepth = 4): JsonObject[] {
  const found: JsonObject[] = []
  const seen = new Set<unknown>()
  const visit = (value: unknown, depth: number): void => {
    if (depth > maxDepth || value === null || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    const obj = value as JsonObject
    found.push(obj)
    for (const [key, nested] of Object.entries(obj)) {
      if (depth < 2 || WRAPPER_KEYS.includes(key)) visit(nested, depth + 1)
    }
  }
  visit(raw, 0)
  return found
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function firstArray(obj: JsonObject, keys: string[]): unknown[] | null {
  for (const key of keys) {
    const value = obj[key]
    if (Array.isArray(value)) return value
  }
  return null
}

// ---------------------------------------------------------------------------
// Context 面板
// ---------------------------------------------------------------------------

export type DecisionItem = {
  seq?: number
  choice: string
  rationale: string
}

export type ContextStatusView = {
  rev: number
  round: number
  status: string
  goal: string
  doneCount: number
  openCount: number
  decisionCount: number
  eventCount: number
  archiveCount: number
  readIds: string[]
  open: string[]
  decisions: DecisionItem[]
  ledger: string[]
}

function looksLikeStatusView(obj: JsonObject): boolean {
  if (typeof obj.goal === 'string' || typeof obj.open_count === 'number') return true
  return typeof obj.status === 'string' && (obj.rev !== undefined || obj.round !== undefined || obj.read_ids !== undefined)
}

function factText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (isObject(value)) {
    return asText(value.text ?? value.name ?? value.title ?? value.goal ?? value.choice ?? value.value).trim()
  }
  return asText(value).trim()
}

function decisionOf(value: unknown): DecisionItem | null {
  if (typeof value === 'string') {
    return value.trim() ? { choice: value.trim(), rationale: '' } : null
  }
  if (!isObject(value)) return null
  const choice = asText(value.choice ?? value.decision ?? value.text ?? value.title).trim()
  const rationale = asText(value.rationale ?? value.reason ?? value.why).trim()
  if (!choice && !rationale) return null
  const seq = typeof value.seq === 'number' ? value.seq : undefined
  return { seq, choice: choice || '（未命名决策）', rationale }
}

function ledgerRecord(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (!isObject(value)) return ''
  const summary = asText(value.summary).trim()
  if (summary) return summary
  let injected = 0
  let masked = 0
  let skipped = 0
  if (Array.isArray(value.actions)) {
    for (const action of value.actions) {
      if (!isObject(action)) continue
      const kind = asText(action.kind ?? action.op ?? action.type)
      if (kind === 'injected') injected += 1
      else if (kind === 'masked') masked += 1
      else if (kind === 'read_hint_skipped') skipped += 1
    }
  }
  const round = asNumber(value.round)
  const tokens = asNumber(value.estimated_tokens)
  return `round ${round} | ~${tokens} tok | 注入 ${injected} | 遮蔽 ${masked} | 跳过read提示 ${skipped}`
}

function ledgerLines(raw: unknown): string[] {
  if (typeof raw === 'string') {
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  }
  if (Array.isArray(raw)) {
    return raw.map(ledgerRecord).filter(Boolean)
  }
  if (isObject(raw)) {
    if (Array.isArray(raw.records)) return raw.records.map(ledgerRecord).filter(Boolean)
    const summary = asText(raw.summary)
    if (summary) return summary.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    if (Array.isArray(raw.lines)) return raw.lines.map(asText).filter(Boolean)
  }
  return []
}

/** 解析 /api/context/status。字段缺失用 0 / 空列表兜底，结构完全对不上才抛 shape 错误。 */
export function normalizeContextStatus(raw: unknown): ContextStatusView {
  const candidate = collectObjects(raw).find(looksLikeStatusView)
  if (!candidate) {
    throw new ApiError('shape', '响应结构与 /api/context/status 契约不符（未找到 goal / open_count / status 字段）')
  }
  const statusValue = candidate.status
  const status = isObject(statusValue)
    ? asText(statusValue.status ?? statusValue.value) || 'unknown'
    : asText(statusValue) || 'unknown'
  const openRaw = firstArray(candidate, ['open', 'open_items', 'open_facts', 'pending', 'todos'])
  const decisionsRaw = firstArray(candidate, ['decisions', 'decision_list'])
  const readIdsRaw = firstArray(candidate, ['read_ids'])
  const ledgerRaw = candidate.ledger ?? candidate.ledger_summary ?? candidate.compaction ?? candidate.compactions
  return {
    rev: asNumber(candidate.rev),
    round: asNumber(candidate.round),
    status,
    goal: asText(candidate.goal),
    doneCount: asNumber(candidate.done_count),
    openCount: asNumber(candidate.open_count),
    decisionCount: asNumber(candidate.decision_count),
    eventCount: asNumber(candidate.event_count),
    archiveCount: asNumber(candidate.archive_count),
    readIds: (readIdsRaw ?? []).map(asText).filter(Boolean),
    open: (openRaw ?? []).map(factText).filter(Boolean),
    decisions: (decisionsRaw ?? []).map(decisionOf).filter((item): item is DecisionItem => item !== null),
    ledger: ledgerLines(ledgerRaw)
  }
}

// ---------------------------------------------------------------------------
// Office 面板
// ---------------------------------------------------------------------------

export type DocKind = 'word' | 'cell' | 'slide'

export type OfficeFile = {
  id: string
  name: string
  version: string
  size: number
  locked: boolean
  updatedAt: number | null
  kind: DocKind
}

function findFilesArray(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw
  for (const obj of collectObjects(raw)) {
    const direct = firstArray(obj, ['files', 'items', 'data', 'list'])
    if (direct) return direct
  }
  return null
}

export function fileNameToKind(name: string): DocKind {
  const match = /\.([a-z0-9]+)$/i.exec(name)
  const ext = match ? match[1].toLowerCase() : ''
  if (['xlsx', 'xls', 'csv', 'ods'].includes(ext)) return 'cell'
  if (['pptx', 'ppt', 'odp'].includes(ext)) return 'slide'
  return 'word'
}

/** 解析 /api/office/files。支持直接数组或 { files: [...] } / { data: { files } } 包装。 */
export function normalizeOfficeFiles(raw: unknown): OfficeFile[] {
  const list = findFilesArray(raw)
  if (!list) {
    throw new ApiError('shape', '响应结构与 /api/office/files 契约不符（未找到 files / items 数组）')
  }
  const files: OfficeFile[] = []
  for (const item of list) {
    if (!isObject(item)) continue
    const id = asText(item.id ?? item.file_id ?? item.name).trim()
    if (!id) continue
    const name = asText(item.name ?? item.title).trim() || id
    const updatedRaw = item.updated_at ?? item.updatedAt
    const updatedParsed =
      typeof updatedRaw === 'number' ? updatedRaw : typeof updatedRaw === 'string' && updatedRaw.trim() ? Number(updatedRaw) : Number.NaN
    files.push({
      id,
      name,
      version: asText(item.version).trim() || 'v1',
      size: asNumber(item.size),
      locked: item.lock_id != null || item.locked === true,
      updatedAt: Number.isFinite(updatedParsed) ? updatedParsed : null,
      kind: fileNameToKind(name)
    })
  }
  if (list.length > 0 && files.length === 0) {
    throw new ApiError('shape', '响应结构与 /api/office/files 契约不符（文件项缺少 id）')
  }
  return files
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = size
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

/** StoredFile.updated_at 是 u64；兼容秒与毫秒两种口径。 */
export function formatTime(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value <= 0) return '—'
  const ms = value < 1e12 ? value * 1000 : value
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { hour12: false })
}
