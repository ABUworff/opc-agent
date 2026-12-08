import { useEffect, useRef, useState } from 'react'
import type { RelayCtx } from '../lib/types'

type StepKind = 'tap' | 'drag' | 'connect' | 'glow' | 'select' | 'fold'
type ReadRange = { start: number; end: number; truncated: boolean }
type Step = {
  kind: StepKind
  id?: string
  other?: string
  fromWorld?: { x: number; y: number }
  folded?: number
  read?: ReadRange
  playbackId?: string
}
type CursorState = { x: number; y: number; kind: StepKind; angle?: number; flip?: boolean }
type PlaybackBatch = { total: number; held: number; ready: boolean; acked: boolean }
type EffectState = {
  kind: StepKind
  rect: DOMRect | null
  from?: { x: number; y: number }
  to?: { x: number; y: number }
  marquee?: boolean
}

const MAX_STEPS = 12
const STEP_MS = 140
const TAIL_MS = 900

const nodeElement = (id: string): HTMLElement | null =>
  (document.querySelector(`.cv-node[data-id="${CSS.escape(id)}"]`) ??
    document.querySelector(`.block[data-id="${CSS.escape(id)}"]`)) as HTMLElement | null

const rectOf = (id: string): DOMRect | null => nodeElement(id)?.getBoundingClientRect() ?? null

// 图片/音视频卡的框选必须贴合真实媒体区域，而不是整张卡片外框。
const mediaRectOf = (id: string): DOMRect | null =>
  (nodeElement(id)?.querySelector('.cv-media') as HTMLElement | null)?.getBoundingClientRect() ?? null

const headPoint = (r: DOMRect): { x: number; y: number } => ({
  x: Math.round(r.left + Math.min(46, Math.max(14, r.width * 0.16))),
  y: Math.round(r.top + 16)
})

const clamp = (min: number, value: number, max: number): number => Math.min(max, Math.max(min, value))

const viewportPoint = (
  raw: { x: number; y: number },
  native?: { x: number; y: number; width: number; height: number } | null
): { x: number; y: number; angle?: number; flip?: boolean } => {
  const viewport = document.querySelector('#canvasViewport')?.getBoundingClientRect()
  if (!viewport) return raw
  const visibleRight = native && native.width > 0 && native.x > viewport.left
    ? Math.min(viewport.right, native.x)
    : viewport.left + viewport.width * 0.75
  const x = clamp(viewport.left + 18, raw.x, visibleRight - 18)
  const y = clamp(viewport.top + 18, raw.y, viewport.bottom - 18)
  const flip = x > visibleRight - 150
  if (x === raw.x && y === raw.y) return { ...raw, flip }
  return {
    x,
    y,
    flip,
    angle: Math.atan2(raw.y - (viewport.top + viewport.height / 2), raw.x - (viewport.left + visibleRight) / 2)
  }
}

const mirrorFor = (field: HTMLTextAreaElement | HTMLInputElement): { root: HTMLElement; cleanup: () => void } => {
  const rect = field.getBoundingClientRect()
  const style = getComputedStyle(field)
  const mirror = document.createElement('div')
  mirror.textContent = field.value
  mirror.style.position = 'fixed'
  mirror.style.left = `${rect.left}px`
  mirror.style.top = `${rect.top}px`
  mirror.style.width = `${rect.width}px`
  mirror.style.minHeight = `${rect.height}px`
  mirror.style.boxSizing = style.boxSizing
  mirror.style.padding = style.padding
  mirror.style.border = style.border
  mirror.style.font = style.font
  mirror.style.lineHeight = style.lineHeight
  mirror.style.letterSpacing = style.letterSpacing
  mirror.style.textAlign = style.textAlign
  mirror.style.whiteSpace = 'pre-wrap'
  mirror.style.overflowWrap = style.overflowWrap
  mirror.style.wordBreak = style.wordBreak
  mirror.style.visibility = 'hidden'
  mirror.style.pointerEvents = 'none'
  document.body.appendChild(mirror)
  return { root: mirror, cleanup: () => mirror.remove() }
}

