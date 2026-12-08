import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppState, AppAction, CanvasPartition, ProjectFile } from '../../shared/protocol'
import { Sprite } from './components/Icon'
import TitleBar from './components/TitleBar'
import Rail from './components/Rail'
import DocPane from './components/DocPane'
import RightPanel, { type RightTab } from './components/RightPanel'
import Dock from './components/Dock'
import Intro from './components/Intro'
import Settings from './components/Settings'
import WorkbenchPage from './components/WorkbenchPage'
import LedgerPage from './components/LedgerPage'
import MemoryPage from './components/MemoryPage'
import Toasts, { type ToastItem } from './components/Toasts'
import DialogHost from './components/Dialogs'
import VirtualPointer from './components/VirtualPointer'
import AgentStatusCard from './components/AgentStatusCard'
import type { RelayCtx, ToastTone, SettingsSection } from './lib/types'
import type { CanvasNode, CanvasEdge } from './components/Canvas'
import { usePrefs, loadPrefs } from './lib/prefs'
import {
  loadActiveProject,
  loadProjects,
  loadSessionProjects,
  saveActiveProject,
  saveProjects,
  saveSessionProjects,
  type ProjectItem
} from './lib/projects'

type DockTab = 'timeline' | 'ledger' | 'packet' | 'usage'

// 八-3.1：新会话画布默认空白；doc / browser 是结构卡，需要时由入口按需创建
const INITIAL_NODES: CanvasNode[] = []
const RENDER_CAP = 3000

