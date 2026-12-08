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
import type { AgentStatus } from '../../../shared/agent'
import { CONTEXT_LENGTHS, contextLengthSupportOf, type ReasoningEffort } from '../../../shared/agent'
import { DESIGN_LANGUAGE_PRESETS, type DesignLanguage } from '../../../shared/design'
import type { BlockView, CanvasPartition, PermissionCategory, PermissionMode, SessionItem } from '../../../shared/protocol'
import { Ic } from './Icon'
import { BoboMark } from './BoboMark'
import Composer from './Composer'
import Canvas, { type CanvasEdge, type CanvasNode, type DroppedFile } from './Canvas'
import CanvasToolbar from './CanvasToolbar'
import type { RelayCtx, SettingsSection } from '../lib/types'
import type { ProjectItem } from '../lib/projects'
import type { Lang } from '../lib/prefs'
import { PROVIDER_PRESETS, providerOfModel, type ListedModel } from '../lib/models'
import { actorMeta, escapeHtml } from '../lib/format'
import { sanitizeHtmlForDom } from '../lib/sanitize'
import { makeT } from '../lib/i18n'
import { DesignCard, TemplateCard, ContinueZone, DesignGeometry } from './DesignCards'
import FeedbackCapsule from './FeedbackCapsule'
import AgentStatusBadge from './AgentStatus'
import type { ProjectFile } from '../../../shared/protocol'
import { askText } from './Dialogs'
import ExportCapsule from './ExportCapsule'
import Markdown from './Markdown'
import WebEditor from './WebEditor'
import { SheetGrid } from './SheetGrid'
import { DeckEditor } from './DeckEditor'

type DragHandle = { onPointerDown: (e: ReactPointerEvent) => void }

/** 十三-22.2：引导卡作为真实画布节点存在（空画布才出现，建卡后自动移除） */
const ENTRY_ID = '__entry__'
const REPLY_ID = '__agent_reply__'

/**
 * 十-2.4：格式按钮点击时 textarea 会失焦，document.activeElement 拿不到编辑器。
 * 这里记住最后一次进入的块编辑区，供 bold/list/link 在失焦后仍作用于正确目标。
 */
let lastBlockEditor: HTMLElement | null = null
if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (e) => {
    const el = (e.target as HTMLElement)?.closest?.('.block-body') as HTMLElement | null
    if (el) lastBlockEditor = el
  })
}

/** C14/C15：新建圆环 9 类 + 旧类型，共 14 类 */
export type NewCardKind =
  | 'doc'
  | 'sheet'
  | 'slide'
  | 'md'
  | 'html'
  | 'image'
  | 'video'
  | 'audio'
  | 'file'
  | 'mind'
  | 'source'
  | 'conclusion'
  | 'design'
  | 'template'


type BlockProps = {
  block: BlockView
  fxKind: string | null
  typingText: string | null
  editMode: boolean
  ctx: RelayCtx
}

function TypingBody({ text, baseRev, blockId, onRejected }: { text: string; baseRev: number; blockId: string; onRejected: (msg: string) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const done = useRef(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    done.current = false
    el.textContent = ''
    let i = 0
    let timer: number | undefined
    const tick = () => {
      if (!el.isConnected) return
      i += 1
      el.textContent = text.slice(0, i)
      if (i < text.length) {
        timer = window.setTimeout(tick, 28)
      } else if (!done.current) {
        done.current = true
        el.classList.remove('typing-caret')
        void window.relay.commit({ blockId, html: escapeHtml(text), baseRev }).then((res) => {
          if (res.ok) return
          if (el.isConnected && typeof res.data?.html === 'string') el.innerHTML = sanitizeHtmlForDom(res.data.html)
          onRejected(res.message ?? '写入被拒')
        })
      }
    }
    timer = window.setTimeout(tick, 200)
    return () => window.clearTimeout(timer)
  }, [text, blockId, baseRev, onRejected])
  return <div className="block-body typing-caret" ref={ref} />
}

function Block({ block, fxKind, typingText, editMode, ctx }: BlockProps) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const timer = useRef<number | null>(null)
  const dirty = useRef(false)
  const conflictTimer = useRef<number | null>(null)
  const [conflict, setConflict] = useState<string | null>(null)
  const editable = (editMode && block.rev > 0) || block.editable
  const meta = actorMeta(block.author)
  const isTyping = typingText !== null

  const markConflict = useCallback((msg: string) => {
    setConflict(msg)
    if (conflictTimer.current) window.clearTimeout(conflictTimer.current)
    conflictTimer.current = window.setTimeout(() => setConflict(null), 2800)
  }, [])

  useEffect(() => {
    return () => {
      if (conflictTimer.current) window.clearTimeout(conflictTimer.current)
      if (timer.current) window.clearTimeout(timer.current)
    }
  }, [])

  useEffect(() => {
    const el = bodyRef.current
    if (!el || isTyping) return
    if (document.activeElement === el) return
    const clean = sanitizeHtmlForDom(block.html)
    if (el.innerHTML !== clean) el.innerHTML = clean
  }, [block.html, isTyping])

  useEffect(() => {
    if (!isTyping) return
    const el = bodyRef.current
    if (el) el.textContent = ''
  }, [isTyping])

  const commit = () => {
    const el = bodyRef.current
    if (!el || !dirty.current) return
    dirty.current = false
    void window.relay.commit({ blockId: block.id, html: el.innerHTML, baseRev: block.rev }).then((res) => {
      if (res.ok) return
      const authoritative = typeof res.data?.html === 'string' ? res.data.html : block.html
      if (el.isConnected) el.innerHTML = sanitizeHtmlForDom(authoritative)
      markConflict(res.message ?? '写入被拒')
      ctx.pushToast(`${res.message ?? '写入被拒'} · 已回滚到账本版本`, 'danger')
    })
  }

  const onInput = () => {
    if (!editable) return
    dirty.current = true
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(commit, 400)
  }

  return (
    <div
      className={`block block-${block.kind}${fxKind ? ` fx-${fxKind}` : ''}`}
      data-id={block.id}
      data-author={meta.key}
      data-conflict={conflict ? '1' : undefined}
    >
      <span className="block-rule" />
      {isTyping ? (
        <TypingBody
          text={typingText ?? ''}
          baseRev={block.rev}
          blockId={block.id}
          onRejected={(msg) => {
            markConflict(msg)
            ctx.pushToast(`${msg} · 已回滚到账本版本`, 'danger')
          }}
        />
      ) : (
        <div
          className="block-body"
          ref={bodyRef}
          contentEditable={editable}
          suppressContentEditableWarning
          spellCheck={false}
          data-placeholder={block.placeholder || ''}
          onFocus={() => {
            if (editable && block.rev > 0) void window.relay.beginEdit(block.id)
          }}
          onInput={onInput}
          onBlur={() => {
            if (timer.current) window.clearTimeout(timer.current)
            commit()
            dirty.current = false
          }}
          onPaste={(e) => {
            if (!editable) return
            e.preventDefault()
            const text = e.clipboardData.getData('text/plain')
            document.execCommand('insertText', false, text)
          }}
          onClick={(e) => {
            const target = e.target as HTMLElement
            if (target.tagName === 'A') e.preventDefault()
          }}
        />
      )}
      <span className="block-tag">
        {block.id} · {block.author ? meta.label : '未写入'} · rev {block.rev} · {block.hash}
      </span>
      {conflict && (
        <span className="block-conflict" role="status">
          <Ic name="shield-alert" />
          {conflict} · 已回滚到账本版本
        </span>
      )}
    </div>
  )
}

const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: '待开始',
  running: '执行中',
  suspended: '你持有浏览器',
  paused: '已暂停',
  deferred: '已暂停 · 可补充',
  waiting_user: '等待你',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消'
}

const STATUS_EN: Record<AgentStatus, string> = {
  idle: 'Ready',
  running: 'Running',
  suspended: 'You hold the browser',
  paused: 'Paused',
  deferred: 'Paused · can add',
  waiting_user: 'Waiting for you',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled'
}

/* ---------- 画布卡片 ---------- */

