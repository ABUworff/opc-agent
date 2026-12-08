import type { CanvasNodeView } from '../../shared/protocol'
import type { ReasonCode } from '../../shared/errors'
import type { ToolContext, ToolOutcome } from './tools'
import { importOfficeBuffer } from '../office/import'
import {
  applySheetOps,
  applySlideOps,
  getSheet,
  parseDeck,
  parseRange,
  parseSheetBook,
  readGrid,
  SHEET_OPS as SHEET_OP_NAMES,
  SLIDE_OPS as SLIDE_OP_NAMES,
  type SheetEffect,
  type SheetOpName,
  type SlideEffect,
  type SlideOpName
} from '../../shared/officeops'

/**
 * B5：office 三件套共用外壳（look/read 一套逻辑），只有 write 按 ref 前缀分三套 op。
 * 目标卡片：优先当前选中卡，其次同类第一张。ref 必须带前缀。
 */

const fail = (code: ReasonCode, observation: string, data?: Record<string, unknown>): ToolOutcome => ({
  ok: false,
  code,
  observation,
  data
})

/** 2.2.8.4：本轮没实现的能力 —— 不给 hint.search，直接给替代方案 + doNotRetry */
const notAvail = (message: string, alternative: string): ToolOutcome =>
  fail('NOT_AVAILABLE', `${message}。替代方案：${alternative}。本轮不要换写法重试。`, { alternative, doNotRetry: true })

const OFFICE_KINDS = new Set(['doc', 'sheet', 'slide'])
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

const WORDS_OPS = ['append', 'replace', 'insert', 'deleteBlock', 'addPage', 'import']
const SHEET_OPS: string[] = [...SHEET_OP_NAMES]
const SLIDE_OPS: string[] = [...SLIDE_OP_NAMES]

type OfficeCard = { node: CanvasNodeView; kind: 'doc' | 'sheet' | 'slide' }

function picKCard(ctx: ToolContext, preferred?: 'sheet' | 'slide'): OfficeCard | null {
  const snap = ctx.canvasSnapshot()
  const selected = snap.selectedId ? snap.nodes.find((n) => n.id === snap.selectedId) : undefined
  if (selected && OFFICE_KINDS.has(selected.kind)) {
    return { node: selected, kind: selected.kind as OfficeCard['kind'] }
  }
  const hit = preferred ? snap.nodes.find((n) => n.kind === preferred) : snap.nodes.find((n) => OFFICE_KINDS.has(n.kind))
  return hit ? { node: hit, kind: hit.kind as OfficeCard['kind'] } : null
}

const parseWordRef = (ref: string): string => ref.slice('word:'.length)

function parseSheetRef(ref: string): { name?: string; range?: string } {
  const body = ref.startsWith('sheet:') ? ref.slice('sheet:'.length) : ''
  if (!body) return {}
  const bang = body.indexOf('!')
  if (bang < 0) return { name: body || undefined }
  return { name: body.slice(0, bang) || undefined, range: body.slice(bang + 1) || undefined }
}

const parseSlideNo = (ref: string): number | null => {
  const m = /^slide:(\d+)$/.exec(ref.trim())
  return m ? Number(m[1]) - 1 : null
}

/** 画布 patchNode 目前把单卡 content 截到 4000 字符（src/main/session.ts:989）；超过就明确拒绝，避免截断 JSON 造成静默损坏 */
const CANVAS_CARD_CONTENT_LIMIT = 4000

function saveContent(ctx: ToolContext, node: CanvasNodeView, content: string): { ok: boolean; detail?: string } {
  if (content.length > CANVAS_CARD_CONTENT_LIMIT) {
    return {
      ok: false,
      detail:
        '序列化后 ' +
        String(content.length) +
        ' 字符，超过画布单卡 ' +
        String(CANVAS_CARD_CONTENT_LIMIT) +
        ' 字符写入上限，本次未写入以免截断损坏；需 lead 放宽 src/main/session.ts:989 后重试'
    }
  }
  const res = ctx.canvas.patchNode({ id: node.id, content })
  return res.ok ? { ok: true } : { ok: false, detail: res.detail ?? '卡片内容写入失败（画布拒绝）' }
}

