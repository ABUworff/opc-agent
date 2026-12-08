import { useEffect, useState } from 'react'
import type { ProjectFile } from '../../../shared/protocol'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { Ic } from './Icon'
import FileTree from './FileTree'
import BrowserPane from './BrowserPane'
import BrowserPill from './BrowserPill'
import TemplatePicker from './TemplatePicker'
import type { RelayCtx, SettingsSection } from '../lib/types'
import type { RightTabDef, RightTabKind } from '../lib/prefs'
import { confirmDialog } from './Dialogs'

export type RightTab = 'files' | 'browser' | 'templates'

type Props = {
  ctx: RelayCtx
  tab: string
  onTab: (tab: string) => void
  customTabs: RightTabDef[]
  onCustomTabs: (tabs: RightTabDef[]) => void
  collapsed: boolean
  onToggle: () => void
  activeId?: string
  onOpenDoc: () => void
  onOpenFile: (file: ProjectFile) => void
  browserHidden: boolean
  width: number
  onWidth: (w: number) => void
  maximized: boolean
  onMaximize: () => void
  onOpenSettings?: (section?: SettingsSection) => void
}

const NEW_KINDS: { key: RightTabKind; zh: string; icon: string; desc: string }[] = [
  { key: 'doc', zh: '空白文档页', icon: 'file-text', desc: '一张空白页，直接在右栏写' },
  { key: 'note', zh: '笔记', icon: 'pencil', desc: '随手记，随标签持久化' },
  { key: 'web', zh: '网页地址', icon: 'globe', desc: '在真实浏览器标签中打开 http/https 页面' },
  { key: 'file', zh: '文件视图', icon: 'folder', desc: '项目文件树的独立视图' }
]

