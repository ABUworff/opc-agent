import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { ProjectFile } from '../../shared/protocol'
import { BoundaryError, resolveWithin } from './boundary'

export type ImportCardKind = 'file' | 'source' | 'md' | 'html' | 'sheet' | 'doc'

export type FileImportResult =
  | {
      ok: true
      sourcePath: string
      relativePath: string
      file: ProjectFile
      hash: string
      cardKind: ImportCardKind
      content?: string
      /** 是否真的解析成结构；docx/xlsx/pptx 在 I2 之前恒为 false */
      parsed?: boolean
      /** 降级必须留痕：写清没解析 / 截断 / 编码回退 */
      warning?: string
    }
  | { ok: false; sourcePath: string; detail: string }

export type FileImportLimits = { maxFileBytes: number; maxTotalBytes: number }

/**
 * P1-6：项目授权钩子（由 RelaySession 注入，FileTools 不自持授权状态）。
 * - deny: 绑定项目但未授权/已撤销时返回错误文案，所有读写直接拒绝；
 * - scope: 绑定项目后把相对路径解析到项目 root（含真实路径校验）；
 * - runtimeRoot: 应用自身产物（demo 站点、导入缓存）固定落会话沙箱，不写用户项目目录。
 */
export type FileAccessHooks = {
  deny?: () => string | null
  scope?: (input: string) => { ok: true; abs: string } | { ok: false; detail: string } | null
  runtimeRoot?: () => string
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const FILE_PREVIEW_EXTENSIONS = new Set(['.html', '.htm', '.md', '.markdown', '.docx', '.xlsx', '.pptx'])
const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.text',
  '.log',
  '.json',
  '.csv',
  '.xml',
  '.yaml',
  '.yml',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.css'
])

/**
 * C15：扩展名 → 目标卡片类型的显式查表。
 * 不再用 `isText && !preview` 这种间接判断（那会让 md 落成 file 卡）。
 */
function targetCardKind(ext: string): { kind: ImportCardKind; parse: 'text' | 'csv' | 'html' | 'none'; warning?: string } {
  if (ext === '.md' || ext === '.markdown') return { kind: 'md', parse: 'text' }
  if (ext === '.html' || ext === '.htm') return { kind: 'html', parse: 'html' }
  if (ext === '.csv') return { kind: 'sheet', parse: 'csv' }
  if (TEXT_EXTENSIONS.has(ext)) return { kind: 'source', parse: 'text' }
  if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx') {
    return {
      kind: 'file',
      parse: 'none',
      warning: `${ext.slice(1)} 解析将在后续版本支持（I2）；已按原文件保留，可外部打开`
    }
  }
  return { kind: 'file', parse: 'none' }
}

export type FileReadResult = {
  ok: boolean
  path?: string
  content?: string
  hash?: string
  size?: number
  lines?: number
  truncated?: boolean
  detail?: string
}

export type FileWriteResult = { ok: boolean; path?: string; hash?: string; size?: number; detail?: string }

const MAX_READ = 200_000
const MAX_WRITE = 1_000_000

export const sha12 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex').slice(0, 12)

/** 文件工具：路径锁在会话沙箱（或已授权项目 root）内，写操作 CAS + 原子替换 */
export class FileTools {
  constructor(
    private getSandbox: () => string,
    private importLimits: FileImportLimits = { maxFileBytes: 50_000_000, maxTotalBytes: 200_000_000 },
    private access: FileAccessHooks = {}
  ) {}

  private sandbox(): string {
    const dir = this.getSandbox()
    mkdirSync(dir, { recursive: true })
    return resolve(dir)
  }

  /** 对外暴露的路径闸门：上传 / 外部打开等只需要「在沙箱内」的确认 */
  resolve(input: string): { ok: true; abs: string } | { ok: false; detail: string } {
    return this.resolvePath(input)
  }

  private resolvePath(input: string): { ok: true; abs: string } | { ok: false; detail: string } {
    const denied = this.access.deny?.()
    if (denied) return { ok: false, detail: denied }
    const scoped = this.access.scope?.(input)
    if (scoped) return scoped
    const sandbox = this.sandbox()
    try {
      return { ok: true, abs: resolveWithin(sandbox, input ?? '') }
    } catch (error) {
      return { ok: false, detail: error instanceof BoundaryError ? error.message : '路径不可用' }
    }
  }

  /** 应用自身产物的落点：固定会话沙箱，绝不写进用户授权的项目目录 */
  private runtimeSandbox(): string {
    const dir = resolve(this.access.runtimeRoot?.() ?? this.getSandbox())
    mkdirSync(dir, { recursive: true })
    return dir
  }