function logOffice(ctx: ToolContext, op: string, node: CanvasNodeView, extra: Record<string, unknown> = {}): void {
  ctx.ledger.appendEvent({
    at: Date.now(),
    type: 'canvas.nodeUpdated',
    actor: `agent:${ctx.taskId}`,
    taskId: ctx.taskId,
    payload: { nodeId: node.id, label: node.label, officeOp: op, ...extra }
  })
}

/* ---------- look ---------- */

export function officeLook(args: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const ref = typeof args.ref === 'string' ? args.ref : ''
  if (ref.startsWith('word:')) {
    const blocks = ctx.doc.blocks()
    const rows = blocks.map(
      (b) =>
        `word:${b.blockId} [block] ${clip(b.html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(), 24) || '(空块)'} ` +
        `meta {ver:${b.rev},chars:${b.html.length},userOwned:${b.hasUserContent}}`
    )
    return { ok: true, observation: `Word 文档 ${blocks.length} 块（不含正文）\n${rows.join('\n')}`, data: { target: 'office', kind: 'word', items: blocks.length } }
  }
  if (ref.startsWith('sheet:')) {
    const card = picKCard(ctx, 'sheet')
    if (!card || card.kind !== 'sheet') return fail('RESOURCE_NOT_FOUND', '画布上没有表格卡；先用 canvas:create 建一张 sheet 卡')
    const book = parseSheetBook(card.node.content)
    const rows = book.sheets.map(
      (s, i) => `sheet:${s.name} [sheet] ${s.name} meta {dims:${'A1'}:${colLetterName(s.cols)}${s.rows},rows:${s.rows},cols:${s.cols},index:${i + 1}}`
    )
    return { ok: true, observation: `表格卡 ${card.node.id}「${card.node.label}」· ${book.sheets.length} 张表\n${rows.join('\n')}`, data: { target: 'office', kind: 'sheet', card: card.node.id } }
  }
  if (ref.startsWith('slide:')) {
    const card = picKCard(ctx, 'slide')
    if (!card || card.kind !== 'slide') return fail('RESOURCE_NOT_FOUND', '画布上没有幻灯片卡')
    const deck = parseDeck(card.node.content)
    const rows = deck.slides.map(
      (s, i) => `slide:${i + 1} [slide] ${clip(s.title || '(无标题)', 30)} meta {layout:${s.layout},chars:${s.title.length + s.bullets.join('').length},hasNotes:${!!s.notes}}`
    )
    return { ok: true, observation: `幻灯片卡 ${card.node.id}「${card.node.label}」· ${deck.slides.length} 页\n${rows.join('\n')}`, data: { target: 'office', kind: 'slide', card: card.node.id } }
  }
  // 无前缀：列出所有办公卡（三类各一条）
  const snap = ctx.canvasSnapshot()
  const cards = snap.nodes.filter((n) => OFFICE_KINDS.has(n.kind))
  if (!cards.length) return fail('RESOURCE_NOT_FOUND', '画布上没有办公卡（doc / sheet / slide）')
  const items = cards.map((n) => {
    if (n.kind === 'sheet') {
      const book = parseSheetBook(n.content)
      return `sheet:${n.label} [sheet] ${n.label} meta {sheets:${book.sheets.length}}`
    }
    if (n.kind === 'slide') {
      const deck = parseDeck(n.content)
      return `slide:${n.label} [slide] ${n.label} meta {pages:${deck.slides.length}}`
    }
    return `word:${n.id} [block] ${n.label} meta {node:doc}`
  })
  return { ok: true, observation: `办公卡 ${cards.length} 张（不含正文）\n${items.join('\n')}`, data: { target: 'office', count: cards.length } }
}