const readLineRects = (id: string, range: ReadRange): DOMRect[] => {
  const node = nodeElement(id)
  if (!node || range.end <= range.start) return []
  const field = node.querySelector('textarea.mind-content, textarea.html-src, input.mind-label') as
    | HTMLTextAreaElement
    | HTMLInputElement
    | null
  const mirrored = field ? mirrorFor(field) : null
  const root = mirrored?.root ?? (node.querySelector('.cv-md, .cv-file-text, .cv-body, .paper') as HTMLElement | null) ?? node
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const rects: DOMRect[] = []
  let offset = 0
  let current = walker.nextNode()
  while (current) {
    const text = current as Text
    const length = text.data.length
    const start = Math.max(range.start, offset)
    const end = Math.min(range.end, offset + length)
    if (start < end) {
      const domRange = document.createRange()
      domRange.setStart(text, start - offset)
      domRange.setEnd(text, end - offset)
      for (const rect of Array.from(domRange.getClientRects())) {
        if (rect.width > 0 && rect.height > 0) rects.push(rect)
      }
    }
    offset += length
    current = walker.nextNode()
  }
  mirrored?.cleanup()
  const lines = rects.filter((rect, index) => index === 0 || Math.abs(rect.top - rects[index - 1].top) > 1 || Math.abs(rect.left - rects[index - 1].left) > 1)
  return lines.length > 6 ? [...lines.slice(0, 3), ...lines.slice(-3)] : lines
}

