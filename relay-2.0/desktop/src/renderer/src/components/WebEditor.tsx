import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from 'react'
import {
  WEBEDIT_CHANNEL,
  WEBEDIT_EMPTY_DOC,
  WEBEDIT_MAX_HTML,
  WEBEDIT_PROTOCOL_VERSION,
  applyWebVisualOps,
  buildWebEditSrcDoc,
  findWebElementNode,
  normalizeStyleProperty,
  parseElementTree,
  sanitizeWebHtml,
  type WebApplyResult,
  type WebElementNode,
  type WebVisualOp
} from '../../../shared/webedit'

type CreateKind = 'div' | 'text' | 'heading'

interface WebEditorProps {
  html: string
  onChange: (html: string) => void
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

interface DragState {
  pointerId: number
  x0: number
  y0: number
  x1: number
  y1: number
}

interface PendingHit {
  id: number
  rect: Rect
  kind: CreateKind
}

interface BridgeMessage {
  channel?: unknown
  v?: unknown
  type?: unknown
  path?: unknown
  text?: unknown
  count?: unknown
  id?: unknown
  value?: unknown
  prop?: unknown
  [key: string]: unknown
}

const SURFACE_BG = '#e2e8f0'
const PANEL_BG = '#f8fafc'
const BORDER = '#e2e8f0'
const INK = '#0f172a'
const MUTED = '#64748b'
const ACCENT = '#2563eb'

const inputStyle: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  border: '1px solid ' + BORDER,
  borderRadius: 5,
  padding: '4px 6px',
  fontSize: 12,
  background: '#fff',
  color: INK,
  outline: 'none'
}

const buttonStyle = (active: boolean, danger = false): CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 4,
  border: '1px solid ' + (active ? ACCENT : BORDER),
  background: active ? '#dbeafe' : danger ? '#fef2f2' : '#fff',
  color: danger ? '#b91c1c' : active ? '#1d4ed8' : INK,
  borderRadius: 5,
  padding: '4px 7px',
  fontSize: 11,
  lineHeight: 1.2,
  cursor: 'pointer',
  whiteSpace: 'nowrap'
})

function docOf(html: string): string {
  return sanitizeWebHtml((html || '').trim() || WEBEDIT_EMPTY_DOC).html
}

function pathKey(path: readonly number[] | null | undefined): string {
  return Array.isArray(path) ? path.join('.') : ''
}

function styleValue(node: WebElementNode | null, prop: string): string {
  if (!node) return ''
  const entry = node.style.find((item) => item.prop === prop)
  return entry ? entry.value : ''
}

function numericValue(raw: string): string {
  const match = /^-?\d+(?:\.\d+)?/.exec((raw || '').trim())
  return match ? match[0] : ''
}

function colorValue(raw: string): string {
  return /^#[0-9a-f]{6}$/i.test((raw || '').trim()) ? raw.trim() : '#111827'
}

function summaryOf(text: string): string {
  const value = (text || '').replace(/\s+/g, ' ').trim()
  return value.length > 36 ? value.slice(0, 36) + '…' : value
}

function firstClass(className: string): string {
  return (className || '').split(/\s+/).filter(Boolean)[0] || ''
}

function parentPathOf(path: readonly number[] | null): number[] | null {
  if (!Array.isArray(path) || path.length < 3) return null
  return path.slice(0, -1)
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, marginBottom: 8 }}>
      <span style={{ fontSize: 10, color: MUTED, letterSpacing: 0.2 }}>{label}</span>
      {children}
    </label>
  )
}