function colLetterName(count: number): string {
  let n = Math.max(1, count)
  let out = ''
  while (n > 0) {
    const m = (n - 1) % 26
    out = String.fromCharCode(65 + m) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

/* ---------- read ---------- */

export function officeRead(args: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const ref = typeof args.ref === 'string' ? args.ref : ''
  const format = typeof args.format === 'string' ? args.format : 'text'
  const maxChars = Math.max(200, typeof args.maxChars === 'number' ? args.maxChars : 4000)
  if (ref.startsWith('word:')) {
    const blockId = parseWordRef(ref)
    const block = ctx.doc.block(blockId)
    if (!block) return fail('RESOURCE_NOT_FOUND', `块 ${blockId} 不存在`)
    const text = block.html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    return {
      ok: true,
      observation: `word:${blockId} rev ${block.rev}${block.hasUserContent ? ' · 含用户内容' : ''}\n${clip(text, maxChars)}`,
      data: { target: 'office', kind: 'word', blockId }
    }
  }
  if (ref.startsWith('sheet:')) {
    const card = picKCard(ctx, 'sheet')
    if (!card || card.kind !== 'sheet') return fail('RESOURCE_NOT_FOUND', '画布上没有表格卡')
    const { name, range } = parseSheetRef(ref)
    const book = parseSheetBook(card.node.content)
    let sheet
    try {
      sheet = getSheet(book, name)
    } catch (err) {
      return fail('RESOURCE_NOT_FOUND', (err as Error).message)
    }
    if (!range) {
      const suggestion = `A1:${colLetterName(Math.min(sheet.cols, 10))}${Math.min(sheet.rows, 30)}`
      return fail('RANGE_TOO_LARGE', `读表格必须显式给区域：sheet:${sheet.name}!${suggestion}（上限 200 行 × 30 列）`, {
        sheet: sheet.name,
        suggest: suggestion
      })
    }
    const parsed = parseRange(range)
    if (!parsed) return fail('POLICY_DENIED', `区域写法不合法：${range}；示例 sheet:${sheet.name}!A1:C9`)
    const rows = parsed.r2 - parsed.r1 + 1
    const cols = parsed.c2 - parsed.c1 + 1
    if (rows > 200 || cols > 30) {
      const suggestion = `A1:${colLetterName(Math.min(sheet.cols, 10))}${Math.min(sheet.rows, 30)}`
      return fail('RANGE_TOO_LARGE', `区域 ${range} 是 ${rows}×${cols}，超过 200×30；建议 ${suggestion}`, { suggest: suggestion })
    }
    const grid = readGrid(sheet, parsed)
    if (format === 'text') {
      const lines = grid.map((row) => row.map((v) => (v === null ? '' : typeof v === 'object' ? `${v.v ?? ''}` : String(v))).join('\t'))
      return {
        ok: true,
        observation: `sheet:${sheet.name}!${range}（${rows}×${cols}）\n${lines.join('\n')}`,
        data: { target: 'office', kind: 'sheet', grid }
      }
    }
    return {
      ok: true,
      observation: `sheet:${sheet.name}!${range}（${rows}×${cols}）\n${JSON.stringify(grid)}`,
      data: { target: 'office', kind: 'sheet', grid }
    }
  }
  if (ref.startsWith('slide:')) {
    const card = picKCard(ctx, 'slide')
    if (!card || card.kind !== 'slide') return fail('RESOURCE_NOT_FOUND', '画布上没有幻灯片卡')
    const deck = parseDeck(card.node.content)
    const no = parseSlideNo(ref)
    if (no === null) {
      if (ref !== 'slide:*') return fail('POLICY_DENIED', '幻灯片 read 用 slide:N 或 slide:*')
      const text = deck.slides
        .map((s, i) => `第 ${i + 1} 页 · ${s.title}\n${s.bullets.map((b) => `- ${b}`).join('\n')}${s.notes ? `\n[备注] ${s.notes}` : ''}`)
        .join('\n\n')
      return { ok: true, observation: clip(text, maxChars), data: { target: 'office', kind: 'slide', pages: deck.slides.length } }
    }
    const slide = deck.slides[no]
    if (!slide) return fail('RESOURCE_NOT_FOUND', `第 ${no + 1} 页不存在（共 ${deck.slides.length} 页）`)
    return {
      ok: true,
      observation: `slide:${no + 1} · ${slide.title}\n${slide.bullets.map((b) => `- ${b}`).join('\n')}${slide.notes ? `\n[备注] ${slide.notes}` : ''}`,
      data: { target: 'office', kind: 'slide', page: no + 1 }
    }
  }
  // 无前缀 → Word（结构文档）
  const blocks = ctx.doc.blocks()
  const text = blocks.map((b) => b.html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()).join('\n')
  return { ok: true, observation: `Word 文档 ${blocks.length} 块（text 视图）\n${clip(text, maxChars)}`, data: { target: 'office', kind: 'word' } }
}

/* ---------- write ---------- */

const allowedOps = (prefix: string): string[] =>
  prefix === 'word:' ? WORDS_OPS : prefix === 'sheet:' ? SHEET_OPS : prefix === 'slide:' ? SLIDE_OPS : []

export async function officeWrite(
  args: Record<string, unknown>,
  ctx: ToolContext,
  runDoc: (tool: string, args: Record<string, unknown>) => Promise<ToolOutcome>
): Promise<ToolOutcome> {
  const refRaw = typeof args.ref === 'string' ? args.ref : ''
  const ops = Array.isArray(args.ops) ? (args.ops as Record<string, unknown>[]) : []
  const prefix = refRaw.split(':')[0] ? `${refRaw.split(':')[0]}:` : ''
  if (!['word:', 'sheet:', 'slide:'].includes(prefix)) {
    return fail('OP_REF_MISMATCH', 'office 的 ref 必须带前缀：word:blockId / sheet:表名!区域 / slide:N', {
      prefixes: ['word:', 'sheet:', 'slide:']
    })
  }
  const allowed = allowedOps(prefix)
  const bad = ops.filter((o) => !allowed.includes(String(o.op ?? '')))
  if (bad.length) {
    return fail('OP_REF_MISMATCH', `${prefix} 不支持 op ${JSON.stringify(bad.map((o) => o.op))}；可用：${allowed.join(', ')}`, { available: allowed })
  }
  const op = ops[0] ? String(ops[0].op) : typeof args.op === 'string' ? args.op : ''
  const spec = { ...args, ...(ops[0] ?? {}) } as Record<string, unknown>

  if (op === 'import') {
    return officeImport(spec, ctx)
  }

  if (prefix === 'word:') return wordWrite(op, spec, ctx, runDoc)
  if (prefix === 'sheet:') return sheetWrite(op, spec, ctx)
  return slideWrite(op, spec, ctx)
}

async function wordWrite(
  op: string,
  spec: Record<string, unknown>,
  ctx: ToolContext,
  runDoc: (tool: string, args: Record<string, unknown>) => Promise<ToolOutcome>
): Promise<ToolOutcome> {
  const ref = String(spec.ref ?? '')
  const blockId = ref.slice('word:'.length)
  if (op === 'append' || op === 'replace' || op === 'insert') {
    const map: Record<string, string> = { append: 'doc.append', replace: 'doc.replace', insert: 'doc.insert' }
    const args: Record<string, unknown> = { blockId }
    if (op === 'insert') {
      args.afterBlockId = typeof spec.afterBlockId === 'string' ? spec.afterBlockId : blockId
      args.html = String(spec.html ?? spec.content ?? '')
    } else if (op === 'replace') {
      const block = ctx.doc.block(blockId)
      if (block?.hasUserContent) return fail('PRESERVE_VIOLATION', `块 ${blockId} 含用户内容，拒绝整块替换`)
      args.html = String(spec.html ?? spec.content ?? '')
    } else {
      args.text = String(spec.text ?? spec.content ?? '')
    }
    return await runDoc(map[op], args)
  }
  if (op === 'deleteBlock') {
    return notAvail('块删除还没有接 DocStore 的删除原语（不伪造成功）', '用 doc.replace 把该块内容改成空段落')
  }
  if (op === 'addPage') {
    const blocks = ctx.doc.blocks()
    const last = blocks[blocks.length - 1]
    if (!last) return fail('RESOURCE_NOT_FOUND', '文档没有块，无法续页')
    const res = await runDoc('doc.insert', { afterBlockId: last.blockId, html: '<h2>新的一页</h2><p></p>' })
    return res.ok ? { ok: true, observation: `${res.observation}（Word 真的多了一组空块，不是 pages+1）`, data: res.data } : res
  }
  return fail('UNKNOWN_OP', `word 不支持 ${op}`, { available: WORDS_OPS })
}

/** shared 的 op 用 0-based index；officeTool 的 ref 仍是 1-based（对外契约不变） */
function buildSheetOp(op: string, spec: Record<string, unknown>, name?: string): Record<string, unknown> {
  const ref = String(spec.ref ?? '')
  const bang = ref.indexOf('!')
  const a1 = bang >= 0 ? ref.slice(bang + 1) : String(spec.a1 ?? spec.cell ?? '')
  const named = name ? { sheet: name } : {}
  if (op === 'addSheet') return { op, ...(typeof spec.name === 'string' ? { name: spec.name } : {}) }
  if (op === 'removeSheet') return { op, ...named }
  if (op === 'renameSheet') return { op, ...named, to: String(spec.to ?? spec.newName ?? '') }
  if (op === 'addPage') return { op, ...named, rows: 20 }
  if (op === 'setCell') {
    return { op, ...named, a1, value: spec.value, ...(spec.formula !== undefined ? { formula: spec.formula } : {}) }
  }
  if (op === 'setRange') return { op, ...named, a1, values: spec.values }
  return { op }
}

function buildSlideOp(op: string, spec: Record<string, unknown>, no: number | null): Record<string, unknown> {
  if (op === 'addSlide') {
    const out: Record<string, unknown> = { op }
    if (spec.slide && typeof spec.slide === 'object') out.slide = spec.slide
    if (typeof spec.index === 'number') out.index = spec.index
    return out
  }
  if (op === 'addPage') return { op }
  const out: Record<string, unknown> = { op, index: no ?? -1 }
  if (op === 'updateSlide') {
    out.patch = spec.patch && typeof spec.patch === 'object' ? spec.patch : spec
    return out
  }
  if (op === 'moveSlide') {
    out.to = Math.max(1, Number(spec.to ?? 1)) - 1
    return out
  }
  if (op === 'setNotes') out.notes = String(spec.notes ?? '')
  return out
}

const OFFICE_REASON_CODES = new Set([
  'BASE_REV_MISMATCH',
  'RANGE_TOO_LARGE',
  'UNKNOWN_OP',
  'RESOURCE_NOT_FOUND',
  'OP_REF_MISMATCH',
  'POLICY_DENIED',
  'UNSUPPORTED',
  'NOT_AVAILABLE'
])

const reasonOf = (code: string): ReasonCode => (OFFICE_REASON_CODES.has(code) ? (code as ReasonCode) : 'POLICY_DENIED')

function sheetWrite(op: string, spec: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const card = picKCard(ctx, 'sheet')
  if (!card || card.kind !== 'sheet') return fail('RESOURCE_NOT_FOUND', '画布上没有表格卡')
  const { name } = parseSheetRef(String(spec.ref ?? 'sheet:'))
  const result = applySheetOps(card.node.content, [buildSheetOp(op, spec, name)], { by: 'agent' })
  if (!result.ok) {
    const error = result.errors[0] ?? { code: 'POLICY_DENIED', message: '写入失败' }
    return fail(reasonOf(error.code), error.message, error.code === 'UNKNOWN_OP' ? { available: SHEET_OPS } : undefined)
  }
  if (!result.changed) {
    return { ok: true, observation: '写入未产生变化（rev 仍为 ' + String(result.rev) + '）', data: { patch: [] } }
  }
  {
    const saved = saveContent(ctx, card.node, result.content)
    if (!saved.ok) return fail('NOT_AVAILABLE', saved.detail ?? '卡片内容写入失败（画布拒绝）')
  }
  const effect = result.effects[0]
  if (!effect) return { ok: true, observation: '已写入（无效果详情）', data: { patch: [] } }
  const label = op as SheetOpName
  if (effect.op === 'addSheet') {
    logOffice(ctx, label, card.node, { name: effect.sheet })
    return {
      ok: true,
      observation: '已新增工作表 ' + effect.sheet + '（' + String(effect.rowCount) + ' 行 × ' + String(effect.colCount) + ' 列）',
      data: { patch: [{ op, name: effect.sheet }] }
    }
  }
  if (effect.op === 'removeSheet') {
    logOffice(ctx, label, card.node, { name: effect.sheet })
    return {
      ok: true,
      observation: '已删除工作表 ' + effect.sheet + '（剩 ' + String(result.model.sheets.length) + ' 张）',
      data: { patch: [{ op, name: effect.sheet }] }
    }
  }
  if (effect.op === 'renameSheet') {
    logOffice(ctx, label, card.node, { from: effect.sheet, to: effect.to })
    return {
      ok: true,
      observation: '工作表 ' + effect.sheet + ' 已改名为 ' + effect.to,
      data: { patch: [{ op, from: effect.sheet, to: effect.to }] }
    }
  }
  if (effect.op === 'addPage') {
    logOffice(ctx, label, card.node, { rows: effect.rows })
    return {
      ok: true,
      observation: '工作表 ' + effect.sheet + ' 真的加了 20 行（现在 ' + String(effect.rows) + ' 行）',
      data: { patch: [{ op, rows: effect.rows }] }
    }
  }
  if (effect.op === 'setCell') {
    const patch = [{ op, ref: effect.sheet + '!' + effect.a1, value: effect.value }]
    logOffice(ctx, label, card.node, { sheet: effect.sheet, cells: 1 })
    return {
      ok: true,
      observation:
        '已写入 ' +
        effect.sheet +
        '：' +
        JSON.stringify(patch[0]) +
        '；可用 read(sheet:' +
        effect.sheet +
        '!' +
        effect.a1 +
        ') 核对',
      data: { patch }
    }
  }
  if (effect.op === 'setRange') {
    const patch = [{ op, ref: effect.sheet + '!' + effect.a1, rows: effect.rows, cols: effect.cols }]
    logOffice(ctx, label, card.node, { sheet: effect.sheet, cells: 1 })
    return {
      ok: true,
      observation:
        '已写入 ' +
        effect.sheet +
        '：' +
        JSON.stringify(patch[0]) +
        '；可用 read(sheet:' +
        effect.sheet +
        '!' +
        effect.a1 +
        ') 核对',
      data: { patch }
    }
  }
  return { ok: true, observation: '已写入', data: { patch: [] } }
}

function slideWrite(op: string, spec: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const card = picKCard(ctx, 'slide')
  if (!card || card.kind !== 'slide') return fail('RESOURCE_NOT_FOUND', '画布上没有幻灯片卡')
  const ref = String(spec.ref ?? 'slide:1')
  const no = parseSlideNo(ref)
  if (op !== 'addSlide' && op !== 'addPage' && no === null) {
    return fail('POLICY_DENIED', '幻灯片 op 需要 ref:"slide:N"')
  }
  const result = applySlideOps(card.node.content, [buildSlideOp(op, spec, no)], { by: 'agent' })
  if (!result.ok) {
    const error = result.errors[0] ?? { code: 'POLICY_DENIED', message: '写入失败' }
    return fail(reasonOf(error.code), error.message, error.code === 'UNKNOWN_OP' ? { available: SLIDE_OPS } : undefined)
  }
  if (!result.changed) {
    return { ok: true, observation: '写入未产生变化（rev 仍为 ' + String(result.rev) + '）', data: { patch: [] } }
  }
  {
    const saved = saveContent(ctx, card.node, result.content)
    if (!saved.ok) return fail('NOT_AVAILABLE', saved.detail ?? '卡片内容写入失败（画布拒绝）')
  }
  const effect = result.effects[0]
  if (!effect) return { ok: true, observation: '已写入（无效果详情）', data: { patch: [] } }
  const label = op as SlideOpName
  const pages = result.model.slides.length
  if (effect.op === 'addSlide' || effect.op === 'addPage') {
    const title = result.model.slides[effect.index]?.title ?? ''
    logOffice(ctx, label, card.node, { pages })
    return {
      ok: true,
      observation:
        (op === 'addPage' ? '已加一页空版式「' : '已新增第 ' + String(effect.page) + ' 页「') +
        title +
        (op === 'addPage' ? '」（不是 pages+1）' : '」（真的多了一页）'),
      data: { patch: [{ op, page: effect.page }] }
    }
  }
  if (effect.op === 'removeSlide') {
    logOffice(ctx, label, card.node, { page: effect.page })
    return {
      ok: true,
      observation: '已删除第 ' + String(effect.page) + ' 页（剩 ' + String(pages) + ' 页）',
      data: { patch: [{ op, page: effect.page }] }
    }
  }
  if (effect.op === 'updateSlide') {
    logOffice(ctx, label, card.node, { page: effect.page, changed: effect.changed })
    return {
      ok: true,
      observation: '已更新第 ' + String(effect.page) + ' 页：' + effect.changed.join(', '),
      data: { patch: [{ op, page: effect.page, changed: effect.changed }] }
    }
  }
  if (effect.op === 'moveSlide') {
    logOffice(ctx, label, card.node, { from: effect.fromPage, to: effect.toPage })
    return {
      ok: true,
      observation: '第 ' + String(effect.fromPage) + ' 页已移到第 ' + String(effect.toPage) + ' 页',
      data: { patch: [{ op, from: effect.fromPage, to: effect.toPage }] }
    }
  }
  if (effect.op === 'setNotes') {
    const notes = result.model.slides[effect.index]?.notes ?? ''
    logOffice(ctx, label, card.node, { page: effect.page })
    return {
      ok: true,
      observation: '已写第 ' + String(effect.page) + ' 页备注（' + String(notes.length) + ' 字）',
      data: { patch: [{ op, page: effect.page }] }
    }
  }
  return { ok: true, observation: '已写入', data: { patch: [] } }
}

async function officeImport(spec: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const path = String(spec.path ?? spec.file ?? '')
  if (!path) return fail('POLICY_DENIED', 'import 需要 path（会话沙箱内）')
  const read = ctx.workspace.files.readBinary(path)
  if (!read.ok || !read.buffer) return fail('RESOURCE_NOT_FOUND', read.detail ?? '读取失败')
  const parsed = await importOfficeBuffer(read.buffer, read.name ?? path)
  if (!parsed.ok) {
    return notAvail(`${parsed.detail ?? '解析失败'}（已按原文件保留，不静默造空卡）`, '用 file:import 按原文件建卡后外部打开，或先转成 md/xlsx/pptx 再导入')
  }
  const res = ctx.canvas.addNode({
    kind: parsed.kind as 'md' | 'sheet' | 'slide' | 'file',
    label: parsed.label,
    content: parsed.content
  })
  if (!res.ok) return fail('POLICY_DENIED', res.detail ?? '建卡失败')
  return {
    ok: true,
    observation: `已导入 ${parsed.label} → ${parsed.kind} 卡 ${res.nodeId}${parsed.warnings.length ? `\n降级说明：${parsed.warnings.join('；')}` : ''}`,
    data: { nodeId: res.nodeId, kind: parsed.kind, warnings: parsed.warnings, parsed: true }
  }
}

// P2-9: 内部复用入口（不新增公开工具、不改注册表）。Agent 写 HTML 卡时调用与 UI 完全相同的纯函数。
export { applyAgentWebOps } from '../design/webedit'
