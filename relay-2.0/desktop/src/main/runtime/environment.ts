import { app } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EnvironmentState, Toolchain, ToolchainId } from '../../shared/protocol'

const TTL = 24 * 60 * 60 * 1000
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

type Candidate = { path: string; source: Toolchain['source'] }

const run = (file: string, args: string[], timeout = 4000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => {
    try {
      // .cmd/.bat 不能直接被 execFile 执行（Windows），统一走 cmd.exe
      const isCmd = /\.(cmd|bat)$/i.test(file)
      const exe = isCmd ? 'cmd.exe' : file
      const finalArgs = isCmd ? ['/d', '/s', '/c', `"${file}" ${args.join(' ')}`] : args
      execFile(exe, finalArgs, { timeout, windowsHide: true, maxBuffer: 128 * 1024 }, (err, stdout, stderr) => {
        resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() })
      })
    } catch {
      resolve({ ok: false, out: '' })
    }
  })

/** 3.13 必须 >= 3.9；不能直接 parseFloat */
const atLeast = (text: string, major: number, minor: number): boolean => {
  const m = /(\d+)\.(\d+)/.exec(text)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  return a > major || (a === major && b >= minor)
}

const semver = (text: string): string => {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text)
  return m ? `${m[1]}.${m[2]}${m[3] ? `.${m[3]}` : ''}` : ''
}

/**
 * 应用内环境探测：每个候选都实际跑版本命令，失败的（如缺 DLL 的 pwsh 副本）自动跳过；
 * 已合格的系统运行时优先，不解压内置副本；结果缓存 24h。
 */
export class EnvironmentProbe {
  private readonly cacheFile: string
  private readonly runtimeDir: string
  private state: EnvironmentState = { toolchains: [], checking: false, lastCheckAt: 0, issues: [] }
  private inflight: Promise<EnvironmentState> | null = null

  constructor() {
    this.cacheFile = join(app.getPath('userData'), 'environment.json')
    this.runtimeDir = join(app.getPath('userData'), 'runtime')
    mkdirSync(this.runtimeDir, { recursive: true })
  }

  get(): EnvironmentState {
    return this.state
  }

  pwshPath(): string {
    const pwsh = this.state.toolchains.find((t) => t.id === 'pwsh' && t.available)
    return pwsh?.path || 'powershell.exe'
  }

  nodePath(): string {
    return this.state.toolchains.find((t) => t.id === 'node' && t.available)?.path || 'node'
  }

  cached(): EnvironmentState | null {
    try {
      const raw = JSON.parse(readFileSync(this.cacheFile, 'utf8')) as { at: number; state: EnvironmentState }
      if (Date.now() - raw.at < TTL && raw.state?.toolchains?.length) return raw.state
    } catch {
      // 无缓存
    }
    return null
  }

