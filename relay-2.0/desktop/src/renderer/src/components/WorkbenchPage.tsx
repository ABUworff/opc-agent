import { useEffect, useMemo, useState } from 'react'
import type { ProjectFile } from '../../../shared/protocol'
import { Ic } from './Icon'
import type { RelayCtx } from '../lib/types'
import type { Lang } from '../lib/prefs'
import type { ProjectItem } from '../lib/projects'
import { makeT } from '../lib/i18n'

type Mode = 'artifacts' | 'plugins'

const catOf = (f: ProjectFile): string => {
  const ext = f.name.split('.').pop()?.toLowerCase() ?? ''
  if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) return '图片'
  if (['html', 'htm'].includes(ext)) return '网页'
  if (['pptx'].includes(ext)) return '幻灯片'
  if (['xlsx', 'csv'].includes(ext)) return '表格'
  if (['mp4', 'mov', 'webm'].includes(ext)) return '视频'
  if (['docx', 'pdf', 'md', 'txt'].includes(ext)) return '文档'
  return '其他'
}

const iconOf = (f: ProjectFile): string => {
  const ext = f.name.split('.').pop()?.toLowerCase() ?? ''
  if (f.kind === 'image') return 'image'
  if (['html', 'htm'].includes(ext)) return 'globe'
  if (['xlsx', 'csv'].includes(ext)) return 'table'
  if (['pptx'].includes(ext)) return 'layers'
  return 'file-text'
}

