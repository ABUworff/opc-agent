import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Ic } from './Icon'
import { askText } from './Dialogs'
import { WAITING_TEXT } from '../lib/status'
import type { RelayCtx, SettingsSection } from '../lib/types'
import { makeT } from '../lib/i18n'

/** 可能盖在 native 视图之上的 HTML 浮层；一旦相交就隐藏视图，避免“看得见点不到” */
const OVERLAY_SELECTOR = [
  '.composer-box',
  '.rail:not(.collapsed)',
  '.rail-status',
  '.settings-card',
  '.drawer.open',
  '.intro:not(.hide)',
  '.cv-zoom',
  '.cv-toolbar',
  '.cv-tools',
  '.composer-pop',
  '.cv-menu',
  '.browser-more',
  '.rp-newpop'
].join(', ')

const intersects = (a: DOMRect, b: DOMRect): boolean =>
  Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2

const MORE_ITEMS: { id: string; label: string; icon: string; en: string }[] = [
  { id: 'find', label: '在页面中查找', icon: 'search', en: 'Find in page' },
  { id: 'print', label: '打印', icon: 'download', en: 'Print' },
  { id: 'zoom-reset', label: '缩放 100%', icon: 'rotate', en: 'Reset zoom' },
  { id: 'screenshot', label: '截取网页截图', icon: 'file-text', en: 'Capture screenshot' },
  { id: 'clear-data', label: '清空浏览数据', icon: 'x', en: 'Clear browsing data' },
  { id: 'settings', label: '浏览器设置', icon: 'settings', en: 'Browser settings' }
]

