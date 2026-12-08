import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { SessionItem, TaskView } from '../../../shared/protocol'
import { Ic } from './Icon'
import AgentStatus from './AgentStatus'
import NewProjectDialog from './NewProjectDialog'
import { askText, confirmDialog } from './Dialogs'
import type { RelayCtx, SettingsSection } from '../lib/types'
import type { Lang } from '../lib/prefs'
import { relTime, stateLabel, stepIconName, stepTone } from '../lib/format'
import {
  authStateOf,
  grantOf,
  loadProjectGrants,
  type ProjectAuthState,
  type ProjectGrantIndex,
  type ProjectItem
} from '../lib/projects'

type Props = {
  ctx: RelayCtx
  collapsed: boolean
  onToggle: () => void
  onOpenSection: (section: SettingsSection) => void
  onOpenRight: (tab: string) => void
  onNewSession: () => void
  onOpenArtifacts: () => void
  onOpenPlugins: () => void
  onOpenLedger: () => void
  onOpenMemory: () => void
  projects: ProjectItem[]
  activeProjectId: string
  sessionProjects: Record<string, string>
  onOpenProject: (p: ProjectItem) => void
  onNewSessionInProject: (p: ProjectItem) => void
  onCreateProject: (name: string, dir: string) => void
  onUpdateProject: (id: string, name: string, dir: string) => void
  onTogglePin: (id: string) => void
  onRemoveProject: (id: string) => void
}

