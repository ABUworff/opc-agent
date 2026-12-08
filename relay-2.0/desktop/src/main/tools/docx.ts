import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  AlignmentType,
  Document,
  Footer,
  FootnoteReferenceRun,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun
} from 'docx'
import { parse, type HTMLElement } from 'node-html-parser'
import type { BlockRow } from '../core/ledger'

export type ExportInput = {
  blocks: BlockRow[]
  outPath: string
  eventCount: number
  includeSources: boolean
  /** 页面批注，作为附着内容追加在正文之后 */
  annotations?: { url: string; title: string; selector: string; text: string; note: string }[]
}

export type ExportResult = { file: string; sources: number }

const FONT = 'Microsoft YaHei'

function runs(text: string, footnoteCount: number): (TextRun | FootnoteReferenceRun)[] {
  const out: (TextRun | FootnoteReferenceRun)[] = []
  const re = /\[(\d+)\]/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(new TextRun({ text: text.slice(last, m.index), font: FONT, size: 21 }))
    const n = Number(m[1])
    if (n >= 1 && n <= footnoteCount) out.push(new FootnoteReferenceRun(n))
    else out.push(new TextRun({ text: m[0], font: FONT, size: 21 }))
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(new TextRun({ text: text.slice(last), font: FONT, size: 21 }))
  if (!out.length) out.push(new TextRun({ text: '', font: FONT, size: 21 }))
  return out
}

function htmlParagraphs(html: string, footnoteCount: number): Paragraph[] {
  const root = parse(html)
  const out: Paragraph[] = []

  const walk = (node: ReturnType<typeof parse> | HTMLElement): void => {
    for (const child of node.childNodes) {
      const el = child as HTMLElement
      if (!el.rawTagName) {
        const text = (child as unknown as { text?: string }).text?.trim()
        if (text) out.push(new Paragraph({ children: runs(text, footnoteCount) }))
        continue
      }
      const tag = el.rawTagName.toLowerCase()
      if (tag === 'h1') {
        out.push(new Paragraph({ text: el.text, heading: HeadingLevel.HEADING_1 }))
      } else if (tag === 'h2') {
        out.push(new Paragraph({ text: el.text, heading: HeadingLevel.HEADING_2 }))
      } else if (tag === 'h3') {
        out.push(new Paragraph({ text: el.text, heading: HeadingLevel.HEADING_3 }))
      } else if (tag === 'ul' || tag === 'ol') {
        const items = el.childNodes
          .map((n) => n as HTMLElement)
          .filter((n) => n.rawTagName?.toLowerCase() === 'li')
        for (const li of items) {
          out.push(
            new Paragraph({
              children: runs(li.text.trim(), footnoteCount),
              ...(tag === 'ul' ? { bullet: { level: 0 } } : { numbering: { reference: 'sources', level: 0 } })
            })
          )
        }
      } else if (tag === 'blockquote') {
        out.push(
          new Paragraph({
            children: runs(el.text.trim(), footnoteCount),
            indent: { left: 480 },
            border: { left: { style: 'single', size: 8, color: 'D8CBB0', space: 8 } }
          })
        )
      } else if (tag === 'p' || tag === 'div') {
        out.push(new Paragraph({ children: runs(el.text.trim(), footnoteCount) }))
      } else {
        const text = el.text.trim()
        if (text) out.push(new Paragraph({ children: runs(text, footnoteCount) }))
      }
    }
  }

  walk(root)
  return out
}

function collectSources(blocks: BlockRow[]): string[] {
  const sourceBlock = blocks.find((b) => b.blockId === 'blk_05')
  if (!sourceBlock) return []
  const root = parse(sourceBlock.html)
  return root
    .querySelectorAll('li')
    .map((li) => li.text.trim())
    .filter(Boolean)
}

