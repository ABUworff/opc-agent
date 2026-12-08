import { useEffect, useMemo, useState } from 'react'
import { Ic } from './Icon'
import type { RelayCtx } from '../lib/types'
import type { Lang } from '../lib/prefs'
import { makeT } from '../lib/i18n'

type Range = 1 | 7 | 30

const pad2 = (n: number): string => String(n).padStart(2, '0')

const fmtNum = (n: number): string => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : n.toLocaleString('en-US'))

const fmtDuration = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return `${total}s`
  const m = Math.floor(total / 60)
  if (m < 60) return `${m}m ${total % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

const dayKey = (at: number): string => {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

type Bucket = { label: string; value: number }

/** 参考图 4 的细线趋势图：底部分桶，没有数据时是一条贴底的线 */
function Trend({ buckets, tone }: { buckets: Bucket[]; tone: 'green' | 'amber' }) {
  const max = Math.max(1, ...buckets.map((b) => b.value))
  const n = buckets.length
  const pts = buckets.map((b, i) => ({
    x: n <= 1 ? 0 : (i / (n - 1)) * 100,
    y: 100 - (b.value / max) * 86
  }))
  const shape = `0,100 ${pts.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ')} 100,100`
  return (
    <svg className={`lg-trend is-${tone}`} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      {[22, 44, 66, 88].map((y) => (
        <line key={y} x1="0" y1={y} x2="100" y2={y} className="lg-trend-grid" vectorEffect="non-scaling-stroke" />
      ))}
      <polygon points={shape} className="lg-trend-area" />
      <polyline points={shape} className="lg-trend-line" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

/** 账本记录：深色观测仪表盘（消息 / 平台排名 / AI 模型用量） */
export default function LedgerPage({
  ctx,
  lang,
  railCollapsed,
  onClose
}: {
  ctx: RelayCtx
  lang: Lang
  railCollapsed: boolean
  onClose: () => void
}) {
  const L = makeT(lang)
  const { state } = ctx
  const [range, setRange] = useState<Range>(1)
  const now = state.now || Date.now()
  const events = state.events
  const usage = state.usageStats

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const scoped = useMemo(() => events.filter((e) => e.at >= now - range * 86400000), [events, now, range])

  const stats = useMemo(() => {
    const today = events.filter((e) => dayKey(e.at) === dayKey(now)).length
    const commits = events.filter((e) => e.type === 'block.commit').length
    const loggedTokens = events
      .filter((e) => e.type === 'llm.call')
      .reduce((sum, e) => sum + Number((e.payload as Record<string, unknown>).promptTokens ?? 0) + Number((e.payload as Record<string, unknown>).completionTokens ?? 0), 0)
    const tokens = Math.max(usage.promptTokens + usage.completionTokens, loggedTokens)
    return [
      { icon: 'database', label: L('消息总数', 'Messages'), value: fmtNum(events.length), unit: '' },
      { icon: 'clock', label: L('今日新增', 'Today'), value: fmtNum(today), unit: '' },
      { icon: 'zap', label: L('Token 总量', 'Tokens'), value: fmtNum(tokens), unit: '' },
      { icon: 'file-text', label: L('写入块', 'Writes'), value: fmtNum(commits), unit: '' },
      { icon: 'layers', label: L('任务数', 'Tasks'), value: String(state.tasks.length), unit: '' },
      { icon: 'activity', label: L('运行时长', 'Uptime'), value: fmtDuration(now - (state.startedAt || now)), unit: '' }
    ]
  }, [events, usage.promptTokens, usage.completionTokens, state.tasks.length, state.startedAt, now, L])

  /** 1 天按小时分桶，1 周 / 1 月按天分桶 */
  const buckets = useMemo(() => {
    const out: Bucket[] = []
    if (range === 1) {
      const base = new Date(now)
      base.setMinutes(0, 0, 0)
      for (let i = 23; i >= 0; i -= 1) {
        const from = base.getTime() - i * 3600000
        const to = from + 3600000
        out.push({
          label: `${pad2(new Date(from).getHours())}:00`,
          value: scoped.filter((e) => e.at >= from && e.at < to).length
        })
      }
      return out
    }
    const base = new Date(now)
    base.setHours(0, 0, 0, 0)
    for (let i = range - 1; i >= 0; i -= 1) {
      const from = base.getTime() - i * 86400000
      const to = from + 86400000
      const d = new Date(from)
      out.push({
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        value: scoped.filter((e) => e.at >= from && e.at < to).length
      })
    }
    return out
  }, [scoped, now, range])

  const llmCalls = useMemo(() => scoped.filter((e) => e.type === 'llm.call'), [scoped])

  const llmBuckets = useMemo(() => {
    const base = new Date(now)
    if (range === 1) {
      base.setMinutes(0, 0, 0)
      return Array.from({ length: 24 }, (_, idx) => {
        const from = base.getTime() - (23 - idx) * 3600000
        const to = from + 3600000
        return {
          label: `${pad2(new Date(from).getHours())}:00`,
          value: llmCalls.filter((e) => e.at >= from && e.at < to).length
        }
      })
    }
    base.setHours(0, 0, 0, 0)
    return Array.from({ length: range }, (_, idx) => {
      const from = base.getTime() - (range - 1 - idx) * 86400000
      const to = from + 86400000
      const d = new Date(from)
      return {
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        value: llmCalls.filter((e) => e.at >= from && e.at < to).length
      }
    })
  }, [llmCalls, now, range])

  const ranks = useMemo(() => {
    const map = new Map<string, number>()
    for (const e of scoped) {
      const who = e.actor === 'user' ? L('你', 'You') : e.actor.startsWith('agent') ? 'Agent' : e.actor.startsWith('tool') ? L('工具', 'Tools') : e.actor
      map.set(who, (map.get(who) ?? 0) + 1)
    }
    return [...map.entries()].map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value)
  }, [scoped, L])

  const modelRank = useMemo(() => {
    const map = new Map<string, { calls: number; tokens: number }>()
    for (const e of llmCalls) {
      const p = e.payload as Record<string, unknown>
      const model = String(p.model ?? 'unknown')
      const tokens = Number(p.promptTokens ?? 0) + Number(p.completionTokens ?? 0)
      const cur = map.get(model) ?? { calls: 0, tokens: 0 }
      cur.calls += 1
      cur.tokens += tokens
      map.set(model, cur)
    }
    return [...map.entries()].map(([model, v]) => ({ model, ...v })).sort((a, b) => b.tokens - a.tokens)
  }, [llmCalls])

  const scopedTokens = modelRank.reduce((sum, m) => sum + m.tokens, 0)
  const scopedCompletion = llmCalls.reduce((sum, e) => sum + Number((e.payload as Record<string, unknown>).completionTokens ?? 0), 0)
  const sessionTokens = usage.promptTokens + usage.completionTokens
  const totalTokens = Math.max(sessionTokens, scopedTokens)
  const callCount = usage.calls || llmCalls.length
  const avgOutput = callCount ? Math.round((usage.completionTokens || scopedCompletion) / callCount) : 0
  const ttft = llmCalls.length
    ? Math.round(
        llmCalls.reduce((sum, e) => sum + Number((e.payload as Record<string, unknown>).ttftMs ?? 0), 0) /
          Math.max(1, llmCalls.filter((e) => Number((e.payload as Record<string, unknown>).ttftMs ?? 0) > 0).length)
      )
    : usage.avgTtftMs

  const axisEvery = Math.max(1, Math.ceil(buckets.length / 6))

  return (
    <aside className={`lg-page${railCollapsed ? ' is-rail-collapsed' : ''}`}>
      <header className="lg-head">
        <button className="lg-back" onClick={onClose} title={L('返回', 'Back')}>
          <Ic name="chevron-left" />
        </button>
        <div className="lg-title">
          <h2>{L('账本记录', 'Ledger')}</h2>
          <p>{L('会话消息、工具调用与模型用量', 'Messages, tool calls and model usage')}</p>
        </div>
        <div className="lg-head-actions">
          <div className="lg-range">
            {([1, 7, 30] as Range[]).map((r) => (
              <button key={r} data-on={range === r ? 1 : undefined} onClick={() => setRange(r)}>
                {r === 1 ? L('1 天', '1d') : r === 7 ? L('1 周', '7d') : L('1 月', '30d')}
              </button>
            ))}
          </div>
          <button className="lg-close" onClick={onClose} title={L('关闭', 'Close')}>
            <Ic name="x" />
          </button>
        </div>
      </header>

      <div className="lg-scroll">
        <div className="lg-stats">
          {stats.map((s) => (
            <div className="lg-stat" key={s.label}>
              <div className="lg-stat-head">
                <span>{s.label}</span>
                <Ic name={s.icon} />
              </div>
              <div className="lg-stat-value">{s.value}</div>
            </div>
          ))}
        </div>

        <section className="lg-sec">
          <div className="lg-sec-head">
            <h3>{L('消息', 'Messages')}</h3>
            <span className="lg-latest">
              {L('最近范围', 'Recent')} · {fmtNum(scoped.length)}
            </span>
          </div>
          <div className="lg-grid2">
            <div className="lg-card">
              <div className="lg-card-head">
                <b>{L('消息趋势', 'Message trend')}</b>
                <span>{L('全部平台', 'All platforms')}</span>
              </div>
              <div className="lg-chart">
                <Trend buckets={buckets} tone="green" />
                {!scoped.length && <div className="lg-chart-empty">{L('当前没有平台消息数据', 'No platform messages yet')}</div>}
              </div>
              <div className="lg-axis">
                {buckets.map((b, i) =>
                  i % axisEvery === 0 ? (
                    <span key={`${b.label}-axis`} style={{ left: `${(i / Math.max(1, buckets.length - 1)) * 100}%` }}>
                      {b.label}
                    </span>
                  ) : null
                )}
              </div>
            </div>
            <div className="lg-card">
              <div className="lg-card-head">
                <b>{L('平台消息排名', 'Platform ranking')}</b>
              </div>
              {ranks.length ? (
                <ul className="lg-ranks">
                  {ranks.map((r) => (
                    <li key={r.name}>
                      <span className="lg-rank-name">{r.name}</span>
                      <i className="lg-rank-bar">
                        <em style={{ width: `${(r.value / Math.max(1, ranks[0].value)) * 100}%` }} />
                      </i>
                      <b>{fmtNum(r.value)}</b>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="lg-empty">{L('当前没有平台消息数据', 'No platform messages yet')}</div>
              )}
            </div>
          </div>
        </section>

        <section className="lg-sec">
          <div className="lg-sec-head">
            <h3>{L('AI 模型', 'AI models')}</h3>
          </div>
          <div className="lg-grid2">
            <div className="lg-card">
              <div className="lg-card-head">
                <b>{L('模型调用趋势', 'Model calls')}</b>
                <span>{L('本会话累计', 'This session')}</span>
              </div>
              <div className="lg-chart">
                <Trend buckets={llmBuckets} tone="amber" />
                {!llmCalls.length && <div className="lg-chart-empty">{L('当前没有模型调用数据', 'No model calls yet')}</div>}
              </div>
              <div className="lg-axis">
                {llmBuckets.map((b, i) =>
                  i % axisEvery === 0 ? (
                    <span key={`${b.label}-llm-axis`} style={{ left: `${(i / Math.max(1, llmBuckets.length - 1)) * 100}%` }}>
                      {b.label}
                    </span>
                  ) : null
                )}
              </div>
            </div>
            <div className="lg-col">
              <div className="lg-card">
                <div className="lg-card-head">
                  <b>{L('大模型调用总量', 'Token usage')}</b>
                </div>
                <div className="lg-big">
                  <b>{fmtNum(totalTokens)}</b>
                  <span>Tokens</span>
                </div>
                <p className="lg-muted">{L('本会话累计 · 不含缓存', 'Session total · cache excluded')}</p>
                <dl className="lg-kv">
                  <div>
                    <dt>{L('平均首字延迟', 'Avg TTFT')}</dt>
                    <dd>{ttft ? `${ttft} ms` : '—'}</dd>
                  </div>
                  <div>
                    <dt>{L('缓存命中率', 'Cache hit')}</dt>
                    <dd>{usage.cacheHitRate ? `${(usage.cacheHitRate * 100).toFixed(1)}%` : '—'}</dd>
                  </div>
                  <div>
                    <dt>{L('调用次数', 'Calls')}</dt>
                    <dd>{callCount || '—'}</dd>
                  </div>
                  <div>
                    <dt>{L('平均每次输出', 'Avg output')}</dt>
                    <dd>{avgOutput ? fmtNum(avgOutput) : '—'}</dd>
                  </div>
                </dl>
              </div>
              <div className="lg-card">
                <div className="lg-card-head">
                  <b>{L('模型调用排名', 'Model ranking')}</b>
                </div>
                {modelRank.length ? (
                  <ul className="lg-ranks">
                    {modelRank.slice(0, 5).map((m) => (
                      <li key={m.model}>
                        <span className="lg-rank-name" title={m.model}>
                          {m.model}
                        </span>
                        <i className="lg-rank-bar is-llm">
                          <em style={{ width: `${(m.tokens / Math.max(1, modelRank[0].tokens)) * 100}%` }} />
                        </i>
                        <b>{fmtNum(m.calls)}</b>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="lg-empty">{L(`最近 ${range} 天没有模型调用数据`, 'No model calls in this range')}</div>
                )}
              </div>
            </div>
          </div>
        </section>

        <section className="lg-sec">
          <div className="lg-card">
            <div className="lg-card-head">
              <b>{L(`最近 ${range} 天模型用量 Top 10`, 'Model usage Top 10')}</b>
              <span>{fmtNum(scopedTokens)} Tokens</span>
            </div>
            {modelRank.length ? (
              <table className="lg-table">
                <thead>
                  <tr>
                    <th style={{ width: 56 }}>{L('排名', 'Rank')}</th>
                    <th>{L('模型', 'Model')}</th>
                    <th style={{ width: 110 }}>{L('调用次数', 'Calls')}</th>
                    <th style={{ width: 130 }}>{L('Tokens', 'Tokens')}</th>
                    <th style={{ width: 90 }}>{L('占比', 'Share')}</th>
                  </tr>
                </thead>
                <tbody>
                  {modelRank.slice(0, 10).map((m, i) => (
                    <tr key={m.model}>
                      <td>{i + 1}</td>
                      <td className="lg-model-cell">{m.model}</td>
                      <td>{fmtNum(m.calls)}</td>
                      <td>{fmtNum(m.tokens)}</td>
                      <td>{scopedTokens ? `${((m.tokens / scopedTokens) * 100).toFixed(1)}%` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="lg-empty">{L(`最近 ${range} 天没有模型用量数据`, 'No model usage in this range')}</div>
            )}
          </div>
        </section>
      </div>
    </aside>
  )
}
