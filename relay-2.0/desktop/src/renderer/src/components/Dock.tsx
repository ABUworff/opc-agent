import { useEffect, useMemo, useRef } from 'react'
import { resourceKey } from '../../../shared/protocol'
import { Ic } from './Icon'
import type { RelayCtx } from '../lib/types'
import { actorMeta, eventDetail, fmtTime, parallelClusters } from '../lib/format'
import { makeT } from '../lib/i18n'
import UsagePanel from './UsagePanel'

type Tab = 'timeline' | 'ledger' | 'packet' | 'usage'

const KEEP = new Set([
  'block.commit',
  'op.applied',
  'op.aborted',
  'task.suspend',
  'task.replan',
  'promote.emit',
  'promote.consumed',
  'llm.call',
  'export.done'
])

export default function Dock({
  ctx,
  open,
  tab,
  setTab,
  onClose
}: {
  ctx: RelayCtx
  open: boolean
  tab: Tab
  setTab: (t: Tab) => void
  onClose: () => void
}) {
  const { state } = ctx
  const L = makeT(ctx.prefs.lang)
  const ledgerRef = useRef<HTMLDivElement>(null)
  const clusters = useMemo(() => parallelClusters(state.events), [state.events])
  const total = Math.max(12000, state.now - state.startedAt + 2000)
  const pct = (t: number) => Math.min(100, Math.max(0, ((t - state.startedAt) / total) * 100))

  const lanes = useMemo(() => {
    const base = [
      { key: 'user', label: L('用户', 'User'), events: [] as { at: number; types: string[]; count: number }[] },
      ...state.tasks.map((t) => ({
        key: t.taskId,
        label: `${t.taskId} · ${L('主任务', 'Main')}`,
        events: [] as { at: number; types: string[]; count: number }[]
      }))
    ]
    for (const e of state.events) {
      if (!KEEP.has(e.type)) continue
      const laneKey = e.actor === 'user' ? 'user' : e.taskId ?? ''
      if (!laneKey) continue
      const lane = base.find((l) => l.key === laneKey)
      if (!lane) continue
      const bucket = Math.round(e.at / 200) * 200
      const found = lane.events.find((x) => x.at === bucket)
      if (found) {
        found.types.push(e.type)
        found.count += 1
      } else {
        lane.events.push({ at: bucket, types: [e.type], count: 1 })
      }
    }
    return base
  }, [state.events, state.tasks, ctx.prefs.lang])

  const ticks = useMemo(() => {
    const out: number[] = []
    for (let t = 0; t <= total; t += 4000) out.push(t)
    return out
  }, [total])

  useEffect(() => {
    if (!open || tab !== 'ledger') return
    const el = ledgerRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [open, tab, state.events.length])

  // 十-3.3：关闭的抽屉加 inert，避免 Tab 进入隐藏内容
  const drawerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = drawerRef.current as (HTMLDivElement & { inert?: boolean }) | null
    if (el) el.inert = !open
  }, [open])

  return (
    <div
      className={`drawer${open ? ' open' : ''}${tab === 'packet' ? ' compact' : ''}`}
      id="drawer"
      ref={drawerRef}
      aria-hidden={!open}
    >
      <div className="drawer-backdrop" id="drawerBackdrop" onClick={onClose} />
      <section className="dock" id="dock">
        <div className="dock-head">
          <div className="dock-tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'timeline'} className={`dock-tab${tab === 'timeline' ? ' active' : ''}`} data-tab="timeline" onClick={() => setTab('timeline')}>
              <Ic name="layers" />
              {L('双泳道回放', 'Two-lane replay')}<span className="pill" id="tlCount">{state.events.length}</span>
            </button>
            <button role="tab" aria-selected={tab === 'ledger'} className={`dock-tab${tab === 'ledger' ? ' active' : ''}`} data-tab="ledger" onClick={() => setTab('ledger')}>
              <Ic name="database" />
              {L('事件账本', 'Event ledger')}<span className="pill" id="lgCount">{state.events.length}</span>
            </button>
            <button role="tab" aria-selected={tab === 'packet'} className={`dock-tab${tab === 'packet' ? ' active' : ''}`} data-tab="packet" onClick={() => setTab('packet')}>
              <Ic name="send" />
              {L('交接包', 'Handoff packet')}<span className={`pill${state.packet ? ' hot' : ''}`} id="pkBadge">{state.packet ? '1' : '—'}</span>
            </button>
            <button role="tab" aria-selected={tab === 'usage'} className={`dock-tab${tab === 'usage' ? ' active' : ''}`} data-tab="usage" onClick={() => setTab('usage')}>
              <Ic name="activity" />
              {L('token 统计', 'Token usage')}<span className="pill">{state.usageStats.calls}</span>
            </button>
          </div>
          <div className="dock-meta" id="dockMeta">
            seq {state.events.length} · {clusters.length ? `${L('并行窗口', 'parallel windows')} ${clusters.length}` : L('无并行', 'no parallel')} · {L('丢弃', 'dropped')} {state.counters.dropped}
          </div>
          <button className="btn ghost icon-only" id="dockToggle" title={L('关闭', 'Close')} onClick={onClose}>
            <Ic name="x" />
          </button>
        </div>

        <div className="dock-body">
          <div className={`dock-panel${tab === 'timeline' ? ' active' : ''}`} data-panel="timeline">
            <div className="timeline" id="timeline">
              <div className="tl">
                <div className="tl-labels">
                  <div className="tl-corner">{L('作者 / 时间', 'Author / time')}</div>
                  {lanes.map((l) => (
                    <div className="lane-label" data-lane={l.key} key={l.key}>
                      <span className="dot" />
                      {l.label}
                    </div>
                  ))}
                  <div className="tl-foot-label">
                    <Ic name="git-branch" />
                    {clusters.length ? `${L('并行窗口', 'parallel windows')} ${clusters.length}` : L('无并行', 'no parallel')}
                  </div>
                </div>
                <div className="tl-plot">
                  <div className="tl-ruler">
                    {ticks.map((t) => (
                      <span className="tl-tick" style={{ left: `${pct(state.startedAt + t)}%` }} key={t}>
                        <i />
                        <b>+{t / 1000}s</b>
                      </span>
                    ))}
                  </div>
                  {lanes.map((l) => (
                    <div className="tl-lane" data-lane={l.key} key={l.key}>
                      {l.events.map((ev) => {
                        const main = ev.types[0]
                        const label = `${ev.types.slice(0, 3).join(' / ')}${ev.types.length > 3 ? ' …' : ''}`
                        return (
                          <span
                            className="mk"
                            data-type={main.replace(/\./g, '-')}
                            data-lane={l.key}
                            style={{ left: `${pct(ev.at)}%` }}
                            title={label}
                            key={`${l.key}-${ev.at}`}
                          >
                            {ev.count > 1 && <b>{ev.count}</b>}
                          </span>
                        )
                      })}
                    </div>
                  ))}
                  <div className="tl-foot">{L('同一时间窗内不同作者的提交会重叠出现', 'Commits from different authors overlap within the same window')} · {L('时钟', 'clock')} {((state.now - state.startedAt) / 1000).toFixed(1)}s</div>
                  {clusters.map((c) => (
                    <div className="tl-band" style={{ left: `${pct(c.at)}%` }} key={c.at}>
                      <span>并行</span>
                    </div>
                  ))}
                  <div className="tl-playhead" style={{ left: `${pct(state.now)}%` }}>
                    <i />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className={`dock-panel${tab === 'ledger' ? ' active' : ''}`} data-panel="ledger">
            <div className="ledger-wrap" id="ledgerScroll" ref={ledgerRef}>
              <table className="ledger">
                <thead>
                  <tr>
                    <th>seq</th>
                    <th>t</th>
                    <th>type</th>
                    <th>actor</th>
                    <th>resource</th>
                    <th>payload / 摘要</th>
                  </tr>
                </thead>
                <tbody id="ledgerBody">
                  {state.events.map((e) => {
                    const meta = actorMeta(e.actor)
                    return (
                      <tr key={e.seq}>
                        <td className="seq">{String(e.seq).padStart(3, '0')}</td>
                        <td className="t">{fmtTime(e.at, state.startedAt)}</td>
                        <td>
                          <span className="ev" data-type={e.type.replace(/\./g, '-')}>{e.type}</span>
                        </td>
                        <td>
                          <span className="actor" data-tone={meta.tone}>{meta.label}</span>
                        </td>
                        <td className="res">{e.resource ? resourceKey(e.resource) : '—'}</td>
                        <td className="detail-cell">{eventDetail(e)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div className={`dock-panel${tab === 'packet' ? ' active' : ''}`} data-panel="packet">
            <div className="packet" id="packet">
              {!state.packet ? (
                <div className="packet-empty">
                  <div className="pe-icon">
                    <Ic name="send" />
                  </div>
                  <h3>尚未发生交接</h3>
                  <p>
                    在 S4 接管浏览器，选中定价表并点「交出」，这里会出现结构化的 PromotePacket：before / after、authority、
                    preserve、permissions、resume.cursor。
                  </p>
                  <span className="pe-step">
                    当前进度：{state.scenario[state.step]?.id} · {state.scenario[state.step]?.title}
                  </span>
                </div>
              ) : (
                (() => {
                  const p = state.packet
                  return (
                    <div className="pk">
                      <div className="pk-head">
                        <div className="pk-id">
                          <code>{p.promoteId}</code>
                          <span className="chip" data-tone="agent">directive · {p.directive}</span>
                          <span className="chip" data-tone="user">
                            {p.intent.label} · {Math.round(p.intent.confidence * 100)}%
                          </span>
                          <span className="chip">trigger · {p.trigger}</span>
                        </div>
                        <div className="pk-sub">
                          resource <code>{resourceKey(p.resource)}</code> · promotedBy user · at {fmtTime(p.at, state.startedAt)}
                        </div>
                      </div>
                      <div className="pk-grid">
                        <div className="pk-field">
                          <label>before → after</label>
                          <b>rev {p.before.rev} → {p.after.rev}</b>
                          <code>{p.before.hash} → {p.after.hash}</code>
                        </div>
                        <div className="pk-field">
                          <label>authority</label>
                          <b>rev {p.authority.rev}</b>
                          <code>{p.authority.hash}</code>
                        </div>
                        <div className="pk-field">
                          <label>permissions</label>
                          <b>mayWrite: {p.permissions.mayWrite.join(', ')}</b>
                          <span>
                            mayNavigate={String(p.permissions.mayNavigate)} · maxUnits={p.permissions.maxUnitsPerApply}
                          </span>
                        </div>
                        <div className="pk-field">
                          <label>resume.cursor</label>
                          <b className="mono small">{p.resume.cursor.url}</b>
                          <span>{p.resume.fromStepId}</span>
                        </div>
                      </div>
                      <div className="pk-cols">
                        <div>
                          <h4><Ic name="activity" />用户做了什么</h4>
                          <ul className="pk-list">
                            {p.actions.map((a, i) => (
                              <li key={i}>
                                <span className="pk-tag">{a.type}</span>
                                <span>{'url' in a ? a.url : 'text' in a ? a.text : 'target' in a ? a.target : ''}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                        <div>
                          <h4><Ic name="lock" />必须保留</h4>
                          <ul className="pk-list">
                            {p.preserve.map((r, i) => (
                              <li key={i}>
                                <span className="pk-tag" data-tone="danger">{r.strength}</span>
                                <span>{r.note}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                        <div>
                          <h4><Ic name="file-text" />证据</h4>
                          <ul className="pk-list">
                            <li><span className="pk-tag">textDigest</span><span>{p.evidence.textDigest}</span></li>
                            <li><span className="pk-tag">domDigest</span><code>{p.evidence.domDigest ?? '—'}</code></li>
                            <li><span className="pk-tag">screenshot</span><code>{p.evidence.screenshotRef ?? '—'}</code></li>
                          </ul>
                        </div>
                      </div>
                      <details className="pk-raw">
                        <summary>查看原始 JSON（Agent 读的是这些字段，不是聊天文本）</summary>
                        <pre>{JSON.stringify(p, null, 2)}</pre>
                      </details>
                    </div>
                  )
                })()
              )}
            </div>
          </div>

          <div className={`dock-panel${tab === 'usage' ? ' active' : ''}`} data-panel="usage">
            <UsagePanel ctx={ctx} />
          </div>
        </div>
      </section>
    </div>
  )
}
