import JSZip from 'jszip'
import { extname } from 'node:path'
import { colName, serializeSheetBook, type SheetBook, type SheetCell } from './sheet'
import { serializeDeck, type Deck } from './slide'

/**
 * B5 / I2：office 文件解析。
 * 用项目已有的 JSZip + 手写 OOXML 读取（与 design/office.ts 同一套能力），不引第三方解析库。
 * 任何降级都必须留痕：warnings 里写清「只保留了结构」，不许静默给一张空卡。
 */

export type OfficeImportKind = 'md' | 'sheet' | 'slide' | 'file'

export type OfficeImport = {
  ok: boolean
  kind: OfficeImportKind
  label: string
  content?: string
  parsed: boolean
  warnings: string[]
  detail?: string
}

const decode = (buf: Buffer): string => buf.toString('utf8')

const stripTags = (s: string): string => s.replace(/<[^>]*>/g, '')

function xmlText(segment: string): string {
  return segment
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br\/>/g, '\n')
    .replace(/<\/w:t>/g, '')
    .replace(/<[^>]+>/g, '')
}

/** docx：解 word/document.xml，按段落还原成 Markdown（标题层级 + 列表 + 段落） */
async function parseDocx(buf: Buffer, name: string): Promise<OfficeImport> {
  const zip = await JSZip.loadAsync(buf)
  const file = zip.file('word/document.xml')
  if (!file) return { ok: false, kind: 'file', label: name, parsed: false, warnings: [], detail: 'docx 里没有 word/document.xml' }
  const xml = await file.async('string')
  const paragraphs = xml.split(/<\/w:p>/)
  const lines: string[] = []
  for (const raw of paragraphs) {
    if (!/<w:t[ >]/.test(raw)) continue
    const text = xmlText(raw).replace(/\s+/g, ' ').trim()
    if (!text) continue
    const style = /<w:pStyle\s+w:val="([^"]+)"/.exec(raw)?.[1] ?? ''
    const head = /(?:heading|标题)\s*(\d)/i.exec(style) ?? /^(\d)$/.exec(style)
    if (head) lines.push(`${'#'.repeat(Math.min(6, Number(head[1]) || 1))} ${text}`)
    else if (/<w:numPr/.test(raw)) lines.push(`- ${text}`)
    else lines.push(text)
  }
  if (!lines.length) {
    return { ok: true, kind: 'md', label: name.replace(/\.docx$/i, ''), content: '', parsed: false, warnings: ['文档里没有可提取的段落文本'] }
  }
  return {
    ok: true,
    kind: 'md',
    label: name.replace(/\.docx$/i, ''),
    content: lines.join('\n\n'),
    parsed: true,
    warnings: ['仅保留段落与标题结构；字号、颜色、图片、表格样式未保留']
  }
}

