import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { Ic } from './Icon'
import type { RelayCtx } from '../lib/types'
import type { Lang } from '../lib/prefs'
import { makeT } from '../lib/i18n'
import type { MemoryFactView } from '../../../shared/protocol'

type View = 'nebula' | 'browse'

const agoText = (at: number, now: number, lang: Lang): string => {
  const diff = Math.max(0, now - at)
  const m = Math.floor(diff / 60000)
  if (m < 1) return lang === 'en' ? 'just now' : '刚刚'
  if (m < 60) return lang === 'en' ? `${m}m ago` : `${m} 分钟前`
  const h = Math.floor(m / 60)
  if (h < 24) return lang === 'en' ? `${h}h ago` : `${h} 小时前`
  return lang === 'en' ? `${Math.floor(h / 24)}d ago` : `${Math.floor(h / 24)} 天前`
}

const snippet = (text: string, max = 28): string => (text.length > max ? `${text.slice(0, max)}…` : text)

/** 固定种子的伪随机：星云每次重建形状一致 */
const seeded = (seed: number) => {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type ZoneId = 'preference' | 'work' | 'session' | 'other'

const ZONE_META: { id: ZoneId; zh: string; en: string; color: string; rgb: string; line: string }[] = [
  { id: 'preference', zh: '偏好与习惯', en: 'Preferences', color: '#7ee0ae', rgb: '126,224,174', line: 'rgba(126,224,174,0.18)' },
  { id: 'work', zh: '工作与项目', en: 'Work & projects', color: '#ffcf7c', rgb: '255,207,124', line: 'rgba(255,207,124,0.18)' },
  { id: 'session', zh: '会话上下文', en: 'Session context', color: '#8fd0ff', rgb: '143,208,255', line: 'rgba(143,208,255,0.18)' },
  { id: 'other', zh: '其他记忆', en: 'Other', color: '#c9a7ff', rgb: '201,167,255', line: 'rgba(201,167,255,0.18)' }
]

/** 按记忆内容归到区块；归类只影响展示，不改动记忆本身 */
const zoneOf = (text: string): ZoneId => {
  if (/偏好|习惯|倾向|喜欢|风格|主题|字体|深色|浅色|prefer|habit|style|theme|dark|light/i.test(text)) return 'preference'
  if (/项目|任务|需求|代码|开发|部署|文档|表格|仓库|project|task|code|build|deploy|repo/i.test(text)) return 'work'
  if (/会话|聊天|对话|上次|之前|session|chat|conversation/i.test(text)) return 'session'
  return 'other'
}

type Zone = {
  id: ZoneId
  title: string
  color: string
  rgb: string
  line: string
  x: number
  y: number
  w: number
  h: number
  count: number
}

type FactNode = { x: number; y: number; fx: number; fy: number; index: number; zone: number }

const roundRectPath = (c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void => {
  c.beginPath()
  c.moveTo(x + r, y)
  c.arcTo(x + w, y, x + w, y + h, r)
  c.arcTo(x + w, y + h, x, y + h, r)
  c.arcTo(x, y + h, x, y, r)
  c.arcTo(x, y, x + w, y, r)
  c.closePath()
}

/** 首页：点阵星云；每条长期记忆是一颗可点击的亮星 */
function Nebula({ facts, lang, onPick }: { facts: MemoryFactView[]; lang: Lang; onPick: (index: number) => void }) {
  const L = makeT(lang)
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const hoverRef = useRef<{ i: number; x: number; y: number } | null>(null)
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null)
  const nodesRef = useRef<FactNode[]>([])
  const sig = facts.map((f) => `${f.createdAt}:${f.content}`).join('|')

  useEffect(() => {
    const canvas = canvasRef.current
    const wrap = wrapRef.current
    if (!canvas || !wrap) return
    const c = canvas.getContext('2d')
    if (!c) return

    let w = 0
    let h = 0
    let dpr = 1
    let raf = 0
    let t0 = 0
    let zones: Zone[] = []
    let stars: { x: number; y: number; r: number; a: number; t: number }[] = []
    const hub = { x: 0, y: 0, r: 26 }
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

    const build = (): void => {
      w = Math.max(1, wrap.clientWidth)
      h = Math.max(1, wrap.clientHeight)
      dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      canvas.style.width = `${w}px`
      canvas.style.height = `${h}px`

      const pad = 18
      // 顶部留出说明文字，中央留出核心与折线箭头的走线空间
      const top = 54
      const gapX = Math.max(150, w * 0.2)
      const gapY = Math.max(110, h * 0.22)
      const zw = Math.max(120, (w - pad * 2 - gapX) / 2)
      const zh = Math.max(110, (h - top - pad - gapY) / 2)
      zones = ZONE_META.map((meta, idx) => ({
        ...meta,
        title: lang === 'en' ? meta.en : meta.zh,
        x: pad + (idx % 2) * (zw + gapX),
        y: top + Math.floor(idx / 2) * (zh + gapY),
        w: zw,
        h: zh,
        count: 0
      }))
      hub.x = w / 2
      hub.y = h / 2
      hub.r = Math.max(22, Math.min(32, Math.min(w, h) * 0.05))

      const rand = seeded(20261127)
      stars = []
      for (const z of zones) {
        const count = Math.min(320, Math.round((z.w * z.h) / 2100))
        for (let i = 0; i < count; i += 1) {
          stars.push({
            x: z.x + 10 + rand() * Math.max(1, z.w - 20),
            y: z.y + 40 + rand() * Math.max(1, z.h - 50),
            r: 0.5 + rand() * 1.1,
            a: 0.1 + rand() * 0.5,
            t: rand() * Math.PI * 2
          })
        }
      }

      const grouped = new Map<ZoneId, number[]>()
      facts.forEach((f, i) => {
        const id = zoneOf(f.content)
        const arr = grouped.get(id) ?? []
        arr.push(i)
        grouped.set(id, arr)
      })

      const nodes: FactNode[] = []
      zones.forEach((z, zi) => {
        const list = grouped.get(z.id) ?? []
        z.count = list.length
        if (!list.length) return
        const cols = Math.max(1, Math.ceil(Math.sqrt(list.length)))
        const rows = Math.max(1, Math.ceil(list.length / cols))
        const innerW = Math.max(20, z.w - 48)
        const innerH = Math.max(20, z.h - 78)
        list.forEach((index, k) => {
          const col = k % cols
          const row = Math.floor(k / cols)
          const x = z.x + 24 + ((col + 0.5) / cols) * innerW + (rand() - 0.5) * Math.min(26, (innerW / cols) * 0.4)
          const y = z.y + 48 + ((row + 0.5) / rows) * innerH + (rand() - 0.5) * Math.min(22, (innerH / rows) * 0.4)
          nodes.push({ x, y, fx: x, fy: y, index, zone: zi })
        })
      })
      nodesRef.current = nodes
    }

    /** 折线箭头：从核心水平出发，再竖直指到区块边缘 */
    const drawArrow = (tx: number, ty: number, up: boolean): void => {
      c.beginPath()
      c.moveTo(hub.x, hub.y)
      c.lineTo(tx, hub.y)
      c.lineTo(tx, ty)
      c.strokeStyle = 'rgba(126, 240, 184, 0.28)'
      c.lineWidth = 1.1
      c.stroke()
      const dir = up ? -1 : 1
      c.beginPath()
      c.moveTo(tx, ty)
      c.lineTo(tx - 4, ty - dir * 8)
      c.lineTo(tx + 4, ty - dir * 8)
      c.closePath()
      c.fillStyle = 'rgba(126, 240, 184, 0.55)'
      c.fill()
    }

    const draw = (time: number): void => {
      if (!t0) t0 = time
      const elapsed = (time - t0) / 1000
      c.setTransform(dpr, 0, 0, dpr, 0, 0)
      c.clearRect(0, 0, w, h)

      const bg = c.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.62)
      bg.addColorStop(0, 'rgba(22, 70, 50, 0.42)')
      bg.addColorStop(0.45, 'rgba(8, 28, 21, 0.22)')
      bg.addColorStop(1, 'rgba(4, 10, 8, 0)')
      c.fillStyle = bg
      c.fillRect(0, 0, w, h)

      // 区块底板 + 标题
      zones.forEach((z) => {
        roundRectPath(c, z.x, z.y, z.w, z.h, 16)
        c.fillStyle = 'rgba(255, 255, 255, 0.018)'
        c.fill()
        c.setLineDash([5, 6])
        c.strokeStyle = z.line
        c.lineWidth = 1
        c.stroke()
        c.setLineDash([])

        c.beginPath()
        c.fillStyle = z.color
        c.arc(z.x + 18, z.y + 20, 3, 0, Math.PI * 2)
        c.fill()

        c.textAlign = 'left'
        c.textBaseline = 'middle'
        c.fillStyle = '#d7ece1'
        c.font = '600 12px "Segoe UI", "Microsoft YaHei", sans-serif'
        c.fillText(z.title, z.x + 27, z.y + 20)
        c.textAlign = 'right'
        c.fillStyle = '#6f857a'
        c.font = '10px "Cascadia Code", Consolas, monospace'
        c.fillText(String(z.count), z.x + z.w - 16, z.y + 20)

        c.strokeStyle = 'rgba(255, 255, 255, 0.05)'
        c.beginPath()
        c.moveTo(z.x + 14, z.y + 34)
        c.lineTo(z.x + z.w - 14, z.y + 34)
        c.stroke()
      })

      // 区块内星点
      for (const s of stars) {
        const tw = 0.72 + 0.28 * Math.sin(elapsed * 1.6 + s.t)
        c.beginPath()
        c.fillStyle = `rgba(170, 240, 206, ${(s.a * tw).toFixed(3)})`
        c.arc(s.x, s.y, s.r, 0, Math.PI * 2)
        c.fill()
      }

      // 折线箭头：核心 → 四个区块
      zones.forEach((z, idx) => {
        const left = idx % 2 === 0
        const topRow = idx < 2
        const tx = topRow ? (left ? z.x + z.w - 56 : z.x + 56) : left ? z.x + z.w - 132 : z.x + 132
        const ty = topRow ? z.y + z.h + 12 : z.y - 12
        drawArrow(tx, ty, topRow)
      })

      // 核心光晕 + 圆盘
      const core = c.createRadialGradient(hub.x, hub.y, 0, hub.x, hub.y, hub.r * 2.8)
      core.addColorStop(0, 'rgba(198, 255, 226, 0.34)')
      core.addColorStop(0.45, 'rgba(92, 214, 160, 0.14)')
      core.addColorStop(1, 'rgba(20, 70, 50, 0)')
      c.fillStyle = core
      c.beginPath()
      c.arc(hub.x, hub.y, hub.r * 2.8, 0, Math.PI * 2)
      c.fill()
      c.beginPath()
      c.fillStyle = 'rgba(10, 24, 18, 0.92)'
      c.arc(hub.x, hub.y, hub.r, 0, Math.PI * 2)
      c.fill()
      c.strokeStyle = 'rgba(126, 240, 184, 0.35)'
      c.lineWidth = 1
      c.stroke()
      c.textAlign = 'center'
      c.textBaseline = 'middle'
      c.fillStyle = '#eafff4'
      c.font = '600 11px "Segoe UI", "Microsoft YaHei", sans-serif'
      c.fillText(L('记忆', 'Memory'), hub.x, hub.y - 6)
      c.fillStyle = '#7f978b'
      c.font = '10px "Cascadia Code", Consolas, monospace'
      c.fillText(String(facts.length), hub.x, hub.y + 8)

      // 记忆光点
      nodesRef.current.forEach((node) => {
        const z = zones[node.zone]
        const hot = hoverRef.current?.i === node.index
        const glow = c.createRadialGradient(node.x, node.y, 0, node.x, node.y, hot ? 26 : 16)
        glow.addColorStop(0, hot ? 'rgba(244, 255, 250, 0.98)' : `rgba(${z.rgb}, 0.85)`)
        glow.addColorStop(1, `rgba(${z.rgb}, 0)`)
        c.fillStyle = glow
        c.beginPath()
        c.arc(node.x, node.y, hot ? 26 : 16, 0, Math.PI * 2)
        c.fill()
        c.beginPath()
        c.fillStyle = '#eafff4'
        c.arc(node.x, node.y, hot ? 3.6 : 2.5, 0, Math.PI * 2)
        c.fill()
      })

      if (!reduce) raf = window.requestAnimationFrame(draw)
    }

    build()
    raf = window.requestAnimationFrame(draw)
    const ro = new ResizeObserver(() => {
      build()
      if (reduce) draw(performance.now())
    })
    ro.observe(wrap)
    return () => {
      window.cancelAnimationFrame(raf)
      ro.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, lang])

  const onMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    let best: FactNode | null = null
    let bestD = 26
    nodesRef.current.forEach((n) => {
      const d = Math.hypot(n.x - x, n.y - y)
      if (d < bestD) {
        bestD = d
        best = n
      }
    })
    const hit = best as FactNode | null
    const next = hit ? { i: hit.index, x: hit.x, y: hit.y } : null
    hoverRef.current = next
    setHover(next)
  }

  return (
    <div className="mm-nebula" ref={wrapRef} onPointerMove={onMove} onPointerLeave={() => { hoverRef.current = null; setHover(null) }}>
      <canvas ref={canvasRef} />
      <div className="mm-nebula-legend">
        <b>{L('点阵星云', 'Dot nebula')}</b>
        <span>
          {facts.length
            ? L('四个区块按内容归类，折线箭头从记忆核心指向各区块；点击光点查看正文', 'Four blocks grouped by content; elbows point from the hub; click a dot to open')
            : L('还没有长期记忆；在下面写下第一句', 'No memories yet — write the first one below')}
        </span>
      </div>
      {hover && facts[hover.i] && (
        <div className="mm-tip" style={{ left: hover.x, top: hover.y }} onClick={() => onPick(hover.i)}>
          <b>
            {L('记忆', 'Memory')} #{hover.i + 1}
          </b>
          <span>{snippet(facts[hover.i].content, 64)}</span>
          <em>{L('点击查看', 'Click to open')}</em>
        </div>
      )}
    </div>
  )
}

