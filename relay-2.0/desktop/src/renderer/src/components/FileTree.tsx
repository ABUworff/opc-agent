import { useCallback, useEffect, useState, type DragEvent } from 'react'
import type { ProjectFile } from '../../../shared/protocol'
import { Ic } from './Icon'
import type { RelayCtx } from '../lib/types'
import { makeT } from '../lib/i18n'

const fmtSize = (n: number): string => {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

type Props = {
  ctx: RelayCtx
  activeId?: string
  onOpenDoc: () => void
  onOpenFile: (file: ProjectFile) => void
}

export default function FileTree({ ctx, activeId, onOpenDoc, onOpenFile }: Props) {
  const { state, pushToast } = ctx
  const L = makeT(ctx.prefs.lang)
  const [files, setFiles] = useState<ProjectFile[]>([])
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; file: ProjectFile } | null>(null)

  const refresh = useCallback(() => {
    setBusy(true)
    void window.relay
      .listFiles()
      .then((res) => setFiles(res.files ?? []))
      .catch(() => undefined)
      .finally(() => setBusy(false))
  }, [])

  useEffect(() => {
    refresh()
    const timer = window.setInterval(refresh, 6000)
    return () => window.clearInterval(timer)
  }, [refresh, state.exportPath, state.agent.usage.steps])

  // 本地 file:// 在渲染层不一定可读，统一由主进程转成 data URL
  const pathKey = files.map((f) => f.path).join('|')
  useEffect(() => {
    let alive = true
    const targets = files.filter((f) => f.kind === 'image').slice(0, 24)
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
  }, [pathKey])

  const images = files.filter((f) => f.kind === 'image')
  const docs = files.filter((f) => f.kind !== 'image')

  const docActive = activeId === 'doc'
  const activePath = activeId?.startsWith('file:') ? activeId.slice(5) : ''
  const startDrag = (e: DragEvent, file: ProjectFile) => {
    e.dataTransfer.setData('application/x-relay-file', JSON.stringify(file))
    e.dataTransfer.effectAllowed = 'copy'
  }

  return (
    <aside className="file-tree" id="fileTree">
      <div className="ft-head">
        <span className="ft-title">
          <Ic name="folder" />
          {L('项目文件', 'Project files')}
        </span>
        <button className="ft-refresh" title={L('刷新', 'Refresh')} onClick={refresh} disabled={busy}>
          <Ic name="rotate" />
        </button>
      </div>

      <div className="ft-scroll">
        <div className="ft-group">
          <div className="ft-group-title">{L('文档', 'Documents')}</div>
          {(state.docs ?? [{ id: state.doc.id, title: state.doc.title, file: state.doc.file, current: true }]).map((d) => (
            <button
              key={d.id}
              className={`ft-row${docActive && d.current ? ' active' : ''}`}
              onClick={() => {
                if (!d.current) void ctx.act({ type: 'doc:switch', docId: d.id })
                onOpenDoc()
              }}
              title={L('在中间容器预览并由 Agent 继续写入', 'Preview in the canvas and let the agent keep writing')}
            >
              <Ic name="file-text" />
              <span className="ft-name">{d.file}</span>
              <em className="ft-meta">{d.current ? L('当前', 'current') : L('账本', 'ledger')}</em>
            </button>
          ))}
        </div>

        <div className="ft-group">
          <div className="ft-group-title">
            {L('产物', 'Artifacts')}<em>{docs.length}</em>
          </div>
          {docs.length ? (
            docs.map((f) => (
              <div
                key={f.path}
                className={`ft-row${activePath === f.path ? ' active' : ''}`}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setMenu({ x: e.clientX, y: e.clientY, file: f })
                }}
              >
                <button
                  className="ft-main"
                  draggable
                  onDragStart={(e) => startDrag(e, f)}
                  onClick={() => onOpenFile(f)}
                  title={`${f.path}${L('（可拖到画布）', ' (drag to canvas)')}`}
                >
                  <Ic name="file-text" />
                  <span className="ft-name">{f.name}</span>
                  <em className="ft-meta">{fmtSize(f.size)}</em>
                </button>
                <button
                  className="ft-mini"
                  title={L('打开所在文件夹', 'Show in folder')}
                  onClick={() => void window.relay.revealPath(f.path).then((r) => !r.ok && pushToast(L('无法定位文件', 'Cannot locate file'), 'warn'))}
                >
                  <Ic name="link" />
                </button>
              </div>
            ))
          ) : (
            <div className="ft-empty">{L('Agent 导出后会出现在这里', 'Exports from the agent will appear here')}</div>
          )}
        </div>

        <div className="ft-group">
          <div className="ft-group-title">
            {L('网页证据', 'Web evidence')}<em>{images.length}</em>
          </div>
          {images.length ? (
            images.map((f) => (
              <button
                key={f.path}
                className={`ft-row thumb${activePath === f.path ? ' active' : ''}`}
                draggable
                onDragStart={(e) => startDrag(e, f)}
                onClick={() => onOpenFile(f)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setMenu({ x: e.clientX, y: e.clientY, file: f })
                }}
                title={`${f.path}${L('（可拖到画布）', ' (drag to canvas)')}`}
              >
                {thumbs[f.path] ? (
                  <img src={thumbs[f.path]} alt="" />
                ) : (
                  <span className="ft-thumb-empty" />
                )}
                <span className="ft-name">{f.name.replace(/\.png$/i, '')}</span>
              </button>
            ))
          ) : (
            <div className="ft-empty">{L('接管与关键动作会留证据截图', 'Takeovers and key actions leave evidence screenshots')}</div>
          )}
        </div>
      </div>

      {menu && (
        <>
          <div className="ft-menu-mask" onClick={() => setMenu(null)} onContextMenu={(e) => e.preventDefault()} />
          <div className="ft-menu" style={{ left: menu.x, top: menu.y }}>
            <button
              onClick={() => {
                const file = menu.file
                setMenu(null)
                void ctx.act({ type: 'file:import', paths: [file.path] })
              }}
            >
              导入到画布
            </button>
            <button
              onClick={() => {
                const file = menu.file
                setMenu(null)
                void window.relay.revealPath(file.path).then((r) => !r.ok && pushToast('无法定位文件', 'warn'))
              }}
            >
              在文件夹中显示
            </button>
          </div>
        </>
      )}
    </aside>
  )
}
