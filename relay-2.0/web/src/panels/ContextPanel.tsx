import { useCallback, useEffect, useState } from 'react'
import type { ContextStatusView } from './api'
import { errorDetail, errorTitle, fetchJson, normalizeContextStatus } from './api'
import { Notice } from './Notice'

const REFRESH_MS = 20_000

function statusLabel(status: string): string {
  switch (status) {
    case 'running':
      return '运行中'
    case 'paused':
      return '已暂停'
    case 'done':
      return '已完成'
    case 'failed':
      return '失败'
    default:
      return status || '未知'
  }
}

/** Context 面板：/api/context/status 的 goal/status/open/decisions/ledger 摘要。 */
export function ContextPanel() {
  const [view, setView] = useState<ContextStatusView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setView(normalizeContextStatus(await fetchJson('/api/context/status')))
      setError(null)
    } catch (err) {
      setView(null)
      setError(err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => void load(), REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [load])

  return (
    <div className="panel">
      <header className="panel-head">
        <div>
          <h2>Context 状态</h2>
          <p className="muted">目标、待办、决策与压缩账本；每 {REFRESH_MS / 1000}s 自动刷新。</p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </header>

      {error ? (
        <Notice
          title={errorTitle(error)}
          detail={errorDetail(error)}
          hint="需要 relay serve 提供 GET /api/context/status；缺失时本页显示降级提示，不影响会话与 CU 面板。"
          onRetry={() => void load()}
        />
      ) : null}

      {!error && !view && loading ? <p className="empty">正在读取 Context 状态…</p> : null}

      {view ? (
        <>
          <section className="context-goal">
            <div className="context-goal-main">
              <span className={`pill ${view.status}`}>{statusLabel(view.status)}</span>
              <span className="muted">
                rev {view.rev} · round {view.round}
              </span>
            </div>
            <p>{view.goal || '（后端未返回 goal 文本）'}</p>
          </section>

          <section className="counts">
            <div className="count">
              <span>{view.doneCount}</span>
              <label>已完成</label>
            </div>
            <div className="count">
              <span>{view.openCount}</span>
              <label>待办</label>
            </div>
            <div className="count">
              <span>{view.decisionCount}</span>
              <label>决策</label>
            </div>
            <div className="count">
              <span>{view.eventCount}</span>
              <label>事件</label>
            </div>
            <div className="count">
              <span>{view.archiveCount}</span>
              <label>归档</label>
            </div>
            <div className="count">
              <span>{view.readIds.length}</span>
              <label>已读</label>
            </div>
          </section>

          <div className="context-columns">
            <section className="context-block">
              <h3>待办（open）</h3>
              {view.open.length > 0 ? (
                <ul className="bullet-list">
                  {view.open.map((item, index) => (
                    <li key={`${index}-${item}`}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p className="empty">没有 open 明细（后端可能只返回 open_count）。</p>
              )}
            </section>

            <section className="context-block">
              <h3>决策（decisions）</h3>
              {view.decisions.length > 0 ? (
                <ul className="decision-list">
                  {view.decisions.map((decision, index) => (
                    <li key={`${decision.seq ?? index}`}>
                      <strong>{decision.choice}</strong>
                      {decision.rationale ? <span>{decision.rationale}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="empty">没有 decisions 明细（后端可能只返回 decision_count）。</p>
              )}
            </section>
          </div>

          <section className="context-block">
            <h3>压缩账本（ledger）</h3>
            {view.ledger.length > 0 ? (
              <ul className="ledger-list">
                {view.ledger.map((line, index) => (
                  <li key={`${index}-${line}`}>
                    <code>{line}</code>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="empty">账本为空，或后端未返回 ledger 字段。</p>
            )}
          </section>
        </>
      ) : null}
    </div>
  )
}