/** xlsx：sharedStrings + workbook 表名 + 每个 worksheet 的单元格（含公式 {f,v}） */
async function parseXlsx(buf: Buffer, name: string): Promise<OfficeImport> {
  const zip = await JSZip.loadAsync(buf)
  const shared: string[] = []
  const sharedFile = zip.file('xl/sharedStrings.xml')
  if (sharedFile) {
    const xml = await sharedFile.async('string')
    for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(stripTags(m[1]))
  }
  const names: string[] = []
  const wb = zip.file('xl/workbook.xml')
  if (wb) {
    const xml = await wb.async('string')
    for (const m of xml.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)) names.push(m[1].replace(/&amp;/g, '&'))
  }
  const sheetFiles = Object.keys(zip.files)
    .filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/.test(p))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0))
  const book: SheetBook = { sheets: [] }
  for (const [index, path] of sheetFiles.entries()) {
    const xml = await zip.file(path)!.async('string')
    const cells: Record<string, SheetCell> = {}
    let rows = 0
    let cols = 0
    for (const cm of xml.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cm[1]
      const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1]
      if (!ref) continue
      const type = /t="([^"]+)"/.exec(attrs)?.[1] ?? ''
      const f = /<f>([\s\S]*?)<\/f>/.exec(cm[2])?.[1]
      const vRaw = /<v>([\s\S]*?)<\/v>/.exec(cm[2])?.[1] ?? ''
      const inline = /<is>([\s\S]*?)<\/is>/.exec(cm[2])?.[1]
      let value: SheetCell | null = null
      if (f) {
        value = { f: `=${stripTags(f)}`, v: vRaw ? (Number.isFinite(Number(vRaw)) ? Number(vRaw) : stripTags(vRaw)) : undefined }
      } else if (type === 's') {
        value = shared[Number(vRaw)] ?? ''
      } else if (inline) {
        value = stripTags(inline)
      } else if (vRaw !== '') {
        value = Number.isFinite(Number(vRaw)) ? Number(vRaw) : vRaw
      }
      if (value === null) continue
      cells[ref] = value
      const row = Number(/\d+/.exec(ref)?.[0] ?? 1)
      const col = ref.replace(/\d+/g, '')
      const colIdx = col.split('').reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0)
      rows = Math.max(rows, row)
      cols = Math.max(cols, colIdx)
    }
    book.sheets.push({
      name: (names[index] ?? `Sheet${index + 1}`).slice(0, 28),
      rows: Math.max(10, rows),
      cols: Math.max(5, cols),
      cells
    })
  }
  if (!book.sheets.length) {
    return { ok: false, kind: 'file', label: name, parsed: false, warnings: [], detail: 'xlsx 里没有工作表' }
  }
  return {
    ok: true,
    kind: 'sheet',
    label: name.replace(/\.xlsx$/i, ''),
    content: serializeSheetBook(book),
    parsed: true,
    warnings: ['仅保留单元格值、公式与表名；样式、合并单元格、图表未保留']
  }
}

/** pptx：按 slideN.xml 提取文本框，第一段当标题、其余当要点 */
async function parsePptx(buf: Buffer, name: string): Promise<OfficeImport> {
  const zip = await JSZip.loadAsync(buf)
  const slides = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0))
  if (!slides.length) return { ok: false, kind: 'file', label: name, parsed: false, warnings: [], detail: 'pptx 里没有幻灯片' }
  const deck: Deck = { slides: [] }
  for (const path of slides.slice(0, 60)) {
    const xml = await zip.file(path)!.async('string')
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)]
      .map((m) => m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim())
      .filter(Boolean)
    deck.slides.push({
      layout: deck.slides.length === 0 ? 'title' : 'content',
      title: texts[0] ?? `第 ${deck.slides.length + 1} 页`,
      bullets: texts.slice(1, 9)
    })
  }
  return {
    ok: true,
    kind: 'slide',
    label: name.replace(/\.pptx$/i, ''),
    content: serializeDeck(deck),
    parsed: true,
    warnings: ['仅保留每页的文本框顺序；版式、图片、动画、备注未保留']
  }
}

export async function importOfficeBuffer(buf: Buffer, name: string): Promise<OfficeImport> {
  const ext = extname(name).toLowerCase()
  try {
    if (ext === '.md' || ext === '.markdown') {
      return { ok: true, kind: 'md', label: name.replace(/\.(md|markdown)$/i, ''), content: decode(buf), parsed: true, warnings: [] }
    }
    if (ext === '.docx') return await parseDocx(buf, name)
    if (ext === '.xlsx') return await parseXlsx(buf, name)
    if (ext === '.pptx') return await parsePptx(buf, name)
    return { ok: false, kind: 'file', label: name, parsed: false, warnings: [], detail: `不解析 ${ext || '无扩展名'}，按原文件保留` }
  } catch (err) {
    return { ok: false, kind: 'file', label: name, parsed: false, warnings: [], detail: `解析失败：${(err as Error).message}` }
  }
}

export { colName }