export default function Rail({
  ctx,
  collapsed,
  onToggle,
  onOpenSection,
  onOpenRight,
  onNewSession,
  onOpenArtifacts,
  onOpenPlugins,
  onOpenLedger,
  onOpenMemory,
  projects,
  activeProjectId,
  sessionProjects,
  onOpenProject,
  onNewSessionInProject,
  onCreateProject,
  onUpdateProject,
  onTogglePin,
  onRemoveProject
}: Props) {
  const { state, prefs, setPrefs } = ctx
  const lang: Lang = prefs.lang
  const L = (zh: string, en: string) => (lang === 'en' ? en : zh)
  const filter = prefs.railFilter
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [sessionLimit, setSessionLimit] = useState(8)
  const [menuProjectId, setMenuProjectId] = useState<string | null>(null)
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({})
  const [newProject, setNewProject] = useState(false)
  const [editingProject, setEditingProject] = useState<ProjectItem | null>(null)
  /** 任务行右侧「更多」：portal 到 body，避免被左栏滚动裁剪 */
  const [sessionMenu, setSessionMenu] = useState<{ session: SessionItem; top: number; right: number } | null>(null)
  /** P1-6：主进程授权表快照（真实状态；localStorage 只存名称/置顶） */
  const [grants, setGrants] = useState<ProjectGrantIndex>({})
  const [grantTick, setGrantTick] = useState(0)

  useEffect(() => {
    let alive = true
    void loadProjectGrants().then((index) => {
      if (alive) setGrants(index)
    })
    return () => {
      alive = false
    }
  }, [projects, grantTick])

  const bumpGrants = (): void => setGrantTick((n) => n + 1)
  const authLabel = (state: ProjectAuthState): string =>
    state === 'granted'
      ? L('已授权', 'trusted')
      : state === 'revoked'
        ? L('已撤销', 'revoked')
        : state === 'archived'
          ? L('已归档', 'archived')
          : state === 'trashed'
            ? L('回收站', 'trash')
            : L('未授权', 'not trusted')

  const shown = useMemo(
    () => state.tasks.filter((t) => (filter === 'done' ? t.state === 'done' : t.state !== 'done')),
    [state.tasks, filter]
  )

  /** 会话列表（含当前与历史）；归档后的会话在主进程移到回收站，不再出现在这里 */
  const sessions = useMemo(() => state.sessions, [state.sessions])

  const active = state.tasks.find((t) => t.state === 'running' || t.state === 'suspended')
  const allDone = state.tasks.length > 0 && state.tasks.every((t) => t.state === 'done')
  const pillText = `${state.tasks.length} ${L('个任务', 'tasks')} · ${
    active ? `${L('主任务', 'main')} ${stateLabel(active.state)}` : allDone ? L('全部完成', 'all done') : L('等待开始', 'idle')
  }`
  const tokens = state.agent.usage.promptTokens + state.agent.usage.completionTokens

  const orderedProjects = useMemo(
    () => [...projects].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.createdAt - a.createdAt),
    [projects]
  )
  const unassigned = useMemo(() => {
    const pinned = new Set(prefs.pinnedSessions ?? [])
    return sessions
      .filter((s) => !projects.some((p) => p.id === sessionProjects[s.sessionId]))
      .sort((a, b) => Number(pinned.has(b.sessionId)) - Number(pinned.has(a.sessionId)) || b.createdAt - a.createdAt)
  }, [sessions, projects, sessionProjects, prefs.pinnedSessions])
  const sessionsOf = (id: string): typeof sessions => {
    const pinned = new Set(prefs.pinnedSessions ?? [])
    return sessions
      .filter((s) => sessionProjects[s.sessionId] === id)
      .sort((a, b) => Number(pinned.has(b.sessionId)) - Number(pinned.has(a.sessionId)) || b.createdAt - a.createdAt)
  }

  const ago = (at: number): string => {
    const d = Math.max(0, Date.now() - at)
    const m = Math.floor(d / 60000)
    if (m < 1) return L('刚刚', 'now')
    if (m < 60) return `${m}m`
    const h = Math.floor(m / 60)
    if (h < 24) return `${h}h`
    return `${Math.floor(h / 24)}d`
  }

  const archive = (sessionId: string, title: string) => {
    const ok = window.confirm(
      L(
        `归档「${title || sessionId}」？\n进入回收站，30 天内可恢复。`,
        `Archive "${title || sessionId}"? It moves to trash and stays recoverable for 30 days.`
      )
    )
    if (!ok) return
    void ctx.act({ type: 'session:trash', sessionId })
  }

  const openSession = (sessionId: string) => {
    void ctx.act({ type: 'session:switch', sessionId })
  }

  // 点击「更多」菜单以外的地方收起菜单
  useEffect(() => {
    if (!menuProjectId) return
    const onDown = (e: MouseEvent): void => {
      const el = e.target as HTMLElement | null
      if (el?.closest('.rail-proj-menu') || el?.closest('.rail-proj-row-actions')) return
      setMenuProjectId(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [menuProjectId])

  const toggleProjectCollapse = (id: string): void => {
    setCollapsedProjects((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  /** 打开项目：已授权时先让主进程切换 root，失败就不假装打开了 */
  const openProject = async (p: ProjectItem): Promise<void> => {
    const state = authStateOf(grants, p.dir)
    if (state === 'granted') {
      const res = await window.relay.projectSwitch({ root: p.dir })
      if (!res.ok) {
        ctx.pushToast(res.detail, 'warn')
        bumpGrants()
        return
      }
    }
    onOpenProject(p)
  }

  const revokeProject = async (p: ProjectItem): Promise<void> => {
    setMenuProjectId(null)
    const view = grantOf(grants, p.dir)
    const res = await window.relay.projectRevoke(view?.projectId ? { projectId: view.projectId } : { root: p.dir })
    ctx.pushToast(res.ok ? L('已撤销该文件夹授权，Agent 立即失去读写权限', 'Folder trust revoked — agent access is gone immediately') : res.detail, res.ok ? 'success' : 'warn')
    bumpGrants()
  }

  const regrantProject = async (p: ProjectItem): Promise<void> => {
    setMenuProjectId(null)
    const res = await window.relay.projectGrant({ root: p.dir, name: p.name })
    ctx.pushToast(res.ok ? L('已重新授权并切换到这个项目', 'Folder re-trusted and switched') : res.detail, res.ok ? 'success' : 'warn')
    bumpGrants()
  }

  const archiveProject = async (p: ProjectItem): Promise<void> => {
    setMenuProjectId(null)
    const ok = await confirmDialog({
      title: L(`归档项目「${p.name}」？`, `Archive project "${p.name}"?`),
      body: L(
        '项目会从列表移除，其会话回到「未分类」；只会改应用内状态，磁盘文件一个字节都不会动。',
        'The project leaves the list, its sessions move to Uncategorized; only app state changes — no file on disk is touched.'
      ),
      okText: L('归档', 'Archive')
    })
    if (!ok) return
    const view = grantOf(grants, p.dir)
    if (view) {
      const res = await window.relay.projectLifecycle('archive', view.projectId ? { projectId: view.projectId } : { root: p.dir })
      if (!res.ok) {
        ctx.pushToast(res.detail, 'warn')
        return
      }
      ctx.pushToast(
        res.diskUntouched
          ? L('已归档，磁盘文件未改动（前后指纹一致）', 'Archived; disk fingerprint unchanged')
          : L('归档时检测到磁盘内容变化，已记录审计日志', 'Disk changed during archive; audit log written'),
        res.diskUntouched ? 'success' : 'warn'
      )
    }
    onRemoveProject(p.id)
    bumpGrants()
  }

  const deleteProject = async (p: ProjectItem): Promise<void> => {
    setMenuProjectId(null)
    const ok = await confirmDialog({
      title: L(`删除项目「${p.name}」？`, `Delete project "${p.name}"?`),
      body: L(
        '只会从项目列表和授权表删除，不会删除磁盘上的任何文件。',
        'It is removed from the list and the grant table only; no files on disk are deleted.'
      ),
      okText: L('删除', 'Delete'),
      danger: true
    })
    if (!ok) return
    const view = grantOf(grants, p.dir)
    if (view) {
      const res = await window.relay.projectLifecycle('purge', view.projectId ? { projectId: view.projectId } : { root: p.dir })
      if (!res.ok) {
        ctx.pushToast(res.detail, 'warn')
        return
      }
      ctx.pushToast(
        res.diskUntouched
          ? L('已删除项目记录，磁盘文件未改动', 'Project record purged; disk untouched')
          : L('删除时检测到磁盘内容变化，已记录审计日志', 'Disk changed during purge; audit log written'),
        res.diskUntouched ? 'success' : 'warn'
      )
    }
    onRemoveProject(p.id)
    bumpGrants()
  }

  /* ---------- 任务行「更多」菜单 ---------- */

  const openSessionMenu = (el: HTMLElement, s: SessionItem): void => {
    const r = el.getBoundingClientRect()
    const top = Math.min(r.bottom + 4, Math.max(8, window.innerHeight - 320))
    setSessionMenu((cur) =>
      cur?.session.sessionId === s.sessionId
        ? null
        : { session: s, top, right: Math.max(10, window.innerWidth - r.right) }
    )
  }

  useEffect(() => {
    if (!sessionMenu) return
    const onDown = (e: PointerEvent): void => {
      const t = e.target as HTMLElement | null
      if (t?.closest('.task-more-menu') || t?.closest('.row-more')) return
      setSessionMenu(null)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSessionMenu(null)
    }
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [sessionMenu])

  const closeSessionMenu = (): void => setSessionMenu(null)

  const renameTask = async (s: SessionItem): Promise<void> => {
    closeSessionMenu()
    const title = await askText({ title: L('重命名任务', 'Rename task'), initial: s.title || '', placeholder: L('输入新的任务名', 'New task name') })
    if (title == null) return
    const next = title.trim()
    if (!next) return
    void ctx.act({ type: 'session:rename', sessionId: s.sessionId, title: next })
  }

  const toggleSessionPin = (s: SessionItem): void => {
    closeSessionMenu()
    const cur = prefs.pinnedSessions ?? []
    const next = cur.includes(s.sessionId) ? cur.filter((id) => id !== s.sessionId) : [s.sessionId, ...cur]
    setPrefs({ pinnedSessions: next })
  }

  const shareTask = async (s: SessionItem): Promise<void> => {
    closeSessionMenu()
    try {
      await navigator.clipboard.writeText(`relay://session/${s.sessionId}`)
      ctx.pushToast(L('会话标识已复制到剪贴板', 'Session link copied'), 'success')
    } catch {
      ctx.pushToast(L('复制失败', 'Copy failed'), 'warn')
    }
  }

  const duplicateTask = (s: SessionItem): void => {
    closeSessionMenu()
    ctx.pushToast(L(`复制会话「${s.title || s.sessionId}」暂未接入；可先分享会话标识`, 'Duplicating a chat is not available yet'), 'warn')
  }

  const revealTask = (s: SessionItem): void => {
    closeSessionMenu()
    void ctx.act({ type: 'session:reveal', sessionId: s.sessionId })
  }

  const filesTask = async (s: SessionItem): Promise<void> => {
    closeSessionMenu()
    if (!s.current) await ctx.act({ type: 'session:switch', sessionId: s.sessionId })
    onOpenRight('files')
  }

  const archiveTask = (s: SessionItem): void => {
    closeSessionMenu()
    if (s.current) return
    archive(s.sessionId, s.title)
  }

  const removeTask = async (s: SessionItem): Promise<void> => {
    closeSessionMenu()
    if (s.current) return
    const ok = await confirmDialog({
      title: L(`删除任务「${s.title || s.sessionId}」？`, `Delete task "${s.title || s.sessionId}"?`),
      body: L('任务会移入回收站，30 天内可恢复。', 'The task moves to trash and stays recoverable for 30 days.'),
      okText: L('删除', 'Delete'),
      danger: true
    })
    if (ok) void ctx.act({ type: 'session:trash', sessionId: s.sessionId })
  }

  const renderTask = (t: TaskView) => {
    const done = t.steps.filter((s) => s.state === 'done' || s.state === 'skipped').length
    const current = t.steps.find((s) => s.state !== 'done' && s.state !== 'skipped')
    const pct = Math.round((done / Math.max(1, t.steps.length)) * 100)
    const isOpen = open[t.taskId] !== false
    return (
      <div className="task" data-state={t.state} data-open={isOpen ? 1 : 0} key={t.taskId}>
        <div
          className="task-head"
          data-task={t.taskId}
          role="button"
          tabIndex={0}
          onClick={() => setOpen((prev) => ({ ...prev, [t.taskId]: !isOpen }))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') setOpen((prev) => ({ ...prev, [t.taskId]: !isOpen }))
          }}
        >
          <span className="task-icon">
            <Ic name="bot" />
          </span>
          <div className="task-title">
            <b>{t.taskId === 'T-main' ? L('主任务', 'Main') : t.taskId}</b>
            <span>{t.title}</span>
          </div>
          <span className="state-chip" data-tone={stepTone(t.state)}>
            {t.state === 'running' && <i className="pulse-dot" />}
            {stateLabel(t.state)}
          </span>
          {t.verdict && (
            <span
              className="task-verdict"
              data-ok={t.verdict.state === 'done' ? '1' : '0'}
              title={t.verdict.criteria
                .map((c) => `${c.pass ? '✓' : '✗'} ${c.label} — ${c.detail}`)
                .join('\n')}
            >
              {t.verdict.passed}/{t.verdict.total}
            </span>
          )}
          <Ic name="chevron-down" className="task-caret" />
        </div>
        <div className="task-progress" title={`${L('已完成', 'done')} ${done} / ${t.steps.length}`}>
          <i style={{ transform: `scaleX(${pct / 100})` }} />
        </div>
        {current ? (
          <div className="task-now" data-state={current.state}>
            {L('当前', 'now')} · <b>{current.id}</b> {current.title}
          </div>
        ) : (
          <div className="task-now" data-state="done">
            {L('全部步骤完成', 'all steps done')}
          </div>
        )}
        {t.suspend && (
          <div className="task-susp">
            <Ic name="lock" />
            <span>
              {L('被你占用', 'held by you')} <code>{t.suspend.byResource || '—'}</code> · {L('已等', 'waiting')} {relTime(t.suspend.at, state.now)}
            </span>
          </div>
        )}
        <div className="task-detail" data-open={isOpen ? 1 : 0}>
          <div className="task-detail-inner">
            <ul className="steps">
              {t.steps.map((s) => (
                <li data-state={s.state} key={s.id}>
                  <span className="step-mark">
                    {s.state === 'running' ? <span className="pulse-dot" /> : <Ic name={stepIconName(s.state)} />}
                  </span>
                  <span className="step-id">{s.id}</span>
                  <span className="step-title">{s.title}</span>
                  <span className="step-meta">{s.state === 'blocked' ? L('闸门', 'gate') : stateLabel(s.state)}</span>
                </li>
              ))}
            </ul>
            <div className="task-foot">
              {L('写集', 'writes')} {t.writes.map((w) => <code key={w}>{w}</code>)} · {L('优先级', 'priority')} {t.priority} · resume {t.resumePolicy}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const navItem = (icon: string, zh: string, en: string, extra: string | undefined, onClick: () => void) => (
    <button className="rail-nav-item" onClick={onClick} title={L(zh, en)}>
      <Ic name={icon} />
      <span>{L(zh, en)}</span>
      {extra && <em>{extra}</em>}
    </button>
  )

  return (
    <aside className={`rail${collapsed ? ' is-collapsed' : ' is-open'}`} id="rail">
      <div className="rail-shell">
        <div className="rail-head">
          {collapsed ? (
            <div className="rail-strip">
              <button
                className="rail-strip-btn"
                title={L('展开左栏', 'Expand')}
                aria-label={L('展开左栏', 'Expand')}
                onClick={onToggle}
              >
                <Ic name="chevron-right" />
              </button>
              <span className="rail-strip-label">{L('面板', 'Panel')}</span>
            </div>
          ) : (
            <>
              <div className="rail-pill" id="railPillText">
                <Ic name="layers" />
                <span className="rp-text">{pillText}</span>
              </div>
              <button
                className="rail-toggle"
                id="railToggle"
                title={L('收起', 'Collapse')}
                onClick={onToggle}
              >
                <Ic name="chevron-left" />
              </button>
            </>
          )}
        </div>

        <div className="rail-slide" aria-hidden={collapsed ? 'true' : undefined}>
          <div className="rail-slide-inner">
            <div className="rail-sticky-top">
              <button className="rail-new" id="railNew" onClick={onNewSession}>
                <Ic name="plus" />
                <span>{L('新建任务', 'New task')}</span>
                <kbd>Ctrl N</kbd>
              </button>
            </div>

            <div className="rail-pin">
            <div className="rail-sec">
              <div className="rail-sec-title">{L('能力入口', 'Capabilities')}</div>
              <nav className="rail-nav">
                {navItem('layers', '插件与技能', 'Plugins & skills', undefined, onOpenPlugins)}
                {navItem('folder', '我的产物', 'Artifacts', undefined, onOpenArtifacts)}
                {navItem('database', '账本记录', 'Ledger', undefined, onOpenLedger)}
                {navItem('sparkles', '长期记忆', 'Memory', undefined, onOpenMemory)}
              </nav>
            </div>

            <div className="rail-sec rail-proj-sec">
              <div className="rail-sec-title">
                {L('项目', 'Projects')}
                <button
                  className="rail-sec-add"
                  title={L('新建项目', 'New project')}
                  onClick={() => {
                    setEditingProject(null)
                    setNewProject(true)
                  }}
                >
                  <Ic name="box-plus" />
                </button>
              </div>

              <div className="rail-proj-list">
                {orderedProjects.map((p) => {
                  const list = sessionsOf(p.id)
                  const isCollapsed = collapsedProjects[p.id] === true
                  const auth = authStateOf(grants, p.dir)
                  return (
                    <div className="rail-proj-item" key={p.id} data-id={p.id}>
                      <div
                        className={`rail-project rail-project-row${activeProjectId === p.id ? ' is-active' : ''}`}
                        data-on={activeProjectId === p.id ? 1 : undefined}
                        role="button"
                        tabIndex={0}
                        title={`${p.name}\n${p.dir}`}
                        onClick={() => void openProject(p)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            void openProject(p)
                          }
                        }}
                      >
                        <Ic name="folder" />
                        <b>{p.name}</b>
                        <em data-auth={auth} title={L('主进程授权状态', 'Main-process trust state')}>
                          {authLabel(auth)}
                        </em>
                        <div className="rail-proj-row-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            className="rail-proj-btn"
                            title={L('更多', 'More')}
                            data-open={menuProjectId === p.id ? 1 : undefined}
                            onClick={() => setMenuProjectId((cur) => (cur === p.id ? null : p.id))}
                          >
                            <Ic name="more" />
                          </button>
                          <button
                            className="rail-proj-btn"
                            title={L('在该项目内新建会话', 'New chat in project')}
                            onClick={() => onNewSessionInProject(p)}
                          >
                            <Ic name="square-plus" />
                          </button>
                          <button
                            className="rail-proj-btn"
                            title={isCollapsed ? L('展开项目会话', 'Expand chats') : L('收起项目会话', 'Collapse chats')}
                            aria-expanded={!isCollapsed}
                            onClick={() => toggleProjectCollapse(p.id)}
                          >
                            <Ic name="chevron-down" className={isCollapsed ? 'is-collapsed' : ''} />
                          </button>
                        </div>
                      </div>

                      {!isCollapsed && (
                        <div className="rail-proj-sessions">
                          {list.length ? (
                            list.map((s) => (
                              <div
                                key={s.sessionId}
                                className="proj-session"
                                data-on={s.current ? 1 : undefined}
                                role="button"
                                tabIndex={0}
                                title={`${s.sessionId} · ${s.status}`}
                                onClick={() => openSession(s.sessionId)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault()
                                    openSession(s.sessionId)
                                  }
                                }}
                              >
                                <span className="proj-session-dot" />
                                <b>{s.title || L('未命名会话', 'Untitled')}</b>
                                <em>{ago(s.createdAt)}</em>
                                <button
                                  className="row-more proj-more"
                                  title={L('更多', 'More')}
                                  data-open={sessionMenu?.session.sessionId === s.sessionId ? 1 : undefined}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    openSessionMenu(e.currentTarget, s)
                                  }}
                                >
                                  <Ic name="more" />
                                </button>
                              </div>
                            ))
                          ) : (
                            <div className="proj-session-empty">{L('暂无会话', 'No chats yet')}</div>
                          )}
                        </div>
                      )}

                      {menuProjectId === p.id && (
                        <div className="rail-proj-menu" role="menu">
                          <button
                            role="menuitem"
                            onClick={() => {
                              setMenuProjectId(null)
                              onTogglePin(p.id)
                            }}
                          >
                            <Ic name="pin" />
                            {p.pinned ? L('取消置顶项目', 'Unpin project') : L('置顶项目', 'Pin project')}
                          </button>
                          <button
                            role="menuitem"
                            onClick={() => {
                              setMenuProjectId(null)
                              onNewSessionInProject(p)
                            }}
                          >
                            <Ic name="square-plus" />
                            {L('创建新任务', 'New task')}
                          </button>
                          <button
                            role="menuitem"
                            onClick={() => {
                              setMenuProjectId(null)
                              onOpenRight('files')
                            }}
                          >
                            <Ic name="folder" />
                            {L('文件管理', 'Files')}
                          </button>
                          <button
                            role="menuitem"
                            onClick={() => {
                              setMenuProjectId(null)
                              void window.relay.revealPath(p.dir)
                            }}
                          >
                            <Ic name="arrow-up-right" />
                            {L('在资源管理器中打开', 'Open in explorer')}
                          </button>
                          <div className="sep" />
                          <button
                            role="menuitem"
                            onClick={() => {
                              setMenuProjectId(null)
                              setEditingProject(p)
                              setNewProject(true)
                            }}
                          >
                            <Ic name="pencil" />
                            {L('编辑项目', 'Edit project')}
                          </button>
                          <button role="menuitem" onClick={() => void revokeProject(p)}>
                            <Ic name="shield-alert" />
                            {L('撤销文件夹授权', 'Revoke folder trust')}
                          </button>
                          <button role="menuitem" onClick={() => void regrantProject(p)}>
                            <Ic name="shield" />
                            {L('重新授权文件夹', 'Re-trust folder')}
                          </button>
                          <button role="menuitem" onClick={() => void archiveProject(p)}>
                            <Ic name="archive" />
                            {L('归档项目', 'Archive project')}
                          </button>
                          <button role="menuitem" data-danger="1" onClick={() => void deleteProject(p)}>
                            <Ic name="trash" />
                            {L('删除', 'Delete')}
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
                {!orderedProjects.length && (
                  <div className="empty-mini">{L('还没有项目，点右上角箱子图标新建', 'No projects yet — use the box icon above')}</div>
                )}
              </div>
            </div>
            </div>

            {unassigned.length > 0 && (
            <div className="rail-sec">
              <div className="rail-sec-title">
                {L('未分类', 'Uncategorized')}
                <span>{unassigned.length}</span>
              </div>
              <div className="side-sessions" id="sideSessions">
                {unassigned.length ? (
                  <>
                    {unassigned.slice(0, sessionLimit).map((s) => (
                      <div
                        key={s.sessionId}
                        className="side-session-row"
                        data-on={s.current ? 1 : undefined}
                        title={`${s.sessionId} · ${s.status}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (!s.current) openSession(s.sessionId)
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            if (!s.current) openSession(s.sessionId)
                          }
                        }}
                      >
                        <span>{s.date.slice(5)}</span>
                        <b>{s.title || L('未命名会话', 'Untitled')}</b>
                        <em>{s.current ? L('当前', 'current') : s.status}</em>
                        <div className="ssr-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            className="row-more"
                            title={L('更多', 'More')}
                            data-open={sessionMenu?.session.sessionId === s.sessionId ? 1 : undefined}
                            onClick={(e) => {
                              e.stopPropagation()
                              openSessionMenu(e.currentTarget, s)
                            }}
                          >
                            <Ic name="more" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {unassigned.length > sessionLimit && (
                      <button className="rail-more" onClick={() => setSessionLimit((n) => n + 12)}>
                        {L('加载更多', 'Load more')}
                      </button>
                    )}
                  </>
                ) : (
                  <div className="empty-mini">{L('还没有历史会话', 'No sessions yet')}</div>
                )}
              </div>
            </div>
            )}

            <div className="rail-foot-stats">
              <span>{state.blocks.length} {L('块', 'blocks')}</span>
              <span>{state.events.length} {L('事件', 'events')}</span>
              <span>{tokens} tok</span>
            </div>
          </div>
        </div>
        <div className="rail-settings-row">
          {!collapsed && (
            <button
              className="rail-settings-fab"
              id="sideSettings"
              title={L('设置', 'Settings')}
              aria-label={L('设置', 'Settings')}
              onClick={() => onOpenSection('general')}
            >
              <Ic name="settings" />
            </button>
          )}
        </div>
      </div>
      <NewProjectDialog
        open={newProject}
        editing={editingProject}
        onClose={() => {
          setNewProject(false)
          setEditingProject(null)
        }}
        onCreate={(name, dir) => {
          if (editingProject) onUpdateProject(editingProject.id, name, dir)
          else onCreateProject(name, dir)
          setNewProject(false)
          setEditingProject(null)
        }}
      />
      {sessionMenu &&
        createPortal(
          <div className="task-more-menu" role="menu" style={{ top: sessionMenu.top, right: sessionMenu.right }}>
            {(() => {
              const s = sessionMenu.session
              const pinned = (prefs.pinnedSessions ?? []).includes(s.sessionId)
              return (
                <>
                  <button role="menuitem" onClick={() => void renameTask(s)}>
                    <Ic name="pencil" />
                    {L('重命名', 'Rename')}
                  </button>
                  <button role="menuitem" onClick={() => toggleSessionPin(s)}>
                    <Ic name="pin" />
                    {pinned ? L('取消置顶任务', 'Unpin task') : L('置顶任务', 'Pin task')}
                  </button>
                  <button role="menuitem" onClick={() => void shareTask(s)}>
                    <Ic name="share" />
                    {L('分享', 'Share')}
                  </button>
                  <button role="menuitem" onClick={() => duplicateTask(s)}>
                    <Ic name="copy" />
                    {L('复制会话', 'Duplicate chat')}
                  </button>
                  <div className="sep" />
                  <button role="menuitem" onClick={() => revealTask(s)}>
                    <Ic name="folder" />
                    {L('在资源管理器打开', 'Open in explorer')}
                  </button>
                  <button role="menuitem" onClick={() => void filesTask(s)}>
                    <Ic name="table" />
                    {L('文件管理', 'Files')}
                  </button>
                  <button role="menuitem" disabled title={L('暂未接入', 'Not available yet')}>
                    <Ic name="cloud" />
                    {L('转至云端执行', 'Run in cloud')}
                  </button>
                  <div className="sep" />
                  <button role="menuitem" disabled={s.current} onClick={() => archiveTask(s)}>
                    <Ic name="archive" />
                    {L('归档任务', 'Archive task')}
                  </button>
                  <button role="menuitem" data-danger="1" disabled={s.current} onClick={() => void removeTask(s)}>
                    <Ic name="trash" />
                    {L('删除任务', 'Delete task')}
                  </button>
                </>
              )
            })()}
          </div>,
          document.body
        )}
    </aside>
  )
}

