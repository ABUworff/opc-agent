import type { Action, ClientMsg, Observation, ServerMsg } from '../bindings'
import type { ConnStatus } from '../store/session'

type Handlers = {
  onObservation: (obs: Observation) => void
  onStatus: (status: ConnStatus) => void
  onError: (message: string) => void
}

type Pending = {
  resolve: (obs: Observation) => void
  reject: (err: Error) => void
  timer: number
}

const PROTOCOL = 2

function wsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  // Vite dev server 通过 /ws 代理到后端；生产同源部署也走 /ws。
  return `${proto}://${location.host}/ws`
}

/** 原生 WebSocket 客户端：一请求一 requestId，观察结果按 requestId 对应。 */
export class RelayClient {
  private ws: WebSocket | null = null
  private seq = 0
  private pending = new Map<string, Pending>()
  private handlers: Handlers | null = null
  private timer: number | null = null

  connect(handlers: Handlers): Promise<void> {
    this.handlers = handlers
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl())
      this.ws = ws
      let settled = false

      ws.onopen = () => {
        settled = true
        this.send({ type: 'hello', client: 'relay-web', protocol: PROTOCOL })
        handlers.onStatus('online')
        this.timer = window.setInterval(() => this.send({ type: 'ping', at: Date.now() }), 20_000)
        resolve()
      }
      ws.onerror = () => {
        handlers.onStatus('offline')
        this.rejectAll(new Error('WebSocket 连接失败'))
        if (!settled) reject(new Error('WebSocket 连接失败'))
      }
      ws.onclose = () => {
        handlers.onStatus('offline')
        this.rejectAll(new Error('WebSocket 已断开'))
        if (this.timer !== null) window.clearInterval(this.timer)
      }
      ws.onmessage = (ev) => this.receive(ev.data)
    })
  }

  private send(msg: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg))
  }

  private receive(raw: string): void {
    let msg: ServerMsg
    try {
      msg = JSON.parse(raw) as ServerMsg
    } catch {
      this.handlers?.onError('收到无法解析的消息')
      return
    }
    switch (msg.type) {
      case 'observation': {
        this.handlers?.onObservation(msg.observation)
        const pending = this.pending.get(msg.requestId)
        if (pending) {
          window.clearTimeout(pending.timer)
          this.pending.delete(msg.requestId)
          pending.resolve(msg.observation)
        }
        break
      }
      case 'error': {
        const text = `${msg.code}: ${msg.message}`
        this.handlers?.onError(text)
        this.fail(msg.requestId, text)
        break
      }
      case 'welcome':
      case 'pong':
      case 'event':
        break
    }
  }

  /** 后端明确拒绝：有 requestId 只拒绝该请求，没有则视为连接级错误拒绝全部。 */
  private fail(requestId: string | null, message: string): void {
    if (requestId) {
      const pending = this.pending.get(requestId)
      if (pending) {
        window.clearTimeout(pending.timer)
        this.pending.delete(requestId)
        pending.reject(new Error(message))
        return
      }
    }
    this.rejectAll(new Error(message))
  }

  private rejectAll(err: Error): void {
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(err)
    }
    this.pending.clear()
  }

  /** 执行一个 CU 动作，等待对应的观察快照。 */
  step(action: Action, timeoutMs = 30_000): Promise<Observation> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('未连接 WebSocket'))
    }
    const requestId = `rq_${++this.seq}`
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error('动作超时'))
      }, timeoutMs)
      this.pending.set(requestId, { resolve, reject, timer })
      this.send({ type: 'action', requestId, action })
    })
  }

  close(): void {
    if (this.timer !== null) window.clearInterval(this.timer)
    this.rejectAll(new Error('连接已关闭'))
    this.ws?.close()
    this.ws = null
  }
}
