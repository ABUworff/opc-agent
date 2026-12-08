import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, extname, join, relative } from 'node:path'
import { BoundaryError, resolveWithin } from './boundary'

/**
 * coding 专有执行簇（B4）。
 * 全部 cwd 锁在会话沙箱内；只读检查类跑子进程，写文件走原子替换。
 * 没有 linter / tsc / test 脚本时如实回 available:false，绝不伪造「通过」。
 */

export type CodeHit = { file: string; line: number; text: string }

export type CodingResult<T> = ({ ok: true } & T) | { ok: false; detail: string; available?: boolean }

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'release', '.cache', 'coverage'])
const TEXT_EXT = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.scss',
  '.html',
  '.htm',
  '.md',
  '.txt',
  '.yml',
  '.yaml',
  '.xml',
  '.vue',
  '.py',
  '.ps1',
  '.sh',
  '.toml'
])
const MAX_FILE = 512 * 1024
const MAX_FILES = 4000

function walk(root: string, out: string[] = [], depth = 0): string[] {
  if (depth > 12 || out.length >= MAX_FILES) return out
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true }) as unknown as import('node:fs').Dirent[]
  } catch {
    return out
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) break
    if (entry.name.startsWith('.') && entry.name !== '.env.example') continue
    const abs = join(root, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(abs, out, depth + 1)
    } else if (entry.isFile()) {
      if (!TEXT_EXT.has(extname(entry.name).toLowerCase())) continue
      try {
        if (statSync(abs).size > MAX_FILE) continue
      } catch {
        continue
      }
      out.push(abs)
    }
  }
  return out
}

function run(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: Math.min(120_000, Math.max(2000, timeoutMs)),
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: env ?? process.env
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: number }).code === 'number' ? Number((err as { code?: number }).code) : err ? 1 : 0
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
  })
}

export class CodingTools {
  constructor(
    private getSandbox: () => string,
    /** P1-6：绑定项目但未授权/已撤销时返回错误文案，所有 coding 动作直接拒绝 */
    private deny?: () => string | null
  ) {}

  private sandbox(): string {
    const dir = this.getSandbox()
    mkdirSync(dir, { recursive: true })
    return dir
  }

  private denied(): string | null {
    return this.deny?.() ?? null
  }

  /** 路径闸门：词法越界 + 软链/junction 逃逸都由 boundary 统一拒绝 */
  private inside(rel: string): { ok: true; abs: string } | { ok: false; detail: string } {
    const root = this.sandbox()
    try {
      return { ok: true, abs: resolveWithin(root, rel) }
    } catch (error) {
      return { ok: false, detail: error instanceof BoundaryError ? error.message : `路径越界：${rel}` }
    }
  }

