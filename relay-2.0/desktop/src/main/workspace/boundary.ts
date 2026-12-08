import { lstatSync, realpathSync, readdirSync, statSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ProjectFile } from '../../shared/protocol'

/**
 * 十二-1A：工作区边界服务。
 *
 * 所有「把用户/模型给的相对路径映射成磁盘绝对路径」的地方都必须走这里，
 * 而不是各写一遍 `startsWith` 字符串比较——后者可以被 `../同名前缀目录` 绕过。
 *
 * P1-6（项目目录真实授权）在此之上补了四类校验：
 * 1. 编码穿越（%2e%2e / ..%5c）、UNC、盘符、POSIX 绝对路径、设备名、尾点/尾空格；
 * 2. 目标不存在时的祖先 realpath 比对（堵住「新文件穿过 junction」的洞）；
 * 3. 逐段 lstat：路径上任何一段是符号链接/junction 一律拒绝（含断链）；
 * 4. pathInside 在 win32 上大小写不敏感，且用 path.sep 而不是字符串前缀。
 */

export type BoundaryPaths = {
  dir: string
  sandboxDir: string
  evidenceDir: string
  exportDir: string
}

export type ArtifactGroup = 'export' | 'evidence' | 'download' | 'file' | 'asset'

export type ArtifactFile = ProjectFile & { relativePath: string; group: ArtifactGroup }

export class BoundaryError extends Error {
  readonly code = 'UNSAFE_PATH'
  constructor(detail: string) {
    super(`UNSAFE_PATH：${detail}`)
    this.name = 'BoundaryError'
  }
}

const MAX_ARTIFACTS = 400
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const DOCX_EXT = new Set(['.docx'])
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac'])
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.mkv'])

/** 扩展名 → 文件卡类型（音频/视频要能被面板点开并直接播放） */
function fileKind(ext: string): ProjectFile['kind'] {
  if (IMAGE_EXT.has(ext)) return 'image'
  if (DOCX_EXT.has(ext)) return 'docx'
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (VIDEO_EXT.has(ext)) return 'video'
  return 'other'
}
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i
const WIN32 = process.platform === 'win32'

const isWinAbs = (value: string): boolean => /^[a-zA-Z]:/.test(value)

/** 大小写不敏感（win32）的「child 是否位于 parent 内」判断，parent 自身也算在内。 */
export function pathInside(parentAbs: string, childAbs: string): boolean {
  const parent = resolve(parentAbs)
  const child = resolve(childAbs)
  const norm = (value: string): string => (WIN32 ? value.toLowerCase() : value)
  const p = norm(parent).replace(/[\\/]+$/, '')
  const c = norm(child).replace(/[\\/]+$/, '')
  if (!p) return true
  return c === p || c.startsWith(p + sep)
}

/**
 * 解析出「最深的已存在祖先」的真实路径，再把不存在的尾巴接回去。
 * 目标不存在（新建文件）时也能拿到穿过 junction 之后的真实父路径。
 */
