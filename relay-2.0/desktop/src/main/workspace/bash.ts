import { execFile } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { EnvironmentProbe } from '../runtime/environment'

export type BashResult = {
  ok: boolean
  command: string
  cwd: string
  code: number
  stdout: string
  stderr: string
  ms: number
  truncated: boolean
  denied?: string
}

const MAX_OUT = 256 * 1024
const DEFAULT_TIMEOUT = 30_000

const ALLOW_FIRST = [
  'node',
  'npm',
  'npx',
  'git',
  'dir',
  'get-location',
  'get-content',
  'get-childitem',
  'echo',
  'where',
  'type',
  'write-output',
  'get-command',
  'cat'
]
const GIT_READ_ONLY = ['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files', 'remote', 'describe']

/** 白名单外/危险模式直接拒绝；这是沙箱的第一层，cwd 与路径锁是第二层 */
export function bashDenyReason(command: string): string | null {
  const cmd = command.trim()
  if (!cmd) return '命令为空'
  const lower = cmd.toLowerCase()
  if (/remove-item|\bdel\b|\berase\b|\brd\s+\/s|\brmdir\b|\bformat\b/.test(lower)) return '删除类命令被禁止'
  if (/\breg\s+(add|delete)|set-itemproperty|new-itemproperty/.test(lower)) return '注册表写入被禁止'
  if (/invoke-webrequest|\biwr\b|\bcurl\b|\bwget\b|start-bitstransfer/.test(lower)) return '网络下载被禁止'
  if (/start-process|cscript|wscript|\bcomobject\b|new-object\s+-comobject/.test(lower)) return '进程/COM 启动被禁止'
  if (/base64\s+-d|frombase64string/.test(lower)) return '编码载荷被禁止'
  if (/net\s+user|\bsc\s+create|schtasks|shutdown|taskkill|stop-process/.test(lower)) return '系统管理命令被禁止'
  if (/c:\\windows|c:\\program files|\\appdata\\|relay\.db/i.test(cmd)) return '系统/账本路径被禁止'
  if (/>\s*[a-z]:\\/i.test(cmd)) return '写入沙箱外的绝对路径被禁止'
  // P1-6：命令参数里出现上级目录或绝对路径时直接拒绝，避免用 shell 绕过项目 root
  if (/\.\.[\\/]/.test(cmd) || /(^|[\\/])\.\.([\\/]|$)/.test(cmd)) return '命令包含上级目录引用（..），被禁止'
  if (/[a-zA-Z]:[\\/]/.test(cmd)) return '命令包含绝对路径，被禁止'
  // B4 红线：改工作区文件禁止用 shell 重定向绕过，否则路径沙箱形同虚设且不进 op.applied 账本
  if (/(^|[^0-9&])>\s*[^&|]/.test(cmd) || /\b(out-file|set-content|add-content|tee)\b/i.test(cmd)) {
    return (
      '禁止用重定向 / 写文件命令改工作区文件。' +
      '改文件请调 write(target:"coding", ref:"ws:相对路径", content:"…", mode:"replace|append")；' +
      '新建文件也用同一条（mode:"replace" 不需要 baseHash）'
    )
  }
  if (/\bsed\s+-i\b|\b(cp|mv|copy|move|rename-item)\b/i.test(cmd)) {
    return (
      '禁止用 cp / mv / sed -i 改工作区文件。' +
      '改文件请调 write(target:"coding", ref:"ws:相对路径", content:"…", mode:"replace")'
    )
  }
  // node -e 里也能落盘（writeFileSync 等），不拦就等于绕过账本与 baseHash
  if (/\bnode\b[^|]*\s(-e|--eval)\b/.test(lower) && /writefile|appendfile|createwritestream|fs\.(write|append)/i.test(cmd)) {
    return (
      '禁止用 node -e 写工作区文件。' +
      '改文件请调 write(target:"coding", ref:"ws:相对路径", content:"…", mode:"replace|append")'
    )
  }

  const first = lower.split(/\s+/)[0].replace(/^\.\//, '')
  if (!ALLOW_FIRST.includes(first)) return `命令 ${first} 不在白名单内`
  if (first === 'git') {
    const sub = lower.split(/\s+/)[1] ?? ''
    if (!GIT_READ_ONLY.includes(sub)) return `git ${sub} 不在只读子命令白名单内`
  }
  return null
}

/**
 * 受限命令执行：pwsh -NoProfile -NonInteractive，cwd 锁在会话沙箱，
 * 环境变量净化、输出截断、超时中断、并发上限 2。
 */
export class BashTools {
  private running = 0
  private readonly maxConcurrent = 2

  constructor(
    private getSandbox: () => string,
    private probe: EnvironmentProbe,
    /** P1-6：绑定项目但未授权/已撤销时返回错误文案，命令直接拒绝、不落盘 */
    private deny?: () => string | null
  ) {}

  async run(command: string, timeoutMs = DEFAULT_TIMEOUT): Promise<BashResult> {
    const cwd = this.getSandbox()
    const guard = this.deny?.() ?? null
    if (guard) {
      return { ok: false, command, cwd, code: -1, stdout: '', stderr: guard, ms: 0, truncated: false, denied: guard }
    }
    mkdirSync(cwd, { recursive: true })
    const started = Date.now()
    const denied = bashDenyReason(command)
    if (denied) {
      return { ok: false, command, cwd, code: -1, stdout: '', stderr: denied, ms: 0, truncated: false, denied }
    }
    if (this.running >= this.maxConcurrent) {
      return { ok: false, command, cwd, code: -1, stdout: '', stderr: '并发命令已达上限（2）', ms: 0, truncated: false }
    }
    this.running += 1
    const timeout = Math.min(120_000, Math.max(1000, timeoutMs))
    const shell = this.probe.pwshPath()
    const env: NodeJS.ProcessEnv = {
      PATH: this.buildPath(shell),
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      COMSPEC: process.env.COMSPEC,
      PATHEXT: process.env.PATHEXT,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE,
      HOME: process.env.HOME,
      NODE_ENV: process.env.NODE_ENV || 'development'
    }
    try {
      const out = await new Promise<{ code: number; stdout: string; stderr: string; truncated: boolean }>((resolve) => {
        execFile(
          shell,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
          { cwd, env, timeout, maxBuffer: MAX_OUT, windowsHide: true },
          (err, stdout, stderr) => {
            const code = err && typeof (err as { code?: number }).code === 'number' ? Number((err as { code?: number }).code) : err ? 1 : 0
            let so = stdout ?? ''
            let se = stderr ?? ''
            let truncated = false
            if (so.length > MAX_OUT) {
              so = so.slice(0, MAX_OUT)
              truncated = true
            }
            if (se.length > MAX_OUT) {
              se = se.slice(0, MAX_OUT)
              truncated = true
            }
            if (err && /maxBuffer/i.test(String((err as Error).message))) truncated = true
            resolve({ code, stdout: so, stderr: se, truncated })
          }
        )
      })
      return {
        ok: out.code === 0,
        command,
        cwd,
        code: out.code,
        stdout: out.stdout,
        stderr: out.stderr,
        ms: Date.now() - started,
        truncated: out.truncated
      }
    } finally {
      this.running -= 1
    }
  }

  private buildPath(shell: string): string {
    const parts = [dirname(shell)]
    for (const t of this.probe.get().toolchains) {
      if (t.available && t.path && !t.path.endsWith('.cmd')) parts.push(dirname(t.path))
    }
    const sys = process.env.SystemRoot || 'C:\\Windows'
    parts.push(`${sys}\\System32`, `${sys}\\System32\\WindowsPowerShell\\v1.0`, sys)
    parts.push('C:\\Program Files\\nodejs', 'C:\\Program Files\\Git\\cmd')
    if (process.env.APPDATA) parts.push(join(process.env.APPDATA, 'npm'))
    if (process.env.LOCALAPPDATA) parts.push(join(process.env.LOCALAPPDATA, 'Programs', 'nodejs'))
    return [...new Set(parts)].join(';')
  }
}