const fmtTime = (ms: number): string => {
  const d = new Date(ms)
  const now = Date.now()
  const diff = now - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

const fmtSize = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

const PLUGIN_CATALOG = [
  { id: 'review', name: '代码审查报告', desc: '审查改动、定位风险，并生成可读的代码审查报告', cat: '研发工具', action: '使用' },
  { id: 'data', name: '数据准备工具台', desc: '读取 CSV/Excel，清洗、转换、合并与可视化', cat: '数据分析', action: '使用' },
  { id: 'ppt', name: '高质量 PPT', desc: '把大纲与素材整理成可直接演示的幻灯片', cat: '内容创作', action: '安装' },
  { id: 'github', name: 'GitHub', desc: '连接仓库、审查 PR、处理 Issue 与发布', cat: '研发工具', action: '安装' },
  { id: 'chrome', name: 'Chrome DevTools', desc: '接管浏览器，检查页面、网络与性能', cat: '研发工具', action: '使用' },
  { id: 'report', name: '研究报告助手', desc: '检索、对比与归纳，生成结构化研究报告', cat: '调研分析', action: '使用' },
  { id: 'html', name: 'HTML 报告与演示', desc: '生成可分享的单文件 HTML 报告或演示页', cat: '内容创作', action: '安装' },
  { id: 'radar', name: '市场情报雷达', desc: '跟踪竞品、市场、技术与政策变化', cat: '调研分析', action: '安装' },
  { id: 'board', name: '进度管理工作台', desc: '生成轻量项目看板，支持列表与看板视图', cat: '效率提升', action: '安装' },
  { id: 'brand', name: '品牌策略', desc: '品牌定位、命名、声音与视觉方向', cat: '界面设计', action: '安装' },
  { id: 'record', name: '录制回放', desc: '把桌面操作流程录成可复用的技能', cat: '效率提升', action: '安装' },
  { id: 'image', name: '图片生成', desc: '按提示生成图片素材并落盘到产物目录', cat: '内容创作', action: '安装' }
]

export default function WorkbenchPage({
  mode,
  ctx,
  lang,
  railCollapsed,
  project,
  onClose,
  onOpenFile
}: {
  mode: Mode
  ctx: RelayCtx
  lang: Lang
  railCollapsed: boolean
  project: ProjectItem | null
  onClose: () => void
  onOpenFile: (file: ProjectFile) => void
}) {
  const L = makeT(lang)
  const [files, setFiles] = useState<ProjectFile[]>([])
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [q, setQ] = useState('')
  const [tab, setTab] = useState<'local' | 'cloud'>('local')
  const [cat, setCat] = useState('全部')
  const [preview, setPreview] = useState<ProjectFile | null>(null)
  const [pluginView, setPluginView] = useState<'market' | 'manage'>('market')
  const [kind, setKind] = useState<'plugin' | 'skill' | 'mcp'>('plugin')
  const [installing, setInstalling] = useState<Record<string, boolean>>({})

  useEffect(() => {
    if (mode !== 'artifacts') return
    let alive = true
    const load = (): void => {
      void window.relay
        .listFiles()
        .then((res) => {
          if (alive) setFiles(res.files ?? [])
        })
        .catch(() => undefined)
    }
    load()
    const timer = window.setInterval(load, 8000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [mode])

  const pathKey = files.map((f) => f.path).join('|')
  useEffect(() => {
    if (mode !== 'artifacts') return
    let alive = true
    const targets = files.filter((f) => f.kind === 'image').slice(0, 40)
    void Promise.all(
      targets.map(async (f) => {
        const res = await window.relay.readImage(f.path).catch(() => null)
        return res?.ok ? ([f.path, res.data] as const) : null
      })
    ).then((pairs) => {
      if (!alive) return
      const next: Record<string, string> = {}
      for (const p of pairs) if (p) next[p[0]] = p[1]
      setThumbs(next)
    })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathKey, mode])

  useEffect(() => {
    if (!preview) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setPreview(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [preview])

  // Esc 退出整页
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !preview) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, preview])

  const cats = ['全部', '网页', '幻灯片', '文档', '表格', '视频', '图片', '其他']
  const shownFiles = useMemo(() => {
    const key = q.trim().toLowerCase()
    return files
      .filter((f) => cat === '全部' || catOf(f) === cat)
      .filter((f) => !key || f.name.toLowerCase().includes(key))
      .sort((a, b) => b.mtime - a.mtime)
  }, [files, cat, q])

  const shownPlugins = useMemo(() => {
    const key = q.trim().toLowerCase()
    return PLUGIN_CATALOG.filter((p) => !key || `${p.name} ${p.desc} ${p.cat}`.toLowerCase().includes(key))
  }, [q])

  const openFile = (f: ProjectFile): void => {
    if (f.kind === 'image') {
      setPreview(f)
      return
    }
    onOpenFile(f)
    onClose()
  }

  return (
    <aside className={`wb-page${railCollapsed ? ' is-rail-collapsed' : ''}`} data-mode={mode}>
      <header className="wb-head">
        <button className="wb-back" onClick={onClose} title={L('返回', 'Back')}>
          <Ic name="chevron-left" />
        </button>
        <div className="wb-title">
          <h2>{mode === 'artifacts' ? L('我的产物', 'My artifacts') : pluginView === 'market' ? L('插件市场', 'Plugin market') : L('管理', 'Manage')}</h2>
          <p>
            {mode === 'artifacts'
              ? L('你的创作都在这里，随时回来继续编辑', 'All your work lives here — come back anytime')
              : pluginView === 'market'
                ? L('发现并安装插件、技能和 MCP，扩展 Relay 的能力。', 'Discover plugins, skills and MCP to extend Relay')
                : L('管理已安装的扩展，包括插件、技能、MCP 和应用授权。', 'Manage installed extensions and app grants')}
          </p>
        </div>
        <div className="wb-head-actions">
          {mode === 'plugins' && (
            <button className="wb-ghost" onClick={() => setPluginView(pluginView === 'market' ? 'manage' : 'market')}>
              {pluginView === 'market' ? L('管理', 'Manage') : L('返回市场', 'Market')}
            </button>
          )}
          <button className="wb-ghost" onClick={onClose}>
            <Ic name="x" />
          </button>
        </div>
      </header>

      {mode === 'artifacts' ? (
        <>
          <div className="wb-filter">
            <div className="wb-seg">
              <button data-on={tab === 'local' ? 1 : undefined} onClick={() => setTab('local')}>
                <Ic name="monitor" /> {L('本地', 'Local')}
              </button>
              <button data-on={tab === 'cloud' ? 1 : undefined} onClick={() => setTab('cloud')}>
                <Ic name="globe" /> {L('云端', 'Cloud')}
              </button>
            </div>
            <label className="wb-search">
              <Ic name="search" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={L('搜索文件…', 'Search files…')} />
            </label>
          </div>
          <div className="wb-chips">
            {cats.map((c) => (
              <button key={c} className={cat === c ? 'on' : ''} onClick={() => setCat(c)}>
                {c === '全部' ? L('全部', 'All') : c}
              </button>
            ))}
          </div>
          <div className="wb-scroll">
            {tab === 'cloud' ? (
              <div className="wb-empty">{L('云端产物暂未开放', 'Cloud artifacts are not available yet')}</div>
            ) : shownFiles.length ? (
              <div className="wb-grid">
                {shownFiles.map((f) => (
                  <div className="wb-card" key={f.path}>
                    <button className="wb-card-preview" onClick={() => openFile(f)} title={f.path}>
                      {thumbs[f.path] ? (
                        <img src={thumbs[f.path]} alt="" />
                      ) : (
                        <span className="wb-file-glyph" data-ext={catOf(f)}>
                          <Ic name={iconOf(f)} />
                          <em>{f.name.split('.').pop()?.toUpperCase()}</em>
                        </span>
                      )}
                    </button>
                    <div className="wb-card-foot">
                      <span className="wb-mini-icon" data-ext={catOf(f)}>
                        <Ic name={iconOf(f)} />
                      </span>
                      <div className="wb-card-name">
                        <b title={f.name}>{f.name}</b>
                        <span>{fmtTime(f.mtime)} · {fmtSize(f.size)}</span>
                      </div>
                      <button className="wb-card-more" title={L('在资源管理器中显示', 'Show in folder')} onClick={() => void window.relay.revealPath(f.path)}>
                        <Ic name="link" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="wb-empty">
                {L('还没有产物。Agent 导出的文件会出现在这里。', 'No artifacts yet. Files exported by the agent will show up here.')}
              </div>
            )}
          </div>
        </>
      ) : pluginView === 'market' ? (
        <>
          <div className="wb-filter">
            <div className="wb-seg">
              {(['plugin', 'skill', 'mcp'] as const).map((k) => (
                <button key={k} data-on={kind === k ? 1 : undefined} onClick={() => setKind(k)}>
                  {k === 'plugin' ? L('插件', 'Plugins') : k === 'skill' ? L('技能', 'Skills') : 'MCP'}
                </button>
              ))}
            </div>
            <label className="wb-search">
              <Ic name="search" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={L('搜索插件…', 'Search plugins…')} />
            </label>
          </div>
          <div className="wb-scroll">
            <div className="wb-featured">
              {[
                { t: L('研发工具', 'Engineering'), d: L('代码审查 · 小程序开发 · GitHub', 'Review · mini apps · GitHub') },
                { t: L('数据分析', 'Data'), d: L('数据准备 · 经营分析 · 科研数据', 'Prep · analysis · research') },
                { t: L('内容创作', 'Content'), d: L('高质量 PPT · 公文写作 · 小红书', 'PPT · docs · social') }
              ].map((f) => (
                <div className="wb-feature" key={f.t}>
                  <b>{f.t}</b>
                  <p>{f.d}</p>
                  <span className="wb-feature-art" aria-hidden="true" />
                </div>
              ))}
            </div>
            <div className="wb-chips">
              {['全部', '研发工具', '数据分析', '内容创作', '效率提升', '界面设计', '调研分析', '其他'].map((c) => (
                <button key={c} className={cat === c ? 'on' : ''} onClick={() => setCat(c)}>
                  {c}
                </button>
              ))}
            </div>
            <div className="wb-plugin-list">
              {shownPlugins
                .filter((p) => cat === '全部' || p.cat === cat)
                .map((p) => (
                  <div className="wb-plugin" key={p.id}>
                    <span className="wb-plugin-icon">
                      <Ic name={p.id === 'github' ? 'folder' : p.id === 'data' ? 'table' : p.id === 'ppt' ? 'layers' : 'sparkles'} />
                    </span>
                    <div className="wb-plugin-text">
                      <b>{p.name}</b>
                      <p>{p.desc}</p>
                    </div>
                    <span className="wb-plugin-cat">{p.cat}</span>
                    <button
                      className={`wb-install${installing[p.id] ? ' is-done' : ''}`}
                      onClick={() => {
                        setInstalling((prev) => ({ ...prev, [p.id]: true }))
                        ctx.pushToast(L(`已添加「${p.name}」`, `Added "${p.name}"`), 'success')
                      }}
                    >
                      {installing[p.id] ? L('已添加', 'Added') : p.action}
                    </button>
                  </div>
                ))}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="wb-filter">
            <div className="wb-seg">
              {[
                ['plugin', `插件 ${ctx.state.plugins?.length ?? 0}`],
                ['skill', `技能 ${ctx.state.skills?.length ?? 0}`],
                ['mcp', 'MCP 1']
              ].map(([k, label]) => (
                <button key={k} data-on={kind === k ? 1 : undefined} onClick={() => setKind(k as 'plugin' | 'skill' | 'mcp')}>
                  {label}
                </button>
              ))}
            </div>
            <label className="wb-search">
              <Ic name="search" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={L('搜索…', 'Search…')} />
            </label>
          </div>
          <div className="wb-scroll">
            {kind === 'plugin' && (
              <div className="wb-manage">
                {(ctx.state.plugins ?? []).length ? (
                  (ctx.state.plugins ?? []).map((p) => (
                    <div className="wb-manage-row" key={p.id}>
                      <span className="wb-plugin-icon"><Ic name="layers" /></span>
                      <div className="wb-plugin-text">
                        <b>{p.name} <em>v{p.version}</em></b>
                        <p>{p.author} · {p.skills} skills / {p.resources} resources</p>
                      </div>
                      <button
                        className={`wb-switch${p.enabled ? ' on' : ''}`}
                        onClick={() => void ctx.act({ type: 'plugin:enable', id: p.id, enabled: !p.enabled })}
                        aria-label={L('启用', 'Enable')}
                      >
                        <i />
                      </button>
                    </div>
                  ))
                ) : (
                  <div className="wb-empty">{L('还没有安装插件', 'No plugins installed')}</div>
                )}
              </div>
            )}
            {kind === 'skill' && (
              <div className="wb-manage">
                {(ctx.state.skills ?? []).length ? (
                  (ctx.state.skills ?? []).map((s) => (
                    <div className="wb-manage-row" key={s.id}>
                      <span className="wb-plugin-icon"><Ic name="sparkles" /></span>
                      <div className="wb-plugin-text">
                        <b>{s.name}</b>
                        <p>{s.description}</p>
                      </div>
                      <button className="wb-install" onClick={() => void ctx.act({ type: 'skill:invoke', id: s.id, input: {} })}>
                        {L('运行', 'Run')}
                      </button>
                    </div>
                  ))
                ) : (
                  <div className="wb-empty">{L('还没有加载技能', 'No skills loaded')}</div>
                )}
              </div>
            )}
            {kind === 'mcp' && (
              <div className="wb-manage">
                <div className="wb-manage-row">
                  <span className="wb-plugin-icon"><Ic name="terminal" /></span>
                  <div className="wb-plugin-text">
                    <b>Relay MCP · 设计-only server</b>
                    <p>http://127.0.0.1:7789/mcp · 由 Relay 常驻提供</p>
                  </div>
                  <span className="wb-switch on"><i /></span>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {preview && (
        <div className="wb-preview" onClick={() => setPreview(null)}>
          <div className="wb-preview-card" onClick={(e) => e.stopPropagation()}>
            <header>
              <Ic name="image" />
              <b>{preview.name}</b>
              <button className="wb-ghost" onClick={() => void window.relay.revealPath(preview.path)} title={L('在资源管理器中显示', 'Show in folder')}>
                <Ic name="link" />
              </button>
              <button className="wb-ghost" onClick={() => setPreview(null)}>
                <Ic name="x" />
              </button>
            </header>
            <div className="wb-preview-body">
              {thumbs[preview.path] ? <img src={thumbs[preview.path]} alt={preview.name} /> : <div className="wb-empty">{L('无法预览', 'Cannot preview')}</div>}
            </div>
            <footer>
              <span>{fmtSize(preview.size)} · {fmtTime(preview.mtime)}</span>
              <button className="wb-install" onClick={() => { onOpenFile(preview); setPreview(null); onClose() }}>
                {L('在画布打开', 'Open in canvas')}
              </button>
            </footer>
          </div>
        </div>
      )}
    </aside>
  )
}