export function realpathDeep(targetAbs: string): string {
  const target = resolve(targetAbs)
  let current = target
  const missing: string[] = []
  for (let guard = 0; guard < 64; guard += 1) {
    try {
      const real = realpathSync.native(current)
      return missing.length > 0 ? resolve(real, ...missing.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return target
      missing.push(basename(current))
      current = parent
    }
  }
  return target
}

/** 逐段 lstat：路径上出现符号链接 / junction 立即拒绝（断链也算，避免写穿断链）。 */
function assertNoSymlinkHop(base: string, target: string): void {
  const rel = relative(base, target)
  if (!rel) return
  if (rel.startsWith('..')) throw new BoundaryError('越界')
  let current = base
  for (const seg of rel.split(sep).filter(Boolean)) {
    current = join(current, seg)
    let info
    try {
      info = lstatSync(current)
    } catch {
      // 这一层不存在，后续层必然也不存在，交给 realpathDeep 的祖先比对
      return
    }
    if (info.isSymbolicLink()) throw new BoundaryError('软链越界')
  }
}

export type SafePathOptions = {
  /** URL 路径允许以 / 开头（预览静态服务）；普通文件 API 不允许。 */
  allowLeadingSlash?: boolean
}

/**
 * 校验并归一化一个相对路径。
 * 返回用 / 连接、无前导分隔符的相对路径（'' 表示 root 自身）。
 */
export function assertRelativeSafe(relative: string, options: SafePathOptions = {}): string {
  if (typeof relative !== 'string') throw new BoundaryError('路径必须是字符串')
  if (relative.length > 4096) throw new BoundaryError('路径过长')
  if (relative.includes('\0')) throw new BoundaryError('包含空字节')
  let decoded: string
  try {
    decoded = decodeURIComponent(relative)
  } catch {
    throw new BoundaryError('编码非法')
  }
  if (decoded.includes('\0')) throw new BoundaryError('包含空字节')

  // UNC 与 Windows 设备前缀（\\\\server、//server、\\\\?\\C:、\\\\.\\）必须在折叠分隔符之前判断，
  // 否则 //server/share 会被折叠成 /server/share 当成相对路径放行。
  if (/^[\\/]{2}/.test(decoded) || /^[\\/]{2}[?.][\\/]/.test(decoded)) {
    throw new BoundaryError('绝对/UNC 路径')
  }
  const unified = decoded.replace(/[\\/]+/g, '/')
  if (/^[a-zA-Z]:/.test(unified)) throw new BoundaryError('盘符绝对路径')
  if (isWinAbs(decoded)) throw new BoundaryError('盘符绝对路径')

  const leadingSlash = /^\//.test(unified)
  if (leadingSlash && !options.allowLeadingSlash) throw new BoundaryError('绝对路径')
  let stripped = unified.replace(/^\/+/, '')
  if (isAbsolute(stripped) && !options.allowLeadingSlash) throw new BoundaryError('绝对路径')

  if (stripped === '' || stripped === '.') return ''
  const segs = stripped.split('/').filter((seg) => seg !== '' && seg !== '.')
  for (const seg of segs) {
    if (seg === '..') throw new BoundaryError('包含上级目录 ..')
    if (WIN32) {
      if (seg.includes(':')) throw new BoundaryError('非法路径段（盘符/数据流）')
      if (WIN_RESERVED.test(seg)) throw new BoundaryError('非法路径段（设备名）')
      if (/[. ]$/.test(seg)) throw new BoundaryError('非法路径段（结尾点/空格）')
    }
  }
  stripped = segs.join('/')
  return stripped
}

/**
 * 把相对路径解析到 root 内，并完成「真实路径」边界校验。
 * root 必须是已存在的绝对目录（项目授权根 / 会话沙箱）。
 */
export function resolveWithin(rootAbs: string, relative: string, options: SafePathOptions = {}): string {
  const base = resolve(rootAbs)
  const safe = assertRelativeSafe(relative, options)
  const abs = safe === '' ? base : resolve(base, ...safe.split('/'))
  if (abs !== base && !pathInside(base, abs)) throw new BoundaryError('越界')
  if (!existsDir(base)) throw new BoundaryError('根目录不可用')
  assertNoSymlinkHop(base, abs)
  const realBase = realpathDeep(base)
  const realTarget = realpathDeep(abs)
  if (!pathInside(realBase, realTarget)) throw new BoundaryError('软链越界')
  return abs
}

function existsDir(target: string): boolean {
  const info = statSync(target, { throwIfNoEntry: false })
  return Boolean(info && info.isDirectory())
}

export class WorkspaceBoundary {
  constructor(private readonly paths: BoundaryPaths) {}

  /** 解码后做安全校验，返回归一化相对路径（URL 允许前导 /） */
  assertSafe(relative: string): string {
    return assertRelativeSafe(relative, { allowLeadingSlash: true })
  }

  /**
   * 把相对路径解析到 root 内。默认 root 是会话沙箱。
   * 目录边界用 resolve() + pathInside 判断，并对真实路径（软链/junction）再做一次校验。
   */
  resolveInside(relative: string, root: string = this.paths.sandboxDir): string {
    return resolveWithin(root, relative, { allowLeadingSlash: true })
  }

  /** 允许渲染层预览读取的绝对路径：只限本会话产物目录内（含真实路径校验） */
  isArtifactPath(abs: string): boolean {
    const target = resolve(abs)
    for (const root of this.artifactRoots()) {
      const base = resolve(root)
      if (!pathInside(base, target)) continue
      try {
        if (pathInside(realpathDeep(base), realpathDeep(target))) return true
      } catch {
        return false
      }
    }
    return false
  }

  private artifactRoots(): string[] {
    return [
      this.paths.evidenceDir,
      this.paths.exportDir,
      join(this.paths.sandboxDir, 'downloads'),
      join(this.paths.sandboxDir, 'files'),
      // TTS / 截图 / 合成产物落在 assets/，必须能被预览与文件面板读到
      join(this.paths.sandboxDir, 'assets')
    ]
  }

  /** 枚举当前工作区的 evidence/ + exports/ + downloads/ + files/，跨会话隔离 */
  artifacts(): ArtifactFile[] {
    const out: ArtifactFile[] = []
    const groups: { dir: string; group: ArtifactGroup }[] = [
      { dir: this.paths.exportDir, group: 'export' },
      { dir: this.paths.evidenceDir, group: 'evidence' },
      { dir: join(this.paths.sandboxDir, 'downloads'), group: 'download' },
      { dir: join(this.paths.sandboxDir, 'files'), group: 'file' },
      { dir: join(this.paths.sandboxDir, 'assets'), group: 'asset' }
    ]
    for (const { dir, group } of groups) {
      let items: Dirent[]
      try {
        items = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const item of items) {
        if (!item.isFile()) continue
        const path = join(dir, item.name)
        const info = statSync(path, { throwIfNoEntry: false })
        if (!info || !info.isFile() || info.size === 0) continue
        const ext = extname(item.name).toLowerCase()
        const kind: ProjectFile['kind'] = fileKind(ext)
        out.push({
          name: item.name,
          path,
          kind,
          size: info.size,
          mtime: info.mtimeMs,
          relativePath: join(groupPath(group), item.name),
          group
        })
      }
    }
    out.sort((a, b) => b.mtime - a.mtime)
    return out.slice(0, MAX_ARTIFACTS)
  }
}

function groupPath(group: ArtifactGroup): string {
  if (group === 'export') return 'exports'
  if (group === 'evidence') return 'evidence'
  if (group === 'download') return 'downloads'
  if (group === 'asset') return 'assets'
  return 'files'
}
