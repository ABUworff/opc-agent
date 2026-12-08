/**
 * Relay 2.0 Rust 后端托管：随桌面壳启动 `relay serve`，并为三条 MCP 链路
 * （context / office / cu）提供按需启动的 stdio 客户端。
 *
 * 二进制查找顺序：
 *   1. 环境变量 RELAY_RUST_BIN 指向的目录
 *   2. 打包态 resources/bin
 *   3. 开发态 <repo>/target/release、<repo>/target/debug
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { StdioMcpClient, type McpCallResult } from './mcp'

export type RustChain = 'context' | 'office' | 'cu'

export const RUST_CHAINS: RustChain[] = ['context', 'office', 'cu']

type ChainStatus = {
  name: RustChain
  available: boolean
  server: string | null
  detail: string
}

export type RustStatus = {
  available: boolean
  binDir: string | null
  port: number | null
  serve: 'ok' | 'down' | 'not-started'
  chains: ChainStatus[]
  detail: string
}

const EXE: Record<RustChain, string> = {
  context: 'context-server.exe',
  office: 'office-server.exe',
  cu: 'cu-server.exe'
}

type Options = {
  userData: string
  resourcesPath?: string
  isPackaged: boolean
  appDir: string
}

const MAX_LOG_BYTES = 5 * 1024 * 1024

export class RustBackend {
  private readonly binDir: string | null
  private readonly logPath: string
  private readonly env: NodeJS.ProcessEnv
  private serve: ChildProcess | null = null
  private clients = new Map<RustChain, StdioMcpClient>()
  private port: number | null = null
  private health: Record<string, unknown> | null = null
  private tail: string[] = []
  private startPromise: Promise<void> | null = null
  private disposed = false

  constructor(private readonly opts: Options) {
    const logDir = join(opts.userData, 'logs')
    mkdirSync(logDir, { recursive: true })
    this.logPath = join(logDir, 'rust-2.0.log')
    this.binDir = resolveBinDir(opts)
    this.env = buildEnv(opts, this.binDir)
  }

  /** 启动 HTTP 网关并等 `/health` 通过；失败不抛，状态里如实记录。 */
  start(): Promise<void> {
    if (this.startPromise) return this.startPromise
    this.startPromise = this.boot()
    return this.startPromise
  }

  async status(): Promise<RustStatus> {
    if (!this.binDir) {
      return {
        available: false,
        binDir: null,
        port: null,
        serve: 'not-started',
        chains: RUST_CHAINS.map((name) => ({
          name,
          available: false,
          server: null,
          detail: '未找到 Rust 二进制'
        })),
        detail: '未找到 relay.exe / 三个 MCP 服务；请先构建 target/release 或检查安装包 resources/bin'
      }
    }
    if (!this.startPromise) await this.start()
    const components = Array.isArray(this.health?.components)
      ? (this.health?.components as { name?: string; available?: boolean; server?: string | null; detail?: string }[])
      : []
    const chains: ChainStatus[] = RUST_CHAINS.map((name) => {
      const hit = components.find((item) => item.name === name)
      const server = this.exe(name)
      return {
        name,
        available: hit ? hit.available === true : existsSync(server ?? ''),
        server: hit?.server ?? server ?? null,
        detail: hit?.detail ?? (server ? 'resolved（未探测）' : '缺少可执行文件')
      }
    })
    const serve: RustStatus['serve'] = this.health ? 'ok' : this.serve ? 'down' : 'not-started'
    return {
      available: serve === 'ok',
      binDir: this.binDir,
      port: this.port,
      serve,
      chains,
      detail: serve === 'ok' ? 'HTTP 网关已就绪' : lastLines(this.tail, 3)
    }
  }

  /** 调一条 MCP 链路的工具；错误一律转成可读观察，不在主进程里抛。 */
  async call(chain: RustChain, tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
    if (!this.binDir) {
      return {
        ok: false,
        code: 'NOT_AVAILABLE',
        observation:
          'Relay 2.0 Rust 后端不可用：未找到 relay.exe。开发态先构建 target/release，安装态检查 resources/bin。'
      }
    }
    const exe = this.exe(chain)
    if (!exe) {
      return { ok: false, code: 'NOT_AVAILABLE', observation: `Relay 2.0 ${chain} 链路缺少 ${EXE[chain]}` }
    }
    try {
      const client = this.client(chain, exe)
      // 2.0 的 MCP 工具名带链路前缀（context.status / office.list / cu.observe）；
      // 模型常只写后半段，这里统一补齐。
      const name = tool.includes('.') ? tool : `${chain}.${tool}`
      const result = await client.callTool(name, args)
      this.log(`[mcp:${chain}] ${name} ok=${result.ok} chars=${result.observation.length}`)
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log(`[mcp:${chain}] ${tool} failed: ${message}`)
      return { ok: false, observation: `Relay 2.0 ${chain}.${tool} 调用失败：${message}` }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const client of this.clients.values()) client.close()
    this.clients.clear()
    const serve = this.serve
    this.serve = null
    if (serve && serve.pid) {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(serve.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } else {
        serve.kill()
      }
    }
  }

  get logFile(): string {
    return this.logPath
  }

  private async boot(): Promise<void> {
    if (!this.binDir || this.disposed) return
    const relay = join(this.binDir, 'relay.exe')
    if (!existsSync(relay)) {
      this.log(`[serve] 缺少 ${relay}`)
      return
    }
    this.port = await pickPort(8787)
    const child = spawn(relay, ['serve', '--addr', `127.0.0.1:${this.port}`], {
      env: this.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    this.serve = child
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => this.log(`[serve] ${chunk.trimEnd()}`))
    child.stderr?.on('data', (chunk: string) => this.log(`[serve:err] ${chunk.trimEnd()}`))
    child.on('error', (err) => {
      // 杀软隔离 / 权限不足 / 升级时旧进程占锁都会走到这里；
      // 不监听的话是 uncaughtException，整个主进程直接死。
      this.log(`[serve] 启动失败：${err.message}`)
      this.serve = null
      this.health = null
    })
    child.on('exit', (code) => {
      this.log(`[serve] 退出 code=${code ?? 'null'}`)
      this.serve = null
      this.health = null
    })
    this.log(`[serve] 启动 relay serve --addr 127.0.0.1:${this.port}`)

    const deadline = Date.now() + 20_000
    while (Date.now() < deadline && !this.disposed) {
      const health = await probeHealth(this.port)
      if (health) {
        this.health = health
        this.log(`[serve] /health ok components=${Array.isArray(health.components) ? health.components.length : 0}`)
        return
      }
      await sleep(300)
    }
    this.log('[serve] /health 20s 内未通过，壳可以继续用，Rust 侧标记为不可用')
  }

  private client(chain: RustChain, exe: string): StdioMcpClient {
    const existing = this.clients.get(chain)
    if (existing) return existing
    const client = new StdioMcpClient(exe, this.env, (line) => this.log(`[mcp:${chain}:stderr] ${line}`))
    this.clients.set(chain, client)
    return client
  }

  private exe(chain: RustChain): string | null {
    if (!this.binDir) return null
    const file = join(this.binDir, EXE[chain])
    return existsSync(file) ? file : null
  }

  private log(line: string): void {
    const text = `${new Date().toISOString()} ${line}`
    this.tail.push(text)
    if (this.tail.length > 40) this.tail.shift()
    try {
      if (existsSync(this.logPath) && statSync(this.logPath).size > MAX_LOG_BYTES) {
        writeFileSync(this.logPath, `${new Date().toISOString()} 日志超限，已重置\n`, 'utf8')
      }
      appendFileSync(this.logPath, `${text}\n`, 'utf8')
    } catch {
      // 写日志失败不影响主流程
    }
  }
}