function DocCard({
  ctx,
  editMode,
  setEditMode,
  drag,
  node
}: {
  ctx: RelayCtx
  editMode: boolean
  setEditMode: (v: boolean) => void
  drag: DragHandle
  node: CanvasNode
}) {
  const { state, act } = ctx
  const agent = state.agent
  const L = makeT(ctx.prefs.lang)
  const scrollRef = useRef<HTMLDivElement>(null)
  const paperRef = useRef<HTMLElement>(null)
  const ownDocId = typeof node.meta?.docId === 'string' ? node.meta.docId : undefined
  // 旧卡片（id=doc）代表第一份文档；新卡按 meta.docId 判断是否在编辑态
  const firstDocId = state.docs?.[0]?.id ?? state.doc.id
  const targetDocId = ownDocId ?? firstDocId
  const isActive = targetDocId === state.doc.id

  useEffect(() => {
    const targetId = state.typing?.blockId || state.fx?.blockId
    if (!targetId) return
    const scroller = scrollRef.current
    const block = paperRef.current?.querySelector(`.block[data-id="${targetId}"]`)
    if (!scroller || !block) return
    const bRect = block.getBoundingClientRect()
    const sRect = scroller.getBoundingClientRect()
    const next = scroller.scrollTop + (bRect.top - sRect.top) - (scroller.clientHeight / 2 - block.clientHeight / 2)
    if (Math.abs(next - scroller.scrollTop) > 24) scroller.scrollTo({ top: Math.max(0, next), behavior: 'smooth' })
  }, [state.typing?.text, state.fx?.at, state.typing?.blockId, state.fx?.blockId])

  if (!isActive) {
    return (
      <div className="cv-card" data-kind="doc" data-doc-idle="1">
        <header className="cv-head" onPointerDown={drag.onPointerDown}>
          <Ic name="file-text" />
          <b>{node.label || state.docs?.find((d) => d.id === targetDocId)?.file || L('文档.docx', 'Document.docx')}</b>
          <span className="cv-live" data-state="idle">
            {L('未打开', 'Closed')}
          </span>
        </header>
        <div
          className="cv-body cv-doc-idle"
          role="button"
          tabIndex={0}
          title={L('打开这份 Word 文档', 'Open this Word document')}
          onClick={() => {
            void act({ type: 'doc:switch', docId: targetDocId })
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              void act({ type: 'doc:switch', docId: targetDocId })
            }
          }}
        >
          <Ic name="file-text" />
          <b>{node.label || state.docs?.find((d) => d.id === targetDocId)?.file || L('独立文档', 'Standalone document')}</b>
          <span>{L('这是独立的一份 Word 文档；点卡片打开后即可编辑。', 'This is a separate Word document. Click to open and edit.')}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="cv-card" data-kind="doc">
      <header className="cv-head" onPointerDown={drag.onPointerDown}>
        <Ic name="file-text" />
        <b>{state.doc.title}.docx</b>
        <span className="cv-live" data-state={agent.status}>
          {agent.status === 'running' && <i className="pulse-dot" />}
          {L(STATUS_LABEL[agent.status], STATUS_EN[agent.status])}
        </span>
        <div className="cv-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button className={`cv-btn${editMode ? ' is-on' : ''}`} onClick={() => setEditMode(!editMode)}>
            <Ic name={editMode ? 'check' : 'pencil'} />
            {editMode ? L('完成', 'Done') : L('编辑', 'Edit')}
          </button>
          <button className="cv-btn" onClick={() => void act({ type: 'export' })}>
            <Ic name="download" />
            {L('导出', 'Export')}
          </button>
        </div>
      </header>
      <div className="cv-body cv-doc" ref={scrollRef}>
        <article className={`paper${editMode ? ' editing' : ''}`} id="paper" ref={paperRef}>
          <div className="paper-kicker">
            <span>{state.doc.title || L('未命名文档', 'Untitled document')}</span>
            <span>{L('独立 Word 文档', 'Standalone Word document')}</span>
          </div>
          <div className="paper-blocks">
            {state.blocks.map((b) => (
              <Block
                key={b.id}
                block={b}
                fxKind={state.fx?.blockId === b.id ? state.fx.kind : null}
                typingText={state.typing?.blockId === b.id ? state.typing.text : null}
                editMode={editMode}
                ctx={ctx}
              />
            ))}
          </div>
          <div className="paper-sign">
            <span>{state.doc.file}</span>
            <span>{state.blocks.length} {L('个内容块', 'content blocks')}</span>
          </div>
        </article>
      </div>
    </div>
  )
}

/** 画布上的浏览器只是入口卡，真正的浏览器在右栏标签里 */
function BrowserLinkCard({ ctx, drag, onOpen }: { ctx: RelayCtx; drag: DragHandle; onOpen: () => void }) {
  const { state } = ctx
  const b = state.browser
  const status = state.agent.status
  return (
    <div className="cv-card" data-kind="browser-link">
      <header className="cv-head" onPointerDown={drag.onPointerDown}>
        <Ic name="globe" />
        <b>浏览器</b>
        <span className="cv-live" data-state={status === 'running' ? 'running' : 'idle'}>
          {b.takenOver ? '你持有' : status === 'running' ? 'Agent 操作中' : '待命'}
        </span>
        <div className="cv-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button className="cv-btn" onClick={onOpen}>
            <Ic name="arrow-right" />
            打开
          </button>
        </div>
      </header>
      <div className="cv-body cv-link" onClick={onOpen} role="button" tabIndex={0} title="在右栏浏览器中打开">
        <span className="cv-link-badge">
          <Ic name="globe" />
          右栏浏览器
        </span>
        <div className="cv-link-url">
          {(b.url || '').startsWith('about:blank') ? '还没有打开页面' : b.url}
        </div>
        <div className="cv-link-title">
          {b.url.startsWith('about:blank') ? '点击在右栏打开' : b.title || b.url}
        </div>
        <div className="cv-link-hint">点击这张卡片 → 右栏「浏览器」</div>
      </div>
    </div>
  )
}