  read(input: string, maxChars = MAX_READ): FileReadResult {
    const r = this.resolvePath(input)
    if (!r.ok) return { ok: false, detail: r.detail }
    if (!existsSync(r.abs)) return { ok: false, detail: `文件不存在：${input}` }
    const st = statSync(r.abs)
    if (!st.isFile()) return { ok: false, detail: `不是文件：${input}` }
    if (st.size > 2_000_000) return { ok: false, detail: `文件过大（${st.size} 字节），拒绝直接读取` }
    const buf = readFileSync(r.abs)
    const full = buf.toString('utf8')
    const content = full.slice(0, maxChars)
    return {
      ok: true,
      path: r.abs,
      content,
      hash: sha12(buf),
      size: buf.length,
      lines: full.split('\n').length,
      truncated: full.length > content.length
    }
  }

  /** 二进制读取（office 导入用）：仍锁在沙箱内，上限 50MB */
  readBinary(input: string): { ok: boolean; buffer?: Buffer; name?: string; detail?: string } {
    const r = this.resolvePath(input)
    if (!r.ok) return { ok: false, detail: r.detail }
    if (!existsSync(r.abs)) return { ok: false, detail: `文件不存在：${input}` }
    const st = statSync(r.abs)
    if (!st.isFile()) return { ok: false, detail: `不是文件：${input}` }
    if (st.size > 50_000_000) return { ok: false, detail: `文件过大（${st.size} 字节，上限 50MB）` }
    try {
      return { ok: true, buffer: readFileSync(r.abs), name: basename(r.abs) }
    } catch (err) {
      return { ok: false, detail: `读取失败：${(err as Error).message}` }
    }
  }

  list(input = '.'): { ok: boolean; path?: string; entries?: { name: string; type: 'file' | 'dir'; size: number }[]; detail?: string } {
    const r = this.resolvePath(input)
    if (!r.ok) return { ok: false, detail: r.detail }
    if (!existsSync(r.abs)) return { ok: false, detail: `目录不存在：${input}` }
    const entries = readdirSync(r.abs, { withFileTypes: true })
      .map((d) => ({
        name: d.name,
        type: (d.isDirectory() ? 'dir' : 'file') as 'file' | 'dir',
        size: d.isDirectory() ? 0 : statSync(join(r.abs, d.name)).size
      }))
      .slice(0, 200)
    return { ok: true, path: r.abs, entries }
  }

