import type { TestResult } from './types'
import {
  addSheet,
  applySheetOps,
  applySlideOps,
  canUndo,
  createHistory,
  emptyDeck,
  emptySheetBook,
  getSheet,
  parseDeck,
  parseSheetBook,
  popHistory,
  pushHistory,
  serializeDeck,
  serializeSheetBook,
  undoDepth
} from '../../shared/officeops'

export type OfficeTestResult = TestResult[] & {
  pass: number
  total: number
  failed: number
  results: TestResult[]
}

const cell = (book: ReturnType<typeof parseSheetBook>, sheet: string, a1: string): unknown => {
  const s = getSheet(book, sheet)
  return s.cells[a1]
}

export async function runOfficeTests(): Promise<OfficeTestResult> {
  const results: TestResult[] = []
  const ok = (name: string, pass: boolean, detail: string): void => {
    results.push({ name, pass, detail })
  }

  /* ---------------- applySheetOps：全部 op ---------------- */

  const empty = parseSheetBook('')
  const r1 = applySheetOps(empty, [{ op: 'setCell', sheet: 'Sheet1', a1: 'B2', value: '42' }], {
    by: 'user',
    at: 1000
  })
  ok(
    'sheet setCell：数字字符串归一为 number，rev/lastWrite 前进',
    r1.ok && r1.rev === 1 && r1.lastWrite?.by === 'user' && r1.lastWrite?.at === 1000 && cell(r1.model, 'Sheet1', 'B2') === 42,
    JSON.stringify({ ok: r1.ok, rev: r1.rev, lastWrite: r1.lastWrite, b2: cell(r1.model, 'Sheet1', 'B2') })
  )

  const r2 = applySheetOps(r1.content, [
    { op: 'setCell', sheet: 'Sheet1', a1: 'C3', value: 1, formula: 'A1+1' }
  ])
  ok(
    'sheet setCell：formula 存 { f: "=A1+1", v: 1 }',
    r2.ok && JSON.stringify(cell(r2.model, 'Sheet1', 'C3')) === JSON.stringify({ f: '=A1+1', v: 1 }),
    JSON.stringify(cell(r2.model, 'Sheet1', 'C3'))
  )

  const badRange = applySheetOps(empty, [{ op: 'setCell', sheet: 'Sheet1', a1: 'A2001', value: 1 }])
  ok(
    'sheet setCell：越界 A2001 被拒且原子回滚（rev 仍 0）',
    !badRange.ok && badRange.errors[0]?.message.includes('越界') && badRange.rev === 0,
    JSON.stringify(badRange.errors)
  )

  const badA1 = applySheetOps(empty, [{ op: 'setCell', sheet: 'Sheet1', a1: '1A', value: 1 }])
  ok(
    'sheet setCell：非法地址 1A 被拒',
    !badA1.ok && badA1.errors[0]?.message.includes('不合法'),
    JSON.stringify(badA1.errors)
  )

  const r3 = applySheetOps(empty, [
    { op: 'setRange', sheet: 'Sheet1', a1: 'A1', values: [[1, 2], [3, 4]] }
  ])
  ok(
    'sheet setRange：2x2 写入 A1:D? 正确',
    r3.ok &&
      cell(r3.model, 'Sheet1', 'A1') === 1 &&
      cell(r3.model, 'Sheet1', 'B1') === 2 &&
      cell(r3.model, 'Sheet1', 'A2') === 3 &&
      cell(r3.model, 'Sheet1', 'B2') === 4 &&
      r3.effects[0]?.op === 'setRange' &&
      r3.effects[0]?.rows === 2 &&
      r3.effects[0]?.cols === 2,
    JSON.stringify(r3.effects)
  )

  const r4 = applySheetOps(empty, [{ op: 'addSheet', name: 'Data' }, { op: 'addSheet', name: 'Data' }])
  ok(
    'sheet addSheet：重名自动后缀 Data-2',
    r4.ok && r4.model.sheets.length === 3 && r4.model.sheets[1].name === 'Data' && r4.model.sheets[2].name === 'Data-2',
    r4.model.sheets.map((s) => s.name).join(',')
  )

  const r5 = applySheetOps(r4.content, [
    { op: 'renameSheet', sheet: 'Sheet1', to: '数据' },
    { op: 'removeSheet', sheet: 'Data-2' }
  ])
  ok(
    'sheet renameSheet/removeSheet：改名并删除，剩 2 张',
    r5.ok && r5.model.sheets.length === 2 && r5.model.sheets[0].name === '数据',
    r5.model.sheets.map((s) => s.name).join(',')
  )

  const dup = applySheetOps(r5.content, [{ op: 'renameSheet', sheet: 'Data', to: '数据' }])
  ok(
    'sheet renameSheet：重名被拒',
    !dup.ok && (dup.errors[0]?.message ?? '').includes('表名重复'),
    JSON.stringify(dup.errors)
  )

  const last = applySheetOps(r5.content, [{ op: 'removeSheet', sheet: 'Data' }])
  const last2 = applySheetOps(last.content, [{ op: 'removeSheet', sheet: '数据' }])
  ok(
    'sheet removeSheet：至少保留一张',
    last.ok && !last2.ok && (last2.errors[0]?.message ?? '').includes('至少保留一张'),
    JSON.stringify(last2.errors)
  )

  const page = applySheetOps(empty, [{ op: 'addPage', sheet: 'Sheet1', rows: 20 }])
  ok(
    'sheet addPage：行数 10 → 30',
    page.ok && getSheet(page.model, 'Sheet1').rows === 30 && page.effects[0]?.op === 'addPage',
    JSON.stringify({ rows: getSheet(page.model, 'Sheet1').rows, effects: page.effects })
  )

  const sheetImport = applySheetOps(empty, [{ op: 'import', path: 'x.xlsx' }])
  ok(
    'sheet import：走文件通道，applySheetOps 明确拒绝',
    !sheetImport.ok && sheetImport.errors[0]?.code === 'UNSUPPORTED',
    JSON.stringify(sheetImport.errors)
  )

  const atomic = applySheetOps(empty, [
    { op: 'setCell', sheet: 'Sheet1', a1: 'D4', value: 'x' },
    { op: 'bogusOp' }
  ])
  ok(
    'sheet 原子性：第二个 op 非法时第一个也不生效',
    !atomic.ok && atomic.errors[0]?.code === 'UNKNOWN_OP' && atomic.rev === 0 && cell(atomic.model, 'Sheet1', 'D4') === undefined,
    JSON.stringify({ errors: atomic.errors, d4: cell(atomic.model, 'Sheet1', 'D4') })
  )

  const conflict = applySheetOps(r1.content, [{ op: 'setCell', sheet: 'Sheet1', a1: 'B2', value: 'agent' }], {
    expectedRev: 9
  })
  ok(
    'sheet 冲突：expectedRev 不符返回 BASE_REV_MISMATCH 且不覆盖',
    !conflict.ok &&
      conflict.conflict &&
      conflict.errors[0]?.code === 'BASE_REV_MISMATCH' &&
      cell(conflict.model, 'Sheet1', 'B2') === 42,
    JSON.stringify(conflict.errors)
  )

  const noop = applySheetOps(r1.content, [{ op: 'setCell', sheet: 'Sheet1', a1: 'B2', value: 42 }], {
    by: 'user'
  })
  ok(
    'sheet 无变化：changed=false，rev 不前进',
    noop.ok && !noop.changed && noop.rev === 1 && noop.effects.length === 0,
    JSON.stringify({ ok: noop.ok, changed: noop.changed, rev: noop.rev })
  )

  /* ---------------- 迁移兜底 ---------------- */

  const legacy = parseSheetBook(
    JSON.stringify({
      sheets: [{ name: 'Legacy', rows: [[1, 'x'], [3]] }]
    })
  )
  ok(
    'sheet 迁移：旧 rows[][] 变 cells，rows/cols 补齐',
    cell(legacy, 'Legacy', 'A1') === 1 &&
      cell(legacy, 'Legacy', 'B1') === 'x' &&
      cell(legacy, 'Legacy', 'A2') === 3 &&
      getSheet(legacy, 'Legacy').rows >= 2 &&
      getSheet(legacy, 'Legacy').cols >= 2,
    JSON.stringify(getSheet(legacy, 'Legacy'))
  )

  const broken = parseSheetBook('{oops')
  ok(
    'sheet 迁移：坏 JSON 不崩，退回 TSV 单格',
    broken.sheets.length === 1 && cell(broken, 'Sheet1', 'A1') === '{oops',
    JSON.stringify(broken.sheets[0].cells)
  )

  const filtered = parseSheetBook(
    JSON.stringify({ sheets: [{ name: 'S', cells: { A1: 5, ZZ9999: 1, '!!': 9 } }] })
  )
  ok(
    'sheet 迁移：非法/越界 cell key 被过滤',
    Object.keys(getSheet(filtered, 'S').cells).length === 1 && cell(filtered, 'S', 'A1') === 5,
    JSON.stringify(getSheet(filtered, 'S').cells)
  )

  const missing = parseSheetBook('{}')
  ok(
    'sheet 迁移：缺 sheets 字段补一张空表',
    missing.sheets.length === 1 && missing.sheets[0].rows >= 10 && missing.sheets[0].cols >= 5,
    JSON.stringify(missing.sheets[0])
  )

  let missingMsg = ''
  try {
    getSheet(missing, 'NoSuch')
  } catch (error) {
    missingMsg = error instanceof Error ? error.message : String(error)
  }
  ok('sheet getSheet：不存在时给出 工作表 X 不存在', missingMsg.includes('工作表 NoSuch 不存在'), missingMsg)

  /* ---------------- applySlideOps：全部 op ---------------- */

  const deck0 = parseDeck('')
  const s1 = applySlideOps(deck0, [{ op: 'addSlide', slide: { title: '第二页', bullets: ['a', 'b'] } }], {
    by: 'user',
    at: 2000
  })
  ok(
    'slide addSlide：追加一页并 rev=1',
    s1.ok && s1.model.slides.length === 2 && s1.model.slides[1].title === '第二页' && s1.rev === 1,
    JSON.stringify({ ok: s1.ok, slides: s1.model.slides, rev: s1.rev })
  )

  const s2 = applySlideOps(s1.content, [
    { op: 'updateSlide', index: 1, patch: { title: '改标题', bullets: ['x'], notes: 'n' } }
  ])
  ok(
    'slide updateSlide：title/bullets/notes 生效',
    s2.ok && s2.model.slides[1].title === '改标题' && s2.model.slides[1].bullets[0] === 'x',
    JSON.stringify(s2.model.slides[1])
  )

  const s3 = applySlideOps(s2.content, [{ op: 'updateSlide', index: 0, patch: { html: '<b>x</b>' } }])
  ok(
    'slide updateSlide：任意 HTML 被 POLICY_DENIED 拒绝',
    !s3.ok && s3.errors[0]?.code === 'POLICY_DENIED' && (s3.errors[0]?.message ?? '').includes('不接受任意 HTML'),
    JSON.stringify(s3.errors)
  )

  const s4 = applySlideOps(s2.content, [{ op: 'updateSlide', index: 0, patch: {} }])
  ok(
    'slide updateSlide：没有可改字段时拒绝',
    !s4.ok && (s4.errors[0]?.message ?? '').includes('没有可改字段'),
    JSON.stringify(s4.errors)
  )

  const s5 = applySlideOps(s2.content, [{ op: 'moveSlide', index: 0, to: 1 }])
  ok(
    'slide moveSlide：0→1 顺序正确',
    s5.ok && s5.effects[0]?.op === 'moveSlide' && s5.model.slides[1].title === '新建幻灯片',
    s5.model.slides.map((s) => s.title).join('|')
  )

  const s6 = applySlideOps(s2.content, [{ op: 'moveSlide', index: 0, to: 9 }])
  ok(
    'slide moveSlide：越界被拒（页码越界）',
    !s6.ok && (s6.errors[0]?.message ?? '').includes('页码越界'),
    JSON.stringify(s6.errors)
  )

  const one = applySlideOps(emptyDeck(), [{ op: 'removeSlide', index: 0 }])
  ok(
    'slide removeSlide：至少保留一页',
    !one.ok && (one.errors[0]?.message ?? '').includes('至少保留一页'),
    JSON.stringify(one.errors)
  )

  const s7 = applySlideOps(emptyDeck(), [{ op: 'setNotes', index: 0, notes: 'x'.repeat(2500) }])
  ok(
    'slide setNotes：备注截断到 2000',
    s7.ok && (s7.model.slides[0].notes ?? '').length === 2000,
    String((s7.model.slides[0].notes ?? '').length)
  )

  const s8 = applySlideOps(emptyDeck(), [{ op: 'addPage' }])
  ok(
    'slide addPage：追加第 2 页，标题 第 2 页',
    s8.ok && s8.model.slides.length === 2 && s8.model.slides[1].title === '第 2 页',
    JSON.stringify(s8.model.slides.map((s) => s.title))
  )

  const slideImport = applySlideOps(emptyDeck(), [{ op: 'import', path: 'x.pptx' }])
  ok(
    'slide import：走文件通道，applySlideOps 明确拒绝',
    !slideImport.ok && slideImport.errors[0]?.code === 'UNSUPPORTED',
    JSON.stringify(slideImport.errors)
  )

  const outOfRange = applySlideOps(emptyDeck(), [{ op: 'updateSlide', index: 5, patch: { title: 'x' } }])
  ok(
    'slide updateSlide：越界索引返回 RESOURCE_NOT_FOUND',
    !outOfRange.ok && outOfRange.errors[0]?.code === 'RESOURCE_NOT_FOUND',
    JSON.stringify(outOfRange.errors)
  )

  const legacyDeck = parseDeck(
    JSON.stringify({ slides: [{ title: 'A' }, { body: ['x', 'y'] }] })
  )
  ok(
    'slide 迁移：缺字段/body 数组不崩，body 变 bullets',
    legacyDeck.slides.length === 2 &&
      legacyDeck.slides[0].title === 'A' &&
      legacyDeck.slides[1].bullets.join(',') === 'x,y',
    JSON.stringify(legacyDeck.slides)
  )

  const bodyText = parseDeck(JSON.stringify({ slides: [{ title: 'B', body: 'x\ny' }] }))
  ok(
    'slide 迁移：body 字符串按行拆成 bullets',
    bodyText.slides[0].bullets.length === 2 && bodyText.slides[0].bullets[1] === 'y',
    JSON.stringify(bodyText.slides[0].bullets)
  )

  const textDeck = parseDeck('T\n---\nS\n- a\n- b')
  ok(
    'slide 迁移：Markdown 分页（---）解析出 2 页',
    textDeck.slides.length === 2 && textDeck.slides[0].title === 'T' && textDeck.slides[1].bullets.length === 2,
    JSON.stringify(textDeck.slides)
  )

  /* ---------------- undo 栈 ---------------- */

  const history = createHistory(50)
  for (let i = 0; i < 25; i += 1) pushHistory(history, 'state-' + String(i))
  const popped: string[] = []
  while (canUndo(history)) {
    const value = popHistory(history)
    if (value !== undefined) popped.push(value)
  }
  ok(
    'undo 栈：25 步全部可撤销且顺序为后进先出',
    popped.length === 25 && popped[0] === 'state-24' && popped[24] === 'state-0' && undoDepth(history) === 0,
    JSON.stringify({ depth: popped.length, first: popped[0], last: popped[24] })
  )

  const dedupe = createHistory(50)
  pushHistory(dedupe, 'same')
  pushHistory(dedupe, 'same')
  ok('undo 栈：重复内容不入栈', undoDepth(dedupe) === 1, String(undoDepth(dedupe)))

  const small = createHistory(5)
  for (let i = 0; i < 25; i += 1) pushHistory(small, 's-' + String(i))
  ok(
    'undo 栈：limit 下限 20，溢出丢最旧',
    small.limit === 20 && undoDepth(small) === 20 && small.past[0] === 's-5',
    JSON.stringify({ limit: small.limit, depth: undoDepth(small), first: small.past[0] })
  )

  ok(
    'serialize：sheet/deck 都带稳定 kind 字段',
    JSON.parse(serializeSheetBook(emptySheetBook())).kind === 'sheet' &&
      JSON.parse(serializeDeck(emptyDeck())).kind === 'slide',
    'kind 字段存在'
  )

  const aliased = JSON.parse(serializeDeck(parseDeck(JSON.stringify({ slides: [{ title: 'T', bullets: ['a', 'b'] }] }))))
  ok(
    'serialize：deck 同时写 title/bullets 与 body 别名，读回仍以 bullets 为准',
    Array.isArray(aliased.slides[0].body) &&
      aliased.slides[0].body.join(',') === 'a,b' &&
      parseDeck(JSON.stringify(aliased)).slides[0].bullets.join(',') === 'a,b',
    JSON.stringify(aliased.slides[0])
  )

  const summary = {
    pass: results.filter((item) => item.pass).length,
    total: results.length,
    failed: results.filter((item) => !item.pass).length,
    results
  }
  return Object.assign(results, summary)
}
