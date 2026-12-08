import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction
} from 'react'
import type { CanvasPartition, ProjectFile } from '../../../shared/protocol'
import { Ic } from './Icon'
import type { Lang } from '../lib/prefs'
import { makeT } from '../lib/i18n'
import { askText } from './Dialogs'

export type CanvasNode = {
  id: string
  kind:
    | 'doc'
    | 'browser'
    | 'file'
    | 'mind'
    | 'html'
    | 'source'
    | 'conclusion'
    | 'design'
    | 'template'
    | 'md'
    | 'sheet'
    | 'slide'
    | 'image'
    | 'video'
    | 'audio'
  x: number
  y: number
  w: number
  h: number
  z: number
  file?: ProjectFile
  /** 媒体卡绝对路径（audio.tts / 文件面板点开时用） */
  path?: string
  /** 外部拖入的图片在渲染层直接读成 data URL，避免主进程再开任意读文件通道 */
  preview?: string
  /** 思维导图 / 来源 / 结论 / HTML 内容 */
  label?: string
  content?: string
  parentId?: string
  collapsed?: boolean
  /** user | agent:T-main —— agent 建的卡会带作者，反向同步时据此区分 */
  author?: string
  /** 文档续页：当前页数 */
  pages?: number
  /** 一致性检查标记 */
  flags?: string[]
  /** 卡片级隐私：隐式卡对 agent 的投影永远不存在 */
  implicit?: boolean
  /** 卡片附加元数据（sheet/slide 初始结构等） */
  meta?: Record<string, unknown>
}

export type CanvasEdge = {
  id: string
  from: string
  to: string
  label?: string
  kind: 'arrow' | 'line' | 'design-binding'
  fromSide?: Side
  toSide?: Side
}

export type Side = 'top' | 'right' | 'bottom' | 'left'

const SIDES: Side[] = ['top', 'right', 'bottom', 'left']

const anchorOf = (n: CanvasNode, side: Side): { x: number; y: number } => {
  switch (side) {
    case 'top':
      return { x: n.x + n.w / 2, y: n.y }
    case 'bottom':
      return { x: n.x + n.w / 2, y: n.y + n.h }
    case 'left':
      return { x: n.x, y: n.y + n.h / 2 }
    default:
      return { x: n.x + n.w, y: n.y + n.h / 2 }
  }
}

export type DroppedFile = { file: ProjectFile; preview?: string }

type DragHandle = { onPointerDown: (e: ReactPointerEvent) => void }

type Props = {
  nodes: CanvasNode[]
  setNodes: Dispatch<SetStateAction<CanvasNode[]>>
  edges: CanvasEdge[]
  setEdges: Dispatch<SetStateAction<CanvasEdge[]>>
  selectedId: string | null
  onSelect: (id: string | null) => void
  onSelectEdge?: (edge: CanvasEdge | null) => void
  focus: { id: string; seq: number } | null
  renderCard: (node: CanvasNode, drag: DragHandle) => ReactNode
  onDropFiles: (files: DroppedFile[], at: { x: number; y: number }) => void
  /** 系统文件拖入：交给主进程 file:import 复制进沙箱并建卡 */
  onImportPaths?: (paths: string[], at: { x: number; y: number }) => void
  onCreateEdge: (edge: { from: string; to: string; label?: string; fromSide?: Side; toSide?: Side }) => void
  onCanvasMenu?: (action: string, at: { x: number; y: number }) => void
  /** 右键「模板实例」子菜单的数据源 */
  templates?: { id: string; name: string; kind: string }[]
  toolbar?: ReactNode
  /** 连线模式：依次点击起点与终点即可建边 */
  linkMode?: boolean
  onLinkModeChange?: (v: boolean) => void
  /** 自动分区底板 */
  partitions?: CanvasPartition[]
  /** 拖动结束：上报 before/after（主进程写 canvas.nodeMoved） */
  onMove?: (
    nodeId: string,
    from: { x: number; y: number },
    to: { x: number; y: number },
    absolute?: { x: number; y: number; w: number; h: number }
  ) => void
  /** 拉伸结束：上报 before/after（主进程写 canvas.nodeResized） */
  onResize?: (
    nodeId: string,
    from: { x: number; y: number; w: number; h: number },
    to: { x: number; y: number; w: number; h: number },
    absolute?: { x: number; y: number; w: number; h: number }
  ) => void
  lang?: Lang
}

/** 这些元素上的 pointerdown 不启动整卡拖动，保留原生选择 / 输入 / 滚动 */
const NON_DRAG = 'input,textarea,select,[contenteditable],[contenteditable="true"],pre,code,.cv-code,.cv-zoom,.cv-toolbar,.cv-tools,.cv-actions,.cv-btn,.pop-mask,.cv-menu,.cv-handle,a,button,iframe'

const MIN_K = 0.5
const MAX_K = 2.2
/** 十-1：拉伸手柄（四角 + 四边），与连线手柄分开 */
type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
const RESIZE_DIRS: ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']
const RESIZE_LABEL: Record<ResizeDir, string> = {
  n: '上边',
  s: '下边',
  e: '右边',
  w: '左边',
  ne: '右上角',
  nw: '左上角',
  se: '右下角',
  sw: '左下角'
}
const MIN_W = 160
const MIN_H = 100
const snap8 = (v: number): number => Math.round(v / 8) * 8
const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v))

const readDataUrl = (file: File): Promise<string> =>
  new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => resolve('')
    reader.readAsDataURL(file)
  })

const centerOf = (n: CanvasNode): { x: number; y: number } => ({ x: n.x + n.w / 2, y: n.y + n.h / 2 })

