import { useState } from 'react'
import type { Action } from '../bindings'
import { useSession } from '../store/session'

function screenshotSrc(value: string | null): string | null {
  if (!value) return null
  return value.startsWith('data:') ? value : `data:image/png;base64,${value}`
}

/** CU 面板：截图 + 元素列表 + 点击/输入，全部走已有 ws action。 */
export function CuPanel() {
  const status = useSession((s) => s.status)
  const observation = useSession((s) => s.observation)
  const lastError = useSession((s) => s.lastError)
  const connect = useSession((s) => s.connect)
  const step = useSession((s) => s.step)

  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [lastAction, setLastAction] = useState('—')
  const [text, setText] = useState('')
  const [keys, setKeys] = useState('')

  const online = status === 'online'

  const run = async (action: Action, label: string) => {
    if (busy || !online) return
    setBusy(true)
    setActionError(null)
    try {
      await step(action)
      setLastAction(label)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const src = screenshotSrc(observation?.screenshot ?? null)
  const elements = observation?.elements.slice(0, 100) ?? []

  return (
    <div className="panel">
      <header className="panel-head">
        <div>
          <h2>CU 画面</h2>
          <p className="muted">
            截图来自当前观察快照；点击与输入通过 ws action 发给后端。
          </p>
        </div>
        <div className="cu-actions">
          <button type="button" onClick={() => void run({ type: 'observe' }, '观察')} disabled={!online || busy}>
            观察
          </button>
          <button type="button" onClick={() => void run({ type: 'screenshot' }, '截图')} disabled={!online || busy}>
            截图
          </button>
          {!online ? (
            <button type="button" onClick={() => void connect()}>
              连接
            </button>
          ) : null}
        </div>
      </header>

      {!online ? <p className="empty">未连接 WebSocket：点击「连接」后再操作。</p> : null}
      {lastError ? <p className="cu-error">连接错误：{lastError}</p> : null}
      {actionError ? <p className="cu-error">动作失败：{actionError}</p> : null}
      {busy ? <p className="muted">执行中…</p> : null}
      <p className="cu-meta">
        连接状态 <span className={`pill ${status}`}>{status}</span> · 最近动作 {lastAction}
        {observation ? ` · 快照 ${observation.snapshotId} · 元素 ${observation.elements.length}` : ''}
      </p>

      <section className="cu-screen">
        {src ? (
          <img className="cu-shot" alt={`CU 截图 ${observation?.snapshotId ?? ''}`} src={src} />
        ) : (
          <p className="empty">
            {online ? '点击「截图」获取当前屏幕 PNG。' : '连接后可获取截图。'}
          </p>
        )}
      </section>

      <form
        className="cu-form"
        onSubmit={(event) => {
          event.preventDefault()
          if (!text.trim()) return
          void run({ type: 'type', text }, '输入文本')
        }}
      >
        <input
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="要输入的文字"
          disabled={!online || busy}
        />
        <button type="submit" disabled={!online || busy || !text.trim()}>
          输入
        </button>
      </form>

      <form
        className="cu-form"
        onSubmit={(event) => {
          event.preventDefault()
          if (!keys.trim()) return
          void run({ type: 'key', keys: keys.trim() }, `按键 ${keys.trim()}`)
        }}
      >
        <input
          value={keys}
          onChange={(event) => setKeys(event.target.value)}
          placeholder="按键，例如 Enter / ctrl+s"
          disabled={!online || busy}
        />
        <button type="submit" disabled={!online || busy || !keys.trim()}>
          按键
        </button>
      </form>

      <section className="cu-elements">
        <h3>元素（前 100 个）</h3>
        {elements.length > 0 ? (
          <ul className="element-list">
            {elements.map((el) => (
              <li key={el.id}>
                <div className="element-info">
                  <code>{el.id}</code>
                  <span>
                    {el.role}
                    {el.name ? ` · ${el.name}` : ''}
                    {el.value ? ` · 值：${el.value}` : ''}
                  </span>
                  <span className="muted">
                    {el.x},{el.y} · {el.w}×{el.h}
                    {el.enabled ? '' : ' · 禁用'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    void run({ type: 'click', target: { kind: 'element_ref', refId: el.id }, button: 'left' }, `点击 ${el.id}`)
                  }
                  disabled={!online || busy || !el.enabled}
                >
                  点击
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty">{online ? '尚未收到观察快照，点击「观察」。' : '连接后显示可点击元素。'}</p>
        )}
      </section>
    </div>
  )
}
