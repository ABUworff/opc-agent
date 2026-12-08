/**
 * MCP 运行态：HTTP 常驻在 127.0.0.1，stdio 由外部进程用 `Relay.exe --mcp-stdio` 拉起。
 */
import { app } from 'electron'
import { join } from 'node:path'
import { startMcpHttp } from './server'
import type { McpCtx } from './core'

export const mcpRuntime = {
  port: Number(process.env.RELAY_MCP_PORT) || 7789,
  running: false,
  url: '',
  error: ''
}

export async function startHttpMcp(ctx: () => McpCtx): Promise<void> {
  if (mcpRuntime.running) return
  try {
    const { url } = await startMcpHttp(ctx, mcpRuntime.port)
    mcpRuntime.url = url
    mcpRuntime.running = true
    mcpRuntime.error = ''
  } catch (err) {
    mcpRuntime.running = false
    mcpRuntime.error = (err as Error).message
    console.error('[relay-mcp] http start failed', mcpRuntime.error)
  }
}

/** 设置页展示的 stdio 启动命令：用 Electron 的 Node 模式跑纯 Node 入口，避开 GUI stdio 丢失 */
export function stdioCommand(workspaceDir: string): string {
  const exe = process.execPath
  const ws = workspaceDir || ''
  const script = app.isPackaged
    ? join(process.resourcesPath, 'app.asar.unpacked', 'out', 'main', 'mcp-stdio.js')
    : join(app.getAppPath(), 'out', 'main', 'mcp-stdio.js')
  return `ELECTRON_RUN_AS_NODE=1 "${exe}" "${script}" --workspace "${ws}"`
}
