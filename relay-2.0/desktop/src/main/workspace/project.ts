import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { BoundaryError, pathInside, resolveWithin } from './boundary'
import { ProjectGrants, verifyRootStillValid, type AuthCode, type ProjectRef } from './grants'
import type {
  ProjectFailure,
  ProjectGrantResult,
  ProjectLifecycleAction,
  ProjectLifecycleResult,
  ProjectListResult,
  ProjectStatusResult
} from '../../shared/ipc'

/**
 * P1-6：项目工作区（Agent 工具的真正 root）。
 *
 * 语义：
 * - 没绑定项目 -> 工具回落到会话沙箱（旧行为，不破坏未授权场景）；
 * - 绑定了项目 -> 只有「已授权 + generation 未过期 + 生命周期 active」才把 root 交给文件/bash/coding 工具；
 * - 撤销/切换/归档/回收站 -> epoch 和 generation 同时变化，root 缓存、在途写令牌、产物列表全部清空；
 * - 未授权/已撤销 -> 工具直接拒绝，错误文案里不带任何绝对路径，避免泄露别的项目位置。
 */

const MAX_WRITE_BYTES = 8 * 1024 * 1024
const MAX_READ_BYTES = 8 * 1024 * 1024
const MAX_LIST_ENTRIES = 200
const MAX_PENDING = 64
const MAX_ARTIFACTS = 200
const MAX_SNAPSHOT_ENTRIES = 4000

export type ProjectAuth = {
  projectId: string
  name: string
  root: string
  generation: number
  epoch: number
}

export type AuthOk = { ok: true; auth: ProjectAuth }
export type AuthResult = AuthOk | ProjectFailure

export type WriteToken = {
  id: string
  projectId: string
  root: string
  generation: number
  epoch: number
  relative: string
  createdAt: number
}

export type ResolveOk = {
  ok: true
  abs: string
  relative: string
  root: string
  projectId: string
  generation: number
  epoch: number
}

export type ResolveResult = ResolveOk | ProjectFailure

export type WriteOk = { ok: true; abs: string; relative: string; size: number; hash: string }
export type WriteResult = WriteOk | ProjectFailure

export type ReadOk = { ok: true; abs: string; relative: string; content: string; size: number; hash: string }
export type ReadResult = ReadOk | ProjectFailure

export type DirEntry = { name: string; type: 'file' | 'dir'; size: number }
export type ListOk = { ok: true; abs: string; entries: DirEntry[] }
export type ListResult = ListOk | ProjectFailure

export type DiskSnapshot = { exists: boolean; entries: number; bytes: number; digest: string }

/** 对目录做只读快照（不跟随符号链接）；用于证明生命周期操作没有动磁盘 */
export function snapshotDisk(rootAbs: string, maxEntries = MAX_SNAPSHOT_ENTRIES): DiskSnapshot {
  const hash = createHash('sha256')
  const root = resolve(rootAbs)
  let entries = 0
  let bytes = 0
  const walk = (dir: string, depth: number): void => {
    let items: Dirent[]
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      hash.update('unreadable\n')
      return
    }
    items.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      if (entries >= maxEntries) return
      const full = join(dir, item.name)
      let info
      try {
        info = lstatSync(full)
      } catch {
        continue
      }
      entries += 1
      const kind = info.isDirectory() ? 'd' : info.isFile() ? 'f' : info.isSymbolicLink() ? 'l' : 'o'
      hash.update(`${relative(root, full)}|${kind}|${info.size}|${info.mtimeMs}\n`)
      if (kind === 'd' && depth < 8) walk(full, depth + 1)
      else if (kind === 'f') bytes += info.size
    }
  }
  let exists = false
  try {
    exists = statSync(root).isDirectory()
    if (exists) walk(root, 0)
  } catch {
    exists = false
  }
  return { exists, entries, bytes, digest: hash.digest('hex') }
}