/** 右栏：项目文件 / 浏览器 / 模板 + 可新建、关闭、排序的自定义标签 */
export default function RightPanel({
  ctx,
  tab,
  onTab,
  customTabs,
  onCustomTabs,
  collapsed,
  onToggle,
  activeId,
  onOpenDoc,
  onOpenFile,
  browserHidden,
  width,
  onWidth,
  maximized,
  onMaximize,
  onOpenSettings
}: Props) {
  const lang = ctx.prefs.lang
  const L = (zh: string, en: string) => (lang === 'en' ? en : zh)
  const [annotOpen, setAnnotOpen] = useState(false)
  const [newMenu, setNewMenu] = useState(false)

  // 最大化时按 Esc 还原
  useEffect(() => {
    if (!maximized) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onMaximize()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [maximized, onMaximize])
  const [webUrl, setWebUrl] = useState('')
  const [webOpen, setWebOpen] = useState(false)
  const [dragId, setDragId] = useState('')
  const annotations = ctx.state.events.filter((e) => e.type === 'annotate.add')
  const running = ctx.state.agent.status === 'running' || ctx.state.agent.status === 'suspended'
  const liveTone = ctx.state.browser.takenOver ? 'user' : running ? 'agent' : null
  const activeCustom = customTabs.find((t) => t.id === tab) ?? null

  // 十二-2：旧的 iframe 假浏览器标签不再渲染；升级为真实浏览器标签后给一句提示
  useEffect(() => {
    const legacy = customTabs.filter((t) => t.kind === 'web')
    if (!legacy.length) return
    onCustomTabs(customTabs.filter((t) => t.kind !== 'web'))
    if (tab && legacy.some((t) => t.id === tab)) onTab('browser')
    ctx.pushToast('自定义网页已升级为浏览器标签', 'info')
  }, [customTabs, onCustomTabs, onTab, tab, ctx])

  const startResize = (e: ReactPointerEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = width
    let latest = width
    let frame = 0
    const workspace = document.querySelector('.workspace') as HTMLElement | null
    const move = (ev: PointerEvent) => {
      latest = Math.min(900, Math.max(280, Math.min(window.innerWidth - 420, startW - (ev.clientX - startX))))
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        workspace?.style.setProperty('--panel-w', `${latest}px`)
        window.dispatchEvent(new CustomEvent('relay:canvas-view'))
      })
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (frame) window.cancelAnimationFrame(frame)
      onWidth(latest)
      window.dispatchEvent(new CustomEvent('relay:canvas-view'))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const addTab = (kind: RightTabKind) => {
    if (kind === 'web') {
      setWebOpen(true)
      return
    }
    const id = `rt_${Date.now().toString(36)}`
    const title = NEW_KINDS.find((k) => k.key === kind)?.zh ?? '新标签'
    onCustomTabs([...customTabs, { id, kind, title, payload: '' }])
    onTab(id)
    setNewMenu(false)
  }

  const addWeb = () => {
    const url = webUrl.trim()
    if (!/^https?:\/\//i.test(url)) {
      ctx.pushToast('只支持 http/https 地址', 'warn')
      return
    }
    // 十二-2：不再建 iframe 标签，而是开一个真实浏览器标签
    void ctx.act({ type: 'browser:newTab', url })
    onTab('browser')
    setWebUrl('')
    setWebOpen(false)
    setNewMenu(false)
  }

  const closeTab = async (id: string) => {
    const t = customTabs.find((x) => x.id === id)
    if (t && (t.kind === 'note' || t.kind === 'doc') && (t.payload ?? '').trim()) {
      const ok = await confirmDialog({
        title: '关闭这个标签？',
        body: `「${t.title}」里的内容会一并删除，无法恢复。`,
        danger: true,
        okText: '删除并关闭'
      })
      if (!ok) return
    }
    const next = customTabs.filter((t2) => t2.id !== id)
    onCustomTabs(next)
    if (tab === id) onTab('files')
  }

  const patchTab = (id: string, patch: Partial<RightTabDef>) => {
    onCustomTabs(customTabs.map((t) => (t.id === id ? { ...t, ...patch } : t)))
  }

  const reorder = (targetId: string) => {
    if (!dragId || dragId === targetId) return
    const from = customTabs.findIndex((t) => t.id === dragId)
    const to = customTabs.findIndex((t) => t.id === targetId)
    if (from < 0 || to < 0) return
    const next = [...customTabs]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    onCustomTabs(next)
    setDragId('')
  }

  return (
    <aside className={`right-panel${collapsed ? ' is-collapsed' : ''}${maximized ? ' is-max' : ''}`} id="rightPanel">
      {!collapsed && (
        <div
          className="rp-resize"
          title="拖动调整右栏宽度（←/→ 也可调整）"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右栏宽度"
          tabIndex={0}
          onPointerDown={startResize}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
            e.preventDefault()
            onWidth(width + (e.key === 'ArrowLeft' ? 16 : -16))
            window.setTimeout(() => window.dispatchEvent(new CustomEvent('relay:canvas-view')), 0)
          }}
        />
      )}
      <div className="rp-tabs" role="tablist">
        {collapsed ? (
          <button className="rp-toggle rp-expand" onClick={onToggle} title={L('展开右栏', 'Expand panel')}>
            <Ic name="chevron-left" />
            <span className="rp-expand-label">{L('面板', 'Panel')}</span>
          </button>
        ) : (
          <>
            <div className="rp-tab-scroll">
              {tab !== 'home' && (
                <>
                  <button role="tab" data-on={tab === 'files' ? 1 : undefined} onClick={() => onTab('files')} title={L('项目文件树', 'Project files')}>
                    <Ic name="file-text" />
                    <span className="rp-tab-label">{L('项目文件', 'Files')}</span>
                  </button>
                  <button role="tab" data-on={tab === 'browser' ? 1 : undefined} onClick={() => onTab('browser')} title={L('显示浏览器', 'Show browser')}>
                    <Ic name="globe" />
                    <span className="rp-tab-label">{L('浏览器', 'Browser')}</span>
                    {liveTone && <i className="tab-live" data-tone={liveTone === 'agent' ? 'agent' : undefined} />}
                  </button>
                  <button role="tab" data-on={tab === 'templates' ? 1 : undefined} onClick={() => onTab('templates')} title={L('模板库', 'Templates')}>
                    <Ic name="layers" />
                    <span className="rp-tab-label">{L('模板', 'Templates')}</span>
                  </button>
                  {customTabs.map((t) => (
                    <span
                      key={t.id}
                      className={`rp-custom${tab === t.id ? ' active' : ''}`}
                      draggable
                      onDragStart={() => setDragId(t.id)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => reorder(t.id)}
                      title={t.kind === 'web' ? t.payload : t.title}
                    >
                      <button className="rp-custom-main" role="tab" data-on={tab === t.id ? 1 : undefined} onClick={() => onTab(t.id)}>
                        <Ic name={t.kind === 'web' ? 'globe' : t.kind === 'file' ? 'folder' : t.kind === 'note' ? 'pencil' : 'file-text'} />
                        <span className="rp-custom-name">{t.title}</span>
                      </button>
                      <button className="rp-close" title="关闭标签" onClick={() => closeTab(t.id)}>
                        <Ic name="x" />
                      </button>
                    </span>
                  ))}
                </>
              )}
            </div>
            <div className="rp-actions">
              <span className="rp-plus-wrap">
                <button className="rp-plus" title={L('新建标签页', 'New tab')} onClick={() => setNewMenu((v) => !v)}>
                  <Ic name="plus" />
                </button>
                {newMenu && (
                  <>
                    <div className="pop-mask" onClick={() => setNewMenu(false)} />
                    <div className="rp-newpop">
                      <div className="pop-head">新建标签页</div>
                      {NEW_KINDS.map((k) => (
                        <button key={k.key} className="pop-row" onClick={() => addTab(k.key)}>
                          <Ic name={k.icon} />
                          <span className="pop-text">
                            <b>{k.zh}</b>
                            <em>{k.desc}</em>
                          </span>
                        </button>
                      ))}
                      {webOpen && (
                        <div className="rp-webform">
                          <input
                            autoFocus
                            value={webUrl}
                            placeholder="https://example.com"
                            onChange={(e) => setWebUrl(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') addWeb()
                            }}
                          />
                          <button onClick={addWeb}>打开</button>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </span>
              <button
                className="rp-icon-btn"
                onClick={onMaximize}
                title={maximized ? L('还原面板', 'Restore panel') : L('最大化面板', 'Maximize panel')}
                aria-label={maximized ? L('还原面板', 'Restore panel') : L('最大化面板', 'Maximize panel')}
              >
                <Ic name={maximized ? 'minimize' : 'maximize'} />
              </button>
              <button className="rp-toggle" onClick={onToggle} title={L('收起右栏', 'Collapse panel')}>
                <Ic name="chevron-right" />
              </button>
            </div>
          </>
        )}
      </div>
      {!collapsed && (
        <div className="rp-body">
          {tab === 'home' && (
            <div className="rp-home">
              <div className="rp-home-head">{L('从这里开始', 'Start here')}</div>
              {[
                { icon: 'file-text', zh: '任务摘要', en: 'Task summary', desc: L('查看任务执行进展、产物汇总及关联信息', 'Progress, artifacts and related context'), run: onOpenDoc },
                { icon: 'folder', zh: '文件', en: 'Files', desc: L('浏览和预览任务文件', 'Browse and preview task files'), run: () => onTab('files') },
                { icon: 'globe', zh: '浏览器', en: 'Browser', desc: L('浏览及调试网页', 'Browse and debug pages'), run: () => onTab('browser') },
                { icon: 'layers', zh: '侧边对话', en: 'Side chat', desc: L('基于当前上下文开启独立对话，不打断当前任务', 'Start a separate chat without interrupting the task'), run: () => addTab('note') },
                { icon: 'pencil', zh: '代码变更', en: 'Changes', desc: L('查看待提交、已提交和 AI 变更', 'Pending, committed and AI changes'), run: () => onTab('files') },
                { icon: 'terminal', zh: '终端', en: 'Terminal', desc: L('运行命令及脚本', 'Run commands and scripts'), run: () => ctx.pushToast(L('终端暂未开放', 'Terminal is not available yet'), 'info') },
                { icon: 'sparkles', zh: '部署站点', en: 'Deploy', desc: L('发布当前网页，获取可分享的站点链接', 'Publish the current page and get a shareable link'), run: () => ctx.pushToast(L('部署暂未开放', 'Deployment is not available yet'), 'info') }
              ].map((row) => (
                <button className="rp-home-row" key={row.zh} onClick={row.run}>
                  <Ic name={row.icon} />
                  <b>{L(row.zh, row.en)}</b>
                  <span>{row.desc}</span>
                </button>
              ))}
            </div>
          )}
          <div className="rp-pane" hidden={tab !== 'files'}>
            <FileTree ctx={ctx} activeId={activeId} onOpenDoc={onOpenDoc} onOpenFile={onOpenFile} />
          </div>
          {tab === 'templates' && <TemplatePicker ctx={ctx} />}
          {tab === 'browser' && (
            <div className="rp-browser">
              {annotations.length > 0 && (
                <div className="annot-box" data-open={annotOpen ? 1 : 0}>
                  <button className="annot-head" onClick={() => setAnnotOpen((v) => !v)}>
                    <Ic name="pencil" />
                    页面批注 · {annotations.length}
                    <span>{annotOpen ? '收起' : '展开'}</span>
                  </button>
                  {annotOpen && (
                    <div className="annot-rows">
                      {annotations
                        .slice(-12)
                        .reverse()
                        .map((e) => (
                          <div className="annot-row" key={e.seq}>
                            <b>{String(e.payload.note || '（无批注文字）')}</b>
                            <span>{String(e.payload.text || e.payload.selector || '')}</span>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              )}
              <BrowserPane ctx={ctx} hidden={browserHidden} onOpenSettings={onOpenSettings} />
              <BrowserPill ctx={ctx} />
            </div>
          )}
          {activeCustom && (
            <div className="rp-custom-body">
              {activeCustom.kind === 'note' || activeCustom.kind === 'doc' ? (
                <>
                  <input
                    className="rp-note-title"
                    value={activeCustom.title}
                    onChange={(e) => patchTab(activeCustom.id, { title: e.target.value.slice(0, 40) || '未命名' })}
                  />
                  <textarea
                    className="rp-note-body"
                    value={activeCustom.payload}
                    placeholder={activeCustom.kind === 'doc' ? '空白文档页：直接写，随标签持久化' : '随手记：内容会保存在本地偏好里'}
                    onChange={(e) => patchTab(activeCustom.id, { payload: e.target.value })}
                  />
                  <p className="rp-note-foot">提示：这里不是 agent 文档，不会写进账本；需要 agent 处理请用画布文档卡。</p>
                </>
              ) : (
                <FileTree ctx={ctx} activeId={activeId} onOpenDoc={onOpenDoc} onOpenFile={onOpenFile} />
              )}
            </div>
          )}
        </div>
      )}
      {maximized && (
        <button className="rp-max-exit" onClick={onMaximize} title={L('还原面板（Esc）', 'Restore panel (Esc)')}>
          {L('还原面板', 'Restore')} · Esc
        </button>
      )}
    </aside>
  )
}
