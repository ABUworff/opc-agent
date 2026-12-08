import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, DragEvent, KeyboardEvent } from 'react'
import {
  applySlideOps,
  createHistory,
  parseDeck,
  popHistory,
  pushHistory,
  revOf,
  serializeDeck,
  undoDepth,
  type Deck
} from '../../../shared/officeops'

/**
 * 共享 Deck 编辑器（P2-8）。
 * - 所有写入都走 applySlideOps（与 Agent 工具同一份实现）。
 * - 逐页就地编辑标题/正文；增删页；拖动页头排序（排序也走 moveSlide op）。
 * - 本地立即反映，350ms 防抖后 onUpdate 持久化；外部写入按 rev/lastWrite 提示冲突。
 * - 撤销栈 >= 20 步；只渲染卡片正文，外壳由 DocPane 负责。
 */

export type DeckEditorProps = {
  content?: string
  onUpdate: (patch: { content: string }) => void
}

const DEBOUNCE_MS = 350
const HISTORY_LIMIT = 50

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

export function DeckEditor({ content, onUpdate }: DeckEditorProps): JSX.Element {
  const initial = parseDeck(content)
  const [deck, setDeck] = useState<Deck>(initial)
  const [conflict, setConflict] = useState<Deck | null>(null)
  const [error, setError] = useState('')
  const [depth, setDepth] = useState(0)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  // 正文逐键草稿：受控值是过滤后的 bullets，直接回写会把刚敲的回车/空行吞掉
  const [bodyDrafts, setBodyDrafts] = useState<Record<number, string>>({})

  const deckRef = useRef<Deck>(initial)
  const contentRef = useRef(content ?? '')
  const onUpdateRef = useRef(onUpdate)
  const lastSentRef = useRef(serializeDeck(initial))
  // 与持久化对齐的 rev（非本地写后的 rev），冲突检测只认它
  const baseRevRef = useRef(revOf(initial))
  const dirtyRef = useRef(false)
  const timerRef = useRef<number | undefined>(undefined)
  const historyRef = useRef(createHistory(HISTORY_LIMIT))
  const editingRef = useRef<number | null>(null)
  const errorTimerRef = useRef<number | undefined>(undefined)
  onUpdateRef.current = onUpdate

  const fail = useCallback((message: string) => {
    setError(message)
    if (errorTimerRef.current !== undefined) window.clearTimeout(errorTimerRef.current)
    errorTimerRef.current = window.setTimeout(() => setError(''), 4000)
  }, [])

  const flush = useCallback(() => {
    timerRef.current = undefined
    const local = deckRef.current
    const latest = parseDeck(contentRef.current)
    // 只比版本号：任何更高 rev 都视为外部写入（Agent 或另一窗口），本地未保存修改绝不覆盖
    if (revOf(latest) > baseRevRef.current) {
      setConflict(latest)
      return
    }
    const out = serializeDeck(local)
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
    (next: Deck, immediate = false) => {
      deckRef.current = next
      setDeck(next)
      dirtyRef.current = true
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      if (immediate) flush()
      else timerRef.current = window.setTimeout(() => flush(), DEBOUNCE_MS)
    },
    [flush]
  )

  const applyOps = useCallback(
    (ops: Array<Record<string, unknown>>): Deck | null => {
      const before = deckRef.current
      const result = applySlideOps(before, ops, { by: 'user', expectedRev: revOf(before) })
      if (!result.ok) {
        if (result.conflict) setConflict(parseDeck(contentRef.current))
        else fail(result.errors[0]?.message ?? '编辑失败')
        return null
      }
      if (!result.changed) return result.model
      commit(result.model)
      return result.model
    },
    [commit, fail]
  )

  useEffect(() => {
    contentRef.current = content ?? ''
    const incoming = parseDeck(content)
    const incomingText = serializeDeck(incoming)
    if (incomingText === serializeDeck(deckRef.current)) return
    if (incomingText === lastSentRef.current) return
    if (!dirtyRef.current) {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      deckRef.current = incoming
      setDeck(incoming)
      lastSentRef.current = incomingText
      baseRevRef.current = revOf(incoming)
      historyRef.current = createHistory(HISTORY_LIMIT)
      setDepth(0)
      setConflict(null)
      editingRef.current = null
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
        const latest = parseDeck(contentRef.current)
        const out = serializeDeck(deckRef.current)
        if (dirtyRef.current && revOf(latest) <= baseRevRef.current && out !== lastSentRef.current) {
          onUpdateRef.current({ content: out })
        }
      }
    },
    []
  )

  const beginEdit = (index: number): void => {
    if (editingRef.current === index) return
    editingRef.current = index
    pushHistory(historyRef.current, serializeDeck(deckRef.current))
    setDepth(undoDepth(historyRef.current))
  }

  const updateSlide = (index: number, patch: Record<string, unknown>): void => {
    applyOps([{ op: 'updateSlide', index, patch }])
  }

  const addPage = (): void => {
    applyOps([{ op: 'addPage' }])
  }

  const removePage = (index: number): void => {
    applyOps([{ op: 'removeSlide', index }])
    editingRef.current = null
  }

  const undo = (): void => {
    const previous = popHistory(historyRef.current)
    if (previous === undefined) return
    setDepth(undoDepth(historyRef.current))
    const restored = parseDeck(previous)
    restored.rev = revOf(deckRef.current) + 1
    restored.lastWrite = { by: 'user', at: Date.now() }
    editingRef.current = null
    commit(restored, true)
  }

  const adoptLatest = (): void => {
    if (!conflict) return
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    const next = parseDeck(conflict)
    deckRef.current = next
    setDeck(next)
    lastSentRef.current = serializeDeck(next)
    baseRevRef.current = revOf(next)
    dirtyRef.current = false
    historyRef.current = createHistory(HISTORY_LIMIT)
    setDepth(0)
    setConflict(null)
    editingRef.current = null
  }

  const forceLocal = (): void => {
    if (!conflict) return
    const forced: Deck = {
      ...deckRef.current,
      rev: revOf(conflict) + 1,
      lastWrite: { by: 'user', at: Date.now() }
    }
    baseRevRef.current = revOf(conflict) + 1
    setConflict(null)
    editingRef.current = null
    commit(forced, true)
  }

  const onRootKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      undo()
    }
  }

  const dropOn = (to: number, fallback?: number): void => {
    const from = dragIndex ?? fallback ?? null
    setDragIndex(null)
    if (from === null || !Number.isInteger(from) || from < 0 || from === to) return
    applyOps([{ op: 'moveSlide', index: from, to }])
  }

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 4, outline: 'none' }}
      tabIndex={0}
      onKeyDown={onRootKeyDown}
      onPointerDown={(event) => {
        if (event.button === 0) event.stopPropagation()
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          editingRef.current = null
          flush()
        }
      }}
    >
      <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
        <span style={{ fontSize: 11, opacity: 0.7 }}>{String(deck.slides.length)} 页</span>
        <span style={{ flex: 1 }} />
        <button style={button} onClick={addPage}>
          ＋页
        </button>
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

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, overflow: 'auto', maxHeight: 420 }}>
        {deck.slides.map((slide, index) => (
          <section
            key={index}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event: DragEvent<HTMLElement>) => {
              event.preventDefault()
              const raw = event.dataTransfer.getData('text/plain')
              dropOn(index, raw === '' ? undefined : Number(raw))
            }}
            style={{
              border: dragIndex === index ? '1px dashed var(--user)' : '1px solid var(--line)',
              borderRadius: 6,
              padding: '5px 7px',
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
              background: 'transparent'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              <span
                draggable
                title="拖动排序"
                onDragStart={(event: DragEvent<HTMLSpanElement>) => {
                  event.dataTransfer.effectAllowed = 'move'
                  event.dataTransfer.setData('text/plain', String(index))
                  setDragIndex(index)
                }}
                onDragEnd={() => setDragIndex(null)}
                style={{ cursor: 'grab', opacity: 0.55, fontSize: 12, userSelect: 'none' }}
              >
                ⠿
              </span>
              <span style={{ fontSize: 10, opacity: 0.55 }}>第 {String(index + 1)} 页</span>
              <span style={{ flex: 1 }} />
              <button
                style={{ ...button, opacity: deck.slides.length <= 1 ? 0.4 : 1, padding: '0 5px' }}
                disabled={deck.slides.length <= 1}
                title="删除本页"
                onClick={() => removePage(index)}
              >
                ×
              </button>
            </div>
            <input
              value={slide.title}
              placeholder="标题"
              onFocus={() => beginEdit(index)}
              onChange={(event) => updateSlide(index, { title: event.target.value })}
              onPointerDown={(event) => {
                if (event.button === 0) event.stopPropagation()
              }}
              style={{
                border: 0,
                borderBottom: '1px solid var(--line)',
                background: 'transparent',
                color: 'var(--text)',
                font: '600 13px var(--ui, system-ui, sans-serif)',
                padding: '2px 1px',
                outline: 'none'
              }}
            />
            <textarea
              value={bodyDrafts[index] ?? slide.bullets.join('\n')}
              placeholder="正文（每行一条）"
              rows={3}
              onFocus={() => beginEdit(index)}
              onChange={(event) => {
                const value = event.target.value
                setBodyDrafts((prev) => ({ ...prev, [index]: value }))
              }}
              onBlur={() => {
                const draft = bodyDrafts[index]
                if (draft === undefined) return
                setBodyDrafts((prev) => {
                  const next = { ...prev }
                  delete next[index]
                  return next
                })
                updateSlide(index, { bullets: draft.split(/\r?\n/).filter((line) => line.trim() !== '') })
              }}
              onPointerDown={(event) => {
                if (event.button === 0) event.stopPropagation()
              }}
              style={{
                border: '1px solid var(--line)',
                borderRadius: 4,
                background: 'transparent',
                color: 'var(--text)',
                font: '11px var(--ui, system-ui, sans-serif)',
                padding: '3px 5px',
                resize: 'vertical',
                outline: 'none'
              }}
            />
          </section>
        ))}
      </div>
    </div>
  )
}
