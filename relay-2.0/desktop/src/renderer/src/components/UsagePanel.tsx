import { useMemo } from 'react'
import { Ic } from './Icon'
import type { RelayCtx } from '../lib/types'
import { makeT } from '../lib/i18n'

const fmt = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n))

type Row = {
  at: number
  model: string
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  ttftMs: number
}

/** 七-2：token 统计日志（按模型分组 + 逐次调用 + CSV 导出 + 真实缓存实测） */
export default function UsagePanel({ ctx }: { ctx: RelayCtx }) {
  const { state, act, pushToast } = ctx
  const L = makeT(ctx.prefs.lang)
  const stats = state.usageStats
  const rows = useMemo<Row[]>(
    () =>
      state.events
        .filter((e) => e.type === 'usage.log')
        .map((e) => ({
          at: e.at,
          model: String(e.payload.model ?? '—'),
          promptTokens: Number(e.payload.promptTokens ?? 0),
          completionTokens: Number(e.payload.completionTokens ?? 0),
          cacheReadTokens: Number(e.payload.cacheReadTokens ?? 0),
          cacheWriteTokens: Number(e.payload.cacheWriteTokens ?? 0),
          ttftMs: Number(e.payload.ttftMs ?? 0)
        }))
        .reverse(),
    [state.events]
  )

  const hitPct = (stats.cacheHitRate * 100).toFixed(2)
  const ctxPct = stats.contextLength > 0 ? Math.min(100, (stats.contextUsed / stats.contextLength) * 100) : 0

  return (
    <div className="usage-panel">
      <div className="usage-summary">
        <div className="us-card">
          <label>{L('总调用', 'Calls')}</label>
          <b>{stats.calls}</b>
          <span>{L('次', 'times')}</span>
        </div>
        <div className="us-card">
          <label>{L('总 token', 'Total tokens')}</label>
          <b>{fmt(stats.promptTokens + stats.completionTokens)}</b>
          <span>
            in {fmt(stats.promptTokens)} / out {fmt(stats.completionTokens)}
          </span>
        </div>
        <div className="us-card" data-tone={stats.cacheHitRate >= 0.99 ? 'ok' : stats.cacheHitRate > 0 ? 'warn' : 'idle'}>
          <label>{L('缓存命中率', 'Cache hit rate')}</label>
          <b>{hitPct}%</b>
          <span>{stats.measured ? `cache read ${fmt(stats.cacheReadTokens)}` : L('服务端未返回 cache 字段', 'Provider returned no cache fields')}</span>
        </div>
        <div className="us-card">
          <label>{L('平均 TTFT', 'Avg TTFT')}</label>
          <b>{stats.avgTtftMs ? `${stats.avgTtftMs}ms` : '—'}</b>
          <span>{stats.avgTtftMs ? L('流式首字实测', 'measured first token') : L('暂无流式样本', 'no streaming sample')}</span>
        </div>
        <div className="us-card">
          <label>{L('上下文用量', 'Context usage')}</label>
          <b>{ctxPct.toFixed(1)}%</b>
          <span>
            {fmt(stats.contextUsed)} / {fmt(stats.contextLength)}
          </span>
        </div>
      </div>

      <div className="usage-actions">
        <button className="btn" onClick={() => void act({ type: 'usage:export' })}>
          <Ic name="download" />
          {L('导出 CSV', 'Export CSV')}
        </button>
        <button
          className="btn btn-primary"
          onClick={() =>
            void act({ type: 'cache:probe', rounds: 20 }).then((res) => {
              if (res?.message) pushToast(res.message, res.ok ? 'success' : 'warn')
            })
          }
          title={L('用已配置的真实 Key 连发 20 轮相同静态层，测缓存命中与 TTFT', 'Send 20 rounds with the same static layer to measure cache hits and TTFT')}
        >
          <Ic name="activity" />
          {L('真实缓存实测', 'Live cache probe')}
        </button>
        <span className="usage-note">
          {stats.measured ? L('数据来自服务商 usage 字段', 'Values come from provider usage fields') : L('尚未获得服务商 cache 字段；measured=false 不可当成绩', 'No cache fields yet; measured=false is not a result')}
        </span>
      </div>

      {!!stats.byModel.length && (
        <div className="usage-models">
          <div className="usage-head">{L('按模型', 'By model')}</div>
          <table className="usage-table">
            <thead>
              <tr>
                <th>model</th>
                <th>calls</th>
                <th>prompt</th>
                <th>completion</th>
                <th>cache read</th>
                <th>cache write</th>
                <th>avg TTFT</th>
              </tr>
            </thead>
            <tbody>
              {stats.byModel.map((m) => (
                <tr key={m.model}>
                  <td className="mono">{m.model}</td>
                  <td>{m.calls}</td>
                  <td>{fmt(m.promptTokens)}</td>
                  <td>{fmt(m.completionTokens)}</td>
                  <td>{fmt(m.cacheReadTokens)}</td>
                  <td>{fmt(m.cacheWriteTokens)}</td>
                  <td>{m.avgTtftMs ? `${m.avgTtftMs}ms` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="usage-log">
        <div className="usage-head">{L('逐次调用（新 → 旧）', 'Per-call log (new → old)')}</div>
        {rows.length ? (
          <table className="usage-table">
            <thead>
              <tr>
                <th>#</th>
                <th>t</th>
                <th>model</th>
                <th>prompt</th>
                <th>completion</th>
                <th>cache read</th>
                <th>cache write</th>
                <th>ttft</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 200).map((r, i) => (
                <tr key={`${r.at}-${i}`}>
                  <td className="seq">{String(rows.length - i).padStart(3, '0')}</td>
                  <td>{new Date(r.at).toLocaleTimeString('zh-CN', { hour12: false })}</td>
                  <td className="mono">{r.model}</td>
                  <td>{r.promptTokens}</td>
                  <td>{r.completionTokens}</td>
                  <td>{r.cacheReadTokens}</td>
                  <td>{r.cacheWriteTokens}</td>
                  <td>{r.ttftMs ? `${r.ttftMs}ms` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="usage-empty">{L('还没有模型调用；跑一次任务后这里会逐条出现 prompt / completion / cache / TTFT。', 'No model calls yet. Run a task and prompt / completion / cache / TTFT will appear here.')}</div>
        )}
      </div>
    </div>
  )
}
