import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent } from 'react'
import {
  applySheetOps,
  colName,
  createHistory,
  parseSheetBook,
  popHistory,
  pushHistory,
  revOf,
  serializeSheetBook,
  undoDepth,
  type SheetBook,
  type SheetCell
} from '../../../shared/officeops'

/**
 * 共享 Sheet 网格（P2-8）。
 * - 所有写入都走 applySheetOps（与 Agent 工具同一份实现），UI 不自己拼 JSON。
 * - 本地立即反映，350ms 防抖后 onUpdate 持久化到 canvas 节点。
 * - 外部（Agent/另一窗口）改了同一张卡：按 rev + lastWrite 检测冲突，不静默覆盖。
 * - 撤销栈 >= 20 步（createHistory 下限 20）。
 * 只渲染卡片正文，卡片外壳/拖拽仍由 DocPane 负责。
 */

export type SheetGridProps = {
  content?: string
  onUpdate: (patch: { content: string }) => void
}

const DEBOUNCE_MS = 350
const MAX_ROWS = 100
const MAX_COLS = 20
const HISTORY_LIMIT = 50

const cellText = (value: SheetCell | undefined): string => {
  if (value === undefined || value === null) return ''
  if (typeof value === 'object') return value.f || String(value.v ?? '')
  return String(value)
}

const a1 = (r: number, c: number): string => colName(c) + String(r + 1)

const inRange = (range: { r1: number; c1: number; r2: number; c2: number } | null, r: number, c: number): boolean =>
  !!range && r >= range.r1 && r <= range.r2 && c >= range.c1 && c <= range.c2

const button: CSSProperties = {
  border: '1px solid var(--line)',
  background: 'transparent',
  color: 'var(--text)',
  borderRadius: 5,
  fontSize: 11,
  padding: '2px 7px',
  cursor: 'pointer',
  lineHeight: '16px'
}