  write(input: string, content: string, baseHash?: string): FileWriteResult {
    const r = this.resolvePath(input)
    if (!r.ok) return { ok: false, detail: r.detail }
    if (Buffer.byteLength(content, 'utf8') > MAX_WRITE) return { ok: false, detail: 'STORAGE_FULL：单文件存储空间不足' }
    const exists = existsSync(r.abs)
    const currentHash = exists ? sha12(readFileSync(r.abs)) : ''
    if (baseHash && baseHash !== currentHash) {
      return { ok: false, detail: `BASE_HASH_MISMATCH：期望 ${baseHash}，实际 ${currentHash || '(不存在)'}` }
    }
    if (!exists && baseHash) return { ok: false, detail: 'BASE_HASH_MISMATCH：目标文件不存在' }
    mkdirSync(dirname(r.abs), { recursive: true })
    const tmp = join(dirname(r.abs), `.${Date.now()}.relay.tmp`)
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, r.abs)
    return { ok: true, path: r.abs, hash: sha12(content), size: Buffer.byteLength(content, 'utf8') }
  }

  /** 二进制写入（xlsx/pptx/PDF 导出落沙箱） */
  writeBinary(input: string, buffer: Buffer): FileWriteResult {
    const r = this.resolvePath(input)
    if (!r.ok) return { ok: false, detail: r.detail }
    if (buffer.length > 20_000_000) return { ok: false, detail: '单文件超过 20MB 上限' }
    mkdirSync(dirname(r.abs), { recursive: true })
    const tmp = join(dirname(r.abs), `.${Date.now()}.relay.tmp`)
    writeFileSync(tmp, buffer)
    renameSync(tmp, r.abs)
    return { ok: true, path: r.abs, hash: sha12(buffer), size: buffer.length }
  }

  async importFiles(paths: string[]): Promise<FileImportResult[]> {
    const dir = join(this.runtimeSandbox(), 'files')
    await mkdir(dir, { recursive: true })
    let used = 0
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isFile()) used += (await stat(join(dir, entry.name))).size
    }
    const results: FileImportResult[] = []
    for (const [index, input] of paths.entries()) {
      const sourcePath = resolve(input)
      const ext = extname(sourcePath).toLowerCase()
      const isImage = IMAGE_EXTENSIONS.has(ext)
      const isFilePreview = isImage || FILE_PREVIEW_EXTENSIONS.has(ext)
      const isText = TEXT_EXTENSIONS.has(ext)
      if (!isFilePreview && !isText) {
        results.push({ ok: false, sourcePath, detail: `格式不支持：${ext || '无扩展名'}` })
        continue
      }
      try {
        const info = await stat(sourcePath)
        if (!info.isFile()) {
          results.push({ ok: false, sourcePath, detail: '不是可导入的文件' })
          continue
        }
        if (info.size > this.importLimits.maxFileBytes) {
          results.push({
            ok: false,
            sourcePath,
            detail: `文件过大：${info.size} 字节，单文件上限 ${this.importLimits.maxFileBytes} 字节`
          })
          continue
        }
        if (used + info.size > this.importLimits.maxTotalBytes) {
          results.push({
            ok: false,
            sourcePath,
            detail: `STORAGE_FULL：沙箱容量已满，会话上限 ${this.importLimits.maxTotalBytes} 字节`
          })
          continue
        }
        const buf = await readFile(sourcePath)
        const hash = createHash('sha256').update(buf).digest('hex')
        const safeName = basename(sourcePath).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(-120) || 'import'
        const targetName = `${hash.slice(0, 12)}-${Date.now().toString(36)}-${index}-${safeName}`
        const target = join(dir, targetName)
        const tmp = `${target}.tmp`
        try {
          await writeFile(tmp, buf)
          await rename(tmp, target)
        } catch (err) {
          rmSync(tmp, { force: true })
          throw err
        }
        const plan = targetCardKind(ext)
        let content: string | undefined
        let warning = plan.warning
        let parsed = plan.parse !== 'none'
        if (plan.parse !== 'none') {
          let text = buf.toString('utf8')
          if (text.includes('\uFFFD')) {
            try {
              text = new TextDecoder('gbk').decode(buf)
              warning = '编码不是 UTF-8，已按 GBK 回落解析'
            } catch {
              warning = '编码无法识别，已按 UTF-8 尽力解析'
            }
          }
          if (plan.parse === 'csv') {
            const rows = text.split(/\r?\n/)
            if (rows.length > 500) {
              text = rows.slice(0, 500).join('\n')
              warning = `表格超过 500 行，已截断前 500 行`
            }
          }
          content = text
        } else {
          parsed = false
        }
        results.push({
          ok: true,
          sourcePath,
          relativePath: join('files', targetName),
          file: { name: basename(sourcePath), path: target, kind: isImage ? 'image' : ext === '.docx' ? 'docx' : 'other', size: info.size, mtime: info.mtimeMs },
          hash,
          cardKind: isImage ? 'file' : plan.kind,
          content,
          parsed,
          warning
        })
        used += info.size
      } catch (err) {
        results.push({ ok: false, sourcePath, detail: `导入失败：${(err as Error).message}` })
      }
    }
    return results
  }

  /** 应用侧二进制写入（截图等），固定落运行时沙箱，不走项目授权 scope */
  writeRuntimeBinary(input: string, buffer: Buffer): FileWriteResult {
    let abs: string
    try {
      abs = resolveWithin(this.runtimeSandbox(), input)
    } catch (error) {
      return { ok: false, detail: error instanceof BoundaryError ? error.message : '路径不可用' }
    }
    if (buffer.length > 20_000_000) return { ok: false, detail: '单文件超过 20MB 上限' }
    mkdirSync(dirname(abs), { recursive: true })
    const tmp = join(dirname(abs), `.${Date.now()}.relay.tmp`)
    writeFileSync(tmp, buffer)
    renameSync(tmp, abs)
    return { ok: true, path: abs, hash: sha12(buffer), size: buffer.length }
  }

  /** 沙箱里预置一个可被 agent 修改、可 npm build 的最小官网 */
  ensureDemoSite(): void {
    const sandbox = this.runtimeSandbox()
    const index = join(sandbox, 'index.html')
    if (!existsSync(index)) {
      writeFileSync(
        index,
        '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>Relay Demo</title></head>\n<body><h1>Relay Demo</h1><p>由 Relay 沙箱生成的演示站点。</p></body></html>\n',
        'utf8'
      )
    }
    const build = join(sandbox, 'build.js')
    if (!existsSync(build)) {
      writeFileSync(
        build,
        "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});const html=fs.readFileSync('index.html','utf8');fs.writeFileSync('dist/index.html',html.replace('</body>','<footer>built by Relay</footer></body>'));console.log('build ok');\n",
        'utf8'
      )
    }
    const pkg = join(sandbox, 'package.json')
    if (!existsSync(pkg)) {
      writeFileSync(pkg, JSON.stringify({ name: 'relay-demo', private: true, scripts: { build: 'node build.js' } }, null, 2), 'utf8')
    }
  }
}
