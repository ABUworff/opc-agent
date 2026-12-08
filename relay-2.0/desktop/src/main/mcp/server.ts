/**
 * 八-0B：MCP 传输层。同一套 handler 同时服务 stdio 与 HTTP（JSON-RPC 2.0）。
 * stdout 只写协议消息；日志一律走 stderr，避免污染 stdio 通道。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createInterface } from 'node:readline'
import { blockedReason, callDesignTool, MCP_TOOLS, validateInput, type McpCtx } from './core'

export type JsonRpcRequest = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string; data?: unknown } }

const SERVER_INFO = { name: 'relay-design', version: '1.0.0' }
const PROTOCOL_VERSION = '2024-11-05'

export function createHandler(ctx: () => McpCtx) {
  return async function handle(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = msg?.id ?? null
    const method = String(msg?.method ?? '')
    const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result })
    const err = (code: number, message: string, data?: unknown): JsonRpcResponse => ({
      jsonrpc: '2.0',
      id,
      error: { code, message, data }
    })

    if (msg?.jsonrpc !== '2.0' || !method) return err(-32600, 'Invalid Request')
    if (method === 'initialize') {
      return ok({ protocolVersion: PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO })
    }
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) return null
    if (method === 'ping') return ok({})
    if (method === 'tools/list') {
      // 十三-2.1：stdio 无 GUI，不列出 capture，避免误导
      const c = ctx()
      return ok({ tools: MCP_TOOLS.filter((t) => t.name !== 'relay.design.capture' || !!c.capture) })
    }
    if (method === 'tools/call') {
      const name = String((msg.params?.name as string) ?? '')
      const args = (msg.params?.arguments as Record<string, unknown>) ?? {}
      const blocked = blockedReason(name)
      if (blocked) return err(-32003, 'POLICY_DENIED', { reason: blocked })
      if (!name) return err(-32602, 'Invalid params: name 缺失')
      const tool = MCP_TOOLS.find((t) => t.name === name)
      if (!tool) return err(-32601, 'Method not found', { reason: `未知工具：${name}` })
      const invalid = validateInput(tool.inputSchema as Parameters<typeof validateInput>[0], args)
      if (invalid) return err(-32602, 'INVALID_INPUT', { reason: invalid })
      const result = await callDesignTool(name, args, ctx())
      if (result.code === 'METHOD_NOT_FOUND') return err(-32601, 'Method not found', result.payload)
      if (!result.ok && result.code) {
        const payload = typeof result.payload === 'object' && result.payload ? { code: result.code, ...(result.payload as object) } : { code: result.code }
        return err(-32003, result.code, payload)
      }
      const text = JSON.stringify(result.payload, null, 2)
      // 十三-2.3：tools/call 结果支持 image content
      const content: unknown[] = []
      if (result.image) content.push({ type: 'image', data: result.image.data, mimeType: result.image.mimeType })
      content.push({ type: 'text', text })
      return ok({ content, isError: false })
    }
    return err(-32601, 'Method not found')
  }
}

/** stdio：按行 JSON-RPC（MCP stdio 规范），不写任何额外 stdout */
export function startMcpStdio(ctx: () => McpCtx): void {
  const handle = createHandler(ctx)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const write = (res: JsonRpcResponse): void => {
    process.stdout.write(`${JSON.stringify(res)}\n`)
  }
  rl.on('line', (line) => {
    const text = line.trim()
    if (!text) return
    let msg: JsonRpcRequest
    try {
      msg = JSON.parse(text) as JsonRpcRequest
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    void handle(msg)
      .then((res) => {
        if (res) write(res)
      })
      .catch((e) => {
        write({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32603, message: (e as Error).message } })
      })
  })
  console.error('[relay-mcp] stdio ready · tools:', MCP_TOOLS.map((t) => t.name).join(', '))
}

/** HTTP：POST /mcp 收发 JSON-RPC；GET /health 探活。只绑 127.0.0.1 */
export function startMcpHttp(ctx: () => McpCtx, port: number): Promise<{ server: ReturnType<typeof createServer>; url: string }> {
  const handle = createHandler(ctx)
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/'
    const send = (status: number, body: unknown): void => {
      const text = JSON.stringify(body)
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
      res.end(text)
    }
    if (req.method === 'GET' && url.startsWith('/health')) {
      send(200, { ok: true, name: SERVER_INFO.name, version: SERVER_INFO.version, tools: MCP_TOOLS.length })
      return
    }
    if (req.method !== 'POST' || !(url === '/mcp' || url === '/')) {
      send(404, { error: 'not found' })
      return
    }
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 4_000_000) req.destroy()
    })
    req.on('end', () => {
      let msg: JsonRpcRequest
      try {
        msg = JSON.parse(body) as JsonRpcRequest
      } catch {
        send(200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        return
      }
      void handle(msg)
        .then((result) => send(200, result ?? { jsonrpc: '2.0', id: msg?.id ?? null, result: {} }))
        .catch((e) => send(200, { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32603, message: (e as Error).message } }))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${port}/mcp`
      console.error('[relay-mcp] http ready', url)
      resolve({ server, url })
    })
  })
}