export function SheetGrid({ content, onUpdate }: SheetGridProps): JSX.Element {
  const initial = parseSheetBook(content)
  const [model, setModel] = useState<SheetBook>(initial)
  const [active, setActive] = useState(0)
  const [range, setRange] = useState<{ r1: number; c1: number; r2: number; c2: number } | null>(null)
  const [editing, setEditing] = useState<{ r: number; c: number } | null>(null)
  const [draft, setDraft] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [conflict, setConflict] = useState<SheetBook | null>(null)
  const [error, setError] = useState('')
  const [depth, setDepth] = useState(0)

  const modelRef = useRef<SheetBook>(initial)
  const contentRef = useRef(content ?? '')
  const onUpdateRef = useRef(onUpdate)
  const lastSentRef = useRef(serializeSheetBook(initial))
  // 最后一次与持久化对齐的 rev（不是本地写后的 rev）。冲突判断必须拿外部 rev 与它比，
  // 否则本地 rev 恒高于持久化，永远检测不到 Agent/另一窗口的写入。
  const baseRevRef = useRef(revOf(initial))
  const dirtyRef = useRef(false)
  const timerRef = useRef<number | undefined>(undefined)
  const historyRef = useRef(createHistory(HISTORY_LIMIT))
  const errorTimerRef = useRef<number | undefined>(undefined)
  onUpdateRef.current = onUpdate

  const fail = useCallback((message: string) => {
    setError(message)
    if (errorTimerRef.current !== undefined) window.clearTimeout(errorTimerRef.current)
    errorTimerRef.current = window.setTimeout(() => setError(''), 4000)
  }, [])

  const flush = useCallback(() => {
    timerRef.current = undefined
    const local = modelRef.current
    const latest = parseSheetBook(contentRef.current)
    // 只比版本号：任何更高 rev 都视为外部写入（Agent 或另一窗口），本地未保存修改绝不覆盖
    if (revOf(latest) > baseRevRef.current) {
      setConflict(latest)
      return
    }
    const out = serializeSheetBook(local)
    if (out === lastSentRef.current) {
      dirtyRef.current = false
      return
    }
    lastSentRef.current = out
    baseRevRef.current = revOf(local)
    dirtyRef.current = false
    onUpdateRef.current({ content: out })
  }, [])

  const commit = useCallback(
    (next: SheetBook, immediate = false) => {
      modelRef.current = next
      setModel(next)
      dirtyRef.current = true
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      if (immediate) flush()
      else timerRef.current = window.setTimeout(() => flush(), DEBOUNCE_MS)
    },
    [flush]
  )

  const applyOps = useCallback(
    (ops: Array<Record<string, unknown>>): SheetBook | null => {
      const before = modelRef.current
      const result = applySheetOps(before, ops, { by: 'user', expectedRev: revOf(before) })
      if (!result.ok) {
        if (result.conflict) setConflict(parseSheetBook(contentRef.current))
        else fail(result.errors[0]?.message ?? '编辑失败')
        return null
      }
      if (!result.changed) return result.model
      pushHistory(historyRef.current, serializeSheetBook(before))
      setDepth(undoDepth(historyRef.current))
      commit(result.model)
      return result.model
    },
    [commit, fail]
  )

  /** 外部内容变化：自己的回声忽略；无本地改动就采纳；有改动则按 rev 提示冲突 */
  useEffect(() => {
    contentRef.current = content ?? ''
    const incoming = parseSheetBook(content)
    const incomingText = serializeSheetBook(incoming)
    if (incomingText === serializeSheetBook(modelRef.current)) return
    if (incomingText === lastSentRef.current) return
    if (!dirtyRef.current) {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      modelRef.current = incoming
      setModel(incoming)
      lastSentRef.current = incomingText
      baseRevRef.current = revOf(incoming)
      historyRef.current = createHistory(HISTORY_LIMIT)
      setDepth(0)
      setConflict(null)
      setEditing(null)
      setRange(null)
      setActive((index) => Math.min(index, incoming.sheets.length - 1))
      return
    }
    if (revOf(incoming) > baseRevRef.current) setConflict(incoming)
  }, [content])

  useEffect(
    () => () => {
      if (errorTimerRef.current !== undefined) window.clearTimeout(errorTimerRef.current)
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current)
        // 卸载前把未落盘的本地修改冲刷掉；若外部 rev 已更高则宁可丢本地也不覆盖对方
        const latest = parseSheetBook(contentRef.current)
        const out = serializeSheetBook(modelRef.current)
        if (dirtyRef.current && revOf(latest) <= baseRevRef.current && out !== lastSentRef.current) {
          onUpdateRef.current({ content: out })
        }
      }
    },
    []
  )

  const sheet = model.sheets[Math.min(active, model.sheets.length - 1)] ?? model.sheets[0]
  const shownRows = Math.min(Math.max(sheet.rows, 1), MAX_ROWS)
  const shownCols = Math.min(Math.max(sheet.cols, 1), MAX_COLS)

  const startEdit = (r: number, c: number, seed?: string): void => {
    if (r < 0 || c < 0 || r >= sheet.rows || c >= sheet.cols) return
    setRange({ r1: r, c1: c, r2: r, c2: c })
    setEditing({ r, c })
    setDraft(seed ?? cellText(sheet.cells[a1(r, c)]))
  }

  const commitEdit = (): void => {
    if (!editing) return
    const { r, c } = editing
    const value = draft
    setEditing(null)
    if (value === cellText(sheet.cells[a1(r, c)])) return
    // 以 = 开头按公式保存（与 Agent 的 setCell formula 语义一致），否则按普通值
    const formula = value.startsWith('=') ? value : undefined
    applyOps([
      {
        op: 'setCell',
        sheet: sheet.name,
        a1: a1(r, c),
        value: formula ? undefined : value,
        ...(formula ? { formula } : {})
      }
    ])
  }

  const clearRange = (): void => {
    if (!range) return
    const height = Math.min(range.r2 - range.r1 + 1, 200)
    const width = Math.min(range.c2 - range.c1 + 1, 30)
    const values: string[][] = []
    for (let r = 0; r < height; r += 1) values.push(new Array<string>(width).fill(''))
    applyOps([{ op: 'setRange', sheet: sheet.name, a1: a1(range.r1, range.c1), values }])
  }

  const undo = (): void => {
    const previous = popHistory(historyRef.current)
    if (previous === undefined) return
    setDepth(undoDepth(historyRef.current))
    const restored = parseSheetBook(previous)
    restored.rev = revOf(modelRef.current) + 1
    restored.lastWrite = { by: 'user', at: Date.now() }
    commit(restored, true)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      undo()
      return
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && range) {
      event.preventDefault()
      clearRange()
      return
    }
    if (event.key === 'Enter' && range) {
      event.preventDefault()
      startEdit(range.r1, range.c1)
      return
    }
    if (event.key.length === 1 && range && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      startEdit(range.r1, range.c1, event.key)
    }
  }

  const adoptLatest = (): void => {
    if (!conflict) return
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    const next = parseSheetBook(conflict)
    modelRef.current = next
    setModel(next)
    lastSentRef.current = serializeSheetBook(next)
    baseRevRef.current = revOf(next)
    dirtyRef.current = false
    historyRef.current = createHistory(HISTORY_LIMIT)
    setDepth(0)
    setConflict(null)
    setActive((index) => Math.min(index, next.sheets.length - 1))
  }

  const forceLocal = (): void => {
    if (!conflict) return
    const forced: SheetBook = {
      ...modelRef.current,
      rev: revOf(conflict) + 1,
      lastWrite: { by: 'user', at: Date.now() }
    }
    baseRevRef.current = revOf(conflict) + 1
    setConflict(null)
    commit(forced, true)
  }

  const addPage = (): void => {
    const next = applyOps([{ op: 'addPage', sheet: sheet.name, rows: 20 }])
    if (next) setRange(null)
  }

  const addSheet = (): void => {
    const next = applyOps([{ op: 'addSheet', name: 'Sheet' + String(model.sheets.length + 1) }])
    if (next) {
      setActive(next.sheets.length - 1)
      setRange(null)
      setRenaming(false)
    }
  }

  const removeSheet = (): void => {
    const next = applyOps([{ op: 'removeSheet', sheet: sheet.name }])
    if (next) {
      setActive(Math.min(active, next.sheets.length - 1))
      setRange(null)
    }
  }

  const startRename = (): void => {
    setNameDraft(sheet.name)
    setRenaming(true)
  }

  const commitRename = (): void => {
    const next = applyOps([{ op: 'renameSheet', sheet: sheet.name, to: nameDraft }])
    if (next) setRenaming(false)
  }

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 4, outline: 'none' }}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerDown={(event) => {
        if (event.button === 0) event.stopPropagation()
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) flush()
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
        {model.sheets.map((item, index) => (
          <button
            key={item.name + String(index)}
            style={{
              ...button,
              borderColor: index === active ? 'var(--user)' : 'var(--line)',
              color: index === active ? 'var(--user)' : 'var(--text)',
              fontWeight: index === active ? 600 : 400
            }}
            onClick={() => {
              setActive(index)
              setRange(null)
              setEditing(null)
            }}
          >
            {item.name}
          </button>
        ))}
        <button style={button} title="新增工作表" onClick={addSheet}>
          ＋表
        </button>
        {renaming ? (
          <>
            <input
              autoFocus
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitRename()
                if (event.key === 'Escape') setRenaming(false)
              }}
              style={{ ...button, width: 90, cursor: 'text' }}
            />
            <button style={button} onClick={commitRename}>
              确定
            </button>
          </>
        ) : (
          <button style={button} title="重命名当前工作表" onClick={startRename}>
            重命名
          </button>
        )}
        <button style={{ ...button, opacity: model.sheets.length <= 1 ? 0.4 : 1 }} disabled={model.sheets.length <= 1} onClick={removeSheet}>
          删表
        </button>
        <button style={button} title="给当前表追加 20 行（走 addPage op）" onClick={addPage}>
          ＋20 行
        </button>
        <span style={{ flex: 1 }} />
        <button style={{ ...button, opacity: depth ? 1 : 0.4 }} disabled={!depth} title="撤销（Ctrl+Z）" onClick={undo}>
          撤销 {depth ? '(' + String(depth) + ')' : ''}
        </button>
      </div>

      {conflict && (
        <div
          style={{
            display: 'flex',
            gap: 6,
            alignItems: 'center',
            flexWrap: 'wrap',
            border: '1px solid rgba(181, 118, 31, 0.5)',
            background: 'rgba(181, 118, 31, 0.1)',
            borderRadius: 5,
            padding: '4px 6px',
            fontSize: 11,
            color: 'var(--text)'
          }}
        >
          <span>
            检测到其他端写入（rev {String(revOf(conflict))}，{conflict.lastWrite?.by === 'agent' ? 'Agent' : '其他窗口'}）。本地有未保存修改，已拒绝覆盖。
          </span>
          <button style={button} onClick={adoptLatest}>
            载入最新
          </button>
          <button style={{ ...button, borderColor: 'var(--user)', color: 'var(--user)' }} onClick={forceLocal}>
            以我的为准
          </button>
        </div>
      )}

      {error && <div style={{ fontSize: 11, color: '#c0392b' }}>{error}</div>}

      <div style={{ overflow: 'auto', maxHeight: 340 }}>
        <table style={{ borderCollapse: 'collapse', fontSize: 11, color: 'var(--text)' }}>
          <thead>
            <tr>
              <th style={{ width: 26, border: '1px solid var(--line)', background: 'rgba(0,0,0,0.04)' }} />
              {Array.from({ length: shownCols }, (_, c) => (
                <th
                  key={c}
                  title={'选中第 ' + colName(c) + ' 列'}
                  onClick={() => setRange({ r1: 0, c1: c, r2: sheet.rows - 1, c2: c })}
                  style={{
                    minWidth: 56,
                    border: '1px solid var(--line)',
                    background: inRange(range, 0, c) ? 'rgba(15,157,99,0.18)' : 'rgba(0,0,0,0.04)',
                    fontWeight: 600,
                    cursor: 'pointer',
                    padding: '2px 4px'
                  }}
                >
                  {colName(c)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: shownRows }, (_, r) => (
              <tr key={r}>
                <th
                  title={'选中第 ' + String(r + 1) + ' 行'}
                  onClick={() => setRange({ r1: r, c1: 0, r2: r, c2: sheet.cols - 1 })}
                  style={{
                    border: '1px solid var(--line)',
                    background: inRange(range, r, 0) ? 'rgba(15,157,99,0.18)' : 'rgba(0,0,0,0.04)',
                    fontWeight: 600,
                    cursor: 'pointer',
                    padding: '2px 4px'
                  }}
                >
                  {r + 1}
                </th>
                {Array.from({ length: shownCols }, (_, c) => {
                  const key = a1(r, c)
                  const selected = inRange(range, r, c)
                  const isEditing = editing?.r === r && editing?.c === c
                  return (
                    <td
                      key={c}
                      onDoubleClick={() => startEdit(r, c)}
                      style={{
                        minWidth: 56,
                        maxWidth: 220,
                        height: 22,
                        border: '1px solid var(--line)',
                        background: selected ? 'rgba(15,157,99,0.12)' : 'transparent',
                        padding: 0,
                        overflow: 'hidden',
                        whiteSpace: 'nowrap',
                        textOverflow: 'ellipsis'
                      }}
                    >
                      {isEditing ? (
                        <input
                          autoFocus
                          value={draft}
                          onChange={(event) => setDraft(event.target.value)}
                          onBlur={commitEdit}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') commitEdit()
                            if (event.key === 'Escape') setEditing(null)
                          }}
                          style={{
                            width: '100%',
                            minWidth: 56,
                            border: 0,
                            background: 'transparent',
                            color: 'var(--text)',
                            padding: '3px 5px',
                            font: '11px var(--ui, system-ui, sans-serif)',
                            outline: '1.5px solid var(--user)'
                          }}
                        />
                      ) : (
                        <div
                          onClick={() => setRange({ r1: r, c1: c, r2: r, c2: c })}
                          style={{ padding: '3px 5px', minHeight: 14, cursor: 'cell' }}
                        >
                          {cellText(sheet.cells[key])}
                        </div>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(sheet.rows > shownRows || sheet.cols > shownCols) && (
        <div style={{ fontSize: 10, opacity: 0.6 }}>
          仅显示前 {String(shownRows)} 行 × {String(shownCols)} 列（实际 {String(sheet.rows)} × {String(sheet.cols)}）
        </div>
      )}
    </div>
  )
}