function TreeRow({
  node,
  selectedKey,
  collapsed,
  onSelect,
  onToggle
}: {
  node: WebElementNode
  selectedKey: string
  collapsed: Record<string, boolean>
  onSelect: (path: number[]) => void
  onToggle: (key: string) => void
}) {
  const key = pathKey(node.path)
  const active = selectedKey === key
  const isCollapsed = !!collapsed[key]
  const hasChildren = node.children.length > 0
  const text = summaryOf(node.text)
  return (
    <div>
      <div
        role="treeitem"
        aria-selected={active}
        onClick={() => onSelect(node.path)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 3,
          minHeight: 20,
          padding: '1px 4px 1px ' + (4 + node.depth * 10) + 'px',
          borderRadius: 4,
          cursor: 'pointer',
          background: active ? '#dbeafe' : 'transparent',
          color: active ? '#1e40af' : INK,
          fontSize: 11,
          lineHeight: 1.35,
          overflow: 'hidden'
        }}
        title={node.tag + (node.id ? '#' + node.id : '') + (text ? ' — ' + text : '')}
      >
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            if (hasChildren) onToggle(key)
          }}
          style={{
            width: 12,
            height: 14,
            border: 0,
            padding: 0,
            background: 'transparent',
            color: MUTED,
            cursor: hasChildren ? 'pointer' : 'default',
            fontSize: 9,
            lineHeight: '14px'
          }}
        >
          {hasChildren ? (isCollapsed ? '▸' : '▾') : '·'}
        </button>
        <span style={{ color: '#7c3aed', fontWeight: 600 }}>{node.tag}</span>
        {node.id ? <span style={{ color: '#0369a1' }}>#{node.id}</span> : null}
        {firstClass(node.className) ? (
          <span style={{ color: '#047857' }}>.{firstClass(node.className)}</span>
        ) : null}
        {text ? (
          <span
            style={{
              color: MUTED,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
          >
            {text}
          </span>
        ) : null}
      </div>
      {hasChildren && !isCollapsed
        ? node.children.map((child) => (
            <TreeRow
              key={pathKey(child.path)}
              node={child}
              selectedKey={selectedKey}
              collapsed={collapsed}
              onSelect={onSelect}
              onToggle={onToggle}
            />
          ))
        : null}
    </div>
  )
}

export default function WebEditor({ html, onChange }: WebEditorProps) {
  const [doc, setDoc] = useState(() => docOf(html))
  const docRef = useRef(doc)
  const [srcDoc, setSrcDoc] = useState(() => buildWebEditSrcDoc(docRef.current))
  const [selectedPath, setSelectedPath] = useState<number[] | null>(null)
  const selectedKey = pathKey(selectedPath)
  const [textDraft, setTextDraft] = useState('')
  const [mode, setMode] = useState<'select' | 'create'>('select')
  const [createKind, setCreateKind] = useState<CreateKind>('div')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ '0.0': true })
  const [bridgeReady, setBridgeReady] = useState(false)
  const [badMessages, setBadMessages] = useState(0)
  const [bridgeBad, setBridgeBad] = useState(0)
  const [status, setStatus] = useState('点击元素选中；双击元素原地改文本；框选创建块')
  const [dragRect, setDragRect] = useState<Rect | null>(null)

  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const pendingHitRef = useRef<PendingHit | null>(null)
  const hitIdRef = useRef(0)
  const lastEmittedRef = useRef<string | null>(null)
  const handlerRef = useRef<(event: MessageEvent) => void>(() => {})

  const tree = parseElementTree(doc)
  const selectedNode = findWebElementNode(tree.root, selectedPath)

  const post = (message: Record<string, unknown>): boolean => {
    const target = frameRef.current?.contentWindow
    if (!target) return false
    target.postMessage(
      { ...message, channel: WEBEDIT_CHANNEL, v: WEBEDIT_PROTOCOL_VERSION },
      '*'
    )
    return true
  }

  const commitDoc = (next: string, structural: boolean, emit = true): void => {
    docRef.current = next
    setDoc(next)
    if (structural) {
      setSrcDoc(buildWebEditSrcDoc(next))
      setBridgeReady(false)
    }
    if (emit) {
      lastEmittedRef.current = next
      onChange(next)
    }
  }

  const replayOp = (op: WebVisualOp, result: WebApplyResult, index: number): void => {
    const path = result.paths[index]
    if (!Array.isArray(path)) return
    if (op.op === 'setText') {
      post({ type: 'setText', path, value: op.value == null ? '' : String(op.value) })
      return
    }
    if (op.op === 'setStyle') {
      const prop = normalizeStyleProperty(String(op.prop || ''))
      if (!prop) return
      post({ type: 'setStyle', path, prop, value: op.value == null ? '' : String(op.value) })
    }
  }

  const runOps = (
    ops: WebVisualOp[],
    structural: boolean,
    replay = true
  ): WebApplyResult => {
    const result = applyWebVisualOps(docRef.current, ops)
    if (result.applied === 0) {
      const reason = result.rejected[0]?.reason || '未知原因'
      setStatus('操作被拒绝：' + reason)
      return result
    }
    commitDoc(result.html, structural)
    if (replay && !structural) {
      if (!bridgeReady) {
        // A property edit can land while the srcdoc is still loading. Reload
        // instead of silently dropping the live patch.
        setSrcDoc(buildWebEditSrcDoc(result.html))
        setBridgeReady(false)
      } else {
        ops.forEach((op, index) => replayOp(op, result, index))
      }
    }
    setStatus('已应用 ' + result.applied + ' 项操作')
    return result
  }

  const applyText = (value: string): void => {
    if (!selectedPath) return
    setTextDraft(value)
    runOps([{ op: 'setText', path: selectedPath, value }], false)
  }

  const applyStyle = (propName: string, value: string): void => {
    if (!selectedPath) return
    const prop = normalizeStyleProperty(propName)
    if (!prop) {
      setStatus('不支持的样式属性：' + propName)
      return
    }
    runOps([{ op: 'setStyle', path: selectedPath, prop, value }], false)
  }

  const applyNumberStyle = (propName: string, raw: string, unit = 'px'): void => {
    const trimmed = raw.trim()
    if (!trimmed) {
      applyStyle(propName, '')
      return
    }
    const value = Number(trimmed)
    if (!Number.isFinite(value)) return
    applyStyle(propName, String(value) + unit)
  }

  const createAt = (parentPath: number[], rect: Rect, kind: CreateKind, index: number): void => {
    const style: Record<string, string> = {}
    let element: WebVisualOp['element']
    if (kind === 'div') {
      style.minHeight = Math.max(32, Math.round(rect.h)) + 'px'
      style.width = Math.max(32, Math.round(rect.w)) + 'px'
      style.padding = '8px'
      style.border = '1px dashed #94a3b8'
      style.boxSizing = 'border-box'
      element = { tag: 'div', style }
    } else if (kind === 'heading') {
      element = { tag: 'h2', text: '新的标题' }
    } else {
      element = { tag: 'p', text: '新的文本块' }
    }
    const result = runOps(
      [{ op: 'insert', parentPath, index, element }],
      true
    )
    if (result.applied > 0) {
      const path = result.paths[0]
      setSelectedPath(Array.isArray(path) ? path : null)
      setMode('select')
      setDragRect(null)
      setStatus('已在父节点 ' + parentPath.join('/') + ' 创建' + (kind === 'div' ? '容器' : kind === 'heading' ? '标题' : '文本块'))
    }
  }

  const requestHit = (rect: Rect): void => {
    if (!bridgeReady) {
      setStatus('预览尚未就绪，稍后重试')
      return
    }
    hitIdRef.current += 1
    const pending: PendingHit = { id: hitIdRef.current, rect, kind: createKind }
    pendingHitRef.current = pending
    const sent = post({
      type: 'hit',
      id: pending.id,
      x: rect.x + rect.w / 2,
      y: rect.y + rect.h / 2,
      w: rect.w,
      h: rect.h
    })
    if (!sent) {
      pendingHitRef.current = null
      setStatus('无法向预览发送命中测试')
    }
  }

  const onOverlayDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const box = event.currentTarget.getBoundingClientRect()
    const x = event.clientX - box.left
    const y = event.clientY - box.top
    dragRef.current = { pointerId: event.pointerId, x0: x, y0: y, x1: x, y1: y }
    setDragRect({ x, y, w: 0, h: 0 })
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch (error) {
      void error
    }
  }

  const onOverlayMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const box = event.currentTarget.getBoundingClientRect()
    drag.x1 = Math.max(0, Math.min(box.width, event.clientX - box.left))
    drag.y1 = Math.max(0, Math.min(box.height, event.clientY - box.top))
    setDragRect({
      x: Math.min(drag.x0, drag.x1),
      y: Math.min(drag.y0, drag.y1),
      w: Math.abs(drag.x1 - drag.x0),
      h: Math.abs(drag.y1 - drag.y0)
    })
  }

  const onOverlayUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch (error) {
      void error
    }
    const rect: Rect = {
      x: Math.min(drag.x0, drag.x1),
      y: Math.min(drag.y0, drag.y1),
      w: Math.abs(drag.x1 - drag.x0),
      h: Math.abs(drag.y1 - drag.y0)
    }
    setDragRect(null)
    if (rect.w < 8 || rect.h < 8) {
      setStatus('框太小：请拖出一个至少 8×8 的框')
      return
    }
    requestHit(rect)
  }

  const cancelDrag = (): void => {
    dragRef.current = null
    setDragRect(null)
  }

  const onSelectPath = (path: number[]): void => {
    setSelectedPath(path)
    post({ type: 'select', path })
  }

  const toggleCollapsed = (key: string): void => {
    setCollapsed((previous) => ({ ...previous, [key]: !previous[key] }))
  }

  const removeSelected = (): void => {
    if (!selectedPath || !selectedNode) return
    const tag = selectedNode.tag
    if (tag === 'html' || tag === 'head' || tag === 'body') {
      setStatus('不能删除文档结构节点')
      return
    }
    const result = runOps([{ op: 'remove', path: selectedPath }], true)
    if (result.applied > 0) {
      setSelectedPath(null)
      setStatus('已删除 <' + tag + '>')
    }
  }

  const moveSelected = (delta: number): void => {
    if (!selectedPath || !selectedNode) return
    const tag = selectedNode.tag
    const parentPath = parentPathOf(selectedPath)
    if (!parentPath || tag === 'html' || tag === 'head' || tag === 'body') {
      setStatus('该节点不可移动')
      return
    }
    const parentNode = findWebElementNode(tree.root, parentPath)
    const currentIndex = selectedPath[selectedPath.length - 1]
    const index = currentIndex + delta
    if (!parentNode || index < 0 || index >= parentNode.children.length) {
      setStatus('已经到同级边界')
      return
    }
    const result = runOps(
      [{ op: 'move', path: selectedPath, parentPath, index }],
      true
    )
    if (result.applied > 0) {
      setSelectedPath(Array.isArray(result.paths[0]) ? result.paths[0] : null)
      setStatus('已移动节点')
    }
  }

  const canRemove = !!selectedNode && !['html', 'head', 'body'].includes(selectedNode.tag)
  const moveParentPath = parentPathOf(selectedPath)
  const moveParent = moveParentPath ? findWebElementNode(tree.root, moveParentPath) : null
  const siblingIndex = selectedPath ? selectedPath[selectedPath.length - 1] : -1
  const canMove = canRemove && !!moveParentPath && !!moveParent
  const canMoveUp = canMove && siblingIndex > 0
  const canMoveDown = canMove && siblingIndex >= 0 && siblingIndex < (moveParent?.children.length ?? 0) - 1

  const handleBridgeMessage = (event: MessageEvent): void => {
    const frame = frameRef.current
    const data = event.data as BridgeMessage | null
    const looksOurs =
      !!data &&
      typeof data === 'object' &&
      (data.channel === WEBEDIT_CHANNEL ||
        data.v !== undefined ||
        data.type === 'ready' ||
        data.type === 'select')
    if (!frame || event.source !== frame.contentWindow) {
      if (looksOurs) setBadMessages((count) => count + 1)
      return
    }
    if (!data || typeof data !== 'object') {
      setBadMessages((count) => count + 1)
      return
    }
    if (data.channel !== WEBEDIT_CHANNEL || data.v !== WEBEDIT_PROTOCOL_VERSION) {
      setBadMessages((count) => count + 1)
      return
    }
    if (data.type === 'ready') {
      setBridgeReady(true)
      setStatus('预览就绪：点击选中，双击改文本，框选创建')
      return
    }
    if (data.type === 'select') {
      if (Array.isArray(data.path) && data.path.every((value) => Number.isInteger(value))) {
        setSelectedPath(data.path as number[])
      } else {
        setSelectedPath(null)
      }
      return
    }
    if (data.type === 'commitText') {
      const path = Array.isArray(data.path) ? (data.path as number[]) : null
      if (!path || typeof data.text !== 'string') {
        setBadMessages((count) => count + 1)
        return
      }
      const result = applyWebVisualOps(docRef.current, [
        { op: 'setText', path, value: data.text }
      ])
      if (result.applied > 0) {
        commitDoc(result.html, false)
        setSelectedPath(path)
        setStatus('行内文本已保存')
      } else {
        setStatus('行内文本保存失败：' + (result.rejected[0]?.reason || '未知原因'))
      }
      return
    }
    if (data.type === 'hitResult') {
      const pending = pendingHitRef.current
      if (!pending || data.id !== pending.id || !Array.isArray(data.path)) {
        setBadMessages((count) => count + 1)
        return
      }
      pendingHitRef.current = null
      createAt(
        data.path as number[],
        pending.rect,
        pending.kind,
        Number.isInteger(data.index) ? Number(data.index) : 0
      )
      return
    }
    if (data.type === 'invalid') {
      setBridgeBad(Number(data.count) || 0)
      return
    }
    setBadMessages((count) => count + 1)
  }

  handlerRef.current = handleBridgeMessage

  useEffect(() => {
    const listener = (event: MessageEvent): void => handlerRef.current(event)
    window.addEventListener('message', listener)
    return () => window.removeEventListener('message', listener)
  }, [])

  useEffect(() => {
    if (html === lastEmittedRef.current) {
      lastEmittedRef.current = null
      return
    }
    const next = docOf(html)
    if (next !== docRef.current) {
      docRef.current = next
      setDoc(next)
      setSrcDoc(buildWebEditSrcDoc(next))
      setBridgeReady(false)
      setSelectedPath(null)
      setStatus('外部源码已更新')
    }
    if ((html || '').trim() && next !== html) {
      lastEmittedRef.current = next
      onChange(next)
    }
  }, [html, onChange])

  useEffect(() => {
    if (bridgeReady && selectedPath) post({ type: 'select', path: selectedPath })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridgeReady, selectedKey])

  useEffect(() => {
    setTextDraft(selectedNode ? selectedNode.text : '')
  }, [selectedKey, selectedNode?.text])

  const fontSize = numericValue(styleValue(selectedNode, 'font-size'))
  const padding = numericValue(styleValue(selectedNode, 'padding'))
  const margin = numericValue(styleValue(selectedNode, 'margin'))
  const width = numericValue(styleValue(selectedNode, 'width'))
  const height = numericValue(styleValue(selectedNode, 'height'))
  const radius = numericValue(styleValue(selectedNode, 'border-radius'))
  const color = styleValue(selectedNode, 'color')
  const background = styleValue(selectedNode, 'background-color')
  const positionValue = styleValue(selectedNode, 'position') || 'static'
  const left = numericValue(styleValue(selectedNode, 'left'))
  const top = numericValue(styleValue(selectedNode, 'top'))

  const applyOffset = (propName: 'left' | 'top', raw: string): void => {
    if (!selectedPath) return
    const trimmed = raw.trim()
    if (!trimmed) {
      applyStyle(propName, '')
      return
    }
    const value = Number(trimmed)
    if (!Number.isFinite(value)) return
    const ops: WebVisualOp[] = []
    if (positionValue === 'static') {
      ops.push({ op: 'setStyle', path: selectedPath, prop: 'position', value: 'relative' })
    }
    ops.push({ op: 'setStyle', path: selectedPath, prop: propName, value: String(value) + 'px' })
    runOps(ops, false)
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        color: INK,
        background: PANEL_BG,
        fontSize: 12
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          flexWrap: 'wrap',
          padding: '5px 6px',
          borderBottom: '1px solid ' + BORDER,
          background: '#fff'
        }}
      >
        <button
          type="button"
          onClick={() => {
            setMode('select')
            setDragRect(null)
            setStatus('选择模式：点击元素选中，双击元素改文本')
          }}
          style={buttonStyle(mode === 'select')}
        >
          选择
        </button>
        <button
          type="button"
          onClick={() => {
            setMode('create')
            setStatus('框选模式：在预览上拖出一个框，自动挂到命中的父节点')
          }}
          style={buttonStyle(mode === 'create')}
        >
          框选创建
        </button>
        {mode === 'create' ? (
          <select
            value={createKind}
            onChange={(event) => setCreateKind(event.target.value as CreateKind)}
            style={{ ...inputStyle, width: 'auto', padding: '3px 4px' }}
            title="框选后创建的块类型"
          >
            <option value="div">容器 div</option>
            <option value="text">文本块 p</option>
            <option value="heading">标题 h2</option>
          </select>
        ) : null}
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: 10, color: MUTED }}>
          {doc.length}/{WEBEDIT_MAX_HTML}
        </span>
        <span
          title="非法 postMessage 数量（父窗口 / 桥接）"
          style={{
            fontSize: 10,
            color: badMessages + bridgeBad > 0 ? '#b91c1c' : MUTED,
            border: '1px solid ' + BORDER,
            borderRadius: 4,
            padding: '2px 4px'
          }}
        >
          非法消息 {badMessages + bridgeBad}
        </span>
      </div>

      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <aside
          style={{
            width: 158,
            flexShrink: 0,
            borderRight: '1px solid ' + BORDER,
            background: '#fff',
            overflow: 'auto',
            padding: '4px 2px'
          }}
        >
          <div
            style={{
              fontSize: 10,
              color: MUTED,
              padding: '2px 6px 4px',
              position: 'sticky',
              top: 0,
              background: '#fff',
              zIndex: 1
            }}
          >
            元素树 · {tree.count} 个节点
          </div>
          {tree.root ? (
            <TreeRow
              node={tree.root}
              selectedKey={selectedKey}
              collapsed={collapsed}
              onSelect={onSelectPath}
              onToggle={toggleCollapsed}
            />
          ) : (
            <div style={{ padding: 8, color: MUTED, fontSize: 11 }}>没有可解析的元素</div>
          )}
        </aside>

        <main
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            background: SURFACE_BG
          }}
        >
          <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
            <iframe
              ref={frameRef}
              title="webedit-preview"
              sandbox="allow-scripts"
              srcDoc={srcDoc}
              style={{
                width: '100%',
                height: '100%',
                border: 0,
                background: '#fff',
                display: 'block'
              }}
            />
            {mode === 'create' ? (
              <div
                onPointerDown={onOverlayDown}
                onPointerMove={onOverlayMove}
                onPointerUp={onOverlayUp}
                onPointerCancel={cancelDrag}
                style={{
                  position: 'absolute',
                  inset: 0,
                  cursor: 'crosshair',
                  touchAction: 'none',
                  userSelect: 'none',
                  background: 'rgba(37, 99, 235, 0.04)'
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    left: 6,
                    top: 6,
                    background: 'rgba(255,255,255,.92)',
                    border: '1px solid ' + ACCENT,
                    borderRadius: 4,
                    padding: '2px 6px',
                    fontSize: 10,
                    color: '#1e40af',
                    pointerEvents: 'none'
                  }}
                >
                  拖框创建 {createKind === 'div' ? '容器' : createKind === 'heading' ? '标题' : '文本块'}
                </div>
                {dragRect ? (
                  <div
                    style={{
                      position: 'absolute',
                      left: dragRect.x,
                      top: dragRect.y,
                      width: dragRect.w,
                      height: dragRect.h,
                      border: '1px solid ' + ACCENT,
                      background: 'rgba(37, 99, 235, 0.14)',
                      pointerEvents: 'none'
                    }}
                  />
                ) : null}
              </div>
            ) : null}
            {!bridgeReady ? (
              <div
                style={{
                  position: 'absolute',
                  right: 8,
                  bottom: 8,
                  background: 'rgba(15,23,42,.78)',
                  color: '#fff',
                  borderRadius: 4,
                  padding: '3px 7px',
                  fontSize: 10,
                  pointerEvents: 'none'
                }}
              >
                预览载入中…
              </div>
            ) : null}
          </div>
          <div
            style={{
              flexShrink: 0,
              borderTop: '1px solid ' + BORDER,
              background: '#fff',
              padding: '3px 7px',
              fontSize: 10,
              color: MUTED,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }}
            title={status}
          >
            {status}
          </div>
        </main>

        <aside
          style={{
            width: 188,
            flexShrink: 0,
            borderLeft: '1px solid ' + BORDER,
            background: '#fff',
            overflow: 'auto',
            padding: '6px 7px'
          }}
        >
          <div style={{ fontSize: 10, color: MUTED, marginBottom: 6 }}>属性</div>
          {!selectedNode ? (
            <div style={{ color: MUTED, fontSize: 11, lineHeight: 1.6 }}>
              点击预览里的元素，或在左侧元素树里选一个节点。
            </div>
          ) : (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 6 }}>
                <b style={{ color: '#7c3aed', fontSize: 12 }}>{selectedNode.tag}</b>
                {selectedNode.id ? (
                  <span style={{ color: '#0369a1', fontSize: 10 }}>#{selectedNode.id}</span>
                ) : null}
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  disabled={!canMoveUp}
                  onClick={() => moveSelected(-1)}
                  style={{ ...buttonStyle(false), opacity: canMoveUp ? 1 : 0.4, padding: '2px 5px' }}
                  title="在同级里上移"
                >
                  ↑
                </button>
                <button
                  type="button"
                  disabled={!canMoveDown}
                  onClick={() => moveSelected(1)}
                  style={{ ...buttonStyle(false), opacity: canMoveDown ? 1 : 0.4, padding: '2px 5px' }}
                  title="在同级里下移"
                >
                  ↓
                </button>
                <button
                  type="button"
                  disabled={!canRemove}
                  onClick={removeSelected}
                  style={{
                    ...buttonStyle(false, true),
                    opacity: canRemove ? 1 : 0.4,
                    padding: '2px 5px'
                  }}
                  title="删除选中元素"
                >
                  删
                </button>
              </div>
              <div style={{ fontSize: 10, color: MUTED, marginBottom: 7 }}>
                path {selectedPath?.join('/')}
              </div>

              <Field label="文本">
                <textarea
                  value={textDraft}
                  rows={2}
                  onChange={(event) => applyText(event.target.value)}
                  onPointerDown={(event) => event.stopPropagation()}
                  style={{ ...inputStyle, resize: 'vertical', minHeight: 40 }}
                />
              </Field>

              <Field label="文字颜色">
                <div style={{ display: 'flex', gap: 4 }}>
                  <input
                    type="color"
                    value={colorValue(color)}
                    onChange={(event) => applyStyle('color', event.target.value)}
                    style={{ width: 28, height: 24, padding: 0, border: '1px solid ' + BORDER, background: '#fff' }}
                  />
                  <input
                    value={color}
                    placeholder="#111827"
                    onChange={(event) => applyStyle('color', event.target.value)}
                    style={inputStyle}
                  />
                </div>
              </Field>

              <Field label="背景色">
                <div style={{ display: 'flex', gap: 4 }}>
                  <input
                    type="color"
                    value={colorValue(background)}
                    onChange={(event) => applyStyle('backgroundColor', event.target.value)}
                    style={{ width: 28, height: 24, padding: 0, border: '1px solid ' + BORDER, background: '#fff' }}
                  />
                  <input
                    value={background}
                    placeholder="transparent"
                    onChange={(event) => applyStyle('backgroundColor', event.target.value)}
                    style={inputStyle}
                  />
                </div>
              </Field>

              <div style={{ display: 'flex', gap: 6 }}>
                <div style={{ flex: 1 }}>
                  <Field label="字号 px">
                    <input
                      type="number"
                      min={6}
                      max={200}
                      value={fontSize}
                      onChange={(event) => applyNumberStyle('fontSize', event.target.value)}
                      style={inputStyle}
                    />
                  </Field>
                </div>
                <div style={{ flex: 1 }}>
                  <Field label="圆角 px">
                    <input
                      type="number"
                      min={0}
                      max={200}
                      value={radius}
                      onChange={(event) => applyNumberStyle('borderRadius', event.target.value)}
                      style={inputStyle}
                    />
                  </Field>
                </div>
              </div>

              <Field label="对齐">
                <select
                  value={styleValue(selectedNode, 'text-align') || 'left'}
                  onChange={(event) => applyStyle('textAlign', event.target.value)}
                  style={inputStyle}
                >
                  <option value="left">左对齐</option>
                  <option value="center">居中</option>
                  <option value="right">右对齐</option>
                  <option value="justify">两端对齐</option>
                </select>
              </Field>

              <div style={{ display: 'flex', gap: 6 }}>
                <div style={{ flex: 1 }}>
                  <Field label="内边距 px">
                    <input
                      type="number"
                      min={0}
                      max={200}
                      value={padding}
                      onChange={(event) => applyNumberStyle('padding', event.target.value)}
                      style={inputStyle}
                    />
                  </Field>
                </div>
                <div style={{ flex: 1 }}>
                  <Field label="外边距 px">
                    <input
                      type="number"
                      min={0}
                      max={200}
                      value={margin}
                      onChange={(event) => applyNumberStyle('margin', event.target.value)}
                      style={inputStyle}
                    />
                  </Field>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 6 }}>
                <div style={{ flex: 1 }}>
                  <Field label="宽 px（空=auto）">
                    <input
                      type="number"
                      min={0}
                      value={width}
                      onChange={(event) => applyNumberStyle('width', event.target.value)}
                      style={inputStyle}
                    />
                  </Field>
                </div>
                <div style={{ flex: 1 }}>
                  <Field label="高 px（空=auto）">
                    <input
                      type="number"
                      min={0}
                      value={height}
                      onChange={(event) => applyNumberStyle('height', event.target.value)}
                      style={inputStyle}
                    />
                  </Field>
                </div>
              </div>

              <Field label="定位">
                <select
                  value={positionValue}
                  onChange={(event) => applyStyle('position', event.target.value)}
                  style={inputStyle}
                >
                  <option value="static">static（文档流）</option>
                  <option value="relative">relative（相对偏移）</option>
                  <option value="absolute">absolute（绝对定位）</option>
                  <option value="fixed">fixed（视口固定）</option>
                  <option value="sticky">sticky（吸顶）</option>
                </select>
              </Field>

              <div style={{ display: 'flex', gap: 6 }}>
                <div style={{ flex: 1 }}>
                  <Field label="左 px（static 自动改 relative）">
                    <input
                      type="number"
                      value={left}
                      onChange={(event) => applyOffset('left', event.target.value)}
                      style={inputStyle}
                    />
                  </Field>
                </div>
                <div style={{ flex: 1 }}>
                  <Field label="上 px">
                    <input
                      type="number"
                      value={top}
                      onChange={(event) => applyOffset('top', event.target.value)}
                      style={inputStyle}
                    />
                  </Field>
                </div>
              </div>

              <Field label="透明度">
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={styleValue(selectedNode, 'opacity') || '1'}
                  onChange={(event) => applyStyle('opacity', event.target.value)}
                  style={{ width: '100%' }}
                />
              </Field>
            </div>
          )}
        </aside>
      </div>
    </div>
  )
}
