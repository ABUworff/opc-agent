/**
 * 2.0 Rust 链路的最小 stdio MCP 客户端。
 *
 * Relay 2.0 的 MCP 服务是「一行一个 JSON-RPC」的帧格式（见 crates/mcp/src/lib.rs），
 * 不带 Content-Length 头，所以这里按换行拆帧即可。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

export type McpToolInfo = {
  name: string
  description?: string
  inputSchema?: unknown
}

export type McpCallResult = {
  ok: boolean
  observation: string
  data?: Record<string, unknown>
  /** 能力缺失与执行失败要分开，避免模型把「没装」当成「参数写错」反复重试 */
  code?: 'NOT_AVAILABLE' | 'UNSUPPORTED'
}

type Pending = {
  resolve: (value: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const DEFAULT_TIMEOUT_MS = 30_000

export class StdioMcpClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<number, Pending>()
  private buffer = ''
  private seq = 0
  private starting: Promise<void> | null = null
  private closed = false

  constructor(
    private readonly exe: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly onLog?: (line: string) => void
  ) {}

  /** 启动子进程并完成 MCP initialize；重复调用共享同一个 Promise。 */
  start(): Promise<void> {
    if (this.starting) return this.starting
    this.starting = new Promise<void>((resolve, reject) => {
      let settled = false
      const child = spawn(this.exe, [], {
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
      this.child = child
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => this.onData(chunk))
      child.stderr.on('data', (chunk: string) => this.onLog?.(chunk.trimEnd()))
      child.on('error', (error) => {
        this.rejectAll(error)
        if (!settled) {
          settled = true
          reject(error)
        }
      })
      child.on('exit', (code) => {
        this.rejectAll(new Error(`MCP 子进程退出（code=${code ?? 'null'}）`))
        this.child = null
        if (!settled) {
          settled = true
          reject(new Error(`MCP 子进程启动即退出（code=${code ?? 'null'}）`))
        }
      })
      this.request(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'relay-shell', version: '2.0.0' }
        },
        8000
      )
        .then(() => {
          settled = true
          resolve()
        })
        .catch((error: Error) => {
          settled = true
          reject(error)
        })
    })
    return this.starting
  }

  async listTools(): Promise<McpToolInfo[]> {
    await this.start()
    const result = await this.request('tools/list', {}, 8000)
    const tools = Array.isArray(result.tools) ? (result.tools as McpToolInfo[]) : []
    return tools
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    await this.start()
    const result = await this.request('tools/call', { name, arguments: args })
    const isError = result.isError === true
    const content = Array.isArray(result.content) ? (result.content as { type?: string; text?: string }[]) : []
    const text = content
      .map((item) => (typeof item.text === 'string' ? item.text : ''))
      .filter(Boolean)
      .join('\n')
    let data: Record<string, unknown> | undefined
    if (text.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>
      } catch {
        // 不是 JSON 就原样当文本观察，不伪造结构
      }
    }
    return { ok: !isError, observation: text || (isError ? 'MCP 工具返回错误（无正文）' : '完成（无正文）'), data }
  }

  close(): void {
    this.closed = true
    this.rejectAll(new Error('MCP 客户端已关闭'))
    const child = this.child
    this.child = null
    if (child && !child.killed) {
      child.stdin.end()
      child.kill()
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error('MCP 客户端已关闭'))
    const child = this.child
    if (!child || !child.stdin.writable) return Promise.reject(new Error('MCP 子进程不可写'))
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP 请求超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line) this.onLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(line) as Record<string, unknown>
    } catch {
      this.onLog?.(`[非 JSON 输出] ${line.slice(0, 200)}`)
      return
    }
    const id = typeof message.id === 'number' ? message.id : null
    if (id === null) return // 通知消息不参与请求应答
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (message.error) {
      const error = message.error as { message?: string }
      pending.reject(new Error(error.message ?? 'MCP 返回错误'))
      return
    }
    pending.resolve((message.result ?? {}) as Record<string, unknown>)
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }
}
