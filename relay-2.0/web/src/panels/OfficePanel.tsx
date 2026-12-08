import { useCallback, useEffect, useState } from 'react'
import type { OfficeFile } from './api'
import { errorDetail, errorTitle, fetchJson, formatBytes, formatTime, normalizeOfficeFiles } from './api'
import { Notice } from './Notice'
import { OfficePreview } from './OfficePreview'

/** Office 面板：文件列表 + 只读预览；/api/office/files 缺失时优雅降级。 */
export function OfficePanel() {
  const [files, setFiles] = useState<OfficeFile[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setFiles(normalizeOfficeFiles(await fetchJson('/api/office/files')))
    } catch (err) {
      setFiles([])
      setError(err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const selected = files.find((file) => file.id === selectedId) ?? files[0] ?? null

  return (
    <div className="panel">
      <header className="panel-head">
        <div>
          <h2>Office 文件</h2>
          <p className="muted">真实文件落在被控电脑；本页只做列表与只读预览。</p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </header>

      {error ? (
        <Notice
          title={errorTitle(error)}
          detail={errorDetail(error)}
          hint="需要 relay serve 提供 GET /api/office/files；端点未实现或服务未启动时会显示此卡片，页面其他功能不受影响。"
          onRetry={() => void load()}
        />
      ) : null}

      {!error && loading && files.length === 0 ? <p className="empty">正在读取文件列表…</p> : null}

      {!error && !loading && files.length === 0 ? (
        <p className="empty">后端已连接，但文件列表为空。通过 Office 网关生成或上传文件后会出现在这里。</p>
      ) : null}

      <div className="office-layout">
        <ul className="file-list">
          {files.map((file) => (
            <li key={file.id}>
              <button
                type="button"
                className={file.id === selected?.id ? 'file-item active' : 'file-item'}
                onClick={() => setSelectedId(file.id)}
              >
                <span className="file-name">{file.name}</span>
                <span className="file-meta">
                  {formatBytes(file.size)} · {file.version} · {formatTime(file.updatedAt)}
                  {file.locked ? ' · 已锁定' : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>

        <div className="office-detail">
          {selected ? (
            <>
              <dl className="kv">
                <div>
                  <dt>文件 ID</dt>
                  <dd>
                    <code>{selected.id}</code>
                  </dd>
                </div>
                <div>
                  <dt>大小</dt>
                  <dd>{formatBytes(selected.size)}</dd>
                </div>
                <div>
                  <dt>版本</dt>
                  <dd>{selected.version}</dd>
                </div>
                <div>
                  <dt>更新时间</dt>
                  <dd>{formatTime(selected.updatedAt)}</dd>
                </div>
              </dl>
              <OfficePreview file={selected} />
            </>
          ) : (
            <p className="empty">选择左侧文件查看只读预览。</p>
          )}
        </div>
      </div>
    </div>
  )
}