function failure(code: AuthCode, detail: string): ProjectFailure {
  const text = detail.startsWith(`${code}：`) ? detail : `${code}：${detail}`
  return { ok: false, code, detail: text }
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

export class ProjectWorkspace {
  private current: string | null = null
  private epoch = 0
  private cache: { projectId: string; generation: number; epoch: number; root: string } | null = null
  private pending = new Map<string, WriteToken>()
  private pendingSeq = 0
  private artifactLog: string[] = []
  private artifactProject: string | null = null

  constructor(private readonly grants: ProjectGrants) {
    this.current = grants.activeProjectId()
  }

  static shared(): ProjectWorkspace {
    if (!sharedWorkspace) sharedWorkspace = new ProjectWorkspace(sharedGrants())
    return sharedWorkspace
  }

  projectId(): string | null {
    return this.current
  }

  /** 是否绑定了项目（绑定后即视为「必须授权才能读写」，不再回落沙箱） */
  bound(): boolean {
    return this.current !== null
  }

  /** 当前授权（含 root）；失败时带授权错误码 */
  access(): AuthResult {
    const projectId = this.current
    if (!projectId) return failure('AUTH_REQUIRED', '尚未授权项目文件夹')
    const record = this.grants.record({ projectId })
    if (!record) {
      this.resetRuntime('AUTH_REQUIRED')
      return failure('AUTH_REQUIRED', '授权记录已不存在，请重新授权项目文件夹')
    }
    if (record.revokedAt !== null) return failure('AUTH_REVOKED', '项目文件夹授权已撤销')
    if (record.lifecycle !== 'active') {
      return failure('AUTH_LIFECYCLE', record.lifecycle === 'archived' ? '项目已归档，请先恢复' : '项目在回收站，请先恢复')
    }
    const cached = this.cache
    let root: string
    if (cached && cached.projectId === record.projectId && cached.generation === record.generation && cached.epoch === this.epoch) {
      root = cached.root
    } else {
      const verified = verifyRootStillValid(record.root)
      if (!verified.ok) return failure(verified.code, verified.detail)
      root = record.root
      this.cache = { projectId: record.projectId, generation: record.generation, epoch: this.epoch, root }
    }
    return {
      ok: true,
      auth: { projectId: record.projectId, name: record.name, root, generation: record.generation, epoch: this.epoch }
    }
  }

  /** 给 FileTools/BashTools/CodingTools 的拒绝原因：null = 放行 */
  deny(): string | null {
    if (!this.bound()) return null
    const auth = this.access()
    return auth.ok ? null : auth.detail
  }

  /** 工具实际 root：授权成功用项目 root，否则回落会话沙箱 */
  toolRoot(fallback: string): string {
    const auth = this.access()
    return auth.ok ? auth.auth.root : fallback
  }

  /** 给 FileTools 的 scope：未绑定返回 null（走沙箱），绑定后强制按项目 root 解析 */
  scope(input: string): { ok: true; abs: string } | { ok: false; detail: string } | null {
    if (!this.bound()) return null
    const resolved = this.resolve(input)
    return resolved.ok ? { ok: true, abs: resolved.abs } : { ok: false, detail: resolved.detail }
  }

  resolve(input: string): ResolveResult {
    const auth = this.access()
    if (!auth.ok) return auth
    let abs: string
    try {
      abs = resolveWithin(auth.auth.root, input)
    } catch (error) {
      if (error instanceof BoundaryError) {
        const text = error.message
        const outside = text.includes('越界') || text.includes('软链')
        return { ok: false, code: outside ? 'AUTH_OUTSIDE_ROOT' : 'UNSAFE_PATH', detail: text }
      }
      return failure('IO_ERROR', '路径解析失败')
    }
    if (!this.stillCurrent(auth.auth)) {
      return failure('AUTH_STALE', '项目授权状态已变化，请重新解析路径')
    }
    return {
      ok: true,
      abs,
      relative: relative(auth.auth.root, abs),
      root: auth.auth.root,
      projectId: auth.auth.projectId,
      generation: auth.auth.generation,
      epoch: auth.auth.epoch
    }
  }

  /** 在途写第 1 步：解析并登记令牌（此时根可能随后被撤销/切换） */
  beginWrite(input: string): { ok: true; token: WriteToken } | ProjectFailure {
    const resolved = this.resolve(input)
    if (!resolved.ok) return resolved
    const token: WriteToken = {
      id: `w${++this.pendingSeq}-${Date.now().toString(36)}`,
      projectId: resolved.projectId,
      root: resolved.root,
      generation: resolved.generation,
      epoch: resolved.epoch,
      relative: resolved.relative,
      createdAt: Date.now()
    }
    this.pending.set(token.id, token)
    while (this.pending.size > MAX_PENDING) {
      const oldest = this.pending.keys().next().value
      if (oldest === undefined) break
      this.pending.delete(oldest)
    }
    return { ok: true, token }
  }

  /** 在途写第 2 步：提交前复检撤销/切换/代际，绝不使用令牌里的旧 root */
  commitWrite(tokenOrId: WriteToken | string, content: string | Buffer): WriteResult {
    const id = typeof tokenOrId === 'string' ? tokenOrId : tokenOrId.id
    const token = this.pending.get(id)
    if (!token) return failure('AUTH_STALE', '在途写令牌不存在或已失效')
    this.pending.delete(id)
    const record = this.grants.record({ projectId: token.projectId })
    if (!record) return failure('AUTH_REQUIRED', '授权记录已不存在，写入取消')
    if (record.revokedAt !== null) return failure('AUTH_REVOKED', '授权已撤销，写入取消')
    if (record.lifecycle !== 'active') return failure('AUTH_LIFECYCLE', '项目不在活动状态，写入取消')
    if (this.current !== token.projectId) return failure('AUTH_SWITCHED', '已切换项目，旧项目的写入取消')
    if (record.generation !== token.generation || this.epoch !== token.epoch) {
      return failure('AUTH_STALE', '项目授权代际已变化，写入取消')
    }
    const payload = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
    if (payload.byteLength > MAX_WRITE_BYTES) return failure('IO_ERROR', '写入内容超过 8MB 上限')
    let abs: string
    try {
      abs = resolveWithin(record.root, token.relative)
    } catch (error) {
      return error instanceof BoundaryError
        ? { ok: false, code: 'AUTH_OUTSIDE_ROOT', detail: error.message }
        : failure('IO_ERROR', '写入路径解析失败')
    }
    try {
      mkdirSync(dirname(abs), { recursive: true })
      const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, payload)
      renameSync(tmp, abs)
    } catch {
      return failure('IO_ERROR', '写入失败')
    }
    this.noteArtifact(abs)
    return { ok: true, abs, relative: token.relative, size: payload.byteLength, hash: sha256(payload) }
  }

  writeFile(input: string, content: string | Buffer): WriteResult {
    const begun = this.beginWrite(input)
    if (!begun.ok) return begun
    return this.commitWrite(begun.token, content)
  }

  readText(input: string): ReadResult {
    const resolved = this.resolve(input)
    if (!resolved.ok) return resolved
    let info
    try {
      info = statSync(resolved.abs)
    } catch {
      return failure('NOT_FOUND', '文件不存在')
    }
    if (!info.isFile()) return failure('NOT_FOUND', '目标不是文件')
    if (info.size > MAX_READ_BYTES) return failure('IO_ERROR', '文件超过 8MB 上限')
    try {
      const content = readFileSync(resolved.abs, 'utf8')
      return {
        ok: true,
        abs: resolved.abs,
        relative: resolved.relative,
        content,
        size: info.size,
        hash: sha256(content)
      }
    } catch {
      return failure('IO_ERROR', '读取失败')
    }
  }

  listDir(input = '.'): ListResult {
    const resolved = this.resolve(input)
    if (!resolved.ok) return resolved
    const entries: DirEntry[] = []
    try {
      const items = readdirSync(resolved.abs, { withFileTypes: true })
      for (const item of items.slice(0, MAX_LIST_ENTRIES)) {
        const full = join(resolved.abs, item.name)
        const info = statSync(full, { throwIfNoEntry: false })
        entries.push({
          name: item.name,
          type: item.isDirectory() ? 'dir' : 'file',
          size: info?.size ?? 0
        })
      }
    } catch {
      return failure('IO_ERROR', '目录不可读')
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
    return { ok: true, abs: resolved.abs, entries }
  }

  artifacts(): { projectId: string | null; files: string[] } {
    return { projectId: this.artifactProject, files: [...this.artifactLog] }
  }

  /** 授权（并默认切换）。授权即切换：清空旧 root 缓存、在途写、产物列表 */
  grant(input: { projectId?: string; root: string; name?: string; activate?: boolean }): ProjectGrantResult {
    const granted = this.grants.grant({ ...input, activate: false })
    if (!granted.ok) return granted
    if (input.activate === false) {
      if (this.current === granted.view.projectId) this.cache = null
      return granted
    }
    const projectId = granted.view.projectId
    if (!projectId) return failure('AUTH_REQUIRED', '授权记录缺少项目 id')
    return this.switchTo({ projectId })
  }

  revoke(ref: ProjectRef | string): ProjectGrantResult {
    const result = this.grants.revoke(ref)
    if (!result.ok) return result
    if (result.view.projectId === this.current) this.resetRuntime('AUTH_REVOKED')
    return result
  }

  /** 切换项目：epoch++ 并清空 root 缓存 / 在途写 / 产物，禁止串用 */
  switchTo(ref: ProjectRef | string): ProjectStatusResult {
    const record = this.grants.record(ref)
    if (!record) return failure('AUTH_REQUIRED', '该项目尚未授权')
    if (record.revokedAt !== null) return failure('AUTH_REVOKED', '该项目授权已撤销，请重新授权')
    if (record.lifecycle !== 'active') return failure('AUTH_LIFECYCLE', '项目已归档或在回收站，不能切换')
    const activated = this.grants.activate({ projectId: record.projectId })
    if (!activated.ok) return activated
    this.epoch += 1
    this.pending.clear()
    this.cache = null
    this.artifactLog = []
    this.artifactProject = record.projectId
    this.current = record.projectId
    if (activated.record) {
      this.cache = { projectId: record.projectId, generation: activated.record.generation, epoch: this.epoch, root: activated.record.root }
    }
    return { ok: true, view: activated.view }
  }

  leave(): void {
    this.epoch += 1
    this.pending.clear()
    this.cache = null
    this.artifactLog = []
    this.artifactProject = null
    this.current = null
    this.grants.leave()
  }

  status(ref?: ProjectRef | string): ProjectStatusResult {
    if (ref === undefined && this.current) return this.grants.status({ projectId: this.current })
    return this.grants.status(ref ?? {})
  }

  list(): ProjectListResult {
    return this.grants.list()
  }

  /**
   * 归档 / 回收站 / 恢复 / 删除：只改应用内状态，前后对磁盘做快照比对。
   * 任何磁盘变化都会记审计日志并返回失败（正常情况下不可能发生）。
   */
  lifecycle(action: ProjectLifecycleAction, ref: ProjectRef | string): ProjectLifecycleResult {
    const record = this.grants.record(ref)
    if (!record) return failure('AUTH_REQUIRED', '没有该项目的授权记录')
    const before = snapshotDisk(record.root)
    const result = this.grants.setLifecycle(action, { projectId: record.projectId })
    if (!result.ok) return result
    const after = snapshotDisk(record.root)
    const diskUntouched = before.digest === after.digest
    if (record.projectId === this.current) {
      this.epoch += 1
      this.pending.clear()
      this.cache = null
      this.artifactLog = []
      if (action !== 'restore') this.current = null
    }
    if (!diskUntouched) {
      this.grants.log('disk-mutated', record, { action, before: before.digest, after: after.digest })
      return failure('IO_ERROR', '生命周期操作改动了项目文件夹内容，已记录审计日志')
    }
    this.grants.log(`lifecycle-${action}`, record, {
      before: before.digest,
      after: after.digest,
      entries: after.entries
    })
    return {
      ok: true,
      action,
      view: result.view,
      diskUntouched,
      rootExists: after.exists,
      before: before.digest.slice(0, 16),
      after: after.digest.slice(0, 16)
    }
  }

  private stillCurrent(auth: ProjectAuth): boolean {
    if (this.current !== auth.projectId || this.epoch !== auth.epoch) return false
    const record = this.grants.record({ projectId: auth.projectId })
    return Boolean(
      record &&
        record.revokedAt === null &&
        record.lifecycle === 'active' &&
        record.generation === auth.generation
    )
  }

  private noteArtifact(abs: string): void {
    if (!this.current) return
    const record = this.grants.record({ projectId: this.current })
    if (!record) return
    if (!pathInside(record.root, abs)) return
    const rel = relative(record.root, abs)
    if (this.artifactLog.includes(rel)) return
    this.artifactLog.push(rel)
    if (this.artifactLog.length > MAX_ARTIFACTS) this.artifactLog.shift()
  }

  private resetRuntime(reason: AuthCode): void {
    void reason
    this.epoch += 1
    this.pending.clear()
    this.cache = null
    this.artifactLog = []
    this.artifactProject = this.current
  }
}

let sharedGrantsInstance: ProjectGrants | null = null
let sharedWorkspace: ProjectWorkspace | null = null

export function sharedGrants(): ProjectGrants {
  if (!sharedGrantsInstance) sharedGrantsInstance = new ProjectGrants()
  return sharedGrantsInstance
}

export function sharedProjectWorkspace(): ProjectWorkspace {
  return ProjectWorkspace.shared()
}