  async probe(force = false): Promise<EnvironmentState> {
    if (this.inflight) return this.inflight
    if (!force) {
      const c = this.cached()
      if (c) {
        this.state = c
        return c
      }
    }
    this.inflight = this.doProbe().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async doProbe(): Promise<EnvironmentState> {
    this.state = { ...this.state, checking: true }
    const issues: EnvironmentState['issues'] = []
    const toolchains: Toolchain[] = []

    // node
    const nodeCandidates: Candidate[] = [
      { path: 'node', source: 'system' },
      { path: 'C:\\Program Files\\nodejs\\node.exe', source: 'system' },
      { path: join(this.runtimeDir, 'node', 'node.exe'), source: 'bundled' }
    ]
    toolchains.push(
      await this.pick('node', nodeCandidates, ['-v'], (v) => parseFloat(v.replace(/^v/, '')) >= 18, issues, '需要 Node ≥ 18')
    )

    // npm：跟 node 同目录
    const nodePath = toolchains.find((t) => t.id === 'node' && t.available)?.path ?? ''
    const nodeDir = nodePath ? nodePath.replace(/[\\/][^\\/]+$/, '') : ''
    const npmCandidates: Candidate[] = [
      ...(nodeDir ? [{ path: join(nodeDir, 'npm.cmd'), source: 'system' as const }] : []),
      { path: 'npm.cmd', source: 'system' },
      { path: 'npm', source: 'system' },
      { path: join(this.runtimeDir, 'node', 'npm.cmd'), source: 'bundled' }
    ]
    toolchains.push(await this.pick('npm', npmCandidates, ['-v'], () => true, issues))

    // python
    const pyCandidates: Candidate[] = [
      { path: 'python', source: 'system' },
      { path: 'python3', source: 'system' },
      { path: join(this.runtimeDir, 'python', 'python.exe'), source: 'bundled' }
    ]
    toolchains.push(
      await this.pick('python', pyCandidates, ['--version'], (v) => atLeast(v, 3, 9), issues, '需要 Python ≥ 3.9')
    )

    // pwsh：优先 pwsh7（含本机路径），失败的副本自动跳过，最后回退系统 powershell 5.1
    const pwshCandidates: Candidate[] = [
      { path: 'pwsh', source: 'system' },
      { path: 'D:\\aiagent\\components\\pwsh7\\bin\\pwsh.exe', source: 'system' },
      { path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', source: 'system' },
      { path: 'D:\\tools\\pwsh\\pwsh.exe', source: 'system' },
      { path: 'powershell.exe', source: 'system' }
    ]
    const pwsh = await this.pickPwsh(pwshCandidates, issues)
    toolchains.push(pwsh)

    // git
    const gitCandidates: Candidate[] = [
      { path: 'git', source: 'system' },
      { path: 'C:\\Program Files\\Git\\cmd\\git.exe', source: 'system' }
    ]
    toolchains.push(await this.pick('git', gitCandidates, ['--version'], () => true, issues))

    this.state = { toolchains, checking: false, lastCheckAt: Date.now(), issues }
    try {
      writeFileSync(this.cacheFile, JSON.stringify({ at: Date.now(), state: this.state }, null, 2), 'utf8')
    } catch {
      // 缓存失败不影响使用
    }
    return this.state
  }

  private async pick(
    id: ToolchainId,
    candidates: Candidate[],
    args: string[],
    check: (out: string) => boolean,
    issues: EnvironmentState['issues'],
    failHint?: string
  ): Promise<Toolchain> {
    for (const c of candidates) {
      if (c.path.includes('\\') || c.path.includes('/')) {
        if (!existsSync(c.path)) continue
      }
      const res = await run(c.path, args)
      if (!res.ok) continue
      const version = semver(res.out)
      if (!check(res.out)) {
        issues.push({
          tool: id,
          message: `${c.path} 版本过低：${version || res.out.slice(0, 60)}`,
          fix: failHint
        })
        continue
      }
      // 裸命令（PATH 命中）补一次 where，优先拿真正的 .exe（避免落到另一个工具链的 .cmd 包装）
      let resolved = c.path
      if (!/[\\/]/.test(c.path)) {
        const where = await run('where', [c.path])
        const lines = where.out
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
        const exe = lines.find((l) => /\.exe$/i.test(l))
        resolved = exe ?? lines[0] ?? c.path
      }
      return { id, available: true, path: resolved, version, source: c.source, verifiedAt: Date.now() }
    }
    issues.push({ tool: id, message: '未找到可用运行时', fix: failHint ?? '安装后点重新检测' })
    return { id, available: false, path: '', version: '', source: 'missing', verifiedAt: Date.now() }
  }

  private async pickPwsh(candidates: Candidate[], issues: EnvironmentState['issues']): Promise<Toolchain> {
    for (const c of candidates) {
      if (c.path.includes('\\') || c.path.includes('/')) {
        if (!existsSync(c.path)) continue
      }
      const res = await run(c.path, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'])
      if (!res.ok) {
        issues.push({ tool: 'pwsh', message: `${c.path} 无法执行（可能是缺 DLL 的副本），已跳过` })
        continue
      }
      const version = semver(res.out)
      return { id: 'pwsh', available: true, path: c.path, version, source: 'system', verifiedAt: Date.now() }
    }
    issues.push({ tool: 'pwsh', message: '未找到 PowerShell', fix: '安装 PowerShell 7 或使用系统 powershell.exe' })
    return { id: 'pwsh', available: false, path: '', version: '', source: 'missing', verifiedAt: Date.now() }
  }

  /** 内置运行时：只有系统缺失时才解压；manifest hash 匹配则跳过（幂等） */
  async ensureBundled(id: ToolchainId): Promise<boolean> {
    const zip = join(process.resourcesPath ?? '', 'runtime', `${id}.zip`)
    if (!existsSync(zip)) return false
    const manifestPath = join(this.runtimeDir, '.manifest.json')
    let manifest: Record<string, string> = {}
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, string>
    } catch {
      manifest = {}
    }
    const hash = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-FileHash -Algorithm SHA256 -LiteralPath '${zip.replace(/'/g, "''")}').Hash`
    ])
    const want = hash.out.trim()
    if (manifest[id] && manifest[id] === want) return true
    const dest = join(this.runtimeDir, id)
    mkdirSync(dest, { recursive: true })
    const unzip = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`],
      120000
    )
    if (!unzip.ok) return false
    manifest[id] = want
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
    return true
  }

  async clearRuntime(): Promise<void> {
    await sleep(10)
    try {
      const { rmSync } = await import('node:fs')
      rmSync(this.runtimeDir, { recursive: true, force: true })
      mkdirSync(this.runtimeDir, { recursive: true })
    } catch {
      // 忽略
    }
  }
}