export default function BrowserPane({
  ctx,
  hidden,
  embedded,
  onOpenSettings
}: {
  ctx: RelayCtx
  hidden: boolean
  embedded?: boolean
  onOpenSettings?: (section?: SettingsSection) => void
}) {
  const { state, act, pushToast } = ctx
  const L = makeT(ctx.prefs.lang)
  const b = state.browser
  const tabs = b.tabs ?? []
  const viewportRef = useRef<HTMLDivElement>(null)
  const frame = useRef(0)
  const lastBounds = useRef('')
  const [urlDraft, setUrlDraft] = useState('')
  const [more, setMore] = useState(false)
  const [morePos, setMorePos] = useState<{ top: number; right: number }>({ top: 120, right: 20 })
  const [editingUrl, setEditingUrl] = useState(false)

  const applyBounds = useCallback((bounds: { x: number; y: number; width: number; height: number } | null) => {
    // 页面 UI 缩放后，getBoundingClientRect 是 CSS px，native 视图要的是 DIP，需要乘回缩放
    const s = (ctx.prefs.uiScale || Math.round((window.relay.uiScale || 1) * 100)) / 100
    const scaled = bounds
      ? { x: bounds.x * s, y: bounds.y * s, width: bounds.width * s, height: bounds.height * s }
      : null
    const key = scaled ? `${Math.round(scaled.x)},${Math.round(scaled.y)},${scaled.width},${scaled.height}` : 'hidden'
    if (key === lastBounds.current) return
    lastBounds.current = key
    void window.relay.setBrowserBounds(scaled)
  }, [ctx.prefs.uiScale])

  const sendBounds = useCallback(() => {
    const el = viewportRef.current
    if (!el || hidden) {
      applyBounds(null)
      return
    }
    const rect = el.getBoundingClientRect()
    if (rect.width < 40 || rect.height < 40) {
      applyBounds(null)
      return
    }
    for (const node of Array.from(document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR))) {
      const r = node.getBoundingClientRect()
      if (r.width > 0 && r.height > 0 && intersects(rect, r)) {
        applyBounds(null)
        return
      }
    }
    const clip = el.closest('.cv-viewport')?.getBoundingClientRect()
    let { x, y, width, height } = rect
    if (clip) {
      const left = Math.max(rect.left, clip.left)
      const top = Math.max(rect.top, clip.top)
      const right = Math.min(rect.right, clip.right)
      const bottom = Math.min(rect.bottom, clip.bottom)
      x = left
      y = top
      width = right - left
      height = bottom - top
    }
    if (width < 40 || height < 40) {
      applyBounds(null)
      return
    }
    applyBounds({ x, y, width, height })
  }, [hidden, applyBounds])

  const schedule = useCallback(() => {
    if (frame.current) return
    frame.current = window.requestAnimationFrame(() => {
      frame.current = 0
      sendBounds()
    })
  }, [sendBounds])

  useEffect(() => {
    sendBounds()
    const el = viewportRef.current
    const ro = new ResizeObserver(schedule)
    if (el) ro.observe(el)
    window.addEventListener('resize', schedule)
    window.addEventListener('relay:canvas-view', schedule)
    const timers = [window.setTimeout(sendBounds, 0), window.setTimeout(sendBounds, 320), window.setTimeout(sendBounds, 1200)]
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('relay:canvas-view', schedule)
      timers.forEach((t) => window.clearTimeout(t))
      if (frame.current) window.cancelAnimationFrame(frame.current)
      applyBounds(null)
    }
  }, [schedule, sendBounds, applyBounds])

  useEffect(() => {
    // 打开/关闭浏览器更多菜单时，重新判断 native 视图是否该让位
    schedule()
  }, [more, schedule])

  // 浏览器更多菜单：点击外部关闭（不用 pop-mask，避免固定遮罩压住菜单）
  useEffect(() => {
    if (!more) return
    const onDown = (e: PointerEvent): void => {
      const t = e.target as HTMLElement | null
      if (t?.closest('.browser-more') || t?.closest('.bicon')) return
      setMore(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [more])

  // 右栏新建标签页、浏览器设置等 HTML 浮层出现/消失时，native 视图要让位，否则会盖住浮层
  useEffect(() => {
    const obs = new MutationObserver(() => schedule())
    obs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden']
    })
    return () => obs.disconnect()
  }, [schedule])

  const status = state.agent.status
  let badgeTone = 'muted'
  let badgeText = L('待命', 'Idle')
  if (b.takenOver) {
    badgeTone = 'user'
    badgeText = L('你持有', 'You hold it')
  } else if (status === 'running') {
    badgeTone = 'agent'
    badgeText = L('Agent 操作中', 'Agent working')
  } else if (status === 'suspended') {
    badgeTone = 'user'
    badgeText = L('你持有 · Agent 继续', 'You hold · agent continues')
  } else if (status === 'paused' || status === 'deferred') {
    badgeTone = 'muted'
    badgeText = L('已暂停', 'Paused')
  } else if (status === 'waiting_user') {
    badgeTone = 'agent'
    badgeText = WAITING_TEXT
  } else if (status === 'done') {
    badgeTone = 'success'
    badgeText = L('已完成', 'Done')
  }

  const blank = (b.url || '').startsWith('about:blank')

  const go = () => {
    const raw = urlDraft.trim()
    if (!raw) return
    const url = /^[a-z]+:\/\//i.test(raw)
      ? raw
      : /^[\w-]+(\.[\w-]+)+/.test(raw)
        ? `https://${raw}`
        : `https://www.bing.com/search?q=${encodeURIComponent(raw)}`
    setEditingUrl(false)
    void act({ type: 'openUrl', url })
  }

  const runMore = (id: string) => {
    setMore(false)
    switch (id) {
      case 'find': {
        void askText({ title: '在页面中查找', placeholder: '输入关键词' }).then((text) => {
          if (text?.trim()) void act({ type: 'browserCmd', cmd: 'find', value: text.trim() })
        })
        break
      }
      case 'print':
        void act({ type: 'browserCmd', cmd: 'print' })
        break
      case 'zoom-reset':
        void act({ type: 'browserCmd', cmd: 'zoom-reset' })
        break
      case 'screenshot':
        void act({ type: 'browserCmd', cmd: 'screenshot' })
        break
      case 'clear-data':
        void act({ type: 'browserCmd', cmd: 'clear-data' })
        break
      case 'open-external':
        if (!blank) void act({ type: 'openExternal', url: b.url })
        break
      case 'settings':
        void act({ type: 'browserCmd', cmd: 'app-settings' })
        onOpenSettings?.('browser')
        break
      default:
        pushToast(`暂不支持：${MORE_ITEMS.find((m) => m.id === id)?.label ?? id}`, 'warn')
    }
  }

  const annotate = async () => {
    if (blank) {
      pushToast('先打开一个页面再批注', 'warn')
      return
    }
    const note = await askText({ title: '批注内容', body: '确定后请在页面中点击要批注的元素', placeholder: '写一句批注', multiline: true })
    if (note == null) return
    const text = note.trim()
    if (!text) {
      pushToast('批注内容不能为空', 'warn')
      return
    }
    pushToast('请在页面中点击要批注的元素', 'info')
    await act({ type: 'annotate:start', note: text })
  }

  const toggleFullscreen = () => {    if (document.fullscreenElement) void document.exitFullscreen()
    else void document.documentElement.requestFullscreen().catch(() => pushToast('全屏切换失败', 'warn'))
  }

  return (
    <aside
      className={`browser-pane${embedded ? ' embedded' : ''}`}
      id="browserPane"
      data-mode={b.takenOver ? 'user' : status === 'running' ? 'agent' : 'idle'}
    >
      <div className="browser-chrome">
        <div className="btabs">
          {tabs.map((t) => (
            <span key={t.id} className={`btab${t.active ? ' active' : ''}`} title={t.url || t.title}>
              <button className="btab-main" onClick={() => void act({ type: 'browser:switchTab', tabId: t.id })}>
                <Ic name="globe" />
                <b>{t.url && !t.url.startsWith('about:blank') ? t.title || t.url : '新标签页'}</b>
              </button>
              <button
                className="btab-close"
                title="关闭标签页"
                aria-label="关闭标签页"
                onClick={() => void act({ type: 'browser:closeTab', tabId: t.id })}
              >
                <Ic name="x" />
              </button>
            </span>
          ))}
          <button className="btab-new" title="新标签页" aria-label="新标签页" onClick={() => void act({ type: 'browser:newTab' })}>
            <Ic name="plus" />
          </button>
          <span className="bbadge" id="browserBadge" data-tone={badgeTone}>{badgeText}</span>
        </div>
        <div className="browser-toolbar">
          <button className="bicon" title="后退" aria-label="后退" onClick={() => void act({ type: 'browserCmd', cmd: 'back' })}>
            <Ic name="arrow-right" className="flip" />
          </button>
          <button className="bicon" title="前进" aria-label="前进" onClick={() => void act({ type: 'browserCmd', cmd: 'forward' })}>
            <Ic name="arrow-right" />
          </button>
          <button className="bicon" title="刷新" aria-label="刷新页面" onClick={() => void act({ type: 'browserCmd', cmd: 'reload' })}>
            <Ic name="rotate" />
          </button>
          <button className="bicon" title="批注页面元素" aria-label="批注页面元素" onClick={() => void annotate()}>
            <Ic name="pencil" />
          </button>
          <div className="urlbar">
            <Ic name="lock" />
            <input
              aria-label={L('地址或搜索词', 'Address or search')}
              value={editingUrl ? urlDraft : blank ? '' : b.url}
              placeholder={L('输入网址或搜索词，回车打开', 'Enter a URL or search term, press Enter')}
              onFocus={() => {
                setEditingUrl(true)
                setUrlDraft(blank ? '' : b.url)
              }}
              onChange={(e) => setUrlDraft(e.target.value)}
              onBlur={() => setEditingUrl(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  go()
                  e.currentTarget.blur()
                } else if (e.key === 'Escape') {
                  setEditingUrl(false)
                  e.currentTarget.blur()
                }
              }}
              spellCheck={false}
            />
          </div>
          <button className="bicon" title={L('新标签页', 'New tab')} onClick={() => void act({ type: 'browser:newTab' })}>
            <Ic name="plus" />
          </button>
          <button className="bicon" title={L('全屏', 'Fullscreen')} onClick={toggleFullscreen}>
            <Ic name="layers" />
          </button>
          <button
            className={`bicon${more ? ' on' : ''}`}
            title={L('更多', 'More')}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect()
              setMorePos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) })
              setMore((v) => !v)
            }}
          >
            <Ic name="settings" />
          </button>
          {more &&
            createPortal(
              <div className="browser-more browser-more-portal" style={{ position: 'fixed', top: morePos.top, right: morePos.right, zIndex: 200 }}>
                {MORE_ITEMS.slice(0, 3).map((m) => (
                  <button key={m.id} onClick={() => runMore(m.id)}>
                    <Ic name={m.icon} />
                    {L(m.label, m.en)}
                  </button>
                ))}
                <div className="bm-zoom">
                  <span>{L('缩放', 'Zoom')}</span>
                  <button title={L('缩小', 'Zoom out')} onClick={() => void act({ type: 'browserCmd', cmd: 'zoom-out' })}>
                    −
                  </button>
                  <button className="bm-zoom-val" onClick={() => void act({ type: 'browserCmd', cmd: 'zoom-reset' })}>
                    100%
                  </button>
                  <button title={L('放大', 'Zoom in')} onClick={() => void act({ type: 'browserCmd', cmd: 'zoom-in' })}>
                    +
                  </button>
                </div>
                {MORE_ITEMS.slice(3).map((m) => (
                  <button key={m.id} onClick={() => runMore(m.id)}>
                    <Ic name={m.icon} />
                    {L(m.label, m.en)}
                  </button>
                ))}
                <div className="bm-sep" />
                <button onClick={() => runMore('open-external')}>
                  <Ic name="arrow-right" />
                  {L('在默认浏览器打开', 'Open in default browser')}
                </button>
              </div>,
              document.body
            )}
        </div>
      </div>

      <div className="browser-viewport live" id="browserViewport" ref={viewportRef}>
        <div className="live-slot">
          <div className="live-inner">
            <span className="live-spinner" />
            <span>{L('真实浏览器视图', 'Live browser view')}</span>
            <span className="live-note">WebContentsView · sandbox · persist:research</span>
          </div>
        </div>
      </div>
    </aside>
  )
}