  /** code.search：全仓检索，替代让模型猜路径 */
  search(query: string, limit = 30): { ok: boolean; hits: CodeHit[]; scanned: number; truncated: boolean; detail?: string } {
    const q = query.trim()
    if (!q) return { ok: false, hits: [], scanned: 0, truncated: false, detail: '缺少 query' }
    if (q.length > 200) return { ok: false, hits: [], scanned: 0, truncated: false, detail: 'query 过长（上限 200 字）' }
    const denied = this.denied()
    if (denied) return { ok: false, hits: [], scanned: 0, truncated: false, detail: denied }
    const root = this.sandbox()
    const files = walk(root)
    const hits: CodeHit[] = []
    let truncated = false
    const lower = q.toLowerCase()
    for (const file of files) {
      let text = ''
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      if (!text.toLowerCase().includes(lower)) continue
      const lines = text.split(/\r?\n/)
      for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i].toLowerCase().includes(lower)) continue
        hits.push({ file: relative(root, file).split('\\').join('/'), line: i + 1, text: lines[i].trim().slice(0, 200) })
        if (hits.length >= limit) {
          truncated = true
          break
        }
      }
      if (truncated) break
    }
    return { ok: true, hits, scanned: files.length, truncated }
  }

  /** code.patch：按块精确匹配替换；找不到的块进 rejected，不做模糊改写 */
  patch(
    path: string,
    blocks: { find: string; replace: string }[]
  ): { ok: boolean; applied: number; rejected: { index: number; reason: string }[]; hash?: string; detail?: string } {
    const denied = this.denied()
    if (denied) return { ok: false, applied: 0, rejected: [], detail: denied }
    const r = this.inside(path)
    if (!r.ok) return { ok: false, applied: 0, rejected: [], detail: r.detail }
    if (!existsSync(r.abs)) return { ok: false, applied: 0, rejected: [], detail: '目标文件不存在' }
    if (!blocks.length) return { ok: false, applied: 0, rejected: [], detail: '缺少 blocks' }
    let text = readFileSync(r.abs, 'utf8')
    const rejected: { index: number; reason: string }[] = []
    let applied = 0
    blocks.forEach((block, index) => {
      if (typeof block.find !== 'string' || !block.find) {
        rejected.push({ index, reason: 'find 为空' })
        return
      }
      const at = text.indexOf(block.find)
      if (at < 0) {
        rejected.push({ index, reason: 'find 未匹配到原文' })
        return
      }
      text = `${text.slice(0, at)}${block.replace ?? ''}${text.slice(at + block.find.length)}`
      applied += 1
    })
    if (!applied) return { ok: false, applied: 0, rejected, detail: '没有任何块匹配成功，文件未改动' }
    const tmp = join(dirname(r.abs), `.${Date.now()}.relay.tmp`)
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, r.abs)
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 12)
    return { ok: true, applied, rejected, hash }
  }

  /** lint：只在沙箱装了 eslint 时跑，否则如实说不可用 */
  async lint(): Promise<{ ok: boolean; available: boolean; errors: string[]; detail?: string }> {
    const denied = this.denied()
    if (denied) return { ok: false, available: false, errors: [], detail: denied }
    const root = this.sandbox()
    const bin = process.platform === 'win32' ? join(root, 'node_modules', '.bin', 'eslint.cmd') : join(root, 'node_modules', '.bin', 'eslint')
    if (!existsSync(bin)) {
      return { ok: false, available: false, errors: [], detail: '沙箱内没有 ESLint（未安装），不伪造 lint 结果' }
    }
    const res = await run(bin, ['.', '--format', 'json'], root, 60_000)
    const errors: string[] = []
    try {
      const parsed = JSON.parse(res.stdout) as { filePath?: string; messages?: { line?: number; ruleId?: string; message?: string }[] }[]
      for (const file of parsed) {
        for (const m of file.messages ?? []) {
          errors.push(`${relative(root, file.filePath ?? '').split('\\').join('/')}:${m.line ?? 0} ${m.ruleId ?? 'lint'} ${m.message ?? ''}`)
          if (errors.length >= 20) break
        }
        if (errors.length >= 20) break
      }
    } catch {
      if (res.stderr) errors.push(res.stderr.slice(0, 400))
    }
    return { ok: errors.length === 0, available: true, errors }
  }

  /** typecheck：沙箱有 tsconfig 才跑，只回前 20 条错误 */
  async typecheck(): Promise<{ ok: boolean; available: boolean; errors: string[]; detail?: string }> {
    const denied = this.denied()
    if (denied) return { ok: false, available: false, errors: [], detail: denied }
    const root = this.sandbox()
    if (!existsSync(join(root, 'tsconfig.json'))) {
      return { ok: false, available: false, errors: [], detail: '沙箱内没有 tsconfig.json，跳过类型检查' }
    }
    const tscCandidates = [
      join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
      join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc')
    ]
    const tsc = tscCandidates.find((p) => existsSync(p))
    if (!tsc) return { ok: false, available: false, errors: [], detail: '找不到 typescript 编译器' }
    const res = await run(process.execPath, [tsc, '--noEmit', '-p', 'tsconfig.json'], root, 90_000)
    const errors = `${res.stdout}\n${res.stderr}`
      .split(/\r?\n/)
      .filter((l) => /error TS\d+/.test(l))
      .slice(0, 20)
      .map((l) => l.trim())
    return { ok: errors.length === 0 && res.code === 0, available: true, errors }
  }

  /** test：读 package.json 的 scripts.test，没有就如实说 */
  async test(): Promise<{ ok: boolean; available: boolean; passed: number; failed: number; failures: string[]; detail?: string }> {
    const denied = this.denied()
    if (denied) return { ok: false, available: false, passed: 0, failed: 0, failures: [], detail: denied }
    const root = this.sandbox()
    const pkgPath = join(root, 'package.json')
    if (!existsSync(pkgPath)) {
      return { ok: false, available: false, passed: 0, failed: 0, failures: [], detail: '沙箱内没有 package.json' }
    }
    let script = ''
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> }
      script = pkg.scripts?.test ?? ''
    } catch {
      return { ok: false, available: false, passed: 0, failed: 0, failures: [], detail: 'package.json 解析失败' }
    }
    if (!script || /no test specified/.test(script)) {
      return { ok: false, available: false, passed: 0, failed: 0, failures: [], detail: 'package.json 没有 test 脚本' }
    }
    const comspec = process.env.ComSpec || 'cmd.exe'
    const res = await run(comspec, ['/c', 'npm', 'test', '--silent'], root, 120_000)
    const out = `${res.stdout}\n${res.stderr}`
    const failLines = out
      .split(/\r?\n/)
      .filter((l) => /(not ok|✖|✗|FAILED|AssertionError|Error:)/i.test(l))
      .slice(0, 12)
      .map((l) => l.trim().slice(0, 220))
    const passMatch = [...out.matchAll(/(\d+)\s*(?:passing|passed)/gi)].pop()
    const failMatch = [...out.matchAll(/(\d+)\s*(?:failing|failed)/gi)].pop()
    return {
      ok: res.code === 0,
      available: true,
      passed: passMatch ? Number(passMatch[1]) : 0,
      failed: failMatch ? Number(failMatch[1]) : failLines.length,
      failures: failLines
    }
  }

  /** git.status：只读，列改动文件 */
  async gitStatus(): Promise<{ ok: boolean; branch: string; changes: { path: string; status: string }[]; detail?: string }> {
    const denied = this.denied()
    if (denied) return { ok: false, branch: '', changes: [], detail: denied }
    const root = this.sandbox()
    if (!existsSync(join(root, '.git'))) {
      return { ok: false, branch: '', changes: [], detail: '沙箱不是 git 仓库' }
    }
    const res = await run('git', ['status', '--porcelain', '-b'], root, 20_000)
    if (res.code !== 0) return { ok: false, branch: '', changes: [], detail: res.stderr.slice(0, 300) || 'git status 失败' }
    const lines = res.stdout.split(/\r?\n/).filter(Boolean)
    const branch = (lines.find((l) => l.startsWith('##')) ?? '## (detached)').replace(/^##\s*/, '')
    const changes = lines
      .filter((l) => !l.startsWith('##'))
      .slice(0, 100)
      .map((l) => ({ status: l.slice(0, 2).trim(), path: l.slice(3).trim() }))
    return { ok: true, branch, changes }
  }
}