/** 长期记忆整页：首页星云 + 记忆目录 / Markdown 正文 */
export default function MemoryPage({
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
  const facts = ctx.state.memory?.facts ?? []
  const total = ctx.state.memory?.count ?? facts.length
  const now = ctx.state.now || Date.now()
  const [view, setView] = useState<View>('nebula')
  const [selected, setSelected] = useState(0)
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({})

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (view === 'browse') setView('nebula')
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, view])

  const lastAt = facts.reduce((max, f) => Math.max(max, f.createdAt), 0)

  const groups = useMemo(() => {
    const map = new Map<string, { index: number; fact: MemoryFactView }[]>()
    facts.forEach((f, i) => {
      const arr = map.get(f.sessionId) ?? []
      arr.push({ index: i, fact: f })
      map.set(f.sessionId, arr)
    })
    return [...map.entries()].map(([sessionId, items]) => ({ sessionId, items }))
  }, [facts])

  const shownGroups = useMemo(() => {
    const key = query.trim().toLowerCase()
    if (!key) return groups
    return groups
      .map((g) => ({ ...g, items: g.items.filter((it) => it.fact.content.toLowerCase().includes(key)) }))
      .filter((g) => g.items.length)
  }, [groups, query])

  const remember = async (): Promise<void> => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    const res = await window.relay.sendMessage(`记住：${text}`)
    ctx.pushToast(res?.message ?? L('已发送', 'Sent'), (res?.tone as 'info' | 'success' | 'warn' | 'danger') ?? 'success')
  }

  const current = facts[selected]

  return (
    <aside className={`mm-page${railCollapsed ? ' is-rail-collapsed' : ''}`} data-view={view}>
      <header className="mm-head">
        <button className="mm-back" onClick={onClose} title={L('返回', 'Back')}>
          <Ic name="chevron-left" />
        </button>
        <div className="mm-title">
          <h2>{L('长期记忆', 'Memory')}</h2>
          <p>
            {total} {L('条事实', 'facts')}
            {lastAt ? ` · ${L('上次更新', 'updated')} ${agoText(lastAt, now, lang)}` : ''} · {L('所有会话共享', 'shared across sessions')}
          </p>
        </div>
        <div className="mm-head-actions">
          <div className="mm-seg">
            <button data-on={view === 'nebula' ? 1 : undefined} onClick={() => setView('nebula')}>
              <Ic name="sparkles" />
              {L('星云', 'Nebula')}
            </button>
            <button data-on={view === 'browse' ? 1 : undefined} onClick={() => setView('browse')}>
              <Ic name="database" />
              {L('目录', 'Index')}
            </button>
          </div>
          <button className="mm-close" onClick={onClose} title={L('关闭', 'Close')}>
            <Ic name="x" />
          </button>
        </div>
      </header>

      {view === 'nebula' ? (
        <div className="mm-body-nebula">
          <Nebula
            facts={facts}
            lang={lang}
            onPick={(i) => {
              setSelected(i)
              setView('browse')
            }}
          />
          <form
            className="mm-remember"
            onSubmit={(e) => {
              e.preventDefault()
              void remember()
            }}
          >
            <Ic name="sparkles" />
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={L('告诉 Relay 更多关于你的事，例如：记住：我习惯用深色主题', 'Tell Relay something about you, e.g. remember: I prefer dark mode')}
            />
            <button type="submit" disabled={!draft.trim()} title={L('写入记忆', 'Remember')}>
              <Ic name="arrow-up" />
            </button>
          </form>
        </div>
      ) : (
        <div className="mm-body-browse">
          <aside className="mm-tree">
            <label className="mm-search">
              <Ic name="search" />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={L('搜索记忆', 'Search memories')} />
            </label>
            <div className="mm-tree-scroll">
              {shownGroups.length ? (
                shownGroups.map((g) => {
                  const open = closedGroups[g.sessionId] !== true
                  return (
                    <div className="mm-group" key={g.sessionId}>
                      <button
                        className="mm-group-head"
                        onClick={() => setClosedGroups((prev) => ({ ...prev, [g.sessionId]: !(prev[g.sessionId] !== true) }))}
                      >
                        <Ic name="chevron-down" className={open ? '' : 'is-closed'} />
                        <Ic name="folder" />
                        <b title={g.sessionId}>{g.sessionId}</b>
                        <em>{g.items.length}</em>
                      </button>
                      {open &&
                        g.items.map((it) => (
                          <button
                            key={`${it.fact.createdAt}-${it.index}`}
                            className="mm-file"
                            data-on={selected === it.index ? 1 : undefined}
                            onClick={() => setSelected(it.index)}
                            title={it.fact.content}
                          >
                            <Ic name="file-text" />
                            <span>{snippet(it.fact.content)}</span>
                          </button>
                        ))}
                    </div>
                  )
                })
              ) : (
                <div className="mm-tree-empty">
                  {facts.length ? L('没有匹配的记忆', 'No matching memories') : L('还没有长期记忆', 'No memories yet')}
                </div>
              )}
            </div>
          </aside>
          <section className="mm-detail">
            {current ? (
              <>
                <div className="mm-crumb">
                  <button onClick={() => setView('nebula')}>{L('记忆', 'Memory')}</button>
                  <Ic name="chevron-right" />
                  <span>{current.sessionId}</span>
                  <Ic name="chevron-right" />
                  <b>memory-{selected + 1}.md</b>
                </div>
                <article className="mm-doc">
                  <h1>memory-{selected + 1}.md</h1>
                  <p className="mm-doc-meta">
                    {new Date(current.createdAt).toLocaleString()} · {current.sessionId}
                  </p>
                  <p className="mm-doc-text">{current.content}</p>
                  <div className="mm-doc-sign">{L('写入后所有会话都会读到这条记忆。', 'Every session can read this memory.')}</div>
                </article>
              </>
            ) : (
              <div className="mm-detail-empty">{L('左栏还没有可查看的记忆条目', 'No memory entry to show yet')}</div>
            )}
          </section>
        </div>
      )}
    </aside>
  )
}
