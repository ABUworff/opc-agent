import { useState } from 'react'
import { ContextPanel } from './panels/ContextPanel'
import { CuPanel } from './panels/CuPanel'
import { OfficePanel } from './panels/OfficePanel'
import { useSession } from './store/session'

type Tab = 'session' | 'office' | 'context' | 'cu'

const TABS: { id: Tab; label: string }[] = [
  { id: 'session', label: '会话' },
  { id: 'office', label: 'Office' },
  { id: 'context', label: 'Context' },
  { id: 'cu', label: 'CU' }
]

function SessionView() {
  const observation = useSession((s) => s.observation)
  if (!observation) {
    return <p className="empty">尚未收到观察快照。点击「连接」建立 WebSocket 会话。</p>
  }
  return (
    <div className="obs">
      <div>
        快照 {observation.snapshotId} · 元素 {observation.elements.length} · 屏幕 {observation.width}×
        {observation.height}
      </div>
      <ul>
        {observation.elements.slice(0, 50).map((el) => (
          <li key={el.id}>
            <code>{el.id}</code> {el.role} · {el.name}
          </li>
        ))}
      </ul>
    </div>
  )
}

export default function App() {
  const status = useSession((s) => s.status)
  const close = useSession((s) => s.close)
  const connect = useSession((s) => s.connect)
  const [tab, setTab] = useState<Tab>('session')

  return (
    <main className="shell">
      <header className="topbar">
        <strong>Relay · 接力</strong>
        <span className={`pill ${status}`}>{status}</span>
        <button onClick={() => void connect()}>连接</button>
        {status === 'online' ? (
          <button onClick={() => close()} className="ghost">
            断开
          </button>
        ) : null}
      </header>
      <nav className="tabs" role="tablist" aria-label="Relay 面板">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={tab === item.id ? 'tab active' : 'tab'}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>
      <section className="stage">
        {tab === 'session' ? <SessionView /> : null}
        {tab === 'office' ? <OfficePanel /> : null}
        {tab === 'context' ? <ContextPanel /> : null}
        {tab === 'cu' ? <CuPanel /> : null}
      </section>
    </main>
  )
}