export default function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [dockOpen, setDockOpen] = useState(false)
  const [dockTab, setDockTab] = useState<DockTab>(() => loadPrefs().dockTab)
  const [editMode, setEditMode] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general')
  const [nodes, setNodes] = useState<CanvasNode[]>(INITIAL_NODES)
  const [edges, setEdges] = useState<CanvasEdge[]>([])
  const [partitions, setPartitions] = useState<CanvasPartition[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [focus, setFocus] = useState<{ id: string; seq: number } | null>(null)
  const [statusDismissed, setStatusDismissed] = useState(false)
  /** 整页工作台：我的产物 / 插件与技能 / 账本记录 / 长期记忆 */
  const [appPage, setAppPage] = useState<'artifacts' | 'plugins' | 'ledger' | 'memory' | null>(null)
  const [projects, setProjects] = useState<ProjectItem[]>(() => loadProjects())
  const [activeProjectId, setActiveProjectId] = useState<string>(() => loadActiveProject())
  const [sessionProjects, setSessionProjects] = useState<Record<string, string>>(() => loadSessionProjects())
  const projectView = activeProjectId === 'current' ? null : projects.find((p) => p.id === activeProjectId) ?? null
  const projectSessions = useMemo(() => {
    if (!state || !projectView) return []
    return state.sessions.filter((s) => sessionProjects[s.sessionId] === projectView.id)
  }, [state?.sessions, sessionProjects, projectView?.id])
  const { prefs, setPrefs } = usePrefs()
  // 用户界面缩放：写入 Electron zoomFactor，立即生效
  useEffect(() => {
    void window.relay.setUiScale(prefs.uiScale)
  }, [prefs.uiScale])
  const rightTab = prefs.rightActive || 'home'
  const railCollapsed = prefs.railCollapsed
  const setRailCollapsed = useCallback((v: boolean) => setPrefs({ railCollapsed: v }), [setPrefs])
  // 新会话落地页展开左栏；进入画布（started=true）默认收起
  const lastStarted = useRef<boolean | null>(null)
  useEffect(() => {
    if (!state) return
    const started = state.started === true
    if (lastStarted.current === started) return
    lastStarted.current = started
    setRailCollapsed(started)
  }, [state?.started, state, setRailCollapsed])
  const rightCollapsed = prefs.rightCollapsed
  const toastSeq = useRef(1)
  const lastUiAt = useRef(0)
  const renderCapNotified = useRef(false)
  const focusSeq = useRef(0)

  useEffect(() => setStatusDismissed(false), [state?.workspace.sessionId, state?.startedAt])

  // 进入会话 / 切换会话时自动退出整页工作台
  useEffect(() => {
    setAppPage(null)
  }, [state?.workspace.sessionId])

  const pushToast = useCallback((msg: string, tone: ToastTone = 'info') => {
    const id = toastSeq.current++
    // 十-2.3：生命周期交给 Toasts（hover 暂停 / 时长分档），这里只入队
    setToasts((prev) => [...prev.slice(-2), { id, msg, tone, leaving: false }])
  }, [])

  useEffect(() => {
    const count = state?.canvas.nodes.length ?? nodes.length
    if (count >= RENDER_CAP && !renderCapNotified.current) {
      renderCapNotified.current = true
      pushToast('画布节点过多，建议归档', 'warn')
    } else if (count < RENDER_CAP) {
      renderCapNotified.current = false
    }
  }, [state?.canvas.nodes.length, nodes.length, pushToast])

  const act = useCallback(
    async (action: AppAction) => {
      const res = await window.relay.action(action)
      if (res?.message) pushToast(res.message, (res.tone as ToastTone) || (res.ok ? 'info' : 'warn'))
      return res
    },
    [pushToast]
  )

  // 从项目页新建会话时，重置动作不应把项目页关掉
  const fromProjectReset = useRef(false)
  const lastSessionId = useRef<string | null>(null)
  useEffect(() => {
    if (!state) return
    const sid = state.workspace.sessionId
    if (lastSessionId.current === null) {
      lastSessionId.current = sid
      return
    }
    if (lastSessionId.current === sid) return
    lastSessionId.current = sid
    if (fromProjectReset.current) {
      fromProjectReset.current = false
      return
    }
    setActiveProjectId('current')
    saveActiveProject('current')
  }, [state?.workspace.sessionId, state])

  const assignSession = useCallback((sessionId: string, projectId: string) => {
    setSessionProjects((prev) => {
      if (prev[sessionId] === projectId) return prev
      const next = { ...prev, [sessionId]: projectId }
      saveSessionProjects(next)
      return next
    })
  }, [])

  // 项目页发出第一条消息后，把该会话归入当前项目
  useEffect(() => {
    if (!state || state.started !== true || !projectView) return
    const sid = state.workspace.sessionId
    if (sessionProjects[sid] === projectView.id) return
    assignSession(sid, projectView.id)
  }, [state?.started, state?.workspace.sessionId, projectView?.id, sessionProjects, assignSession])

  const newSessionInProject = useCallback(
    (p: ProjectItem) => {
      setActiveProjectId(p.id)
      saveActiveProject(p.id)
      fromProjectReset.current = true
      void act({ type: 'reset' })
    },
    [act]
  )

  const openProject = useCallback(
    (p: ProjectItem) => {
      setActiveProjectId(p.id)
      saveActiveProject(p.id)
      const sid = state?.workspace.sessionId
      const started = state?.started === true
      const owner = sid ? sessionProjects[sid] : undefined
      // 当前还是空白会话：直接把它作为该项目的第一个会话
      if (!started && (!owner || owner === p.id)) return
      fromProjectReset.current = true
      void act({ type: 'reset' })
    },
    [state?.workspace.sessionId, state?.started, sessionProjects, act]
  )

  const createProject = useCallback(
    (name: string, dir: string) => {
      const exist = projects.find((p) => p.dir === dir)
      const item: ProjectItem = {
        id: exist?.id ?? `p-${Date.now()}`,
        name,
        dir,
        // P1-6：授权状态只认主进程（lib/projects.ts authStateOf），这里不再写「已信任」
        trusted: false,
        createdAt: exist?.createdAt ?? Date.now(),
        pinned: exist?.pinned
      }
      const next = exist ? projects.map((p) => (p.id === exist.id ? item : p)) : [item, ...projects]
      setProjects(next)
      saveProjects(next)
      newSessionInProject(item)
    },
    [projects, newSessionInProject]
  )

  const updateProject = useCallback((id: string, name: string, dir: string) => {
    setProjects((prev) => {
      const next = prev.map((p) => (p.id === id ? { ...p, name, dir } : p))
      saveProjects(next)
      return next
    })
  }, [])

  const togglePinProject = useCallback((id: string) => {
    setProjects((prev) => {
      const next = prev.map((p) => (p.id === id ? { ...p, pinned: !p.pinned } : p))
      saveProjects(next)
      return next
    })
  }, [])

  const removeProject = useCallback((id: string) => {
    setProjects((prev) => {
      const next = prev.filter((p) => p.id !== id)
      saveProjects(next)
      return next
    })
    setSessionProjects((prev) => {
      let changed = false
      const next: Record<string, string> = {}
      for (const [sid, pid] of Object.entries(prev)) {
        if (pid === id) changed = true
        else next[sid] = pid
      }
      if (!changed) return prev
      saveSessionProjects(next)
      return next
    })
    setActiveProjectId((cur) => {
      if (cur !== id) return cur
      saveActiveProject('current')
      return 'current'
    })
  }, [])

  const removeToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  useEffect(() => {
    void window.relay.getState().then(setState)
    const offState = window.relay.onState((next) => setState(next))
    const offToast = window.relay.onToast((t) => pushToast(t.msg, (t.tone as ToastTone) || 'info'))
    return () => {
      offState()
      offToast()
    }
  }, [pushToast])

  // 打开设置并直接落到指定分区（模型 / 权限 / 外观）
  const openSettings = useCallback(
    (section: SettingsSection = 'general') => {
      setSettingsSection(section)
      if (state?.intro) void act({ type: 'dismissIntro' })
      setSettingsOpen(true)
    },
    [state?.intro, act]
  )

  useEffect(() => {
    if (!state) return
    if (state.ui.dock && state.ui.at > lastUiAt.current) {
      lastUiAt.current = state.ui.at
      setDockTab(state.ui.dock)
      setDockOpen(true)
    }
  }, [state?.ui.at, state?.ui.dock, state])

  /** 把画布视口移到某张卡片上 */
  const focusNode = useCallback((id: string) => {
    // 空白起步：只有用户/文件树主动打开时才补出 doc / browser 结构卡
    if (id === 'doc' || id === 'browser') {
      setNodes((prev) => {
        if (prev.some((n) => n.id === id)) return prev
        const z = Math.max(0, ...prev.map((n) => n.z)) + 1
        const card: CanvasNode =
          id === 'doc'
            ? { id: 'doc', kind: 'doc', x: 40, y: 40, w: 680, h: 540, z }
            : { id: 'browser', kind: 'browser', x: 760, y: 40, w: 360, h: 250, z }
        return [...prev, card]
      })
    }
    focusSeq.current += 1
    setFocus({ id, seq: focusSeq.current })
    setSelectedId(id)
  }, [])

  /** 右侧文件树 / 拖入的文件：没有卡片就新建一张，然后聚焦 */
  const openFile = useCallback(
    (file: ProjectFile) => {
      const id = `file:${file.path}`
      // 音频/视频要落到媒体卡上才有播放器；其余仍走文件卡
      const kind: CanvasNode['kind'] =
        file.kind === 'audio' ? 'audio' : file.kind === 'video' ? 'video' : 'file'
      setNodes((prev) => {
        if (prev.some((n) => n.id === id)) return prev
        const z = Math.max(0, ...prev.map((n) => n.z)) + 1
        const offset = prev.filter((n) => n.kind === kind).length
        return [
          ...prev,
          {
            id,
            kind,
            label: kind === 'file' ? undefined : file.name,
            file,
            x: 40 + offset * 36,
            y: 590 + offset * 26,
            w: kind === 'audio' ? 420 : file.kind === 'image' ? 500 : 460,
            h: kind === 'audio' ? 170 : file.kind === 'image' ? 425 : 310,
            z
          }
        ]
      })
      focusNode(id)
    },
    [focusNode]
  )

  // 只有「真的换了会话」才清空画布；任务 start 会改 loop.startedAt，不能拿它当会话边界
  const sessionKey = useRef<string | null>(null)
  useEffect(() => {
    if (!state) return
    if (sessionKey.current === null) {
      sessionKey.current = state.workspace.sessionId
      return
    }
    if (state.workspace.sessionId !== sessionKey.current) {
      sessionKey.current = state.workspace.sessionId
      canvasSig.current = ''
      setNodes([])
      setEdges([])
      setPartitions([])
      setSelectedId(null)
      // 新会话换了 native 浏览器视图，等布局稳定后重新通知边界
      window.setTimeout(() => window.dispatchEvent(new CustomEvent('relay:canvas-view')), 40)
    }
  }, [state?.workspace.sessionId, state])

  // 主进程 → 渲染层：agent 新建的卡片 / 连线反向同步到画布
  const canvasSig = useRef('')
  useEffect(() => {
    const c = state?.canvas
    if (!c) return
    const sig = JSON.stringify({
      n: c.nodes.map((n) => [n.id, n.kind, n.label, n.contentDigest, n.content, n.x, n.y, n.w, n.h, n.author, n.pages, n.flags]),
      e: c.edges.map((e) => [e.id, e.from, e.to, e.label, e.kind]),
      p: (c.partitions ?? []).map((p) => [p.id, p.label, p.bounds.x, p.bounds.y, p.bounds.w, p.bounds.h, p.nodeIds.join(',')])
    })
    if (sig === canvasSig.current) return
    canvasSig.current = sig
    setPartitions(c.partitions ?? [])
    setNodes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]))
      let changed = false
      let z = Math.max(0, ...prev.map((n) => n.z))
      for (const n of c.nodes) {
        const local = byId.get(n.id)
        if (!local) {
          // 只补主进程建的新卡（agent 或用户在画布菜单新建）；渲染层自己的结构卡以本地为准
          const remote = n.author?.startsWith('agent') || n.author === 'user'
          if (!remote) continue
          z += 1
          byId.set(n.id, {
            id: n.id,
            kind: n.kind,
            x: n.x,
            y: n.y,
            w: n.w,
            h: n.h,
            z,
            label: n.label,
            content: n.content,
            file: n.file,
            path: n.path,
            author: n.author,
            parentId: n.parentId,
            collapsed: n.collapsed,
            pages: n.pages,
            flags: n.flags,
            implicit: n.implicit,
            meta: n.meta
          })
          changed = true
        } else if (
          (n.author?.startsWith('agent') || n.author === 'user') &&
          (local.label !== n.label ||
            local.content !== n.content ||
            local.pages !== n.pages ||
            local.implicit !== n.implicit ||
            JSON.stringify(local.flags ?? []) !== JSON.stringify(n.flags ?? []))
        ) {
          byId.set(n.id, {
            ...local,
            label: n.label,
            content: n.content ?? local.content,
            path: n.path ?? local.path,
            author: n.author,
            pages: n.pages ?? local.pages,
            flags: n.flags ?? local.flags,
            implicit: n.implicit,
            meta: n.meta ?? local.meta
          })
          changed = true
        }
      }
      return changed ? Array.from(byId.values()) : prev
    })
    setEdges((prev) => {
      const ids = new Set(prev.map((e) => e.id))
      const missing = c.edges.filter((e) => !ids.has(e.id))
      return missing.length ? [...prev, ...missing.map((e) => ({ ...e }))] : prev
    })
  }, [state?.canvas])

  /**
   * B2 render：主进程在 write(canvas, include:["render"]) 时通过 executeJavaScript 调用。
   * 只返回渲染层真实测量到的事实（行、块、溢出、裁剪位置），拿不到就由调用方标 stale。
   */
  useEffect(() => {
    const api = window as unknown as { __relayMeasure?: (ids: string[]) => Promise<unknown[]> }
    api.__relayMeasure = (ids: string[]) =>
      new Promise((resolve) => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const vp = document.getElementById('canvasViewport')?.getBoundingClientRect()
            const out = ids.map((id) => {
              const nodeEl = document.querySelector(`.cv-node[data-id="${CSS.escape(id)}"]`) as HTMLElement | null
              if (!nodeEl) {
                return { id, visible: false, w: 0, h: 0, overflow: false, lines: [], blocks: [], html: '', clippedAt: null, style: null }
              }
              const bodyEl = nodeEl.querySelector('.cv-body') as HTMLElement | null
              const r = nodeEl.getBoundingClientRect()
              const br = bodyEl?.getBoundingClientRect()
              const visible = !!vp && r.right > vp.left && r.left < vp.right && r.bottom > vp.top && r.top < vp.bottom
              const overflow = !!bodyEl && bodyEl.scrollHeight - bodyEl.clientHeight > 1
              const cs = bodyEl ? getComputedStyle(bodyEl) : null
              const style = cs
                ? {
                    fs: Math.round(parseFloat(cs.fontSize) || 0),
                    lh: cs.lineHeight,
                    pad: cs.padding,
                    ff: (cs.fontFamily || '').split(',')[0]
                  }
                : null
              // 2.2.8.3：逐行文字是 O(n)，600 字封顶；超出转粗粒度（只给行位与裁剪点），并显式标 coarse
              const totalChars = (bodyEl?.textContent ?? '').length
              const coarse = totalChars > 600
              const lines: { t?: string; y: number; clip: boolean }[] = []
              let clippedAt: number | null = null
              if (bodyEl && br) {
                const walker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT)
                if (coarse) {
                  let node = walker.nextNode() as Text | null
                  while (node) {
                    if ((node.nodeValue ?? '').trim()) {
                      const range = document.createRange()
                      range.selectNodeContents(node)
                      for (const rect of Array.from(range.getClientRects())) {
                        if (!rect.width && !rect.height) continue
                        const y = Math.round(rect.top - br.top)
                        const clip = rect.bottom > br.bottom + 0.5
                        if (clip && clippedAt === null) clippedAt = y
                        lines.push({ y, clip })
                      }
                    }
                    node = walker.nextNode() as Text | null
                  }
                } else {
                  let budget = 600
                  let stop = false
                  while (!stop) {
                    const node = walker.nextNode() as Text | null
                    if (!node) break
                    const text = (node.nodeValue ?? '').replace(/\s+/g, ' ')
                    if (!text.trim()) continue
                    const chars = Math.min(text.length, budget)
                    const grouped = new Map<number, string>()
                    for (let i = 0; i < chars; i += 1) {
                      const range = document.createRange()
                      range.setStart(node, i)
                      range.setEnd(node, i + 1)
                      const rect = range.getBoundingClientRect()
                      if (!rect.width && !rect.height) continue
                      const y = Math.round(rect.top - br.top)
                      const key = Math.round(y / 4) * 4
                      grouped.set(key, `${grouped.get(key) ?? ''}${text[i]}`)
                    }
                    for (const [y, t] of grouped) {
                      const clip = y + 16 > br.height + 0.5
                      if (clip && clippedAt === null) clippedAt = y
                      lines.push({ t: t.trim(), y, clip })
                    }
                    budget -= chars
                    if (budget <= 0) stop = true
                  }
                }
                lines.sort((a, b) => a.y - b.y)
              }
              const blocks = bodyEl
                ? Array.from(bodyEl.querySelectorAll('h1,h2,h3,h4,p,li,pre,blockquote'))
                    .slice(0, 40)
                    .map((el) => {
                      const er = el.getBoundingClientRect()
                      const top = Math.round(er.top - (br?.top ?? 0))
                      const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20
                      const clip = !!br && er.bottom > br.bottom + 0.5
                      if (clip && clippedAt === null) clippedAt = top
                      return {
                        type: el.tagName.toLowerCase(),
                        text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
                        y: top,
                        h: Math.round(er.height),
                        fs: Math.round(parseFloat(getComputedStyle(el).fontSize) || 0),
                        lines: Math.max(1, Math.round(er.height / Math.max(1, lineHeight))),
                        clip
                      }
                    })
                : []
              const html = bodyEl
                ? bodyEl.innerHTML.replace(/\s(data-[\w-]+|style|on\w+)="[^"]*"/g, '').slice(0, 1500)
                : ''
              return {
                id,
                visible,
                w: Math.round(r.width),
                h: Math.round(r.height),
                overflow,
                lines,
                clippedAt,
                blocks,
                html,
                htmlTruncated: html.length >= 1500,
                style,
                coarse,
                measuredChars: coarse ? 600 : totalChars,
                totalChars
              }
            })
            resolve(out)
          })
        )
      })
    return () => {
      delete api.__relayMeasure
    }
  }, [])

  useEffect(() => {
    const api = window as unknown as {
      __relayCaptureCards?: (ids: string[]) => Promise<unknown>
      __relayCaptureDone?: () => void
    }
    api.__relayCaptureCards = (ids: string[]) =>
      new Promise((resolve) => {
        document.documentElement.setAttribute('data-capture-hidden', 'agent')
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const viewport = document.getElementById('canvasViewport')?.getBoundingClientRect()
            const scale = window.relay.uiScale || 1
            const hit: { id: string; kind: string; label: string; rect: { x: number; y: number; w: number; h: number }; textLen: number }[] = []
            const rects: DOMRect[] = []
            for (const id of ids.slice(0, 8)) {
              const node = document.querySelector(`.cv-node[data-id="${CSS.escape(id)}"]`) as HTMLElement | null
              if (!node || !viewport) continue
              const rect = node.getBoundingClientRect()
              const x = Math.min(viewport.right - 1, Math.max(viewport.left + 1, rect.left + rect.width / 2))
              const y = Math.min(viewport.bottom - 1, Math.max(viewport.top + 1, rect.top + rect.height / 2))
              if (x !== rect.left + rect.width / 2 || y !== rect.top + rect.height / 2) continue
              const target = document.elementFromPoint(x, y)?.closest('.cv-node') as HTMLElement | null
              if (target?.dataset.id !== id) continue
              const card = node.querySelector('.cv-card') as HTMLElement | null
              hit.push({
                id,
                kind: card?.dataset.kind ?? 'unknown',
                label: (node.querySelector('.cv-head')?.textContent ?? id).trim().slice(0, 120),
                rect: { x: Math.round(rect.x * scale), y: Math.round(rect.y * scale), w: Math.round(rect.width * scale), h: Math.round(rect.height * scale) },
                textLen: (node.querySelector('.cv-body')?.textContent ?? '').length
              })
              rects.push(rect)
            }
            let captureRect: { x: number; y: number; width: number; height: number } | null = null
            if (rects.length && viewport) {
              const left = Math.max(viewport.left, Math.min(...rects.map((r) => r.left)) - 12)
              const top = Math.max(viewport.top, Math.min(...rects.map((r) => r.top)) - 12)
              const right = Math.min(viewport.right, Math.max(...rects.map((r) => r.right)) + 12)
              const bottom = Math.min(viewport.bottom, Math.max(...rects.map((r) => r.bottom)) + 12)
              captureRect = {
                x: Math.round(left * scale),
                y: Math.round(top * scale),
                width: Math.round((right - left) * scale),
                height: Math.round((bottom - top) * scale)
              }
            }
            resolve({ hit, captureRect, reason: captureRect ? undefined : 'offscreen' })
          })
        )
      })
    api.__relayCaptureDone = () => document.documentElement.removeAttribute('data-capture-hidden')
    return () => {
      delete api.__relayCaptureCards
      delete api.__relayCaptureDone
      document.documentElement.removeAttribute('data-capture-hidden')
    }
  }, [])

  // Agent 在跑时，画布自动打开并聚焦它正在操作的内容
  const lastFollow = useRef<string>('')
  useEffect(() => {
    const agent = state?.agent
    if (!agent) return
    if (agent.status !== 'running') {
      lastFollow.current = ''
      return
    }
    if (!prefs.follow) return
    const tool = agent.steps[agent.steps.length - 1]?.tool ?? ''
    const kind = tool.startsWith('browser.') ? 'browser' : tool.startsWith('doc.') ? 'doc' : ''
    if (!kind || kind === lastFollow.current) return
    lastFollow.current = kind
    if (kind === 'browser') setPrefs({ rightActive: 'browser', rightCollapsed: false })
    focusNode(kind)
  }, [state?.agent.steps.length, state?.agent.status, prefs.follow, focusNode, state?.agent])

  // 提示音：内置两套用 WebAudio 合成，custom 用用户选的文件
  const playSound = useCallback(
    (category: 'taskDone' | 'approval' | 'failed') => {
      if (!prefs.notifySound || prefs.soundPack === 'none') return
      // 无头自动化验证用的观测点：记录最后一次实际发起的提示音类别与次数
      const root = document.documentElement
      root.dataset.lastSound = category
      root.dataset.soundCount = String(Number(root.dataset.soundCount || '0') + 1)
      const vol = Math.min(1, Math.max(0, prefs.soundVolume))
      if (prefs.soundPack === 'custom') {
        const url = prefs.soundFiles[category]
        if (!url) return
        try {
          const audio = new Audio(url)
          audio.volume = vol
          void audio.play().catch(() => undefined)
        } catch {
          // 自动播放被拒时静默
        }
        return
      }
      try {
        const ctx = new AudioContext()
        const notes = category === 'failed' ? [220, 174] : category === 'approval' ? [660, 880] : [523, 784]
        notes.forEach((freq, i) => {
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = prefs.soundPack === 'soft' ? 'sine' : 'triangle'
          osc.frequency.value = freq
          gain.gain.value = vol * (prefs.soundPack === 'soft' ? 0.07 : 0.13)
          osc.connect(gain)
          gain.connect(ctx.destination)
          const at = ctx.currentTime + i * 0.12
          osc.start(at)
          osc.stop(at + 0.11)
        })
        window.setTimeout(() => void ctx.close(), 900)
      } catch {
        // 不支持 WebAudio 时静默
      }
    },
    [prefs.notifySound, prefs.soundPack, prefs.soundVolume, prefs.soundFiles]
  )

  // 任务状态通知：标题与正文按用户模板从账本统计生成
  const prevStatus = useRef<string | null>(null)
  useEffect(() => {
    const agent = state?.agent
    if (!agent) return
    const prev = prevStatus.current
    prevStatus.current = agent.status
    if (!prev || prev === agent.status) return
    if (!prefs.notify) return
    if (agent.status !== 'done' && agent.status !== 'failed' && agent.status !== 'waiting_user') return
    const events = state.events
    const taskId = state.tasks[0]?.taskId
    const created = events.filter(
      (e) => e.type === 'canvas.nodeCreated' && (!taskId || !e.taskId || e.taskId === taskId)
    ).length
    const docWrites = events.filter(
      (e) =>
        e.type === 'block.commit' ||
        (e.type === 'op.applied' && typeof e.payload.op === 'string' && e.payload.op.startsWith('doc.'))
    ).length
    const waitingStep = [...agent.steps].reverse().find((s) => s.status === 'waiting')
    const approval =
      agent.status === 'waiting_user' && (agent.question ?? '').includes('审批')
    const category: 'taskDone' | 'approval' | 'failed' =
      agent.status === 'failed' ? 'failed' : approval ? 'approval' : 'taskDone'
    const title =
      agent.status === 'failed'
        ? 'Relay接力 — 任务失败'
        : approval
          ? 'Relay接力 — 需要用户审批'
          : agent.status === 'waiting_user'
            ? 'Relay接力 — 需要你确认'
            : 'Relay接力 — 当前任务状态'
    const body =
      agent.status === 'done'
        ? `agent 已完成工作，创建了 ${created} 张卡片，修改了 ${docWrites} 个文档块\n${agent.summary ?? ''}`
        : agent.status === 'failed'
          ? `agent 任务失败：${agent.error ?? '未知错误'}`
          : approval
            ? `agent 当前操作需要审批，为 ${waitingStep?.tool ?? '未知动作'} · ${(agent.question ?? '').slice(0, 120)}\n点击前往审批 →`
            : `需要你确认：${agent.question ?? ''}`
    void window.relay.notify({
      title,
      body: body.slice(0, 380),
      silent: !prefs.notifySound,
      category,
      target: approval ? 'approval' : 'canvas'
    })
    playSound(category)
  }, [
    state?.agent.status,
    state?.agent.summary,
    state?.agent.error,
    state?.agent.question,
    state?.events,
    state?.tasks,
    prefs.notify,
    prefs.notifySound,
    playSound
  ])

  // 点击系统通知：审批跳到权限设置，其它回到画布
  useEffect(() => {
    return window.relay.onFocus((payload) => {
      if (payload.target === 'approval') {
        setSettingsSection('agent')
        setSettingsOpen(true)
      } else {
        setSettingsOpen(false)
        setDockOpen(false)
      }
    })
  }, [])

  // 浮动面板开合会改变 native 浏览器视图的可用空间，等布局稳定后重新通知
  useEffect(() => {
    const timer = window.setTimeout(() => window.dispatchEvent(new CustomEvent('relay:canvas-view')), 40)
    return () => window.clearTimeout(timer)
  }, [railCollapsed, rightCollapsed, settingsOpen, dockOpen])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDockOpen(false)
        setSettingsOpen(false)
      }
      // Ctrl/Cmd + N：新建任务（与左栏「新建任务」同一条路径）
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'n' || e.key === 'N')) {
        const el = e.target as HTMLElement | null
        if (el?.closest?.('input,textarea,[contenteditable="true"]')) return
        e.preventDefault()
        void act({ type: 'reset' })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [act])

  const openDock = (tab: DockTab) => {
    setDockTab(tab)
    setDockOpen(true)
  }

  /** 从画布 / 文档打开右栏时顺带展开，避免“点了没反应” */
  const showRightTab = (t: string) => {
    setPrefs({ rightActive: t, rightCollapsed: false })
  }

  if (!state) {
    return (
      <>
        <Sprite />
        <div className="boot-screen">
          <span className="boot-mark">Relay</span>
          <span className="boot-note">正在连接 SQLite 账本…</span>
        </div>
        <Toasts items={toasts} onDismiss={removeToast} />
      </>
    )
  }

  const ctx: RelayCtx = { state, act, pushToast, openSettings, prefs, setPrefs }

  return (
    <>
      <Sprite />
      {state.canvas.nodes.length >= RENDER_CAP && (
        <div
          className="toast"
          data-tone="warn"
          role="status"
          style={{ position: 'fixed', right: 20, bottom: 20, zIndex: 60 }}
        >
          <span className="toast-dot" />
          <span className="toast-msg">画布节点过多，建议归档</span>
        </div>
      )}
      <div className="app">
        <TitleBar
          state={state}
          lang={prefs.lang}
          onAudit={() => openDock('ledger')}
          onUsage={() => openDock('usage')}
        />
        <main
          className={`workspace${railCollapsed ? '' : ' rail-open'}${prefs.rightMax ? ' right-max' : ''}${appPage ? ' page-open' : ''}`}
          style={{
            ['--panel-w' as string]: `${rightCollapsed ? 34 : prefs.panelWidth || 348}px`,
            ['--rail-space' as string]: `${railCollapsed ? 44 : 282}px`
          }}
        >
          <Rail
            ctx={ctx}
            collapsed={railCollapsed}
            onToggle={() => setRailCollapsed(!railCollapsed)}
            onOpenSection={(s) => {
              setAppPage(null)
              openSettings(s)
            }}
            onOpenRight={showRightTab}
            onNewSession={() => {
              setAppPage(null)
              void act({ type: 'reset' })
            }}
            onOpenArtifacts={() => setAppPage('artifacts')}
            onOpenPlugins={() => setAppPage('plugins')}
            onOpenLedger={() => setAppPage('ledger')}
            onOpenMemory={() => setAppPage('memory')}
            projects={projects}
            activeProjectId={activeProjectId}
            sessionProjects={sessionProjects}
            onOpenProject={(p) => {
              setAppPage(null)
              openProject(p)
            }}
            onNewSessionInProject={(p) => {
              setAppPage(null)
              newSessionInProject(p)
            }}
            onCreateProject={createProject}
            onUpdateProject={updateProject}
            onTogglePin={togglePinProject}
            onRemoveProject={removeProject}
          />
          <DocPane
            ctx={ctx}
            editMode={editMode}
            setEditMode={setEditMode}
            nodes={nodes}
            setNodes={setNodes}
            edges={edges}
            setEdges={setEdges}
            partitions={partitions}
            selectedId={selectedId}
            onSelect={setSelectedId}
            focus={focus}
            onFocus={focusNode}
            onOpenSettings={openSettings}
            onOpenBrowser={() => showRightTab('browser')}
            onOpenDock={() => openDock('ledger')}
            regenPrompt={prefs.regeneratePrompt}
            projectView={projectView}
            projectSessions={projectSessions}
            onOpenArtifacts={() => setAppPage('artifacts')}
          />
          <RightPanel
            ctx={ctx}
            tab={rightTab}
            onTab={showRightTab}
            customTabs={prefs.rightTabs}
            onCustomTabs={(tabs) => setPrefs({ rightTabs: tabs })}
            collapsed={rightCollapsed}
            onToggle={() => setPrefs({ rightCollapsed: !rightCollapsed })}
            activeId={focus?.id}
            onOpenDoc={() => focusNode('doc')}
            onOpenFile={openFile}
            width={prefs.panelWidth || 348}
            onWidth={(w) => setPrefs({ panelWidth: Math.min(900, Math.max(280, Math.round(w))) })}
            maximized={prefs.rightMax}
            onMaximize={() => {
              const next = !prefs.rightMax
              setPrefs({ rightMax: next, ...(next ? { rightCollapsed: false } : {}) })
            }}
            browserHidden={dockOpen || settingsOpen || state.intro || rightCollapsed || rightTab !== 'browser'}
            onOpenSettings={openSettings}
          />
        </main>
        <Dock
          ctx={ctx}
          open={dockOpen}
          tab={dockTab}
          setTab={(t) => {
            setDockTab(t)
            setPrefs({ dockTab: t })
          }}
          onClose={() => setDockOpen(false)}
        />
      </div>
      {appPage === 'ledger' ? (
        <LedgerPage ctx={ctx} lang={prefs.lang} railCollapsed={railCollapsed} onClose={() => setAppPage(null)} />
      ) : appPage === 'memory' ? (
        <MemoryPage ctx={ctx} lang={prefs.lang} railCollapsed={railCollapsed} onClose={() => setAppPage(null)} />
      ) : appPage ? (
        <WorkbenchPage
          mode={appPage}
          ctx={ctx}
          lang={prefs.lang}
          railCollapsed={railCollapsed}
          project={projectView}
          onClose={() => setAppPage(null)}
          onOpenFile={openFile}
        />
      ) : null}
      <Settings
        ctx={ctx}
        prefs={prefs}
        setPrefs={setPrefs}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        initialSection={settingsSection}
      />
      {state.started === true && !statusDismissed && !appPage && !prefs.rightMax && (
        <AgentStatusCard
          state={state}
          lang={prefs.lang}
          railCollapsed={railCollapsed}
          onClose={() => setStatusDismissed(true)}
          onAction={act}
        />
      )}
      <Toasts items={toasts} onDismiss={removeToast} />
      <DialogHost />
      <VirtualPointer ctx={ctx} />
      {state.pendingConfirm && (
        <div className="confirm-mask" role="presentation">
          <div className="confirm-card" role="dialog" aria-label="确认删除卡片">
            <h3>确认删除这 {state.pendingConfirm.items.length} 项？</h3>
            <ul>
              {state.pendingConfirm.items.slice(0, 8).map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <p>这是危险操作，只有你点击确认才会执行；模型无法代替你同意。</p>
            <div className="confirm-actions">
              <button
                onClick={() =>
                  void act({ type: 'canvas:confirmDelete', pendingId: state.pendingConfirm!.id, approve: false })
                }
              >
                取消
              </button>
              <button
                className="danger"
                onClick={() =>
                  void act({ type: 'canvas:confirmDelete', pendingId: state.pendingConfirm!.id, approve: true })
                }
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
      {state.pendingPrivacy && (
        <div className="confirm-mask" role="presentation">
          <div className="confirm-card" role="dialog" aria-label="隐私说明">
            <h3>首次使用语音合成</h3>
            <p>{state.pendingPrivacy.prompt}</p>
            <p>共 2 处要点必须知道：① 文稿全文会发送至境外服务，不在本地处理；② 同意后不再提示，可在设置里关闭。</p>
            <div className="confirm-actions">
              <button
                onClick={() =>
                  void act({ type: 'media:ackPrivacy', pendingId: state.pendingPrivacy!.id, approve: false })
                }
              >
                不同意
              </button>
              <button
                onClick={() =>
                  void act({ type: 'media:ackPrivacy', pendingId: state.pendingPrivacy!.id, approve: true })
                }
              >
                同意并继续
              </button>
            </div>
          </div>
        </div>
      )}
      <Intro ctx={ctx} onConfigure={() => openSettings()} />
    </>
  )
}