function blockParagraphs(block: BlockRow, footnoteCount: number): Paragraph[] {
  const out: Paragraph[] = []
  switch (block.kind) {
    case 'title':
      out.push(new Paragraph({ text: block.html, heading: HeadingLevel.TITLE, spacing: { after: 120 } }))
      break
    case 'meta':
      out.push(
        new Paragraph({
          children: [new TextRun({ text: block.html, font: FONT, size: 18, color: '6B6F6A', italics: true })],
          spacing: { after: 240 }
        })
      )
      break
    case 'quote': {
      const root = parse(block.html)
      const cite = root.querySelector('cite')
      const body = root.text.replace(cite?.text ?? '', '').trim()
      out.push(
        new Paragraph({
          children: [new TextRun({ text: body, font: FONT, size: 21, italics: true })],
          indent: { left: 480 },
          spacing: { before: 160, after: 60 }
        })
      )
      if (cite) {
        out.push(
          new Paragraph({
            children: [new TextRun({ text: cite.text, font: FONT, size: 18, color: '7A7F79' })],
            indent: { left: 480 },
            spacing: { after: 200 }
          })
        )
      }
      break
    }
    case 'heading':
      out.push(new Paragraph({ text: block.html, heading: HeadingLevel.HEADING_3, spacing: { before: 240 } }))
      break
    case 'p':
      out.push(new Paragraph({ children: runs(block.html, footnoteCount), spacing: { after: 120 } }))
      break
    default:
      out.push(...htmlParagraphs(block.html, footnoteCount))
  }
  return out
}

/** 由账本中的块快照生成 DOCX；来源以真实脚注形式附上 */
export async function exportDocx(input: ExportInput): Promise<ExportResult> {
  const sources = input.includeSources ? collectSources(input.blocks) : []
  const children: Paragraph[] = []

  for (const block of input.blocks) {
    if (block.rev === 0 && !block.html.trim()) continue
    children.push(...blockParagraphs(block, sources.length))
  }

  if (input.annotations?.length) {
    children.push(
      new Paragraph({
        text: '页面批注',
        heading: HeadingLevel.HEADING_3,
        spacing: { before: 360, after: 120 }
      })
    )
    input.annotations.forEach((a, i) => {
      children.push(
        new Paragraph({
          children: [
            new TextRun({ text: `${i + 1}. ${a.note || '（无批注文字）'}`, font: FONT, size: 21, bold: true })
          ],
          spacing: { before: 80, after: 20 }
        })
      )
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: `原文：${a.text || '—'}${a.title ? ` · ${a.title}` : ''}${a.url ? ` · ${a.url}` : ''}`,
              font: FONT,
              size: 18,
              color: '5C645E'
            })
          ],
          spacing: { after: 20 }
        })
      )
      children.push(
        new Paragraph({
          children: [new TextRun({ text: `定位：${a.selector || '—'}`, font: FONT, size: 16, color: '8A918B' })],
          spacing: { after: 80 }
        })
      )
    })
  }

  if (sources.length) {
    children.push(
      new Paragraph({
        text: '来源',
        heading: HeadingLevel.HEADING_3,
        spacing: { before: 360, after: 120 }
      })
    )
    sources.forEach((s, i) => {
      children.push(
        new Paragraph({
          children: [
            new TextRun({ text: `[${i + 1}] ${s}`, font: FONT, size: 18, color: '5C645E' })
          ],
          spacing: { after: 40 }
        })
      )
    })
  }

  const footnotes: Record<number, { children: Paragraph[] }> = {}
  sources.forEach((s, i) => {
    footnotes[i + 1] = {
      children: [new Paragraph({ children: [new TextRun({ text: s, font: FONT, size: 18 })] })]
    }
  })

  const doc = new Document({
    creator: 'Relay',
    title: 'AI 编程工具竞品研究简报',
    description: '由 Relay 事件账本生成',
    numbering: {
      config: [
        {
          reference: 'sources',
          levels: [
            {
              level: 0,
              format: 'decimal',
              text: '%1.',
              alignment: AlignmentType.START,
              style: { paragraph: { indent: { left: 720, hanging: 360 } } }
            }
          ]
        }
      ]
    },
    footnotes: Object.keys(footnotes).length ? footnotes : undefined,
    styles: {
      default: {
        document: { run: { font: FONT, size: 21 } }
      }
    },
    sections: [
      {
        properties: {
          page: { margin: { top: 1000, bottom: 1000, left: 1200, right: 1200 } }
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({
                    text: `Relay · 由事件账本生成 · ${input.eventCount} 条事件 · 导出不等待用户释放锁`,
                    font: FONT,
                    size: 16,
                    color: '8A918B'
                  })
                ]
              })
            ]
          })
        },
        children
      }
    ]
  })

  const buffer = await Packer.toBuffer(doc)
  await mkdir(dirname(input.outPath), { recursive: true })
  await writeFile(input.outPath, buffer)
  return { file: input.outPath, sources: sources.length }
}