function resolveBinDir(opts: Options): string | null {
  const candidates: string[] = []
  const explicit = process.env.RELAY_RUST_BIN?.trim()
  if (explicit) candidates.push(explicit)
  if (opts.isPackaged && opts.resourcesPath) candidates.push(join(opts.resourcesPath, 'bin'))
  candidates.push(join(opts.appDir, '..', 'target', 'release'))
  candidates.push(join(opts.appDir, '..', 'target', 'debug'))
  candidates.push(join(process.cwd(), '..', 'target', 'release'))
  candidates.push(join(process.cwd(), '..', 'target', 'debug'))
  const found = candidates.find((dir) => existsSync(join(dir, 'relay.exe')))
  return found ? found : null
}

function buildEnv(opts: Options, binDir: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, RUST_LOG: process.env.RUST_LOG || 'info' }
  const rustData = join(opts.userData, 'rust')
  mkdirSync(rustData, { recursive: true })
  env.RELAY_CONTEXT_STATE = join(rustData, 'context.json')
  env.WOPI_ROOT = join(rustData, 'office')
  if (binDir) {
    env.RELAY_CONTEXT_SERVER = join(binDir, EXE.context)
    env.RELAY_OFFICE_SERVER = join(binDir, EXE.office)
    env.RELAY_CU_SERVER = join(binDir, EXE.cu)
  }
  return env
}

function pickPort(preferred: number): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => {
      const fallback = createServer()
      fallback.once('error', () => resolve(preferred + 1))
      fallback.listen(0, '127.0.0.1', () => {
        const address = fallback.address()
        const port = typeof address === 'object' && address ? address.port : preferred + 1
        fallback.close(() => resolve(port))
      })
    })
    probe.listen(preferred, '127.0.0.1', () => probe.close(() => resolve(preferred)))
  })
}

async function probeHealth(port: number): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })
    if (!response.ok) return null
    const body = (await response.json()) as Record<string, unknown>
    return body.status === 'ok' ? body : null
  } catch {
    return null
  }
}

function lastLines(lines: string[], count: number): string {
  return lines.slice(-count).join(' | ')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
