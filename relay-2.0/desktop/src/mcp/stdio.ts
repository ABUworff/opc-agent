/**
 * 八-0B：stdio MCP 入口。用 `ELECTRON_RUN_AS_NODE=1 Relay.exe mcp-stdio.js`
 * 启动，不创建窗口、不依赖 GUI stdio（Windows 下 Electron GUI 会丢 stdin/stdout）。
 */
import { join, sep } from 'node:path'
import { startMcpStdio } from '../main/mcp/server'

const idx = process.argv.indexOf('--workspace')
const raw = (idx >= 0 && process.argv[idx + 1]) || process.env.RELAY_MCP_WORKSPACE || process.cwd()
const base = raw.replace(/[\\/]$/, '')
const designDir = base.endsWith(`${sep}design`) ? base : join(base, 'design')

startMcpStdio(() => ({ designDir }))
process.stdin.on('end', () => process.exit(0))