function FileBody({ node }: { node: CanvasNode }) {
  const file = node.file
  const [preview, setPreview] = useState(node.preview ?? '')

  useEffect(() => {
    if (node.preview || !file || file.kind !== 'image') return
    let alive = true
    void window.relay
      .readImage(file.path)
      .then((res) => {
        if (alive) setPreview(res.ok ? res.data : '')
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [node.preview, file])

  if (preview) return <img src={preview} alt={file?.name ?? node.label} />
  // C15 兜底：任何 file 卡只要带 content 就必须显示文本预览，不能再出现「有内容不显示」
  if (!file) {
    return node.content ? (
      <pre className="cv-file-text">{node.content}</pre>
    ) : (
      <div className="cv-file-info">
        <Ic name="file-text" />
        <b>{node.label ?? '文件'}</b>
      </div>
    )
  }
  return (
    <div className="cv-file-info">
      <Ic name={file.kind === 'image' ? 'globe' : 'file-text'} />
      <b>{file.name}</b>
      <span>{file.path}</span>
      {node.content && <pre className="cv-file-text">{node.content.slice(0, 2000)}</pre>}
    </div>
  )
}

function FileCard({
  ctx,
  node,
  drag,
  onRemove,
  onReveal,
  onOpenBrowser
}: {
  ctx: RelayCtx
  node: CanvasNode
  drag: DragHandle
  onRemove: () => void
  onReveal: () => void
  onOpenBrowser: () => void
}) {
  const file = node.file
  const isHtml = /\.html?$/i.test(file?.name ?? '')

  /** 双击 HTML 文件：在右栏浏览器里用 file:// 打开，走正常 epoch 记账 */
  const openHtml = () => {
    if (!file || !isHtml) return
    const url = `file:///${encodeURI(file.path.replace(/\\/g, '/'))}`
    void ctx.act({ type: 'openUrl', url }).then((res) => {
      if (res?.ok) onOpenBrowser()
    })
  }

  /** C14：文件卡不内嵌渲染，点击/双击用系统默认程序打开（coding 产物的出口） */
  const openWithSystem = () => {
    if (!file) return
    void ctx.act({ type: 'openPath', path: file.path })
  }

  return (
    <div className="cv-card" data-kind="file">
      <header className="cv-head" onPointerDown={drag.onPointerDown}>
        <Ic name={file?.kind === 'image' ? 'globe' : 'file-text'} />
        <b>{file?.name ?? '文件'}</b>
        <div className="cv-actions" onPointerDown={(e) => e.stopPropagation()}>
          {isHtml && (
            <button className="cv-btn" title="在右栏浏览器打开" onClick={openHtml}>
              <Ic name="globe" />
              预览
            </button>
          )}
          {!isHtml && (
            <button className="cv-btn" title="用系统默认程序打开" onClick={openWithSystem}>
              <Ic name="link" />
              打开
            </button>
          )}
          <button className="cv-btn icon" title="打开所在文件夹" onClick={onReveal}>
            <Ic name="link" />
          </button>
          <button className="cv-btn icon" title="从画布移除" onClick={onRemove}>
            <Ic name="x" />
          </button>
        </div>
      </header>
      <div
        className={`cv-body cv-file${isHtml ? ' is-html' : ''}`}
        onDoubleClick={isHtml ? openHtml : openWithSystem}
        title={isHtml ? '双击在右栏浏览器打开' : '双击用系统默认程序打开'}
      >
        <FileBody node={node} />
      </div>
    </div>
  )
}

/* ---------- C14/C15：md / sheet / slide / 媒体卡 ---------- */

function CardHead({
  node,
  drag,
  icon,
  title,
  actions
}: {
  node: CanvasNode
  drag: DragHandle
  icon: string
  title: string
  actions: ReactNode
}) {
  return (
    <header className="cv-head" onPointerDown={drag.onPointerDown}>
      <Ic name={icon} />
      <b>{title}</b>
      {node.author?.startsWith('agent') && <span className="cv-live">Agent</span>}
      <div className="cv-actions" onPointerDown={(e) => e.stopPropagation()}>
        {actions}
      </div>
    </header>
  )
}

function MdCard({
  node,
  drag,
  onUpdate,
  onRemove
}: {
  node: CanvasNode
  drag: DragHandle
  onUpdate: (patch: Partial<CanvasNode>) => void
  onRemove: () => void
}) {
  const [editing, setEditing] = useState(false)
  return (
    <div className="cv-card" data-kind="md">
      <CardHead
        node={node}
        drag={drag}
        icon="file-text"
        title={node.label || 'Markdown'}
        actions={
          <>
            <button className={`cv-btn${editing ? ' is-on' : ''}`} onClick={() => setEditing(!editing)}>
              <Ic name={editing ? 'check' : 'pencil'} />
              {editing ? '完成' : '编辑'}
            </button>
            <button className="cv-btn icon" title="删除" onClick={onRemove}>
              <Ic name="x" />
            </button>
          </>
        }
      />
      <div className="cv-body cv-md">
        {editing ? (
          <textarea
            className="html-src"
            value={node.content ?? ''}
            placeholder="# 标题"
            onChange={(e) => onUpdate({ content: e.target.value })}
            onPointerDown={(e) => {
              if (e.button === 0) e.stopPropagation()
            }}
          />
        ) : (
          <Markdown text={node.content ?? ''} />
        )}
      </div>
    </div>
  )
}

function SheetCard({
  node,
  drag,
  onUpdate,
  onRemove
}: {
  node: CanvasNode
  drag: DragHandle
  onUpdate: (patch: Partial<CanvasNode>) => void
  onRemove: () => void
}) {
  return (
    <div className="cv-card" data-kind="sheet">
      <CardHead
        node={node}
        drag={drag}
        icon="layers"
        title={node.label || '表格'}
        actions={
          <button className="cv-btn icon" title="删除" onClick={onRemove}>
            <Ic name="x" />
          </button>
        }
      />
      <div className="cv-body cv-sheet">
        {/* P2-8：UI 与 Agent 共用 applySheetOps，写入后按 rev/lastWrite 检测冲突 */}
        <SheetGrid content={node.content} onUpdate={onUpdate} />
      </div>
    </div>
  )
}

function SlideCard({
  node,
  drag,
  onUpdate,
  onRemove
}: {
  node: CanvasNode
  drag: DragHandle
  onUpdate: (patch: Partial<CanvasNode>) => void
  onRemove: () => void
}) {
  return (
    <div className="cv-card" data-kind="slide">
      <CardHead
        node={node}
        drag={drag}
        icon="layers"
        title={node.label || '幻灯片'}
        actions={
          <button className="cv-btn icon" title="删除" onClick={onRemove}>
            <Ic name="x" />
          </button>
        }
      />
      <div className="cv-body cv-slide">
        <DeckEditor content={node.content} onUpdate={onUpdate} />
      </div>
    </div>
  )
}

/** 本地文件 → 媒体元素可加载的 file:// URL（空格/中文/#/? 都转义；Windows 反斜杠统一成 /） */
const mediaFileUrl = (path: string): string =>
  `file:///${encodeURI(path.replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F')}`

function MediaCard({
  ctx,
  node,
  drag,
  onRemove
}: {
  ctx: RelayCtx
  node: CanvasNode
  drag: DragHandle
  onRemove: () => void
}) {
  const [loadError, setLoadError] = useState('')
  const mediaPath = node.path ?? node.file?.path ?? ''
  const src = mediaPath ? mediaFileUrl(mediaPath) : ''
  const open = () => {
    if (mediaPath) void ctx.act({ type: 'openPath', path: mediaPath })
  }
  return (
    <div className="cv-card" data-kind={node.kind}>
      <CardHead
        node={node}
        drag={drag}
        icon={node.kind === 'image' ? 'globe' : 'file-text'}
        title={node.label || (node.kind === 'image' ? '图片' : node.kind === 'video' ? '视频' : '音频')}
        actions={
          <>
            <button className="cv-btn" title="用系统默认程序打开" onClick={open}>
              <Ic name="link" />
              打开
            </button>
            <button className="cv-btn icon" title="删除" onClick={onRemove}>
              <Ic name="x" />
            </button>
          </>
        }
      />
      <div className="cv-body cv-media" onDoubleClick={open}>
        {node.kind === 'image' && <img src={node.preview || src} alt={node.label ?? ''} />}
        {node.kind === 'video' && <video src={src} controls onError={() => setLoadError('视频')} />}
        {node.kind === 'audio' && <audio src={src} controls onError={() => setLoadError('音频')} />}
        {!mediaPath && !node.preview && <span className="cv-empty-note">没有源文件</span>}
        {loadError && (
          <span className="cv-empty-note">
            {loadError}加载失败（源文件可能已移动，或当前为开发服务器页面无法读取 file://）。路径：{mediaPath}
          </span>
        )}
      </div>
    </div>
  )
}


/* ---------- 画布左下角：工具桌面（悬浮） ---------- */

function ToolPanel({
  ctx,
  onOpenDock,
  onFocus,
  onNew
}: {
  ctx: RelayCtx
  onOpenDock: () => void
  onFocus: (id: string) => void
  onNew: (kind: NewCardKind | 'file', templateId?: string) => void
}) {
  const { state } = ctx
  const [menu, setMenu] = useState(false)
  const [tplOpen, setTplOpen] = useState(false)
  const [openRound, setOpenRound] = useState<string | null>(null)
  const templates = state.templates ?? []

  // 十三-13.3：左下角只做轮次导航，不再列工具清单
  const rounds = useMemo(() => {
    const map = new Map<string, { taskId: string; label: string; tool: string; nodes: { id: string; label: string; kind: string }[] }>()
    for (const e of state.events) {
      if (e.type !== 'canvas.nodeCreated') continue
      const p = e.payload as Record<string, unknown>
      const id = String(p.nodeId ?? '')
      if (!id || id === ENTRY_ID) continue
      const taskId = e.taskId || 'user'
      const r = map.get(taskId) ?? { taskId, label: taskId === 'T-main' ? '主任务' : taskId === 'user' ? '你' : taskId, tool: '', nodes: [] }
      r.nodes.push({ id, label: String(p.label ?? id), kind: String(p.kind ?? '') })
      map.set(taskId, r)
    }
    for (const e of state.events) {
      if (e.type !== 'op.attempt' || !e.taskId) continue
      const r = map.get(e.taskId)
      if (r) r.tool = String((e.payload as Record<string, unknown>).op ?? r.tool)
    }
    return [...map.values()].sort((a, b) => b.nodes.length - a.nodes.length)
  }, [state.events])

  return (
    <div className="cv-tools" id="cvTools">
      <div className="cv-tools-head">
        <Ic name="layers" />
        <b>第 {state.agent.usage.steps || 0} 轮</b>
        <span className="cv-tools-state" data-state={state.agent.status}>
          {state.agent.status === 'running' ? '运行中' : state.agent.status === 'done' ? '已完成' : '待命'} ·{' '}
          {state.agent.usage.steps} 步
        </span>
        <button
          className="cv-tools-new"
          title="新建"
          onClick={() => {
            setMenu((v) => !v)
            setTplOpen(false)
          }}
        >
          <Ic name="plus" />
        </button>
        {menu && (
          <div className="cv-tools-menu">
            {(
              [
                ['doc', '文档'],
                ['mind', '思维导图'],
                ['html', 'HTML 页面'],
                ['source', '来源卡'],
                ['conclusion', '结论卡'],
                ['design', '设计卡']
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => {
                  setMenu(false)
                  onNew(key)
                }}
              >
                {label}
              </button>
            ))}
            <button onClick={() => setTplOpen((v) => !v)}>模板实例…</button>
            {tplOpen &&
              templates.map((t) => (
                <button
                  key={t.id}
                  className="cv-menu-sub"
                  onClick={() => {
                    setMenu(false)
                    setTplOpen(false)
                    onNew('template', t.id)
                  }}
                >
                  {t.name}
                </button>
              ))}
            <button
              onClick={() => {
                setMenu(false)
                onNew('file')
              }}
            >
              导入文件
            </button>
          </div>
        )}
      </div>
      <div className="cv-tools-body">
        {rounds.length ? (
          rounds.map((r) => (
            <div className="cv-round" key={r.taskId}>
              <button className="cv-round-head" onClick={() => setOpenRound(openRound === r.taskId ? null : r.taskId)}>
                <span className="cv-tool-key">{r.label}</span>
                <em>
                  {r.nodes.length} 个产物{r.tool ? ` · ${r.tool}` : ''}
                </em>
              </button>
              {openRound === r.taskId && (
                <div className="cv-round-nodes">
                  {r.nodes.map((n) => (
                    <button key={n.id} className="cv-round-node" title={n.id} onClick={() => onFocus(n.id)}>
                      <span>{n.label}</span>
                      <em>{n.kind}</em>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))
        ) : (
          <div className="cv-tools-empty">还没有轮次产物</div>
        )}
      </div>
      <div className="cv-tools-foot">
        <span>共 {rounds.length} 轮产物</span>
        <button onClick={onOpenDock} title="打开事件账本">
          账本
        </button>
      </div>
    </div>
  )
}

/* ---------- 思维导图卡片 ---------- */

function MindCard({
  node,
  drag,
  onUpdate,
  onRemove
}: {
  node: CanvasNode
  drag: DragHandle
  onUpdate: (patch: Partial<CanvasNode>) => void
  onRemove: () => void
}) {
  const kind = node.kind === 'source' ? '来源' : node.kind === 'conclusion' ? '结论' : '节点'
  const icon = node.kind === 'source' ? 'sparkles' : node.kind === 'conclusion' ? 'check' : 'git-branch'
  return (
    <div className="cv-card" data-kind={node.kind} data-author={node.author?.startsWith('agent') ? 'agent' : undefined}>
      <header className="cv-head" onPointerDown={drag.onPointerDown}>
        <Ic name={icon} />
        <b>{node.label || `未命名${kind}`}</b>
        {node.author?.startsWith('agent') && <span className="cv-live">Agent</span>}
        {node.collapsed && <span className="cv-live">已折叠</span>}
        <div className="cv-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button className="cv-btn icon" title={node.collapsed ? '展开子节点' : '折叠子节点'} onClick={() => onUpdate({ collapsed: !node.collapsed })}>
            <Ic name="chevron-down" />
          </button>
          <button className="cv-btn icon" title="删除节点" onClick={onRemove}>
            <Ic name="x" />
          </button>
        </div>
      </header>
      <div className="cv-body cv-mind">
        <input
          className="mind-label"
          value={node.label ?? ''}
          placeholder={`${kind}标题`}
          onChange={(e) => onUpdate({ label: e.target.value })}
          onPointerDown={(e) => {
            if (e.button === 0) e.stopPropagation()
          }}
        />
        <textarea
          className="mind-content"
          value={node.content ?? ''}
          placeholder="补充内容（Agent 会读到）"
          onChange={(e) => onUpdate({ content: e.target.value })}
          onPointerDown={(e) => {
            if (e.button === 0) e.stopPropagation()
          }}
        />
      </div>
    </div>
  )
}

/* ---------- HTML 卡片：画布内预览 + 直接改源码 ---------- */

function HtmlCard({
  node,
  drag,
  onUpdate,
  onRemove,
  onOpen
}: {
  node: CanvasNode
  drag: DragHandle
  onUpdate: (patch: Partial<CanvasNode>) => void
  onRemove: () => void
  onOpen: () => void
}) {
  const [editing, setEditing] = useState(false)
  return (
    <div className="cv-card" data-kind="html" data-author={node.author?.startsWith('agent') ? 'agent' : undefined}>
      <header className="cv-head" onPointerDown={drag.onPointerDown}>
        <Ic name="file-text" />
        <b>{node.label || 'HTML 卡片'}</b>
        {node.author?.startsWith('agent') && <span className="cv-live">Agent</span>}
        <div className="cv-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button className={`cv-btn${editing ? ' is-on' : ''}`} onClick={() => setEditing(!editing)}>
            <Ic name={editing ? 'check' : 'pencil'} />
            {editing ? '预览' : '改源码'}
          </button>
          <button className="cv-btn" onClick={onOpen}>
            <Ic name="globe" />
            浏览器
          </button>
          <button className="cv-btn icon" title="删除节点" onClick={onRemove}>
            <Ic name="x" />
          </button>
        </div>
      </header>
      <div className="cv-body cv-html">
        {editing ? (
          <textarea
            className="html-src"
            value={node.content ?? ''}
            placeholder="<!doctype html>…"
            onChange={(e) => onUpdate({ content: e.target.value })}
            onPointerDown={(e) => {
              if (e.button === 0) e.stopPropagation()
            }}
          />
        ) : (
          <WebEditor html={node.content ?? ''} onChange={(content) => onUpdate({ content })} />
        )}
      </div>
    </div>
  )
}

/* ---------- C14：` 键新建圆环（九扇区） ---------- */

type RingItem = { kind: NewCardKind; label: string; group: 'office' | 'text' | 'media' | 'product' }

const RING_ITEMS: RingItem[] = [
  { kind: 'doc', label: 'Word', group: 'office' },
  { kind: 'sheet', label: 'Excel', group: 'office' },
  { kind: 'slide', label: 'PPT', group: 'office' },
  { kind: 'md', label: 'MD', group: 'text' },
  { kind: 'html', label: 'HTML', group: 'text' },
  { kind: 'image', label: '图片', group: 'media' },
  { kind: 'video', label: '视频', group: 'media' },
  { kind: 'audio', label: '音频', group: 'media' },
  { kind: 'file', label: '文件', group: 'product' }
]

const RING_SIZE: Record<string, { w: number; h: number }> = {
  doc: { w: 520, h: 680 },
  sheet: { w: 620, h: 420 },
  slide: { w: 720, h: 405 },
  md: { w: 420, h: 520 },
  html: { w: 640, h: 480 },
  image: { w: 360, h: 270 },
  video: { w: 480, h: 270 },
  audio: { w: 360, h: 120 },
  file: { w: 320, h: 90 },
  mind: { w: 280, h: 180 },
  source: { w: 320, h: 200 },
  conclusion: { w: 360, h: 220 },
  design: { w: 560, h: 440 },
  template: { w: 400, h: 340 }
}

const RING_INNER = 50
const RING_OUTER = 118
const RING_CANCEL = RING_OUTER * 1.6

/** 新会话落地页的快捷提示词：只填入输入框，发送由用户决定 */
const LANDING_CHIPS: { icon: string; zh: string; en: string; promptZh: string; promptEn: string }[] = [
  {
    icon: 'globe',
    zh: '网页调研',
    en: 'Web research',
    promptZh: '调研一个网页，提取关键结论并写成一份简报',
    promptEn: 'Research a web page, extract key findings and write a brief'
  },
  {
    icon: 'file-text',
    zh: '写 Word',
    en: 'Write a doc',
    promptZh: '写一份 Word 文档，包含标题、摘要和三条结论',
    promptEn: 'Write a Word document with a title, summary and three conclusions'
  },
  {
    icon: 'table',
    zh: '做表格',
    en: 'Make a sheet',
    promptZh: '把资料整理成一张 Excel 表格，并给出字段说明',
    promptEn: 'Turn the material into an Excel sheet with field notes'
  },
  {
    icon: 'play',
    zh: '本地预览',
    en: 'Local preview',
    promptZh: '生成一个 HTML 页面并在本地预览，确认样式与交互',
    promptEn: 'Build an HTML page and preview it locally to check style and interactions'
  }
]

/** 圆环扇区路径：从 -90° 起顺时针，每格 40° */
function sectorPath(index: number): string {
  const start = (-90 + index * 40) * (Math.PI / 180)
  const end = (-90 + (index + 1) * 40) * (Math.PI / 180)
  const p = (r: number, a: number): string => `${(r * Math.cos(a)).toFixed(2)},${(r * Math.sin(a)).toFixed(2)}`
  const large = end - start > Math.PI ? 1 : 0
  return [
    `M ${p(RING_INNER, start)}`,
    `L ${p(RING_OUTER, start)}`,
    `A ${RING_OUTER} ${RING_OUTER} 0 ${large} 1 ${p(RING_OUTER, end)}`,
    `L ${p(RING_INNER, end)}`,
    `A ${RING_INNER} ${RING_INNER} 0 ${large} 0 ${p(RING_INNER, start)}`,
    'Z'
  ].join(' ')
}

const RING_EN: Record<string, string> = {
  doc: 'Word',
  sheet: 'Excel',
  slide: 'PPT',
  md: 'MD',
  html: 'HTML',
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  file: 'File'
}

function NewRing({ x, y, dir, lang }: { x: number; y: number; dir: number | null; lang: Lang }) {
  const L = makeT(lang)
  const item = dir !== null ? RING_ITEMS[dir] : null
  return (
    <div className="new-ring" style={{ left: x, top: y }} aria-hidden="true">
      <svg width={RING_OUTER * 2 + 8} height={RING_OUTER * 2 + 8} viewBox={`${-RING_OUTER - 4} ${-RING_OUTER - 4} ${RING_OUTER * 2 + 8} ${RING_OUTER * 2 + 8}`}>
        {RING_ITEMS.map((it, i) => (
          <path
            key={it.kind}
            d={sectorPath(i)}
            className={`nr-sector${dir === i ? ' is-on' : ''}`}
            data-group={it.group}
          />
        ))}
        {RING_ITEMS.map((it, i) => {
          const a = (-90 + i * 40 + 20) * (Math.PI / 180)
          const r = (RING_INNER + RING_OUTER) / 2
          return (
            <text
              key={`${it.kind}-label`}
              x={(r * Math.cos(a)).toFixed(2)}
              y={(r * Math.sin(a)).toFixed(2)}
              className={`nr-label ${it.group === 'media' ? 'is-sans' : ''}`}
              textAnchor="middle"
              dominantBaseline="middle"
            >
              {L(it.label, RING_EN[it.kind] ?? it.label)}
            </text>
          )
        })}
      </svg>
      <div className="nr-center">
        <b>{item ? L(item.label, RING_EN[item.kind] ?? item.label) : L('新建', 'New')}</b>
        <span>{item ? L('松开即建', 'Release to create') : L('选类型', 'Pick a type')}</span>
      </div>
    </div>
  )
}

/* ---------- 中间容器：无限画布 ---------- */

export default function DocPane({
  ctx,
  editMode,
  setEditMode,
  nodes,
  setNodes,
  edges,
  setEdges,
  selectedId,
  onSelect,
  focus,
  onFocus,
  onOpenSettings,
  onOpenBrowser,
  onOpenDock,
  regenPrompt,
  partitions,
  projectView,
  projectSessions,
  onOpenArtifacts
}: {
  ctx: RelayCtx
  editMode: boolean
  setEditMode: (v: boolean) => void
  nodes: CanvasNode[]
  setNodes: Dispatch<SetStateAction<CanvasNode[]>>
  edges: CanvasEdge[]
  setEdges: Dispatch<SetStateAction<CanvasEdge[]>>
  partitions?: CanvasPartition[]
  selectedId: string | null
  onSelect: (id: string | null) => void
  focus: { id: string; seq: number } | null
  onFocus: (id: string) => void
  onOpenSettings: (section?: SettingsSection) => void
  onOpenBrowser: () => void
  onOpenDock: () => void
  regenPrompt?: string
  /** 点开项目卡片后的项目首页；null 表示默认新会话落地页 */
  projectView?: ProjectItem | null
  projectSessions?: SessionItem[]
  onOpenArtifacts?: () => void
}) {
  const { state } = ctx
  const L = makeT(ctx.prefs.lang)
  const [selectedEdge, setSelectedEdge] = useState<CanvasEdge | null>(null)
  const [activeTool, setActiveTool] = useState<string | null>(null)
  const [linkMode, setLinkMode] = useState(false)
  /** 新会话落地页：发第一条消息前不显示画布；发送成功后立即切换 */
  const [pendingSent, setPendingSent] = useState(false)
  const [seed, setSeed] = useState<{ text: string; at: number } | null>(null)
  const [recentLimit, setRecentLimit] = useState(5)
  const fresh = !pendingSent && state.started !== true
  useEffect(() => {
    setPendingSent(false)
    setSeed(null)
  }, [state.workspace.sessionId])
  useEffect(() => {
    setRecentLimit(5)
  }, [projectView?.id])
  const projectRecent = useMemo(
    () => (projectSessions ?? []).filter((s) => !s.current),
    [projectSessions]
  )
  const ago = (at: number): string => {
    const d = Math.max(0, Date.now() - at)
    const m = Math.floor(d / 60000)
    if (m < 1) return L('刚刚', 'now')
    if (m < 60) return `${m}m`
    const h = Math.floor(m / 60)
    if (h < 24) return `${h}h`
    return `${Math.floor(h / 24)}d`
  }
  const selectedNode = selectedId ? nodes.find((n) => n.id === selectedId) ?? null : null
  const agent = state.agent
  const maxRev = state.blocks.reduce((m, b) => Math.max(m, b.rev), 0)
  const userLease = state.leases.find((l) => l.holder === 'user' && l.key.startsWith('doc:'))
  const lastCommit = useMemo(() => [...state.events].reverse().find((e) => e.type === 'block.commit'), [state.events])
  const tokens = agent.usage.promptTokens + agent.usage.completionTokens
  const tabNodes = nodes.filter((n) => n.id !== ENTRY_ID)

  // 十三-22.2：空画布时放一张真正的引导卡；一旦有卡就自动移除
  useEffect(() => {
    if (fresh) return
    setNodes((prev) => {
      const hasEntry = prev.some((n) => n.id === ENTRY_ID)
      if (prev.length === 0) {
        return hasEntry ? prev : [{ id: ENTRY_ID, kind: 'source', label: '新建 or 导入', x: 220, y: 180, w: 430, h: 210, z: 1 }]
      }
      if (hasEntry && prev.length > 1) return prev.filter((n) => n.id !== ENTRY_ID)
      return prev
    })
  }, [nodes.length, setNodes, fresh])

  // 十三-16：Agent 完成任务后，把最终回复落到一张常驻画布卡（左上）
  const replyText = state.agent.status === 'done' ? (state.agent.summary ?? '').trim() : ''
  useEffect(() => {
    if (!replyText) return
    setNodes((prev) => {
      const i = prev.findIndex((n) => n.id === REPLY_ID)
      if (i >= 0) {
        if (prev[i].content === replyText) return prev
        const next = [...prev]
        next[i] = { ...next[i], content: replyText, label: 'Agent 回复' }
        return next
      }
      const z = Math.max(0, ...prev.map((n) => n.z)) + 1
      return [
        ...prev,
        { id: REPLY_ID, kind: 'conclusion', label: 'Agent 回复', content: replyText, x: 40, y: 40, w: 430, h: 300, z, author: 'agent:T-main' }
      ]
    })
  }, [replyText, setNodes])

  const tabTitle = useCallback(
    (n: CanvasNode): string => {
      if (n.kind === 'doc') {
        const own = typeof n.meta?.docId === 'string' ? n.meta.docId : undefined
        if (!own || own === state.doc.id) return state.doc.title || '文档'
        return (n.label || '文档').replace(/\.docx$/i, '')
      }
      if (n.kind === 'file') return n.file?.name || n.label || L('文件', 'File')
      if (n.label) return n.label
      const label: Record<string, string> = {
        doc: L('文档', 'Document'),
        mind: L('思维导图', 'Mind map'),
        html: 'HTML',
        source: L('来源卡', 'Source'),
        conclusion: L('结论卡', 'Conclusion'),
        design: L('设计卡', 'Design'),
        template: L('模板', 'Template'),
        browser: L('浏览器', 'Browser'),
        md: 'Markdown',
        sheet: L('表格', 'Sheet'),
        slide: L('幻灯片', 'Slides'),
        image: L('图片', 'Image'),
        video: L('视频', 'Video'),
        audio: L('音频', 'Audio')
      }
      return label[n.kind] ?? L('卡片', 'Card')
    },
    [state.doc.title, ctx.prefs.lang]
  )

  const tabIcon = (n: CanvasNode): string => {
    if (n.kind === 'file') return n.file?.kind === 'image' ? 'globe' : 'file-text'
    if (n.kind === 'image' || n.kind === 'video' || n.kind === 'audio') return 'globe'
    if (n.kind === 'sheet' || n.kind === 'slide') return 'layers'
    if (n.kind === 'md') return 'file-text'
    if (n.kind === 'mind') return 'git-branch'
    if (n.kind === 'html' || n.kind === 'browser') return 'globe'
    if (n.kind === 'design' || n.kind === 'template') return 'layers'
    if (n.kind === 'source') return 'sparkles'
    if (n.kind === 'conclusion') return 'check'
    return 'file-text'
  }

  const addFiles = useCallback(
    (dropped: DroppedFile[], at: { x: number; y: number }) => {
      setNodes((prev) => {
        let next = [...prev]
        let z = Math.max(0, ...prev.map((n) => n.z))
        for (const [i, item] of dropped.entries()) {
          const id = `file:${item.file.path}`
          const exist = next.find((n) => n.id === id)
          z += 1
          if (exist) {
            next = next.map((n) =>
              n.id === id ? { ...n, x: at.x + i * 26, y: at.y + i * 26, z, preview: item.preview ?? n.preview } : n
            )
          } else {
            next.push({
              id,
              kind: 'file',
              file: item.file,
              preview: item.preview,
              x: at.x + i * 26,
              y: at.y + i * 26,
              w: item.file.kind === 'image' ? 400 : 360,
              h: item.file.kind === 'image' ? 340 : 260,
              z
            })
          }
        }
        return next
      })
    },
    [setNodes]
  )

  /** 九-1：新建卡统一走画布动作，拿回真实 nodeId 后聚焦 */
  const createCard = useCallback(
    async (kind: NewCardKind, at?: { x?: number; y?: number }, templateId?: string, parentId?: string) => {
      const res = await ctx.act({ type: 'canvas:create', kind, x: at?.x, y: at?.y, templateId, parentId })
      const data = res?.data as { nodeId?: string | null; canceled?: boolean } | undefined
      const id = data?.nodeId
      if (id) {
        onFocus(id)
        // 建完即命名：等卡片挂载后把标签输入框聚焦并全选
        window.setTimeout(() => {
          const el = document.querySelector(
            `.cv-node[data-id="${CSS.escape(id)}"] .mind-label`
          ) as HTMLInputElement | null
          el?.focus()
          el?.select()
        }, 60)
      }
      return id ?? null
    },
    [ctx, onFocus]
  )

  /** 九-1.2：系统文件导入（paths 为空则弹主进程文件选择框） */
  const importPaths = useCallback(
    async (paths?: string[], at?: { x?: number; y?: number }) => {
      const res = await ctx.act({ type: 'file:import', paths, x: at?.x, y: at?.y })
      const ids = ((res?.data as { nodeIds?: string[] } | undefined)?.nodeIds ?? []).filter(Boolean)
      if (ids.length) onFocus(ids[ids.length - 1])
    },
    [ctx, onFocus]
  )

  const updateNode = useCallback(
    (id: string, patch: Partial<CanvasNode>) => {
      setNodes((prev) => prev.map((n) => (n.id === id ? { ...n, ...patch } : n)))
    },
    [setNodes]
  )

  const removeNode = (id: string) => {
    setNodes((prev) => prev.filter((n) => n.id !== id))
    setEdges((prev) => prev.filter((e) => e.from !== id && e.to !== id))
    if (selectedId === id) onSelect(null)
    if (selectedEdge && (selectedEdge.from === id || selectedEdge.to === id)) setSelectedEdge(null)
  }

  /** 顶部工具条动作：能做的直接做，做不到的给明确反馈 */
  const handleToolbar = (action: string) => {
    setActiveTool(action)
    const node = selectedNode
    switch (action) {
      case 'new-node':
        void createCard('mind')
        break
      case 'doc-edit':
        setEditMode(true)
        onFocus('doc')
        ctx.pushToast('已进入文档编辑模式', 'info')
        break
      case 'doc-insert':
        ctx.pushToast('文档目前是块级结构，暂不支持插入图片 / 表格', 'warn')
        break
      case 'doc-bold':
      case 'doc-list':
      case 'doc-link': {
        const active = document.activeElement as HTMLElement | null
        const editor = (active?.closest('.block-body') as HTMLElement | null) ?? lastBlockEditor
        if (!editor) {
          ctx.pushToast('先在文档卡片里点进一个段落，再点格式按钮', 'warn')
          break
        }
        editor.focus()
        if (action === 'doc-bold') document.execCommand('bold')
        else if (action === 'doc-list') document.execCommand('insertUnorderedList')
        else {
          void askText({ title: '链接地址', initial: 'https://', placeholder: 'https://example.com' }).then((url) => {
            if (!url) return
            editor.focus()
            document.execCommand('createLink', false, url)
          })
        }
        break
      }
      case 'html-focus':
        if (node) onFocus(node.id)
        break
      case 'html-delete':
        if (node) removeNode(node.id)
        break
      case 'doc-export':
        void ctx.act({ type: 'export' })
        break
      case 'doc-history':
        onOpenDock()
        break
      case 'open-browser': {
        if (node?.kind === 'file' && node.file) {
          const isHtml = /\.html?$/i.test(node.file.name)
          if (isHtml) {
            const url = `file:///${encodeURI(node.file.path.replace(/\\/g, '/'))}`
            void ctx.act({ type: 'openUrl', url })
          } else {
            ctx.pushToast('只有 HTML 文件能在浏览器里预览', 'warn')
          }
        }
        onOpenBrowser()
        break
      }
      case 'browser-reload':
        void ctx.act({ type: 'browserCmd', cmd: 'reload' })
        break
      case 'file-annotate':
        ctx.pushToast('页面批注还没有接入，先记录在节点内容里', 'warn')
        break
      case 'file-open':
        if (node?.file) void ctx.act({ type: 'openPath', path: node.file.path })
        break
      case 'file-reveal':
        if (node?.file) void window.relay.revealPath(node.file.path)
        break
      case 'mind-child':
        if (node) {
          void createCard('mind', { x: node.x + node.w + 90, y: node.y + 30 }, undefined, node.id).then((id) => {
            if (id) void ctx.act({ type: 'canvas:edgeCreated', from: node.id, to: id, fromSide: 'right', toSide: 'left' })
          })
        }
        break
      case 'mind-link':
        setLinkMode(true)
        ctx.pushToast('连线模式：依次点击起点与目标节点', 'info')
        break
      case 'mind-rename': {
        if (!node) break
        void askText({ title: '节点标题', initial: node.label ?? '' }).then((label) => {
          if (label !== null) updateNode(node.id, { label: label.trim() || '未命名节点' })
        })
        break
      }
      case 'mind-collapse':
        if (node) updateNode(node.id, { collapsed: !node.collapsed })
        break
      case 'mind-delete':
        if (node) removeNode(node.id)
        break
      case 'edge-label': {
        if (!selectedEdge) break
        const edge = selectedEdge
        void askText({ title: '连线标签', initial: edge.label ?? '', placeholder: '留空则清除标签', optional: true }).then((label) => {
          if (label === null) return
          setEdges((prev) => prev.map((e) => (e.id === edge.id ? { ...e, label: label.trim() } : e)))
          setSelectedEdge((prev) => (prev ? { ...prev, label: label.trim() } : prev))
        })
        break
      }
      case 'edge-delete':
        if (selectedEdge) {
          setEdges((prev) => prev.filter((e) => e.id !== selectedEdge.id))
          setSelectedEdge(null)
        }
        break
      case 'regenerate': {
        if (!node) break
        const design = state.design?.project ?? '设计卡'
        void askText({ title: '这次想修正什么？', placeholder: '可留空', multiline: true, optional: true }).then((noteRaw) => {
          if (noteRaw === null) return
          const prompt = (regenPrompt || '基于设计卡 {{design}} 重新生成 {{node}}（{{kind}}），修正：{{note}}')
            .replace(/\{\{design\}\}/g, design)
            .replace(/\{\{node\}\}/g, `${node.label ?? node.id}（${node.id}）`)
            .replace(/\{\{kind\}\}/g, node.kind === 'template' ? '模板实例' : node.kind === 'file' ? node.file?.name ?? '文件' : node.kind)
            .replace(/\{\{note\}\}/g, noteRaw)
          void ctx.act({ type: 'startFromPrompt', goal: `重新生成：${node.label ?? node.id}`, prompt, intent: 'regenerate', nodeId: node.id })
        })
        break
      }
      case 'animate':
        if (node) void ctx.act({ type: 'canvas:animateCopy', nodeId: node.id })
        break
      case 'deploy':
        if (node) void ctx.act({ type: 'deployPreview', nodeId: node.id })
        break
      case 'layout':
        void ctx.act({ type: 'canvas:autoLayout', scope: 'all', strategy: 'semantic' })
        break
      case 'layout-undo':
        void ctx.act({ type: 'canvas:undoLayout' })
        break
      case 'design-refresh':
        void ctx.act({ type: 'design:refresh' })
        break
      case 'design-open':
        void ctx.act({ type: 'design:open', doc: 'design.md' })
        break
      default:
        ctx.pushToast(`暂不支持：${action}`, 'warn')
    }
  }

  // 画布状态同步给主进程（agent 通过 observe 读）
  const docSig = state.blocks.map((b) => `${b.id}:${b.rev}`).join('|')
  const syncTimer = useRef<number | null>(null)
  const viewSnapshot = useRef({ x: 40, y: 16, k: 0.9, left: 0, top: 0 })
  useEffect(() => {
    const onView = (e: Event): void => {
      const d = (e as CustomEvent).detail as typeof viewSnapshot.current
      if (d) viewSnapshot.current = d
    }
    window.addEventListener('relay:view', onView)
    return () => window.removeEventListener('relay:view', onView)
  }, [])

  /* ---------- C14：` 键新建（轻按建上次类型 / 按住划九扇区） ---------- */
  const [ring, setRing] = useState<{ x: number; y: number; dir: number | null } | null>(null)
  const ringRef = useRef({ open: false, downAt: { x: 0, y: 0 }, timer: 0 as number })
  const lastMouse = useRef({ x: 0, y: 0 })
  const lastKindRef = useRef<NewCardKind>(
    ((typeof localStorage !== 'undefined' && localStorage.getItem('relay:lastNewKind')) as NewCardKind | null) || 'md'
  )

  const screenToWorld = (cx: number, cy: number) => {
    const v = viewSnapshot.current
    return { x: (cx - v.left - v.x) / (v.k || 1), y: (cy - v.top - v.y) / (v.k || 1) }
  }

  const createAtScreen = (cx: number, cy: number, kind: NewCardKind) => {
    const p = screenToWorld(cx, cy)
    const size = RING_SIZE[kind] ?? { w: 360, h: 240 }
    lastKindRef.current = kind
    try {
      localStorage.setItem('relay:lastNewKind', kind)
    } catch {
      // 本地记忆失败不影响建卡
    }
    void createCard(kind, { x: Math.round(p.x - size.w / 2), y: Math.round(p.y - size.h / 2) })
  }

  const ringDirAt = (cx: number, cy: number): { dir: number | null; cancel: boolean } => {
    const d = ringRef.current.downAt
    const dx = cx - d.x
    const dy = cy - d.y
    const r = Math.hypot(dx, dy)
    if (r < RING_INNER) return { dir: null, cancel: false }
    if (r > RING_CANCEL) return { dir: null, cancel: true }
    const deg = ((Math.atan2(dy, dx) * 180) / Math.PI + 90 + 360) % 360
    return { dir: Math.floor(deg / 40) % RING_ITEMS.length, cancel: false }
  }

  const ringApi = useRef({
    open: (_x: number, _y: number) => undefined as void,
    move: (_x: number, _y: number) => undefined as void,
    commit: (_x: number, _y: number) => undefined as void,
    cancel: () => undefined as void
  })
  ringApi.current = {
    open: (x, y) => {
      ringRef.current.open = true
      setRing({ x, y, dir: null })
    },
    move: (x, y) => {
      if (!ringRef.current.open) return
      const { dir } = ringDirAt(x, y)
      setRing((prev) => (prev ? { ...prev, dir } : prev))
    },
    commit: (x, y) => {
      if (!ringRef.current.open) {
        const p = ringRef.current.downAt
        createAtScreen(p.x, p.y, lastKindRef.current)
      } else {
        const { dir, cancel } = ringDirAt(x, y)
        if (!cancel) {
          const kind = dir === null ? lastKindRef.current : RING_ITEMS[dir].kind
          createAtScreen(ringRef.current.downAt.x, ringRef.current.downAt.y, kind)
        }
      }
      ringRef.current.open = false
      setRing(null)
    },
    cancel: () => {
      ringRef.current.open = false
      setRing(null)
    }
  }

  useEffect(() => {
    const inEditable = (target: EventTarget | null): boolean => {
      const el = (target ?? document.activeElement) as HTMLElement | null
      return !!el?.closest?.('input,textarea,select,[contenteditable="true"],[contenteditable=""]')
    }
    const overlayOpen = (): boolean => !!document.querySelector('.pop-mask, .cv-menu-mask, .settings-mask')
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Backquote' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return
      if (inEditable(e.target) || overlayOpen()) return
      if (!document.getElementById('canvasViewport')) return
      e.preventDefault()
      const vp = document.getElementById('canvasViewport')!.getBoundingClientRect()
      const inside =
        lastMouse.current.x >= vp.left &&
        lastMouse.current.x <= vp.right &&
        lastMouse.current.y >= vp.top &&
        lastMouse.current.y <= vp.bottom
      ringRef.current.downAt = inside
        ? { x: lastMouse.current.x, y: lastMouse.current.y }
        : { x: vp.left + vp.width / 2, y: vp.top + vp.height / 2 }
      if (ringRef.current.timer) window.clearTimeout(ringRef.current.timer)
      ringRef.current.timer = window.setTimeout(() => {
        ringRef.current.timer = 0
        ringApi.current.open(ringRef.current.downAt.x, ringRef.current.downAt.y)
      }, 200)
    }
    const onPointerMove = (e: PointerEvent) => {
      lastMouse.current = { x: e.clientX, y: e.clientY }
      if (!ringRef.current.open) {
        if (!ringRef.current.timer) return
        const d = ringRef.current.downAt
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) >= 6) {
          window.clearTimeout(ringRef.current.timer)
          ringRef.current.timer = 0
          ringApi.current.open(d.x, d.y)
          ringApi.current.move(e.clientX, e.clientY)
        }
        return
      }
      ringApi.current.move(e.clientX, e.clientY)
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'Backquote') return
      const pending = !!ringRef.current.timer
      if (ringRef.current.timer) {
        window.clearTimeout(ringRef.current.timer)
        ringRef.current.timer = 0
      }
      if (!pending && !ringRef.current.open) return
      if (inEditable(e.target)) return
      ringApi.current.commit(lastMouse.current.x, lastMouse.current.y)
    }
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ringRef.current.open) {
        ringApi.current.cancel()
      }
    }
    const onBlur = () => {
      if (ringRef.current.timer) {
        window.clearTimeout(ringRef.current.timer)
        ringRef.current.timer = 0
      }
      ringRef.current.open = false
      setRing(null)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keydown', onEsc)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keydown', onEsc)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('blur', onBlur)
    }
  }, [])
  useEffect(() => {
    if (syncTimer.current) window.clearTimeout(syncTimer.current)
    syncTimer.current = window.setTimeout(() => {
      const blockText = state.blocks
        .map((b) => b.html.replace(/<[^>]*>/g, ' '))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      const v = viewSnapshot.current
      void window.relay.action({
        type: 'canvas:sync',
        canvas: {
          nodes: nodes.map((n) => {
            const ownDoc = typeof n.meta?.docId === 'string' ? n.meta.docId : undefined
            const docActive = n.kind === 'doc' && (!ownDoc || ownDoc === state.doc.id)
            return {
            id: n.id,
            kind: n.kind,
            label: docActive
              ? `${state.doc.title}.docx`
              : n.kind === 'browser'
                ? '浏览器'
                : n.kind === 'file'
                  ? n.file?.name ?? '文件'
                  : n.label || '未命名节点',
            x: n.x,
            y: n.y,
            w: n.w,
            h: n.h,
            contentDigest: docActive
              ? blockText.slice(0, 200)
              : n.kind === 'file'
                ? n.file?.path
                : (n.content || n.label || '').slice(0, 200),
            // C14：不再截 4000；上限 20000（主进程侧同值），超出由主进程标 content-truncated
            content: n.kind === 'file' || docActive ? undefined : (n.content ?? '').slice(0, 20000),
            file: n.file,
            author: n.author,
            parentId: n.parentId,
            collapsed: n.collapsed,
            pages: n.pages,
            flags: n.flags,
            implicit: n.implicit,
            meta: n.meta,
            absolute: {
              x: Math.round(v.left + n.x * v.k + v.x),
              y: Math.round(v.top + n.y * v.k + v.y),
              w: Math.round(n.w * v.k),
              h: Math.round(n.h * v.k)
            }
            }
          }),
          edges: edges.map((e) => ({ id: e.id, from: e.from, to: e.to, label: e.label, kind: e.kind })),
          selectedId: selectedId ?? undefined,
          activeTool: activeTool ?? undefined,
          partitions: partitions ?? []
        }
      })
    }, 200)
    return () => {
      if (syncTimer.current) window.clearTimeout(syncTimer.current)
    }
  }, [nodes, edges, selectedId, activeTool, docSig, state.doc.title, partitions])

  // 新会话空态：发第一条消息前只显示落地页，不渲染画布
  if (fresh) {
    // 从项目卡片进入：顶部换成项目名，对话框下面列出该项目的最近会话
    if (projectView) {
      return (
        <section className="doc-pane doc-landing-pane" data-tab="canvas" data-landing="1" data-project-page="1">
          <div className="landing project-landing">
            <div className="landing-brand project-brand">
              <h1>{projectView.name}</h1>
              <p className="project-path" title={projectView.dir}>
                {projectView.dir}
              </p>
            </div>
            <div className="landing-composer">
              <Composer ctx={ctx} onOpenSettings={onOpenSettings} hero seed={seed} onSent={() => setPendingSent(true)} project={projectView} onOpenArtifacts={onOpenArtifacts} />
            </div>
            <div className="project-recent">
              <div className="project-recent-head">{L('最近会话', 'Recent chats')}</div>
              {projectRecent.length ? (
                <>
                  {projectRecent.slice(0, recentLimit).map((s) => (
                    <button
                      type="button"
                      className="project-recent-row"
                      key={s.sessionId}
                      title={`${s.sessionId} · ${s.status}`}
                      onClick={() => void ctx.act({ type: 'session:switch', sessionId: s.sessionId })}
                    >
                      <span className="pr-dot" />
                      <b>{s.title || L('未命名会话', 'Untitled')}</b>
                      <em>{ago(s.createdAt)}</em>
                    </button>
                  ))}
                  {projectRecent.length > recentLimit && (
                    <button type="button" className="project-recent-more" onClick={() => setRecentLimit((n) => n + 10)}>
                      {L('查看更多', 'Show more')}
                    </button>
                  )}
                </>
              ) : (
                <div className="project-recent-empty">{L('还没有会话，发送第一条消息开始', 'No chats yet — send the first message')}</div>
              )}
            </div>
          </div>
        </section>
      )
    }
    return (
      <section className="doc-pane doc-landing-pane" data-tab="canvas" data-landing="1">
        <div className="landing">
          <div className="landing-brand">
            <span className="landing-logo" aria-hidden="true">
              <BoboMark size={48} title="波波 · Relay" />
            </span>
            <h1>
              Build With <b>Relay</b>
            </h1>
            <p>{L('接力 · 和 Agent 共享浏览器、文档与工具所有权', 'Handoff · share browser, document and tool ownership with an agent')}</p>
          </div>
          <div className="landing-composer">
            <Composer ctx={ctx} onOpenSettings={onOpenSettings} hero seed={seed} onSent={() => setPendingSent(true)} project={projectView} onOpenArtifacts={onOpenArtifacts} />
          </div>
          <div className="landing-chips">
            {LANDING_CHIPS.map((c) => (
              <button key={c.zh} onClick={() => setSeed({ text: L(c.promptZh, c.promptEn), at: Date.now() })}>
                <Ic name={c.icon} />
                {L(c.zh, c.en)}
              </button>
            ))}
          </div>
          <div className="landing-note">
            {L('发送后进入该会话的画布 · Enter 发送 / Shift+Enter 换行', 'Sending opens this session canvas · Enter to send / Shift+Enter for a new line')}
          </div>
        </div>
      </section>
    )
  }

  return (
    <section className="doc-pane" data-tab="canvas">
      <div className="doc-topbar">
        <div className="doc-actions">
          <span className="cv-hint">{L('无限画布 · 拖动平移 · 滚轮缩放 · 拖入文件', 'Infinite canvas · drag to pan · wheel to zoom · drop files')}</span>
        </div>
      </div>

      <Canvas
        nodes={nodes}
        setNodes={setNodes}
        edges={edges}
        setEdges={setEdges}
        partitions={partitions}
        selectedId={selectedId}
        onSelect={onSelect}
        onSelectEdge={setSelectedEdge}
        focus={focus}
        onDropFiles={addFiles}
        onImportPaths={(paths, at) => void importPaths(paths, at)}
        templates={(state.templates ?? []).map((t) => ({ id: t.id, name: t.name, kind: t.kind }))}
        onCreateEdge={(edge) => void ctx.act({ type: 'canvas:edgeCreated', ...edge })}
        linkMode={linkMode}
        onLinkModeChange={setLinkMode}
        onMove={(id, from, to, absolute) => {
          if (id === ENTRY_ID) return
          void window.relay.action({ type: 'canvas:nodeMoved', nodeId: id, from, to, absolute })
        }}
        onResize={(id, from, to, absolute) => {
          if (id === ENTRY_ID) return
          void window.relay.action({ type: 'canvas:nodeResized', nodeId: id, from, to, absolute })
        }}
        lang={ctx.prefs.lang}
        onCanvasMenu={(action, at) => {
          if (action === 'import') {
            void importPaths(undefined, at)
            return
          }
          if (action === 'locked') {
            ctx.pushToast('文档与浏览器卡片不能删除', 'warn')
            return
          }
          if (action.startsWith('privacy:')) {
            const id = action.slice('privacy:'.length)
            const node = nodes.find((n) => n.id === id)
            void ctx.act({ type: 'canvas:setImplicit', nodeId: id, implicit: !node?.implicit })
            return
          }
          if (action.startsWith('template:')) {
            void createCard('template', at, action.slice('template:'.length))
            return
          }
          if (['doc', 'mind', 'html', 'source', 'conclusion', 'design'].includes(action)) {
            void createCard(action as NewCardKind, at)
          }
        }}
        toolbar={
          <>
            <div className="canvas-tabs" role="tablist" onPointerDown={(e) => e.stopPropagation()}>
              {tabNodes.length === 0 ? (
                <div className="center-tab active" title="空画布">
                  <Ic name="layers" />
                  <span>画布</span>
                </div>
              ) : (
                tabNodes.map((n) => (
                  <div
                    key={n.id}
                    className={`center-tab${focus?.id === n.id ? ' active' : ''}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => onFocus(n.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onFocus(n.id)
                      }
                    }}
                    title={n.kind === 'file' ? n.file?.path : tabTitle(n)}
                  >
                    <Ic name={tabIcon(n)} />
                    <span>{tabTitle(n)}</span>
                    {n.kind === 'file' && (
                      <button
                        className="tab-close"
                        aria-label="关闭这个文件标签"
                        title="关闭"
                        onClick={(e) => {
                          e.stopPropagation()
                          removeNode(n.id)
                        }}
                      >
                        <Ic name="x" />
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
            <CanvasToolbar node={selectedNode} edgeSelected={!!selectedEdge} onAction={handleToolbar} lang={ctx.prefs.lang} />
            <ExportCapsule ctx={ctx} />
          </>
        }
        renderCard={(node, drag) => {
          if (node.id === ENTRY_ID) {
            return (
              <div className="cv-card cv-entry-card">
                <header className="cv-head" onPointerDown={drag.onPointerDown}>
                  <Ic name="plus" />
                  <b>{L('新建 or 导入', 'New or import')}</b>
                  <div className="cv-actions" onPointerDown={(e) => e.stopPropagation()}>
                    <button className="cv-btn icon" title={L('移除引导卡', 'Remove starter card')} onClick={() => removeNode(ENTRY_ID)}>
                      <Ic name="x" />
                    </button>
                  </div>
                </header>
                <div className="cv-body cv-entry-body">
                  <span>{L('从一张卡开始，或把文件拖进来', 'Start with a card, or drop a file here')}</span>
                  <div className="cv-entry-grid">
                    {(
                      [
                        ['md', 'Markdown', 'Markdown'],
                        ['sheet', '表格', 'Sheet'],
                        ['slide', '幻灯片', 'Slides'],
                        ['mind', '思维导图', 'Mind map'],
                        ['html', 'HTML', 'HTML'],
                        ['source', '来源卡', 'Source'],
                        ['conclusion', '结论卡', 'Conclusion'],
                        ['design', '设计卡', 'Design'],
                        ['doc', '文档', 'Document']
                      ] as const
                    ).map(([kind, zh, en]) => (
                      <button key={kind} onClick={() => void createCard(kind)}>
                        {L(zh, en)}
                      </button>
                    ))}
                    <button onClick={() => void importPaths()}>{L('导入文件', 'Import file')}</button>
                  </div>
                </div>
              </div>
            )
          }
          if (node.id === REPLY_ID) {
            return (
              <div className="cv-card cv-reply-card">
                <header className="cv-head" onPointerDown={drag.onPointerDown}>
                  <Ic name="bot" />
                  <b>Agent 回复</b>
                </header>
                <div className="cv-body cv-reply-body">{node.content || '（暂无回复）'}</div>
              </div>
            )
          }
          if (node.kind === 'doc') return <DocCard ctx={ctx} node={node} editMode={editMode} setEditMode={setEditMode} drag={drag} />
          if (node.kind === 'browser') return <BrowserLinkCard ctx={ctx} drag={drag} onOpen={onOpenBrowser} />
          if (node.kind === 'design') return <DesignCard ctx={ctx} node={node} drag={drag} />
          if (node.kind === 'template') {
            const kind = (() => {
              try {
                return (JSON.parse(node.content || '{}') as { kind?: string }).kind
              } catch {
                return 'html'
              }
            })()
            const cont = kind === 'docx' ? 'word' : kind === 'pptx' ? 'ppt' : kind === 'xlsx' ? 'excel' : null
            return (
              <>
                <TemplateCard ctx={ctx} node={node} drag={drag} />
                {cont && <ContinueZone ctx={ctx} node={node} kind={cont} />}
              </>
            )
          }
          if (node.kind === 'html')
            return (
              <HtmlCard
                node={node}
                drag={drag}
                onUpdate={(patch) => updateNode(node.id, patch)}
                onRemove={() => removeNode(node.id)}
                onOpen={onOpenBrowser}
              />
            )
          if (node.kind === 'md')
            return (
              <MdCard node={node} drag={drag} onUpdate={(patch) => updateNode(node.id, patch)} onRemove={() => removeNode(node.id)} />
            )
          if (node.kind === 'sheet')
            return (
              <SheetCard node={node} drag={drag} onUpdate={(patch) => updateNode(node.id, patch)} onRemove={() => removeNode(node.id)} />
            )
          if (node.kind === 'slide')
            return (
              <SlideCard node={node} drag={drag} onUpdate={(patch) => updateNode(node.id, patch)} onRemove={() => removeNode(node.id)} />
            )
          if (node.kind === 'image' || node.kind === 'video' || node.kind === 'audio')
            return <MediaCard ctx={ctx} node={node} drag={drag} onRemove={() => removeNode(node.id)} />
          if (node.kind === 'mind' || node.kind === 'source' || node.kind === 'conclusion')
            return (
              <MindCard
                node={node}
                drag={drag}
                onUpdate={(patch) => updateNode(node.id, patch)}
                onRemove={() => removeNode(node.id)}
              />
            )
          const name = node.file?.name ?? ''
          const cont = /\.(docx)$/i.test(name)
            ? 'word'
            : /\.(pptx)$/i.test(name)
              ? 'ppt'
              : /\.(xlsx)$/i.test(name)
                ? 'excel'
                : null
          return (
            <>
              <FileCard
                ctx={ctx}
                node={node}
                drag={drag}
                onRemove={() => removeNode(node.id)}
                onReveal={() => node.file && void window.relay.revealPath(node.file.path)}
                onOpenBrowser={onOpenBrowser}
              />
              {cont && <ContinueZone ctx={ctx} node={node} kind={cont} compact />}
            </>
          )
        }}
      />

      <ToolPanel
        ctx={ctx}
        onOpenDock={onOpenDock}
        onFocus={onFocus}
        onNew={(kind, templateId) => {
          if (kind === 'file') {
            void importPaths()
            return
          }
          void createCard(kind, undefined, templateId)
        }}
      />

      <Composer
        ctx={ctx}
        onOpenSettings={onOpenSettings}
        project={projectView}
        onOpenArtifacts={onOpenArtifacts}
        hud={
          <div className="chat-hud">
            <div className="chat-hud-left">
              <div className="chat-hud-top">
                <AgentStatusBadge agent={state.agent} compact lang={ctx.prefs.lang} />
                <span className="chat-hud-chip">{state.tasks.length} {L('个任务', 'tasks')}</span>
                {(() => {
                  const activeTask = state.tasks.find((t) => t.state === 'running' || t.state === 'suspended')
                  return activeTask ? (
                    <span className="chat-hud-chip" data-tone="agent">
                      {activeTask.taskId === 'T-main' ? L('主任务', 'Main') : activeTask.taskId} · {activeTask.title}
                    </span>
                  ) : null
                })()}
                <span className="chat-hud-chip">
                  {L('轮次', 'Rounds')} {state.agent.steps.length} · {state.agent.usage.promptTokens + state.agent.usage.completionTokens} tok
                </span>
              </div>
              {state.agent.steps.length > 0 && (
                <div className="chat-hud-rounds">
                  {state.agent.steps.slice(-3).map((step) => (
                    <div className="chat-hud-round" key={`${step.index}-${step.tool}`} title={step.result || step.verify || ''}>
                      <b>#{step.index + 1}</b>
                      <span>{step.thought || step.rationale || step.tool}</span>
                      <em>{step.tool}</em>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <FeedbackCapsule ctx={ctx} />
          </div>
        }
      />
      {ring && <NewRing x={ring.x} y={ring.y} dir={ring.dir} lang={ctx.prefs.lang} />}

      <div className="doc-statusbar">
        <span id="docRev">
          rev {maxRev}
          {lastCommit ? ` · ${String(lastCommit.payload.hash ?? '')}` : ''}
        </span>
        <span id="docBlocks">{state.blocks.length} 块</span>
        <span id="docHash">hash {lastCommit ? String(lastCommit.payload.hash ?? '—') : '—'}</span>
        <span className="grow" />
        {state.exportPath && (
          <button className="export-link" onClick={() => void window.relay.revealExport()} title={state.exportPath}>
            已导出 · 打开所在文件夹
          </button>
        )}
        <span className="lease-hint" id="docLease">
          {userLease ? `租约：${userLease.key} → 你正在编辑` : `写权：按步骤申请 · ${tokens} tok`}
        </span>
      </div>
    </section>
  )
}