/** 无限画布：平移 / 缩放 / 卡片 / 思维导图连线 / 文件拖入 */
export default function Canvas({
  nodes,
  setNodes,
  edges,
  setEdges,
  selectedId,
  onSelect,
  onSelectEdge,
  focus,
  renderCard,
  onDropFiles,
  onImportPaths,
  onCreateEdge,
  onCanvasMenu,
  templates,
  toolbar,
  linkMode,
  onLinkModeChange,
  partitions,
  onMove,
  onResize,
  lang = 'zh'
}: Props) {
  const L = makeT(lang)
  const viewportRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ x: 40, y: 16, k: 0.9 })
  const [size, setSize] = useState({ w: 0, h: 0 })

  // 把 pan / zoom 快照广播出去；canvas:sync 时据此计算 absolute 坐标
  useEffect(() => {
    const rect = viewportRef.current?.getBoundingClientRect()
    window.dispatchEvent(
      new CustomEvent('relay:view', {
        detail: { x: view.x, y: view.y, k: view.k, left: rect?.left ?? 0, top: rect?.top ?? 0 }
      })
    )
  }, [view, size])

  const [panning, setPanning] = useState(false)
  const [dropping, setDropping] = useState(false)
  const [zoomDraft, setZoomDraft] = useState<string | null>(null)
  const [link, setLink] = useState<{ from: string; x: number; y: number } | null>(null)
  const [linkFrom, setLinkFrom] = useState<string | null>(null)
  /** Ctrl + 左键点卡片连线：第一次点记住源卡，第二次点目标卡落边 */
  const [ctrlFrom, setCtrlFrom] = useState<string | null>(null)
  const [multi, setMulti] = useState<string[]>([])
  const [menu, setMenu] = useState<{ x: number; y: number; kind: 'canvas' | 'node'; nodeId?: string } | null>(null)
  const [tplMenu, setTplMenu] = useState(false)
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)
  const rightDown = useRef<{ x: number; y: number; nodeId?: string; moved: boolean } | null>(null)
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null)
  const viewRef = useRef(view)
  viewRef.current = view
  const animFrame = useRef(0)
  const linkFrame = useRef(0)
  const linkPoint = useRef<{ from: string; x: number; y: number } | null>(null)
  const notifyPending = useRef(false)

  // Ctrl 连线态：Esc 取消，单击空白也会取消（见 onPointerDown）
  useEffect(() => {
    if (!ctrlFrom) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setCtrlFrom(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ctrlFrom])

  const notifyView = useCallback(() => {
    if (notifyPending.current) return
    notifyPending.current = true
    window.requestAnimationFrame(() => {
      notifyPending.current = false
      window.dispatchEvent(new CustomEvent('relay:canvas-view'))
    })
  }, [])

  useEffect(() => {
    notifyView()
  }, [view, notifyView])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const raise = useCallback(
    (id: string) => {
      setNodes((prev) => {
        const top = Math.max(0, ...prev.map((n) => n.z))
        if (prev.find((n) => n.id === id)?.z === top) return prev
        return prev.map((n) => (n.id === id ? { ...n, z: top + 1 } : n))
      })
    },
    [setNodes]
  )

  const cancelAnim = useCallback(() => {
    if (animFrame.current) {
      window.cancelAnimationFrame(animFrame.current)
      animFrame.current = 0
    }
  }, [])

  const animateTo = useCallback(
    (target: { x: number; y: number; k: number }, duration = 260) => {
      cancelAnim()
      const from = { ...viewRef.current }
      const t0 = performance.now()
      const step = (now: number) => {
        const t = Math.min(1, (now - t0) / duration)
        const e = 1 - Math.pow(1 - t, 3)
        setView({
          x: from.x + (target.x - from.x) * e,
          y: from.y + (target.y - from.y) * e,
          k: from.k + (target.k - from.k) * e
        })
        animFrame.current = t < 1 ? window.requestAnimationFrame(step) : 0
      }
      animFrame.current = window.requestAnimationFrame(step)
    },
    [cancelAnim]
  )

  const visibleNodes = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const hidden = new Set<string>()
    for (const n of nodes) {
      let cur = n.parentId ? byId.get(n.parentId) : undefined
      let guard = 0
      while (cur && guard < 32) {
        if (cur.collapsed) {
          hidden.add(n.id)
          break
        }
        cur = cur.parentId ? byId.get(cur.parentId) : undefined
        guard += 1
      }
    }
    return nodes.filter((n) => !hidden.has(n.id))
  }, [nodes])

  const fit = useCallback(
    (animate = false) => {
      if (!size.w || !size.h || !visibleNodes.length) return
      const pad = 48
      const minX = Math.min(...visibleNodes.map((n) => n.x))
      const minY = Math.min(...visibleNodes.map((n) => n.y))
      const maxX = Math.max(...visibleNodes.map((n) => n.x + n.w))
      const maxY = Math.max(...visibleNodes.map((n) => n.y + n.h))
      const w = Math.max(1, maxX - minX)
      const h = Math.max(1, maxY - minY)
      const k = clamp(Math.min((size.w - pad * 2) / w, (size.h - pad * 2) / h), MIN_K, 1.05)
      const target = { k, x: (size.w - w * k) / 2 - minX * k, y: (size.h - h * k) / 2 - minY * k - 12 }
      if (animate) animateTo(target)
      else setView(target)
    },
    [visibleNodes, size, animateTo]
  )

  const fitted = useRef(false)
  useEffect(() => {
    if (fitted.current || !size.w) return
    fitted.current = true
    fit()
  }, [size.w, fit])

  const lastSeq = useRef(0)
  useEffect(() => {
    if (!focus || focus.seq === lastSeq.current || !size.w) return
    const node = nodes.find((n) => n.id === focus.id)
    if (!node) return
    lastSeq.current = focus.seq
    const k = clamp(Math.min((size.w - 140) / node.w, (size.h - 170) / node.h), 0.5, 0.92)
    animateTo({ k, x: (size.w - node.w * k) / 2 - node.x * k, y: (size.h - node.h * k) / 2 - node.y * k - 18 })
    raise(node.id)
  }, [focus, nodes, size, raise, animateTo])

  // 滚轮缩放（以指针为锚点）；卡片内部可滚动时交给卡片
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement
      if (!e.ctrlKey) {
        const body = target.closest('.cv-body') as HTMLElement | null
        if (body && body.scrollHeight > body.clientHeight + 1) return
      }
      e.preventDefault()
      cancelAnim()
      const rect = el.getBoundingClientRect()
      const px = e.clientX - rect.left
      const py = e.clientY - rect.top
      setView((v) => {
        const k = clamp(v.k * Math.exp(-e.deltaY * 0.0014), MIN_K, MAX_K)
        if (k === v.k) return v
        return { k, x: px - (px - v.x) * (k / v.k), y: py - (py - v.y) * (k / v.k) }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [cancelAnim])

  // 键盘等价：方向键移动 / Shift+方向键改尺寸 / +/- 缩放 / 0 适应；Delete 删除
  useEffect(() => {
    const absOf = (n: { x: number; y: number; w: number; h: number }) => {
      const rect = viewportRef.current?.getBoundingClientRect()
      const v = viewRef.current
      return rect
        ? {
            x: Math.round(rect.left + n.x * v.k + v.x),
            y: Math.round(rect.top + n.y * v.k + v.y),
            w: Math.round(n.w * v.k),
            h: Math.round(n.h * v.k)
          }
        : undefined
    }
    const zoomStep = (factor: number) => {
      cancelAnim()
      const el = viewportRef.current
      if (!el) return
      const cx = el.clientWidth / 2
      const cy = el.clientHeight / 2
      setView((v) => {
        const k = clamp(v.k * factor, MIN_K, MAX_K)
        if (k === v.k) return v
        return { k, x: cx - (cx - v.x) * (k / v.k), y: cy - (cy - v.y) * (k / v.k) }
      })
    }
    const onKey = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || (document.activeElement as HTMLElement)?.isContentEditable) return
      if (e.key === '+' || e.key === '=') {
        zoomStep(1.15)
        e.preventDefault()
        return
      }
      if (e.key === '-' || e.key === '_') {
        zoomStep(1 / 1.15)
        e.preventDefault()
        return
      }
      if (e.key === '0') {
        fit(true)
        e.preventDefault()
        return
      }      const arrow = e.key.startsWith('Arrow') ? e.key.slice(5).toLowerCase() : ''
      if (arrow) {
        const node = selectedId ? nodes.find((n) => n.id === selectedId) : null
        if (!node) return
        e.preventDefault()
        if (e.shiftKey) {
          const step = 16
          const to = {
            x: node.x,
            y: node.y,
            w: Math.max(MIN_W, node.w + (arrow === 'right' ? step : arrow === 'left' ? -step : 0)),
            h: Math.max(MIN_H, node.h + (arrow === 'down' ? step : arrow === 'up' ? -step : 0))
          }
          if (to.w === node.w && to.h === node.h) return
          setNodes((prev) => prev.map((n) => (n.id === node.id ? { ...n, ...to } : n)))
          onResize?.(node.id, { x: node.x, y: node.y, w: node.w, h: node.h }, to, absOf(to))
          notifyView()
          return
        }
        const step = e.altKey ? 1 : 10 * (e.ctrlKey || e.metaKey ? 4 : 1)
        const dx = arrow === 'right' ? step : arrow === 'left' ? -step : 0
        const dy = arrow === 'down' ? step : arrow === 'up' ? -step : 0
        const from = { x: node.x, y: node.y }
        const to = { x: node.x + dx, y: node.y + dy }
        setNodes((prev) => prev.map((n) => (n.id === node.id ? { ...n, ...to } : n)))
        onMove?.(node.id, from, to, absOf({ ...to, w: node.w, h: node.h }))
        notifyView()
        return
      }
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      if (selectedEdge) {
        setEdges((prev) => prev.filter((x) => x.id !== selectedEdge))
        setSelectedEdge(null)
        onSelectEdge?.(null)
        e.preventDefault()
        return
      }
      const targets = multi.length ? multi : selectedId ? [selectedId] : []
      if (!targets.length) return
      const removable = targets.filter((id) => {
        const node = nodes.find((n) => n.id === id)
        return node && node.kind !== 'doc' && node.kind !== 'browser'
      })
      if (!removable.length) return
      setNodes((prev) => prev.filter((n) => !removable.includes(n.id)))
      setEdges((prev) => prev.filter((x) => !removable.includes(x.from) && !removable.includes(x.to)))
      setMulti([])
      onSelect(null)
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedEdge, selectedId, multi, nodes, setEdges, setNodes, onSelect, onSelectEdge, fit, cancelAnim, notifyView, onMove, onResize])

  useEffect(() => () => {
    cancelAnim()
    if (panFrame.current) window.cancelAnimationFrame(panFrame.current)
    if (linkFrame.current) window.cancelAnimationFrame(linkFrame.current)
  }, [cancelAnim])

  const panStart = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null)
  const panFrame = useRef(0)

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button === 2) {
      const nodeEl = (e.target as HTMLElement).closest('.cv-node') as HTMLElement | null
      rightDown.current = { x: e.clientX, y: e.clientY, nodeId: nodeEl?.dataset.id, moved: false }
      setMenu(null)
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        // Synthetic CDP pointer events may not have an active pointer; window-level move/up still works.
      }
      return
    }
    if (e.button !== 0 && e.button !== 1) return
    if ((e.target as HTMLElement).closest('.cv-node, .cv-zoom, .cv-toolbar, .cv-tools, .cv-edge')) return
    setCtrlFrom(null)
    cancelAnim()
    if (!(e.target as HTMLElement).closest('.cv-world')) {
      onSelect(null)
      setMulti([])
    }
    setMenu(null)
    setSelectedEdge(null)
    onSelectEdge?.(null)
    panStart.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y }
    setPanning(true)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Synthetic CDP pointer events may not have an active pointer; window-level move/up still works.
    }
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rd = rightDown.current
    if (rd) {
      const dx = e.clientX - rd.x
      const dy = e.clientY - rd.y
      if (!rd.moved && Math.abs(dx) + Math.abs(dy) > 6) rd.moved = true
      if (rd.moved) {
        const rect = viewportRef.current?.getBoundingClientRect()
        if (rect) setMarquee({ x0: rd.x - rect.left, y0: rd.y - rect.top, x1: e.clientX - rect.left, y1: e.clientY - rect.top })
      }
      return
    }
    const start = panStart.current
    if (!start || panFrame.current) return
    const nx = start.vx + (e.clientX - start.x)
    const ny = start.vy + (e.clientY - start.y)
    panFrame.current = window.requestAnimationFrame(() => {
      panFrame.current = 0
      setView((v) => ({ ...v, x: nx, y: ny }))
    })
  }

  const onPointerUpAll = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rd = rightDown.current
    if (rd) {
      rightDown.current = null
      const rect = viewportRef.current?.getBoundingClientRect()
      if (rd.moved && rect) {
        const box = marquee ?? { x0: rd.x - rect.left, y0: rd.y - rect.top, x1: e.clientX - rect.left, y1: e.clientY - rect.top }
        const left = Math.min(box.x0, box.x1)
        const right = Math.max(box.x0, box.x1)
        const top = Math.min(box.y0, box.y1)
        const bottom = Math.max(box.y0, box.y1)
        const cx0 = (left - view.x) / view.k
        const cx1 = (right - view.x) / view.k
        const cy0 = (top - view.y) / view.k
        const cy1 = (bottom - view.y) / view.k
        const ids = visibleNodes
          .filter((n) => n.x < cx1 && n.x + n.w > cx0 && n.y < cy1 && n.y + n.h > cy0)
          .map((n) => n.id)
        setMulti(ids)
        onSelect(ids[0] ?? null)
        setMarquee(null)
      } else if (rect) {
        setMenu({ x: e.clientX - rect.left, y: e.clientY - rect.top, kind: rd.nodeId ? 'node' : 'canvas', nodeId: rd.nodeId })
      }
      return
    }
    endPan()
  }

  const menuCanvasPoint = (): { x: number; y: number } =>
    menu ? { x: (menu.x - view.x) / view.k, y: (menu.y - view.y) / view.k } : { x: 360, y: 240 }

  /** 空画布引导卡的落点：视口中心换算回画布坐标 */
  const centerCanvasPoint = (): { x: number; y: number } => ({
    x: (size.w / 2 - view.x) / view.k - 160,
    y: (size.h / 2 - view.y) / view.k - 120
  })

  useEffect(() => {
    if (!menu) setTplMenu(false)
  }, [menu])

  const duplicateNode = (id: string) => {
    const node = nodes.find((n) => n.id === id)
    if (!node) return
    const copy: CanvasNode = {
      ...node,
      id: `${node.kind}_${Date.now().toString(36)}`,
      x: node.x + 40,
      y: node.y + 40,
      z: Math.max(0, ...nodes.map((n) => n.z)) + 1,
      label: node.kind === 'mind' ? `${node.label ?? '节点'} 副本` : node.label
    }
    setNodes((prev) => [...prev, copy])
    onSelect(copy.id)
  }

  const endPan = () => {
    panStart.current = null
    if (panFrame.current) window.cancelAnimationFrame(panFrame.current)
    panFrame.current = 0
    setPanning(false)
  }

  /** 整卡拖动：根节点 pointerdown 触发，内部交互元素自行 stopPropagation / 被过滤 */
  const startNodeDrag = useCallback(
    (e: ReactPointerEvent, node: CanvasNode) => {
      if (e.button !== 0) return
      const el = (e.currentTarget as HTMLElement).closest('.cv-node') as HTMLElement | null
      const startX = e.clientX
      const startY = e.clientY
      const k = viewRef.current.k
      let dx = 0
      let dy = 0
      let frame = 0
      el?.setAttribute('data-dragging', '1')
      const apply = (): void => {
        frame = 0
        if (el) el.style.transform = `translate(${dx}px, ${dy}px)`
        notifyView()
      }
      const move = (ev: PointerEvent): void => {
        dx = (ev.clientX - startX) / k
        dy = (ev.clientY - startY) / k
        if (!frame) frame = window.requestAnimationFrame(apply)
      }
      const up = (): void => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        if (frame) window.cancelAnimationFrame(frame)
        if (el) {
          el.style.transform = ''
          el.removeAttribute('data-dragging')
        }
        if (dx || dy) {
          const from = { x: node.x, y: node.y }
          // 十-4.3：整卡拖动与拉伸统一 8px 网格
          const to = { x: snap8(node.x + dx), y: snap8(node.y + dy) }
          setNodes((prev) => prev.map((n) => (n.id === node.id ? { ...n, x: to.x, y: to.y } : n)))
          const rect = viewportRef.current?.getBoundingClientRect()
          const v = viewRef.current
          const absolute = rect
            ? {
                x: Math.round(rect.left + to.x * v.k + v.x),
                y: Math.round(rect.top + to.y * v.k + v.y),
                w: Math.round(node.w * v.k),
                h: Math.round(node.h * v.k)
              }
            : undefined
          onMove?.(node.id, from, to, absolute)
        }
        notifyView()
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    },
    [setNodes, notifyView, onMove]
  )

  const dragHandle = useCallback(
    (node: CanvasNode): DragHandle => ({
      onPointerDown: (e) => {
        if (e.ctrlKey) return
        e.stopPropagation()
        raise(node.id)
        onSelect(node.id)
        startNodeDrag(e, node)
      }
    }),
    [raise, onSelect, startNodeDrag]
  )

  /** 十-1：八向拉伸。位移先除以 view.k 换成 world 坐标，再吸 8px 网格并夹住最小尺寸。 */
  const startResize = useCallback(
    (e: ReactPointerEvent, node: CanvasNode, dir: ResizeDir) => {
      if (e.button !== 0) return
      e.stopPropagation()
      e.preventDefault()
      raise(node.id)
      onSelect(node.id)
      const el = (e.currentTarget as HTMLElement).closest('.cv-node') as HTMLElement | null
      const startX = e.clientX
      const startY = e.clientY
      const k = viewRef.current.k
      const from = { x: node.x, y: node.y, w: node.w, h: node.h }
      let next = { ...from }
      let frame = 0
      el?.setAttribute('data-resizing', dir)
      const apply = (): void => {
        frame = 0
        setNodes((prev) => prev.map((n) => (n.id === node.id ? { ...n, ...next } : n)))
        notifyView()
      }
      const move = (ev: PointerEvent): void => {
        const dx = (ev.clientX - startX) / k
        const dy = (ev.clientY - startY) / k
        let { x, y, w, h } = from
        if (dir.includes('e')) w = snap8(from.w + dx)
        if (dir.includes('s')) h = snap8(from.h + dy)
        if (dir.includes('w')) {
          w = Math.max(MIN_W, snap8(from.w - dx))
          x = snap8(from.x + (from.w - w))
        }
        if (dir.includes('n')) {
          h = Math.max(MIN_H, snap8(from.h - dy))
          y = snap8(from.y + (from.h - h))
        }
        if (w < MIN_W) {
          if (dir.includes('w')) x = from.x + (from.w - MIN_W)
          w = MIN_W
        }
        if (h < MIN_H) {
          if (dir.includes('n')) y = from.y + (from.h - MIN_H)
          h = MIN_H
        }
        next = { x, y, w, h }
        if (!frame) frame = window.requestAnimationFrame(apply)
      }
      const up = (): void => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        if (frame) window.cancelAnimationFrame(frame)
        el?.removeAttribute('data-resizing')
        setNodes((prev) => prev.map((n) => (n.id === node.id ? { ...n, ...next } : n)))
        const rect = viewportRef.current?.getBoundingClientRect()
        const v = viewRef.current
        const absolute = rect
          ? {
              x: Math.round(rect.left + next.x * v.k + v.x),
              y: Math.round(rect.top + next.y * v.k + v.y),
              w: Math.round(next.w * v.k),
              h: Math.round(next.h * v.k)
            }
          : undefined
        if (next.x !== from.x || next.y !== from.y || next.w !== from.w || next.h !== from.h) {
          onResize?.(node.id, from, next, absolute)
        }
        notifyView()
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    },
    [raise, onSelect, setNodes, notifyView, onResize]
  )

  /** 从任意边的连接点拖出连线 */
  const startLink = (e: ReactPointerEvent, fromId: string, side: Side) => {
    e.stopPropagation()
    e.preventDefault()
    const rect = viewportRef.current?.getBoundingClientRect()
    if (!rect) return
    const toCanvas = (clientX: number, clientY: number) => ({
      x: (clientX - rect.left - view.x) / view.k,
      y: (clientY - rect.top - view.y) / view.k
    })
    const origin = nodes.find((n) => n.id === fromId)
    const startPoint = origin ? anchorOf(origin, side) : toCanvas(e.clientX, e.clientY)
    setLink({ from: fromId, ...startPoint })
    const move = (ev: PointerEvent) => {
      const p = toCanvas(ev.clientX, ev.clientY)
      linkPoint.current = { from: fromId, ...p }
      if (linkFrame.current) return
      linkFrame.current = window.requestAnimationFrame(() => {
        linkFrame.current = 0
        if (linkPoint.current) setLink(linkPoint.current)
      })
    }
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (linkFrame.current) window.cancelAnimationFrame(linkFrame.current)
      linkFrame.current = 0
      linkPoint.current = null
      setLink(null)
      const p = toCanvas(ev.clientX, ev.clientY)
      const hit = [...visibleNodes]
        .reverse()
        .find((n) => p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + n.h)
      if (!hit || hit.id === fromId) return
      const cx = hit.x + hit.w / 2
      const cy = hit.y + hit.h / 2
      const dx = p.x - cx
      const dy = p.y - cy
      const toSide: Side = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'bottom' : 'top'
      if (!edges.some((x) => x.from === fromId && x.to === hit.id)) onCreateEdge({ from: fromId, to: hit.id, fromSide: side, toSide })
      onSelect(null)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const onDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDropping(false)
    const rect = viewportRef.current?.getBoundingClientRect()
    if (!rect) return
    const at = { x: (e.clientX - rect.left - view.x) / view.k, y: (e.clientY - rect.top - view.y) / view.k }
    const raw = e.dataTransfer.getData('application/x-relay-file')
    if (raw) {
      try {
        onDropFiles([{ file: JSON.parse(raw) as ProjectFile }], at)
      } catch {
        /* 忽略非本应用的拖拽数据 */
      }
      return
    }
    const dropped: DroppedFile[] = []
    const paths: string[] = []
    for (const file of Array.from(e.dataTransfer.files)) {
      const realPath = (file as File & { path?: string }).path || ''
      if (realPath) paths.push(realPath)
      const path = realPath || file.name
      const kind: ProjectFile['kind'] = file.type.startsWith('image/')
        ? 'image'
        : /\.docx$/i.test(file.name)
          ? 'docx'
          : 'other'
      const preview = kind === 'image' ? await readDataUrl(file) : undefined
      dropped.push({ file: { name: file.name, path, kind, size: file.size, mtime: Date.now() }, preview })
    }
    // 九-1.2：系统文件统一走主进程导入（复制沙箱 + files.imported + 避让），
    // 只有拿不到真实路径时才退回渲染层本地卡。
    if (paths.length && onImportPaths) onImportPaths(paths, at)
    else if (dropped.length) onDropFiles(dropped, at)
  }

  const zoomBy = (factor: number) => {
    cancelAnim()
    setView((v) => {
      const k = clamp(v.k * factor, MIN_K, MAX_K)
      if (k === v.k) return v
      const cx = size.w / 2
      const cy = size.h / 2
      return { k, x: cx - (cx - v.x) * (k / v.k), y: cy - (cy - v.y) * (k / v.k) }
    })
  }

  const applyZoom = (raw: string) => {
    setZoomDraft(null)
    const n = Number(raw.replace(/[^\d.]/g, ''))
    if (!Number.isFinite(n) || n <= 0) return
    const k = clamp(n / 100, MIN_K, MAX_K)
    cancelAnim()
    setView((v) => {
      const cx = size.w / 2
      const cy = size.h / 2
      return { k, x: cx - (cx - v.x) * (k / v.k), y: cy - (cy - v.y) * (k / v.k) }
    })
  }

  const ordered = useMemo(() => [...visibleNodes].sort((a, b) => a.z - b.z), [visibleNodes])

  const cards = useMemo(
    () =>
      ordered.map((node) => (
        <div
          className="cv-node"
          key={node.id}
          data-id={node.id}
          data-implicit={node.implicit === true ? 1 : undefined}
          data-selected={selectedId === node.id ? 1 : undefined}
          data-multi={multi.includes(node.id) ? 1 : undefined}
          data-ctrl-link={ctrlFrom === node.id ? 1 : undefined}
          data-mind={node.kind === 'mind' ? 1 : undefined}
          style={{ left: node.x, top: node.y, width: node.w, height: node.h, zIndex: node.z }}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            const rect = viewportRef.current?.getBoundingClientRect()
            if (!rect) return
            setMenu({ x: e.clientX - rect.left, y: e.clientY - rect.top, kind: 'node', nodeId: node.id })
          }}
          onPointerDownCapture={(e) => {
            // 十-1：capture 阶段判定边缘带，抢在 textarea / 按钮的 stopPropagation 之前进入拉伸
            if (e.button !== 0 || e.ctrlKey || selectedId !== node.id) return
            if ((e.target as HTMLElement).closest('.cv-actions, .cv-resize')) return
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
            const band = 12
            const nearW = e.clientX - r.left <= band
            const nearE = r.right - e.clientX <= band
            const nearN = e.clientY - r.top <= band
            const nearS = r.bottom - e.clientY <= band
            const dir = `${nearN ? 'n' : ''}${nearS ? 's' : ''}${nearW ? 'w' : ''}${nearE ? 'e' : ''}`
            if (['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].includes(dir)) {
              startResize(e, node, dir as ResizeDir)
            }
          }}
          onPointerDown={(e) => {
            // Ctrl + 左键：依次点两张卡建立连线（不进入拖拽/多选）
            if (e.ctrlKey && e.button === 0) {
              e.preventDefault()
              e.stopPropagation()
              if (!ctrlFrom) {
                setCtrlFrom(node.id)
                onSelect(node.id)
              } else if (ctrlFrom !== node.id) {
                const fromId = ctrlFrom
                if (!edges.some((x) => x.from === fromId && x.to === node.id)) {
                  onCreateEdge({ from: fromId, to: node.id, fromSide: 'right', toSide: 'left' })
                }
                setCtrlFrom(null)
              } else {
                setCtrlFrom(null)
              }
              return
            }
            if (linkMode) {
              if (!linkFrom) {
                setLinkFrom(node.id)
                onSelect(node.id)
              } else if (linkFrom !== node.id) {
                if (!edges.some((x) => x.from === linkFrom && x.to === node.id)) {
                  onCreateEdge({ from: linkFrom, to: node.id, fromSide: 'right', toSide: 'left' })
                }
                setLinkFrom(null)
                onLinkModeChange?.(false)
              }
              return
            }
            raise(node.id)
            onSelect(node.id)
            setMulti([])
            setMenu(null)
            // 整卡可拖：正文 / 图片 / 空白处都能拖；输入、代码、按钮等交给自身处理
            const target = e.target as HTMLElement
            if (e.button !== 0) return
            if (target.closest(NON_DRAG)) return
            // 内部元素（如标题栏）已自己 stopPropagation 时不会走到这里
            startNodeDrag(e, node)
          }}
        >
          {renderCard(node, dragHandle(node))}
          {node.flags?.includes('needs-regen') && <span className="cv-regen">需重新生成</span>}
          {SIDES.map((side) => (
            <span
              key={side}
              className="cv-handle"
              data-side={side}
              title="拖到另一张卡片的连接点建立连线"
              onPointerDown={(e) => startLink(e, node.id, side)}
            />
          ))}
          {selectedId === node.id &&
            RESIZE_DIRS.flatMap((dir) => {
              const hit = (
                <span
                  key={`${dir}-hit`}
                  className={`cv-resize ${dir.length === 2 ? 'corner' : 'edge-band'}`}
                  data-resize={dir}
                  role="slider"
                  tabIndex={0}
                  aria-label={`拉伸卡片：${RESIZE_LABEL[dir]}`}
                  title={`拖动调整大小（${RESIZE_LABEL[dir]}）`}
                  onPointerDown={(e) => startResize(e, node, dir)}
                />
              )
              if (dir.length !== 2) return [hit]
              // 角标动画单独一层且 pointer-events:none，命中区保持无动画，避免 zoom 下命中失效
              return [hit, <span key={`${dir}-mark`} className="cv-corner-mark" data-resize={dir} aria-hidden="true" />]
            })}
        </div>
      )),
    [ordered, renderCard, raise, dragHandle, selectedId, onSelect, nodes, edges, linkMode, linkFrom, ctrlFrom, onCreateEdge, onLinkModeChange, multi, startNodeDrag, startResize, startLink]
  )

  const edgeLayer = useMemo(() => {
    const byId = new Map(visibleNodes.map((n) => [n.id, n]))
    const list = edges.filter((e) => byId.has(e.from) && byId.has(e.to))
    return (
      <svg className="cv-edges" width="6000" height="4000" aria-hidden="true">
        <defs>
          <marker id="cv-arrow-head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="cv-arrow" />
          </marker>
        </defs>
        {list.map((e) => {
          const a = byId.get(e.from)!
          const b = byId.get(e.to)!
          const p1 = anchorOf(a, e.fromSide ?? 'right')
          const p2 = anchorOf(b, e.toSide ?? 'left')
          return (
            <g
              key={e.id}
              className="cv-edge"
              data-kind={e.kind}
              data-selected={selectedEdge === e.id ? 1 : undefined}
              onPointerDown={(ev) => {
                ev.stopPropagation()
                setSelectedEdge(e.id)
                onSelect(null)
                onSelectEdge?.(e)
              }}
              onDoubleClick={(ev) => {
                ev.stopPropagation()
                void askText({ title: '连线标签', initial: e.label || '', placeholder: '留空则清除标签', optional: true }).then((label) => {
                  if (label === null) return
                  setEdges((prev) => prev.map((x) => (x.id === e.id ? { ...x, label: label.trim() } : x)))
                })
              }}
            >
              <line className="cv-edge-hit" x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} />
              <line
                className="cv-edge-line"
                x1={p1.x}
                y1={p1.y}
                x2={p2.x}
                y2={p2.y}
                markerEnd={e.kind === 'arrow' ? 'url(#cv-arrow-head)' : undefined}              />
              {e.label && (
                <text className="cv-edge-label" x={(p1.x + p2.x) / 2} y={(p1.y + p2.y) / 2 - 8}>
                  {e.label}
                </text>
              )}
            </g>
          )
        })}
        {link &&
          (() => {
            const origin = byId.get(link.from)
            const p1 = origin ? anchorOf(origin, 'right') : link
            return <line className="cv-edge-line linking" x1={p1.x} y1={p1.y} x2={link.x} y2={link.y} />
          })()}
      </svg>
    )
  }, [visibleNodes, edges, selectedEdge, setEdges, onSelect, link])

  const dotR = Math.max(0.6, Math.min(1.6, 1.7 * view.k))

  return (
    <div
      className="cv-viewport"
      id="canvasViewport"
      ref={viewportRef}
      data-pan={panning ? 1 : undefined}
      data-drop={dropping ? 1 : undefined}
      data-linkmode={linkMode ? 1 : undefined}
      style={{
        backgroundImage: `radial-gradient(var(--cv-dot) ${dotR}px, transparent ${dotR + 0.1}px)`,
        backgroundSize: `${24 * view.k}px ${24 * view.k}px`,
        backgroundPosition: `${view.x}px ${view.y}px`
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUpAll}
      onPointerCancel={endPan}
      onContextMenu={(e) => e.preventDefault()}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!dropping) setDropping(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false)
      }}
      onDrop={(e) => void onDrop(e)}
    >
      <div
        className="cv-world"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`, transformOrigin: '0 0' }}
      >
        {partitions?.map((p) => (
          <div
            key={p.id}
            className="cv-partition"
            style={{ left: p.bounds.x, top: p.bounds.y, width: p.bounds.w, height: p.bounds.h }}
          >
            <span>{p.label}</span>
          </div>
        ))}
        {edgeLayer}
        {cards}
      </div>

      {toolbar}
      {ctrlFrom && (
        <div className="cv-ctrl-hint" role="status">
          <Ic name="link" />
          {L('再按住 Ctrl 点另一张卡建立连线 · Esc 取消', 'Ctrl-click another card to link · Esc to cancel')}
        </div>
      )}
      {marquee && (
        <div
          className="cv-marquee"
          style={{
            left: Math.min(marquee.x0, marquee.x1),
            top: Math.min(marquee.y0, marquee.y1),
            width: Math.abs(marquee.x1 - marquee.x0),
            height: Math.abs(marquee.y1 - marquee.y0)
          }}
        />
      )}
      {menu && (
        <>
          <div className="cv-menu-mask" onPointerDown={() => setMenu(null)} onContextMenu={(e) => e.preventDefault()} />
          <div className="cv-menu" style={{ left: menu.x, top: menu.y }} onPointerDown={(e) => e.stopPropagation()}>
            {menu.kind === 'canvas' ? (
              <>
                <div className="cv-menu-head">{L('新建', 'New')}</div>
                {(
                  [
                    ['doc', 'Word 文档', 'Word document'],
                    ['sheet', 'Excel 表格', 'Excel sheet'],
                    ['slide', 'PPT 幻灯片', 'PPT slides'],
                    ['md', 'Markdown', 'Markdown'],
                    ['html', 'HTML 页面', 'HTML page'],
                    ['image', '图片', 'Image'],
                    ['video', '视频', 'Video'],
                    ['audio', '音频', 'Audio'],
                    ['file', '文件（外部打开）', 'File (external)'],
                    ['mind', '思维导图', 'Mind map'],
                    ['source', '来源卡', 'Source card'],
                    ['conclusion', '结论卡', 'Conclusion card'],
                    ['design', '设计卡', 'Design card']
                  ] as const
                ).map(([kind, zh, en]) => (
                  <button
                    key={kind}
                    onClick={() => {
                      const at = menuCanvasPoint()
                      setMenu(null)
                      onCanvasMenu?.(kind, at)
                    }}
                  >
                    {L(zh, en)}
                  </button>
                ))}
                <button onClick={() => setTplMenu((v) => !v)}>{L('模板实例…', 'Template instance…')}</button>
                {tplMenu &&
                  (templates ?? []).map((t) => (
                    <button
                      key={t.id}
                      className="cv-menu-sub"
                      onClick={() => {
                        const at = menuCanvasPoint()
                        setMenu(null)
                        onCanvasMenu?.(`template:${t.id}`, at)
                      }}
                    >
                      {t.name}
                    </button>
                  ))}
                <button
                  onClick={() => {
                    const at = menuCanvasPoint()
                    setMenu(null)
                    onCanvasMenu?.('import', at)
                  }}
                >
                  导入文件
                </button>
              </>
            ) : (
              <>
                <div className="cv-menu-head">{L('卡片', 'Card')}</div>
                <button
                  onClick={() => {
                    if (menu.nodeId) onSelect(menu.nodeId)
                    setMenu(null)
                  }}
                >
                  {L('编辑 / 选中', 'Edit / Select')}
                </button>
                <button
                  onClick={() => {
                    if (menu.nodeId) duplicateNode(menu.nodeId)
                    setMenu(null)
                  }}
                >
                  {L('复制', 'Duplicate')}
                </button>
                <button
                  onClick={() => {
                    if (!menu.nodeId) return
                    const node = nodes.find((n) => n.id === menu.nodeId)
                    setMenu(null)
                    if (!node || node.kind === 'doc' || node.kind === 'browser') {
                      onCanvasMenu?.('locked', { x: 0, y: 0 })
                      return
                    }
                    setNodes((prev) => prev.filter((n) => n.id !== node.id))
                    setEdges((prev) => prev.filter((e) => e.from !== node.id && e.to !== node.id))
                    onSelect(null)
                  }}
                >
                  {L('删除', 'Delete')}
                </button>
                <button
                  onClick={() => {
                    if (menu.nodeId) onSelect(menu.nodeId)
                    setMenu(null)
                  }}
                >
                  {L('设为焦点', 'Set as focus')}
                </button>
                <button
                  onClick={() => {
                    const id = menu.nodeId
                    setMenu(null)
                    if (id) onCanvasMenu?.(`privacy:${id}`, { x: 0, y: 0 })
                  }}
                >
                  {L('切换隐私（Agent 不可见）', 'Toggle privacy (hidden from agent)')}
                </button>
              </>
            )}
          </div>
        </>
      )}
      {dropping && (
        <div className="cv-drop-hint">
          <Ic name="download" />
          <span>{L('松手导入到画布', 'Drop to import')}</span>
        </div>
      )}

      <div className="cv-zoom">
        <button title="缩小" onClick={() => zoomBy(1 / 1.15)}>
          −
        </button>
        <span className="cv-zoom-pct">
          <input
            aria-label="缩放百分比"
            value={zoomDraft ?? String(Math.round(view.k * 100))}
            onFocus={(e) => {
              setZoomDraft(String(Math.round(view.k * 100)))
              e.currentTarget.select()
            }}
            onChange={(e) => setZoomDraft(e.target.value)}
            onBlur={(e) => applyZoom(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                applyZoom(e.currentTarget.value)
                e.currentTarget.blur()
              } else if (e.key === 'Escape') {
                setZoomDraft(null)
                e.currentTarget.blur()
              }
            }}
          />
          <em>%</em>
        </span>
        <button title="放大" onClick={() => zoomBy(1.15)}>
          +
        </button>
        <span className="cv-zoom-sep" />
        <button className="cv-fit-btn" title="适应全部卡片" onClick={() => fit(true)}>
          <Ic name="layers" />
        </button>
      </div>
    </div>
  )
}
