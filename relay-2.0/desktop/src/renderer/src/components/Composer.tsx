/**
 * Composer：文档面板底部的输入框（附件 / 命令 / 插件 / 技能、模式、设计语言、模型、上下文环、发送）。
 *
 * 从 DocPane.tsx 抽出（P1-7）：原文件里它和画布、文档、文件树挤在同一模块，
 * 任何输入框改动都会牵动画布逻辑，也无法单独回归。抽成独立组件后 DocPane 只负责排版与分派。
 *
 * 约束（TRAE 计划 P1-7）：不得新增全屏透明遮罩；弹出层必须支持 Escape、点击外部关闭、关闭后焦点回退。
 */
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
import Canvas, { type CanvasEdge, type CanvasNode, type DroppedFile } from './Canvas'
import CanvasToolbar from './CanvasToolbar'
import type { RelayCtx, SettingsSection } from '../lib/types'
import type { ProjectItem } from '../lib/projects'
import type { Lang } from '../lib/prefs'
import { PROVIDER_PRESETS, providerOfModel, type ListedModel } from '../lib/models'
import { actorMeta, escapeHtml } from '../lib/format'
import { makeT } from '../lib/i18n'
import { DesignCard, TemplateCard, ContinueZone, DesignGeometry } from './DesignCards'
import FeedbackCapsule from './FeedbackCapsule'
import AgentStatusBadge from './AgentStatus'
import type { ProjectFile } from '../../../shared/protocol'
import { askText } from './Dialogs'
import ExportCapsule from './ExportCapsule'
import Markdown from './Markdown'


/* ---------- 输入框 ---------- */

const EFFORT_LABEL: Record<ReasoningEffort, string> = { none: 'none', low: 'low', med: 'med', high: 'high', xhigh: 'xhigh', max: 'max' }
const EFFORT_ITEMS: { key: ReasoningEffort; zh: string; desc: string }[] = [
  { key: 'none', zh: 'none', desc: '不发思考字段，最快' },
  { key: 'low', zh: 'low', desc: '少量推理预算' },
  { key: 'med', zh: 'med', desc: '平衡速度与推理' },
  { key: 'high', zh: 'high', desc: '较高推理预算' },
  { key: 'xhigh', zh: 'xhigh', desc: '更高推理预算，更慢' },
  { key: 'max', zh: 'max', desc: '最大推理预算，最慢' }
]

/** 128000 → 128K，1000000 → 1M */
const fmtTok = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n)

const RING_LEN = 56.55

/** 三档权限共用的类别表（设置页与输入框弹层同源） */
const PERM_CATS: { key: PermissionCategory; zh: string; desc: string }[] = [
  { key: 'browser', zh: '浏览器操作', desc: 'navigate / click / type' },
  { key: 'doc', zh: '文档写入', desc: 'append / replace / insert' },
  { key: 'canvas', zh: '画布操作', desc: '新建卡片 / 连线' },
  { key: 'files', zh: '文件读写', desc: '沙箱内 read / write' },
  { key: 'bash', zh: '命令执行', desc: 'bash.run（白名单 + 沙箱）' },
  { key: 'export', zh: '导出', desc: 'DOCX 导出' }
]

const PERM_MODES: { key: PermissionMode; zh: string; desc: string }[] = [
  { key: 'readonly', zh: '只读', desc: '只看不写，写入类工具直接拒绝' },
  { key: 'partial', zh: '部分批准', desc: '勾选的类别自动执行，其余先问你' },
  { key: 'auto', zh: '完全批准', desc: '所有内置工具直接执行' }
]

const PERM_MODE_EN: Record<PermissionMode, [string, string]> = {
  readonly: ['Read-only', 'Read only; write tools are rejected'],
  partial: ['Partial', 'Checked categories run automatically, others ask first'],
  auto: ['Full', 'Every built-in tool runs directly']
}

const PERM_CAT_EN: Record<PermissionCategory, [string, string]> = {
  browser: ['Browser actions', 'navigate / click / type'],
  doc: ['Document writes', 'append / replace / insert'],
  canvas: ['Canvas', 'create cards / links'],
  files: ['Files', 'read / write inside the sandbox'],
  bash: ['Shell', 'bash.run (allowlist + sandbox)'],
  export: ['Export', 'DOCX export']
}