export default function VirtualPointer({ ctx }: { ctx: RelayCtx }) {
  const { state } = ctx
  const L = (zh: string, en: string): string => (ctx.prefs.lang === 'en' ? en : zh)
  const uiScale = (ctx.prefs.uiScale || Math.round((window.relay.uiScale || 1) * 100)) / 100
  const native = state.browser.nativeBounds
    ? {
        x: state.browser.nativeBounds.x / uiScale,
        y: state.browser.nativeBounds.y / uiScale,
        width: state.browser.nativeBounds.width / uiScale,
        height: state.browser.nativeBounds.height / uiScale
      }
    : null
  const placePoint = (raw: { x: number; y: number }): ReturnType<typeof viewportPoint> => viewportPoint(raw, native)
  const [cursor, setCursor] = useState<CursorState | null>(null)
  const [effect, setEffect] = useState<EffectState | null>(null)
  const [badge, setBadge] = useState('')
  const queue = useRef<Step[]>([])
  const lastSeq = useRef(0)
  const playing = useRef(false)
  const timers = useRef<number[]>([])
  const view = useRef({ x: 0, y: 0, k: 1, left: 0, top: 0 })
  const batches = useRef(new Map<string, PlaybackBatch>())
  const activePlayback = useRef('')
  const startPlayer = useRef<() => void>(() => undefined)

  const batchOf = (playbackId: string): PlaybackBatch => {
    const existing = batches.current.get(playbackId)
    if (existing) return existing
    const created = { total: 0, held: 0, ready: false, acked: false }
    batches.current.set(playbackId, created)
    return created
  }

  const ackPlayback = (playbackId: string, interrupted: boolean, reason: string): void => {
    const batch = batches.current.get(playbackId)
    if (!batch || batch.acked) return
    batch.acked = true
    const folded = batch.total > MAX_STEPS ? `3+…${batch.total - 6}…+3` : null
    void window.relay.playback({ playbackId, steps: batch.total, folded, interrupted, reason })
    batches.current.delete(playbackId)
    if (activePlayback.current === playbackId) activePlayback.current = ''
  }

  const ackReady = (): void => {
    for (const [playbackId, batch] of batches.current) {
      if (!batch.ready || batch.acked) continue
      if (queue.current.some((step) => step.playbackId === playbackId)) continue
      ackPlayback(playbackId, false, 'completed')
    }
  }

  const schedule = (fn: () => void, delay: number): void => {
    timers.current.push(window.setTimeout(fn, delay))
  }

  const clearPlayback = (reason: 'user' | 'blur' | 'takeover' = 'user'): void => {
    for (const [playbackId, batch] of batches.current) {
      if (batch.ready && !batch.acked) ackPlayback(playbackId, true, reason)
    }
    batches.current.clear()
    activePlayback.current = ''
    queue.current = []
    for (const timer of timers.current) window.clearTimeout(timer)
    timers.current = []
    playing.current = false
    setCursor(null)
    setEffect(null)
    setBadge('')
  }

  useEffect(() => {
    const onView = (event: Event): void => {
      const detail = (event as CustomEvent).detail as typeof view.current
      if (detail && typeof detail.k === 'number') view.current = detail
    }
    window.addEventListener('relay:view', onView)
    return () => window.removeEventListener('relay:view', onView)
  }, [])

  const worldToScreen = (point: { x: number; y: number }): { x: number; y: number } => {
    const current = view.current
    return { x: current.left + point.x * current.k + current.x, y: current.top + point.y * current.k + current.y }
  }

  useEffect(() => {
    const fresh = state.events.filter((event) => event.seq > lastSeq.current)
    if (!fresh.length) return
    const steps: Step[] = []
    const sealed: string[] = []
    for (const event of fresh) {
      const actor = String(event.actor ?? '')
      if (!actor.startsWith('agent')) continue
      const payload = event.payload as Record<string, unknown>
      if (event.type === 'canvas.playback') {
        if (typeof payload.playbackId === 'string' && payload.playbackId) {
          batchOf(payload.playbackId).ready = true
          sealed.push(payload.playbackId)
        }
        continue
      }
      const eventSteps: Step[] = []
      if (event.type === 'block.commit' && event.resource?.blockId) {
        eventSteps.push({ kind: 'tap', id: event.resource.blockId })
      } else if (event.type === 'canvas.nodeCreated' || event.type === 'canvas.nodeUpdated') {
        if (typeof payload.nodeId === 'string') eventSteps.push({ kind: 'tap', id: payload.nodeId })
      } else if (event.type === 'canvas.nodeMoved') {
        const moves = Array.isArray(payload.moves) ? (payload.moves as { id: string; to: { x: number; y: number } }[]) : []
        if (moves.length) {
          for (const move of moves) eventSteps.push({ kind: 'drag', id: move.id })
        } else if (typeof payload.nodeId === 'string') {
          eventSteps.push({
            kind: 'drag',
            id: payload.nodeId,
            fromWorld:
              typeof payload.fromX === 'number' && typeof payload.fromY === 'number'
                ? { x: payload.fromX as number, y: payload.fromY as number }
                : undefined
          })
        }
      } else if (event.type === 'canvas.nodeResized') {
        if (typeof payload.nodeId === 'string') eventSteps.push({ kind: 'tap', id: payload.nodeId })
      } else if (event.type === 'canvas.edgeCreated') {
        if (typeof payload.from === 'string' && typeof payload.to === 'string') eventSteps.push({ kind: 'connect', id: payload.from, other: payload.to })
      } else if (event.type === 'canvas.looked') {
        const ids = Array.isArray(payload.ids) ? (payload.ids as string[]) : []
        for (const id of ids) eventSteps.push({ kind: 'glow', id })
      } else if (event.type === 'canvas.readCards') {
        const reads = Array.isArray(payload.reads) ? (payload.reads as ({ id: string } & ReadRange)[]) : []
        for (const read of reads) eventSteps.push({ kind: 'select', id: read.id, read })
      }
      const playbackId = typeof payload.playbackId === 'string' && payload.playbackId ? payload.playbackId : String(event.taskId ?? '')
      for (const step of eventSteps) {
        step.playbackId = playbackId
        if (playbackId) batchOf(playbackId).total += 1
        steps.push(step)
      }
    }
    lastSeq.current = fresh[fresh.length - 1].seq
    if (steps.length) {
      const folded = steps.length > MAX_STEPS ? [...steps.slice(0, 3), { kind: 'fold' as const, folded: steps.length - 6 }, ...steps.slice(-3)] : steps
      queue.current = [...queue.current, ...folded]
      startPlayer.current()
    }
    if (sealed.length) schedule(ackReady, 0)
  }, [state.events])

  useEffect(() => {
    const tick = (): void => {
      ackReady()
      const next = queue.current.shift()
      if (!next) {
        playing.current = false
        schedule(() => {
          ackReady()
          if (queue.current.length) return
          setCursor(null)
          setEffect(null)
          setBadge('')
        }, TAIL_MS)
        return
      }
      const batch = next.playbackId ? batchOf(next.playbackId) : null
      if (next.playbackId) activePlayback.current = next.playbackId
      if (next.kind === 'fold') {
        setBadge(L(`… ${next.folded ?? 0} 步 …`, `… ${next.folded ?? 0} steps …`))
        schedule(tick, STEP_MS)
        return
      }
      if (batch) batch.held += 1

      if (next.kind === 'select' && next.id && next.read) {
        const lines = readLineRects(next.id, next.read)
        if (lines.length) {
          const target = rectOf(next.id)
          const offscreen = target
            ? placePoint({ x: target.left + target.width / 2, y: target.top + target.height / 2 })
            : null
          const duration = lines.length === 1 ? clamp(120, lines[0].width * 1.5, 300) : Math.min(600, lines.length * 140)
          const dwell = duration / lines.length
          const playLine = (index: number): void => {
            if (index >= lines.length) {
              schedule(tick, 0)
              return
            }
            const rect = lines[index]
            const point = offscreen?.angle !== undefined
              ? offscreen
              : placePoint({ x: rect.left + Math.min(rect.width, 28), y: rect.top + rect.height / 2 })
            setCursor({ x: point.x, y: point.y, kind: 'select', angle: point.angle, flip: point.flip })
            setEffect({ kind: 'select', rect: point.angle === undefined ? rect : null })
            schedule(() => playLine(index + 1), dwell)
          }
          playLine(0)
          return
        }
      }

      const rect = next.id ? rectOf(next.id) : null
      if (next.kind === 'connect' && next.id && next.other) {
        const a = rectOf(next.id)
        const b = rectOf(next.other)
        if (a && b) {
          const from = placePoint({ x: a.right, y: a.top + a.height / 2 })
          const to = placePoint({ x: b.left, y: b.top + b.height / 2 })
          setCursor({ x: from.x, y: from.y, kind: 'connect', angle: from.angle, flip: from.flip })
          setEffect({ kind: 'connect', rect: null, from, to })
          schedule(() => setCursor({ x: to.x, y: to.y, kind: 'connect', angle: to.angle, flip: to.flip }), STEP_MS * 2)
        }
      } else if (rect && next.id) {
        const marqueeRect = next.kind === 'select' ? mediaRectOf(next.id) : null
        const box = marqueeRect ?? rect
        const center = placePoint({ x: box.left + box.width / 2, y: box.top + box.height / 2 })
        const head = center.angle === undefined ? placePoint(headPoint(box)) : center
        if (next.kind === 'drag') {
          const origin = placePoint(next.fromWorld ? worldToScreen(next.fromWorld) : { x: head.x - 80, y: head.y })
          const target = head
          setCursor({ x: origin.x, y: origin.y, kind: 'drag', angle: origin.angle, flip: origin.flip })
          schedule(() => setCursor({ x: target.x, y: target.y, kind: 'drag', angle: target.angle, flip: target.flip }), 60)
          setEffect({ kind: 'drag', rect: target.angle === undefined ? rect : null, from: origin, to: target })
        } else {
          const point = head
          setCursor({ x: point.x, y: point.y, kind: next.kind, angle: point.angle, flip: point.flip })
          setEffect({
            kind: next.kind,
            rect: point.angle === undefined ? box : null,
            marquee: !!marqueeRect
          })
        }
      }
      setBadge(batch ? (batch.total > MAX_STEPS ? `${Math.min(batch.held, MAX_STEPS)}/${MAX_STEPS}+` : `${batch.held}/${batch.total}`) : '')
      schedule(tick, next.kind === 'glow' ? 300 : STEP_MS)
    }

    startPlayer.current = () => {
      if (playing.current) return
      playing.current = true
      schedule(tick, 30)
    }
    return () => {
      startPlayer.current = () => undefined
      for (const timer of timers.current) window.clearTimeout(timer)
      timers.current = []
      playing.current = false
    }
  }, [])

  useEffect(() => {
    const interrupt = (event: PointerEvent): void => {
      const element = event.target as HTMLElement | null
      if (!element?.closest?.('#canvasViewport')) return
      const inNode = !!element.closest?.('.cv-node')
      const inBlock = !!element.closest?.('.block')
      if (!inNode && !inBlock && event.button !== 0) return
      clearPlayback()
    }
    const onBlur = (): void => clearPlayback('blur')
    window.addEventListener('pointerdown', interrupt, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('pointerdown', interrupt, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    if (state.browser.takenOver) clearPlayback('takeover')
  }, [state.browser.takenOver])

  return (
    <>
      {effect && effect.rect && effect.kind === 'select' && effect.marquee && (
        <div
          className="vp-marquee"
          style={{ left: effect.rect.left, top: effect.rect.top, width: effect.rect.width, height: effect.rect.height }}
          aria-hidden="true"
        >
          <span className="vp-corner vp-corner-tl" />
          <span className="vp-corner vp-corner-tr" />
          <span className="vp-corner vp-corner-bl" />
          <span className="vp-corner vp-corner-br" />
        </div>
      )}
      {effect && effect.rect && (effect.kind === 'glow' || (effect.kind === 'select' && !effect.marquee)) && (
        <div
          className={`vp-${effect.kind}`}
          style={{ left: effect.rect.left, top: effect.rect.top, width: effect.rect.width, height: effect.rect.height }}
          aria-hidden="true"
        />
      )}
      {effect && effect.kind === 'tap' && effect.rect && <span className="vp-ripple" style={{ left: effect.rect.left + 18, top: effect.rect.top + 14 }} aria-hidden="true" />}
      {effect && effect.kind === 'drag' && effect.from && effect.to && (
        <span
          className="vp-trail"
          style={{
            left: Math.min(effect.from.x, effect.to.x),
            top: Math.min(effect.from.y, effect.to.y),
            width: Math.max(6, Math.abs(effect.to.x - effect.from.x)),
            height: Math.max(6, Math.abs(effect.to.y - effect.from.y))
          }}
          aria-hidden="true"
        />
      )}
      {effect && effect.kind === 'connect' && effect.from && effect.to && (
        <svg className="vp-link" aria-hidden="true">
          <line x1={effect.from.x} y1={effect.from.y} x2={effect.to.x} y2={effect.to.y} />
        </svg>
      )}
      {cursor && (
        <div className={`vp-cursor vp-${cursor.kind}${cursor.flip ? ' vp-flip' : ''}`} style={{ left: cursor.x, top: cursor.y }} aria-hidden="true">
          <span className="vp-caret" />
          {cursor.angle !== undefined && <span className="vp-direction" style={{ transform: `rotate(${cursor.angle}rad)` }} />}
          <span className="vp-tag">Agent</span>
          {badge && <span className="vp-badge">{badge}</span>}
        </div>
      )}
    </>
  )
}