/** + 菜单「命令」次级卡片：静态命令清单，点击只插入 token，真正的执行交给 Agent 解析 */
const COMPOSER_COMMANDS: { token: string; name: string; desc: string; icon: string }[] = [
  { token: '/新建文档', name: '新建文档', desc: '在画布上创建一份 Word 文档', icon: 'file-text' },
  { token: '/新建表格', name: '新建表格', desc: '创建一份 Excel 表格', icon: 'table' },
  { token: '/新建幻灯片', name: '新建幻灯片', desc: '创建一份 PPT 幻灯片', icon: 'layers' },
  { token: '/网页调研', name: '网页调研', desc: '打开浏览器抓取页面并提炼结论', icon: 'globe' },
  { token: '/总结当前页面', name: '总结当前页面', desc: '读取右栏浏览器正文并总结要点', icon: 'search' },
  { token: '/导出文档', name: '导出文档', desc: '把当前文档导出为 DOCX', icon: 'download' },
  { token: '/回滚本步', name: '回滚本步', desc: '撤销 Agent 最近一次写入', icon: 'rotate' }
]

type FlyoutKind = 'commands' | 'plugins' | 'skills'

export default function Composer({
  ctx,
  onOpenSettings,
  hero,
  seed,
  onSent,
  project,
  onOpenArtifacts,
  hud
}: {
  ctx: RelayCtx
  onOpenSettings: (section?: SettingsSection) => void
  /** 落地页大输入框：静态定位、更高、无半透明 */
  hero?: boolean
  /** 外部（快捷提示词）填入内容 */
  seed?: { text: string; at: number } | null
  /** 首次发送成功后立即切到画布，不等状态回传 */
  onSent?: () => void
  /** 当前项目：给 + 菜单的「项目文件」与 @ 工作区用 */
  project?: ProjectItem | null
  onOpenArtifacts?: () => void
  /** 画布态：状态 HUD 由外层传入，固定在输入框正上方 */
  hud?: ReactNode
}) {
  const L = makeT(ctx.prefs.lang)
  const [text, setText] = useState('')
  const [menu, setMenu] = useState<null | 'perm' | 'model' | 'design'>(null)
  const [addMenu, setAddMenu] = useState<null | 'root'>(null)
  const [atMenu, setAtMenu] = useState(false)
  const [slashMenu, setSlashMenu] = useState(false)
  const [artifactList, setArtifactList] = useState<ProjectFile[]>([])
  const [flyout, setFlyout] = useState<FlyoutKind | null>(null)
  const [flyQ, setFlyQ] = useState('')
  const [usageOpen, setUsageOpen] = useState(false)
  const [draft, setDraft] = useState<DesignLanguage>(ctx.state.designLanguage)
  const [customOpen, setCustomOpen] = useState(false)
  const [modelInfo, setModelInfo] = useState<{
    baseUrl: string
    models: ListedModel[]
    source: 'live' | 'fallback'
    reason?: string
  } | null>(null)
  const [modelLoading, setModelLoading] = useState(false)
  const [manualModel, setManualModel] = useState('')

  // P1-7：所有弹出层统一支持 Escape / 点击外部关闭 / 关闭后焦点回退；
  // 不使用全屏透明遮罩（TRAE 计划明确禁止），只监听冒泡到 window 的事件。
  const anyPop =
    menu !== null || addMenu !== null || flyout !== null || atMenu || slashMenu || usageOpen || customOpen
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const closePops = useCallback(
    (restoreFocus = true): void => {
      setMenu(null)
      setAddMenu(null)
      setFlyout(null)
      setAtMenu(false)
      setSlashMenu(false)
      setUsageOpen(false)
      setCustomOpen(false)
      if (restoreFocus) restoreFocusRef.current?.focus?.()
    },
    []
  )

  useEffect(() => {
    if (!anyPop) return
    const active = document.activeElement as HTMLElement | null
    if (!restoreFocusRef.current || !document.body.contains(restoreFocusRef.current)) {
      restoreFocusRef.current = active && active !== document.body ? active : null
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (event.defaultPrevented) return
      event.preventDefault()
      closePops(true)
    }
    const onDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement | null
      if (target?.closest?.('#composer')) return
      closePops(true)
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [anyPop, closePops])
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const agent = ctx.state.agent
  const perm = ctx.state.permissions
  const waiting = agent.status === 'waiting_user'
  const running = agent.status === 'running'

  const currentProvider = providerOfModel(agent.config.model, agent.config.baseUrl)
  const ctxKind = contextLengthSupportOf(agent.config.baseUrl)
  const usage = ctx.state.usageStats
  const ctxRatio = usage.contextLength > 0 ? Math.min(1, usage.contextUsed / usage.contextLength) : 0
  const ctxTone = ctxRatio < 0.5 ? 'ok' : ctxRatio <= 0.8 ? 'warn' : 'danger'
  const lang = ctx.state.designLanguage

  /** 九-2.2：厂商 / 模型两层——选厂商写 baseUrl，再拉该账号真实可用模型 */
  const loadModels = useCallback(
    async (baseUrl?: string) => {
      setModelLoading(true)
      try {
        const res = await ctx.act({ type: 'models:list', baseUrl })
        const data = res?.data as
          | { baseUrl?: string; models?: ListedModel[]; source?: 'live' | 'fallback'; reason?: string }
          | undefined
        if (data?.models) {
          setModelInfo({
            baseUrl: data.baseUrl ?? agent.config.baseUrl,
            models: data.models,
            source: data.source === 'live' ? 'live' : 'fallback',
            reason: data.reason
          })
        }
      } finally {
        setModelLoading(false)
      }
    },
    [ctx, agent.config.baseUrl]
  )

  useEffect(() => {
    if (menu !== 'model') return
    const normalized = agent.config.baseUrl.replace(/\/+$/, '')
    if (!modelInfo || modelInfo.baseUrl !== normalized) void loadModels()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, agent.config.baseUrl])

  // 十三-14：上下文用量独立弹卡（不放在选模型下拉里）；Esc / 点外部关闭
  useEffect(() => {
    if (!usageOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setUsageOpen(false)
    }
    const onDown = (e: PointerEvent): void => {
      const t = e.target as HTMLElement | null
      if (t?.closest('.usage-pop, .cm-ring')) return
      setUsageOpen(false)
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown, true)
    }
  }, [usageOpen])

  const applyModel = (id: string) => {
    setMenu(null)
    void ctx.act({ type: 'saveConfig', config: { model: id } })
  }

  const pickProvider = async (id: string) => {
    const p = PROVIDER_PRESETS.find((x) => x.id === id)
    if (!p || p.id === 'custom') return
    await ctx.act({ type: 'saveConfig', config: { baseUrl: p.baseUrl, model: p.fallback[0] ?? agent.config.model } })
    setModelInfo(null)
    void loadModels(p.baseUrl)
  }
  const openDesign = () => {
    setDraft(ctx.state.designLanguage)
    setCustomOpen(false)
    setMenu(menu === 'design' ? null : 'design')
  }
  const pickDesign = async (presetId: string) => {
    const res = await ctx.act({ type: 'design:setLanguage', presetId })
    ctx.pushToast(res.message ?? '', res.tone)
    if (res.ok) setMenu(null)
  }
  const saveDesign = async () => {
    const res = await ctx.act({ type: 'design:setLanguage', language: draft })
    ctx.pushToast(res.message ?? '', res.tone)
    if (res.ok) setMenu(null)
  }

  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 108)}px`
  }, [text])

  // 落地页快捷提示词：填入输入框并聚焦，不自动发送
  useEffect(() => {
    if (!seed?.at) return
    setText(seed.text)
    const t = window.setTimeout(() => {
      const el = areaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(seed.text.length, seed.text.length)
    }, 30)
    return () => window.clearTimeout(t)
  }, [seed?.at, seed?.text])

  // 打开 + / @ / 菜单时拉一次产物列表
  useEffect(() => {
    if (!addMenu && !atMenu && !slashMenu) return
    void window.relay
      .listFiles()
      .then((res) => setArtifactList(res.files ?? []))
      .catch(() => undefined)
  }, [addMenu, atMenu, slashMenu])

  const insertToken = (token: string) => {
    const el = areaRef.current
    const at = el?.selectionStart ?? text.length
    const end = el?.selectionEnd ?? text.length
    const next = `${text.slice(0, at)}${token}${text.slice(end)}`
    setText(next)
    setAddMenu(null)
    setAtMenu(false)
    setSlashMenu(false)
    setFlyout(null)
    window.requestAnimationFrame(() => {
      const a = areaRef.current
      if (!a) return
      a.focus()
      const pos = at + token.length
      a.setSelectionRange(pos, pos)
    })
  }

  const openAdd = () => {
    setMenu(null)
    setAtMenu(false)
    setSlashMenu(false)
    setFlyout(null)
    setFlyQ('')
    setAddMenu((v) => (v ? null : 'root'))
  }
  const openFlyout = (kind: FlyoutKind) => {
    if (flyout !== kind) {
      setFlyQ('')
      setFlyout(kind)
    }
  }
  const openAt = () => {
    setMenu(null)
    setAddMenu(null)
    setSlashMenu(false)
    setAtMenu((v) => !v)
  }
  const openSlash = () => {
    setMenu(null)
    setAddMenu(null)
    setAtMenu(false)
    setSlashMenu((v) => !v)
  }

  /** 悬停次级卡片的列表：命令 / 插件 / 技能共用一套搜索与行样式 */
  const flyItems = useMemo(() => {
    const key = flyQ.trim().toLowerCase()
    const hit = (s: string): boolean => !key || s.toLowerCase().includes(key)
    if (flyout === 'commands') {
      return COMPOSER_COMMANDS.filter((c) => hit(`${c.name} ${c.desc}`)).map((c) => ({
        id: c.token,
        token: c.token,
        name: c.name,
        desc: c.desc,
        icon: c.icon
      }))
    }
    if (flyout === 'plugins') {
      return (ctx.state.plugins ?? [])
        .filter((p) => hit(`${p.name} ${p.description ?? ''}`))
        .map((p) => ({ id: p.id, token: `@plugin:${p.name}`, name: p.name, desc: p.description || `v${p.version}`, icon: 'layers' }))
    }
    if (flyout === 'skills') {
      return (ctx.state.skills ?? [])
        .filter((s) => hit(`${s.name} ${s.description ?? ''}`))
        .map((s) => ({
          id: s.id,
          token: `/${s.name}`,
          name: s.name,
          desc: s.description || (s.soft ? 'soft' : `${s.steps.length} 步`),
          icon: 'sparkles'
        }))
    }
    return []
  }, [flyout, flyQ, ctx.state.plugins, ctx.state.skills])

  const modeText =
    perm.mode === 'auto'
      ? L('完全批准', 'Full approval')
      : perm.mode === 'readonly'
        ? L('只读', 'Read-only')
        : `${L('部分批准', 'Partial')} · ${perm.allowlist.length}/6`

  const send = async () => {
    const value = text.trim()
    if (!value) return
    const world = agent.status
    const isStart = !(world === 'running' || world === 'paused' || world === 'deferred' || world === 'waiting_user')
    const res =
      world === 'running' || world === 'paused' || world === 'deferred'
        ? await window.relay.sendMessage(value)
        : world === 'waiting_user'
          ? await ctx.act({ type: 'answer', text: value })
          : await ctx.act({ type: 'start', goal: value })
    if (res.message) ctx.pushToast(res.message, res.tone)
    if (isStart && res.ok) onSent?.()
    setText('')
    areaRef.current?.focus()
  }

  const setMode = (mode: PermissionMode) => void ctx.act({ type: 'setPermissions', permissions: { mode } })
  const toggleCat = (c: PermissionCategory) => {
    const base = perm.mode === 'auto' ? PERM_CATS.map((x) => x.key) : perm.mode === 'partial' ? perm.allowlist : []
    const next = base.includes(c) ? base.filter((x) => x !== c) : [...base, c]
    void ctx.act({ type: 'setPermissions', permissions: { mode: 'partial', allowlist: next } })
  }

  return (
    <div className={`composer${hero ? ' composer-hero' : ''}`} id="composer">
      {hud}
      <div className="composer-box">
        <textarea
          className="composer-input"
          id="composeInput"
          rows={hero ? 2 : 1}
          ref={areaRef}
          placeholder={
            waiting
              ? `${L('回答 Agent 的问题', 'Answer the agent')}：${agent.question ?? ''}`
              : running
                ? L('Agent 正在执行；这里可以补充要求，会在下一步生效', 'Agent is running; add requirements for the next step')
                : L('输入目标，Enter 开始任务：模型会自己决定每一步', 'Enter a goal. The model decides each step.')
          }
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <div className="composer-bar">
          <div className="composer-left">
            <button className="composer-icon cm-add" title={L('添加附件、命令、插件或技能', 'Add attachments, commands, plugins or skills')} onClick={openAdd}>
              <Ic name="plus" />
            </button>
            <button className="cm-at" title={L('引用工作区或产物', 'Mention workspace or artifact')} onClick={openAt}>
              @
            </button>
            <button className="cm-slash" title={L('调用技能或插件', 'Invoke a skill or plugin')} onClick={openSlash}>
              /
            </button>
            {addMenu && (
              <>
                <div className="pop-mask" onClick={() => setAddMenu(null)} />
                <div className="composer-pop cm-add-pop" onMouseLeave={() => setFlyout(null)}>
                  <div className="pop-head">{L('添加', 'Add')}</div>
                  <button
                    className="pop-row"
                    onMouseEnter={() => setFlyout(null)}
                    onClick={() => {
                      setAddMenu(null)
                      ctx.pushToast(L('把文件拖进画布即可导入附件', 'Drag a file onto the canvas to import it'), 'info')
                    }}
                  >
                    <Ic name="file-text" />
                    <span>{L('上传附件', 'Upload attachment')}</span>
                  </button>
                  <button
                    className="pop-row"
                    onMouseEnter={() => setFlyout(null)}
                    onClick={() => insertToken(`@${project?.name ?? L('项目', 'Project')}/`)}
                  >
                    <Ic name="folder" />
                    <span>{project ? `${project.name} ${L('的文件', 'files')}` : L('项目目录的文件', 'Project folder files')}</span>
                    {artifactList.length > 0 && <em className="cm-pop-count">{artifactList.length}</em>}
                  </button>
                  <button
                    className="pop-row"
                    onMouseEnter={() => setFlyout(null)}
                    onClick={() => {
                      setAddMenu(null)
                      onOpenArtifacts?.()
                    }}
                  >
                    <Ic name="folder" />
                    <span>{L('我的产物', 'My artifacts')}</span>
                  </button>
                  <div className="cm-pop-sep" />
                  <button className="pop-row" data-on={flyout === 'commands' ? 1 : undefined} onMouseEnter={() => openFlyout('commands')} onClick={() => openFlyout('commands')}>
                    <Ic name="terminal" />
                    <span>{L('命令', 'Commands')}</span>
                    <Ic name="chevron-right" className="cm-pop-arrow" />
                  </button>
                  <button className="pop-row" data-on={flyout === 'plugins' ? 1 : undefined} onMouseEnter={() => openFlyout('plugins')} onClick={() => openFlyout('plugins')}>
                    <Ic name="layers" />
                    <span>{L('插件', 'Plugins')}</span>
                    <Ic name="chevron-right" className="cm-pop-arrow" />
                  </button>
                  <button className="pop-row" data-on={flyout === 'skills' ? 1 : undefined} onMouseEnter={() => openFlyout('skills')} onClick={() => openFlyout('skills')}>
                    <Ic name="sparkles" />
                    <span>{L('技能', 'Skills')}</span>
                    <Ic name="chevron-right" className="cm-pop-arrow" />
                  </button>
                  {flyout && (
                    <div className="cm-flyout">
                      <label className="cm-flyout-search">
                        <Ic name="search" />
                        <input
                          value={flyQ}
                          onChange={(e) => setFlyQ(e.target.value)}
                          placeholder={
                            flyout === 'commands'
                              ? L('搜索命令', 'Search commands')
                              : flyout === 'plugins'
                                ? L('搜索插件', 'Search plugins')
                                : L('搜索技能', 'Search skills')
                          }
                        />
                      </label>
                      <div className="cm-flyout-list">
                        {flyItems.length ? (
                          flyItems.map((it) => (
                            <button key={it.id} className="cm-flyout-row" onClick={() => insertToken(it.token)}>
                              <Ic name={it.icon} />
                              <span className="cm-flyout-text">
                                <b>{it.name}</b>
                                <em>{it.desc}</em>
                              </span>
                            </button>
                          ))
                        ) : (
                          <div className="cm-flyout-empty">{L('没有匹配项', 'No matches')}</div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
            {atMenu && (
              <>
                <div className="pop-mask" onClick={() => setAtMenu(false)} />
                <div className="composer-pop cm-add-pop">
                  <div className="pop-head">{L('引用工作区或产物', 'Mention workspace or artifact')}</div>
                  <button className="pop-row" onClick={() => insertToken(`@${project?.name ?? L('工作区', 'Workspace')}`)}>
                    <Ic name="folder" />
                    <span>{L('工作区', 'Workspace')} · {project?.name ?? L('当前会话', 'Current session')}</span>
                  </button>
                  {artifactList.slice(0, 8).map((f) => (
                    <button key={f.path} className="pop-row" onClick={() => insertToken(`@${f.name}`)} title={f.path}>
                      <Ic name="file-text" />
                      <span>{f.name}</span>
                    </button>
                  ))}
                  {!artifactList.length && <div className="pop-note">{L('还没有产物', 'No artifacts yet')}</div>}
                </div>
              </>
            )}
            {slashMenu && (
              <>
                <div className="pop-mask" onClick={() => setSlashMenu(false)} />
                <div className="composer-pop cm-add-pop">
                  <div className="pop-head">{L('技能', 'Skills')}</div>
                  {(ctx.state.skills ?? []).slice(0, 6).map((s) => (
                    <button key={s.id} className="pop-row" onClick={() => insertToken(`/${s.name}`)}>
                      <Ic name="sparkles" />
                      <span>{s.name}</span>
                    </button>
                  ))}
                  {!(ctx.state.skills ?? []).length && <div className="pop-note">{L('还没有加载技能', 'No skills loaded')}</div>}
                  <div className="cm-pop-sep" />
                  <div className="pop-head">{L('插件', 'Plugins')}</div>
                  {(ctx.state.plugins ?? []).slice(0, 6).map((p) => (
                    <button key={p.id} className="pop-row" onClick={() => insertToken(`@plugin:${p.name}`)}>
                      <Ic name="layers" />
                      <span>{p.name}</span>
                    </button>
                  ))}
                  {!(ctx.state.plugins ?? []).length && <div className="pop-note">{L('还没有安装插件', 'No plugins installed')}</div>}
                </div>
              </>
            )}
            <button
              className="composer-mode"
              data-on={perm.mode !== 'readonly' ? 1 : 0}
              onClick={() => setMenu(menu === 'perm' ? null : 'perm')}
              title="切换权限档位"
            >
              <Ic name={perm.mode === 'readonly' ? 'shield-alert' : 'shield'} />
              <span>{modeText}</span>
              <Ic name="chevron-down" className="cm-caret" />
            </button>
            {menu === 'perm' && (
              <>
                <div className="pop-mask" onClick={() => setMenu(null)} />
                <div className="composer-pop">
                  <div className="pop-head">{L('权限档位', 'Permission mode')}</div>
                  {PERM_MODES.map((m) => (
                    <button
                      key={m.key}
                      className="pop-row"
                      data-on={perm.mode === m.key ? 1 : undefined}
                      onClick={() => setMode(m.key)}
                    >
                      <span className="pop-check" data-on={perm.mode === m.key ? 1 : 0}>
                        {perm.mode === m.key && <Ic name="check" />}
                      </span>
                      <span className="pop-text">
                        <b>{L(m.zh, PERM_MODE_EN[m.key][0])}</b>
                        <em>{L(m.desc, PERM_MODE_EN[m.key][1])}</em>
                      </span>
                    </button>
                  ))}
                  {perm.mode === 'partial' && (
                    <>
                      <div className="pop-head">{L('自动放行的类别', 'Auto-allowed categories')}</div>
                      {PERM_CATS.map((c) => (
                        <button key={c.key} className="pop-row" onClick={() => toggleCat(c.key)}>
                          <span className="pop-check" data-on={perm.allowlist.includes(c.key) ? 1 : 0}>
                            {perm.allowlist.includes(c.key) && <Ic name="check" />}
                          </span>
                          <span className="pop-text">
                            <b>{L(c.zh, PERM_CAT_EN[c.key][0])}</b>
                            <em>{L(c.desc, PERM_CAT_EN[c.key][1])}</em>
                          </span>
                        </button>
                      ))}
                    </>
                  )}
                  <p className="pop-note">
                    {L(
                      '只读档只允许查看；部分批准档里未勾选的类别会在执行前问你；完全批准档不弹确认。',
                      'Read-only can only look. Unchecked categories ask before running. Full approval never asks.'
                    )}
                  </p>
                </div>
              </>
            )}
          </div>
          <div className="composer-right">
            <button className="composer-design" onClick={openDesign} title={`${L('设计语言', 'Design language')}：${lang.style}`}>
              <i className="cd-dot" style={{ background: lang.primary }} />
              <i className="cd-dot" style={{ background: lang.secondary }} />
              <i className="cd-dot" style={{ background: lang.highlight }} />
              <span>{lang.style}</span>
              <Ic name="chevron-down" className="cm-caret" />
            </button>
            {menu === 'design' && (
              <>
                <div className="pop-mask" onClick={() => setMenu(null)} />
                <div className="composer-pop design-pop">
                  <div className="pop-head">{L('设计语言包', 'Design language packs')}</div>
                  {DESIGN_LANGUAGE_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      className="pop-row"
                      data-on={lang.style === p.lang.style && lang.primary === p.lang.primary ? 1 : undefined}
                      onClick={() => void pickDesign(p.id)}
                    >
                      <span className="cd-dots">
                        <i style={{ background: p.lang.primary }} />
                        <i style={{ background: p.lang.secondary }} />
                        <i style={{ background: p.lang.highlight }} />
                      </span>
                      <span className="pop-text">
                        <b>{p.name}</b>
                        <em>
                          {p.lang.style} · {p.lang.font.family}
                        </em>
                      </span>
                    </button>
                  ))}
                  <button className="pop-row" onClick={() => setCustomOpen((v) => !v)}>
                    <span className="cd-dots">
                      <i style={{ background: draft.primary }} />
                      <i style={{ background: draft.secondary }} />
                      <i style={{ background: draft.highlight }} />
                    </span>
                    <span className="pop-text">
                      <b>◈ {L('自定义', 'Custom')}</b>
                      <em>{L('改风格词 / 字体族 / 三个色值，实时预览', 'Edit style, font family and three colors with live preview')}</em>
                    </span>
                  </button>
                  {customOpen && (
                    <div className="design-custom">
                      <DesignGeometry lang={draft} width={172} />
                      <label>
                        <span>{L('风格', 'Style')}</span>
                        <input value={draft.style} maxLength={12} onChange={(e) => setDraft({ ...draft, style: e.target.value })} />
                      </label>
                      <label>
                        <span>{L('字体族', 'Font family')}</span>
                        <input value={draft.font.family} maxLength={40} onChange={(e) => setDraft({ ...draft, font: { ...draft.font, family: e.target.value } })} />
                      </label>
                      {(
                        [
                          ['主题色', 'primary', 'Primary'],
                          ['次级色', 'secondary', 'Secondary'],
                          ['高亮', 'highlight', 'Highlight']
                        ] as [string, 'primary' | 'secondary' | 'highlight', string][]
                      ).map(([label, key, en]) => (
                        <label key={key}>
                          <span>{L(label, en)}</span>
                          <input type="color" value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value.toUpperCase() })} />
                          <code>{draft[key]}</code>
                        </label>
                      ))}
                      <button className="design-save" onClick={() => void saveDesign()}>
                        {L('保存为自定义预设', 'Save as custom preset')}
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
            <button
              className="cm-ring"
              data-tone={ctxTone}
              onClick={() => {
                setMenu(null)
                setUsageOpen((v) => !v)
              }}
              title={`${L('上下文用量', 'Context usage')} ${(ctxRatio * 100).toFixed(1)}% · ${L('点击查看用量', 'click for details')}`}
            >
              <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
                <circle className="cm-ring-bg" cx="12" cy="12" r="9" />
                <circle
                  className="cm-ring-fg"
                  cx="12"
                  cy="12"
                  r="9"
                  transform="rotate(-90 12 12)"
                  strokeDasharray={`${(ctxRatio * RING_LEN).toFixed(2)} ${RING_LEN}`}
                />
              </svg>
            </button>
            <button
              className="composer-model"
              onClick={() => {
                setUsageOpen(false)
                setMenu(menu === 'model' ? null : 'model')
              }}
              title={L('模型 / 思考强度', 'Model / reasoning effort')}
            >
              <span className="cm-name">{agent.config.model}</span>
              <Ic name="chevron-down" className="cm-caret" />
            </button>
            {menu === 'model' && (
              <>
                <div className="pop-mask" onClick={() => setMenu(null)} />
                <div className="composer-pop model-pop">
                  <div className="pop-head">模型</div>
                  <div className="mp-group">
                    <div className="mp-row">
                      <span className="mp-label">{L('厂商', 'Provider')}</span>
                      <select
                        className="mp-select"
                        value={currentProvider?.id ?? 'custom'}
                        onChange={(e) => void pickProvider(e.target.value)}
                      >
                        {PROVIDER_PRESETS.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    {currentProvider?.id === 'custom' && (
                      <input
                        className="mp-input"
                        defaultValue={agent.config.baseUrl}
                        placeholder="https://…/v1"
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter') return
                          const v = e.currentTarget.value.trim()
                          if (!v) return
                          void ctx.act({ type: 'saveConfig', config: { baseUrl: v } }).then(() => loadModels(v))
                        }}
                        onBlur={(e) => {
                          const v = e.currentTarget.value.trim()
                          if (v && v !== agent.config.baseUrl) {
                            void ctx.act({ type: 'saveConfig', config: { baseUrl: v } }).then(() => loadModels(v))
                          }
                        }}
                      />
                    )}
                  </div>
                  <div className="mp-group">
                    <div className="mp-row">
                      <span className="mp-label">{L('模型', 'Model')}</span>
                      <span className="mp-source" data-live={modelInfo?.source === 'live' ? 1 : undefined}>
                        {modelLoading
                          ? L('拉取中…', 'Loading…')
                          : modelInfo?.source === 'live'
                            ? `${L('实时', 'live')} · ${modelInfo.models.length}`
                            : modelInfo?.source === 'fallback'
                              ? L('内置兜底', 'Fallback')
                              : L('待拉取', 'Not loaded')}
                      </span>
                      <button className="mp-refresh" disabled={modelLoading} onClick={() => void loadModels()}>
                        {L('重新拉取', 'Reload')}
                      </button>
                    </div>
                    {modelInfo?.source === 'fallback' && <p className="pop-note">{modelInfo.reason ?? L('已回退内置清单', 'Fell back to the built-in list')}</p>}
                    <div className="mp-models">
                      {(modelInfo?.models ?? []).map((m) => (
                        <button
                          key={m.id}
                          className="model-item"
                          data-on={agent.config.model === m.id ? 1 : undefined}
                          onClick={() => applyModel(m.id)}
                        >
                          <span>{m.id}</span>
                          {agent.config.model === m.id && <Ic name="check" />}
                        </button>
                      ))}
                      {!modelInfo?.models.length && <p className="pop-note">{L('暂无清单，可直接手填模型 ID。', 'No list available; type a model id manually.')}</p>}
                    </div>
                    <div className="mp-manual">
                      <input
                        className="mp-input"
                        value={manualModel}
                        placeholder={L('手填模型 ID', 'Model id')}
                        onChange={(e) => setManualModel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && manualModel.trim()) applyModel(manualModel.trim())
                        }}
                      />
                      <button className="mp-use" disabled={!manualModel.trim()} onClick={() => applyModel(manualModel.trim())}>
                        {L('使用', 'Use')}
                      </button>
                    </div>
                  </div>
                  <div className="mp-group">
                    <div className="mp-row">
                      <span className="mp-label">{L('思考强度', 'Reasoning effort')}</span>
                      <span className="mp-hint">{EFFORT_LABEL[agent.config.reasoningEffort]} · {L('不支持时不发送该参数', 'omitted when unsupported')}</span>
                    </div>
                    <div className="mp-chips">
                      {EFFORT_ITEMS.map((it) => (
                        <button
                          key={it.key}
                          title={it.desc}
                          data-on={agent.config.reasoningEffort === it.key ? 1 : undefined}
                          onClick={() => void ctx.act({ type: 'saveConfig', config: { reasoningEffort: it.key } })}
                        >
                          {it.zh}
                        </button>
                      ))}
                    </div>
                  </div>
                  <button
                    className="model-more"
                    onClick={() => {
                      setMenu(null)
                      onOpenSettings('model')
                    }}
                  >
                    <Ic name="settings" />
                    {L('更多模型…', 'More models…')}
                  </button>
                </div>
              </>
            )}
            {usageOpen && (
              <div className="composer-pop usage-pop" role="dialog" aria-label={L('上下文用量', 'Context usage')}>
                <div className="pop-head">{L('上下文用量', 'Context usage')}</div>
                <div className="mp-group">
                  <div className="mp-row">
                    <span className="mp-label">{L('上下文长度', 'Context length')}</span>
                    <span className="mp-hint">{ctxKind ? fmtTok(agent.config.contextLength) : L('该端点不接受自定义窗口', 'This endpoint rejects a custom window')}</span>
                  </div>
                  <div className="mp-chips">
                    {CONTEXT_LENGTHS.map((v) => (
                      <button
                        key={v}
                        data-on={agent.config.contextLength === v ? 1 : undefined}
                        disabled={!ctxKind}
                        onClick={() => void ctx.act({ type: 'saveConfig', config: { contextLength: v } })}
                      >
                        {fmtTok(v)}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="mp-group">
                  <div className="mp-row">
                    <span className="mp-label">{L('用量详情', 'Breakdown')}</span>
                    <span className="mp-hint">
                      {(ctxRatio * 100).toFixed(1)}% · {fmtTok(usage.contextUsed)}/{fmtTok(usage.contextLength)}
                    </span>
                  </div>
                  <div className="ctx-rows">
                    {(
                      [
                        ['系统提示词', 'System prompt', 'system', usage.breakdown.system],
                        ['工具及子智能体', 'Tools & subagents', 'tools', usage.breakdown.tools],
                        ['对话消息', 'Messages', 'messages', usage.breakdown.messages],
                        ['连接器及 MCP', 'Connectors & MCP', 'connectors', usage.breakdown.connectors],
                        ['技能', 'Skills', 'skills', usage.breakdown.skills]
                      ] as [string, string, string, number][]
                    ).map(([label, en, key, val]) => (
                      <div className="ctx-row" key={key}>
                        <span>{L(label, en)}</span>
                        <i className="ctx-bar">
                          <em style={{ width: `${Math.max(1.5, val * 100)}%` }} />
                        </i>
                        <b>{(val * 100).toFixed(1)}%</b>
                      </div>
                    ))}
                  </div>
                  <input
                    type="range"
                    className="ctx-slider"
                    aria-label={L('上下文长度', 'Context length')}
                    min={0}
                    max={CONTEXT_LENGTHS.length - 1}
                    step={1}
                    disabled={!ctxKind}
                    value={Math.max(0, CONTEXT_LENGTHS.indexOf(agent.config.contextLength as (typeof CONTEXT_LENGTHS)[number]))}
                    onChange={(e) => {
                      const next = CONTEXT_LENGTHS[Number(e.target.value)]
                      void ctx.act({ type: 'saveConfig', config: { contextLength: next } })
                    }}
                  />
                </div>
                <p className="pop-note">{usage.measured ? L('数据来自服务商 usage 字段', 'Values come from the provider usage fields') : L('未实测（measured=false），不当作成绩', 'Not measured (measured=false); not a result')}</p>
              </div>
            )}
            <button className="composer-send" title={waiting ? L('提交回答', 'Submit answer') : L('发送', 'Send')} disabled={!text.trim()} onClick={() => void send()}>
              <Ic name="arrow-up" />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
