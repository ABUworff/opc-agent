import { app } from 'electron'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { pathInside } from './boundary'
import type {
  ProjectAuthCode,
  ProjectGrantResult,
  ProjectGrantStatus,
  ProjectLifecycle,
  ProjectLifecycleAction,
  ProjectLifecycleResult,
  ProjectListResult,
  ProjectStatusResult,
  ProjectView
} from '../../shared/ipc'

/**
 * P1-6：项目目录真实授权表（主进程持有，渲染层只是显示）。
 *
 * 事实来源：<userData>/projects/grants.json。每条记录绑定
 * projectId -> 规范化绝对 root + grantedAt/revokedAt + generation + 生命周期。
 * generation 单调递增：撤销、切换、归档、回收站、恢复都会 +1，
 * 让「撤销前已解析出 root / 已排队写入」的在途操作立即失效。
 */

export type AuthCode = ProjectAuthCode

export type ProjectRecord = {
  projectId: string
  name: string
  /** 规范化后的真实绝对路径（realpath，用于读写与边界判断） */
  root: string
  /** 用户原始输入的路径（仅用于展示/审计） */
  rootRaw: string
  grantedAt: number
  revokedAt: number | null
  /** 单调递增的授权代际；撤销/切换/归档/回收站/恢复都会 +1 */
  generation: number
  lifecycle: ProjectLifecycle
  archivedAt?: number
  trashedAt?: number
  lastSwitchAt?: number
}

type GrantState = {
  version: 1
  seq: number
  activeProjectId: string | null
  projects: ProjectRecord[]
}

export type ProjectRef = { projectId?: string; root?: string }

export class GrantsFailure extends Error {
  constructor(
    readonly code: AuthCode,
    detail: string
  ) {
    super(`${code}：${detail}`)
    this.name = 'GrantsFailure'
  }
}

const STATE_VERSION = 1 as const
const MAX_PROJECTS = 200
const WIN32 = process.platform === 'win32'

function defaultStateDir(): string {
  const env = process.env.RELAY_USERDATA
  if (env && env.trim()) return join(env.trim(), 'projects')
  try {
    return join(app.getPath('userData'), 'projects')
  } catch {
    return join(process.cwd(), '.relay-projects')
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (value: string): string => (WIN32 ? value.toLowerCase() : value)
  return norm(resolve(a)).replace(/[\\/]+$/, '') === norm(resolve(b)).replace(/[\\/]+$/, '')
}

/** 由规范化 root 派生稳定 projectId（渲染层 id 不可信，主进程也可以接受显式 id） */
export function projectIdForRoot(root: string): string {
  const digest = createHash('sha1').update(WIN32 ? root.toLowerCase() : root).digest('hex')
  return `p_${digest.slice(0, 12)}`
}

export type CanonicalRoot = { ok: true; root: string; raw: string } | { ok: false; code: AuthCode; detail: string }

/**
 * 校验并规范化项目根目录。拒绝：空值、相对路径、UNC、盘符根目录、
 * 不存在/不是目录、无法 realpath、以及包含应用授权数据目录的文件夹。
 */
export function canonicalProjectRoot(raw: string, protectedDir?: string): CanonicalRoot {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '文件夹路径为空' }
  }
  const input = raw.trim()
  if (input.length > 2048) return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '路径过长' }
  if (input.includes('\0')) return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '路径包含空字节' }
  if (/^[\\/]{2}/.test(input)) return { ok: false, code: 'AUTH_ROOT_UNC', detail: '不支持 UNC / 设备路径' }
  if (!isAbsolute(input)) return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '必须是绝对路径' }
  const abs = resolve(input)
  const volume = parse(abs).root
  const noSep = abs.replace(/[\\/]+$/, '')
  if (noSep === '' || samePath(noSep, volume)) {
    return { ok: false, code: 'AUTH_ROOT_TOO_BROAD', detail: '不能把磁盘根目录作为项目文件夹' }
  }
  let info
  try {
    info = statSync(abs)
  } catch {
    return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '文件夹不存在或无法访问' }
  }
  if (!info.isDirectory()) return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '选择的路径不是文件夹' }
  let real: string
  try {
    real = realpathSync.native(abs).replace(/[\\/]+$/, '')
  } catch {
    return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '无法解析文件夹真实路径' }
  }
  if (samePath(real, volume)) {
    return { ok: false, code: 'AUTH_ROOT_TOO_BROAD', detail: '不能把磁盘根目录作为项目文件夹' }
  }
  if (protectedDir) {
    const protectedAbs = resolve(protectedDir)
    const protectedReal = existsSync(protectedAbs) ? realpathSync.native(protectedAbs) : protectedAbs
    if (pathInside(real, protectedReal) || pathInside(protectedReal, real)) {
      return { ok: false, code: 'AUTH_PROTECTED_ROOT', detail: '该文件夹与应用授权数据目录重叠，不能授权' }
    }
  }
  return { ok: true, root: real, raw: input }
}

/** 在 root 上做一次「仍然安全」复检：存在、是目录、realpath 未变化 */
export function verifyRootStillValid(root: string): { ok: true } | { ok: false; code: AuthCode; detail: string } {
  let info
  try {
    info = statSync(root)
  } catch {
    return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '项目文件夹不存在或无法访问' }
  }
  if (!info.isDirectory()) return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '项目路径已不是文件夹' }
  try {
    if (!samePath(realpathSync.native(root), root)) {
      return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '项目文件夹真实路径已变化，请重新授权' }
    }
  } catch {
    return { ok: false, code: 'AUTH_INVALID_ROOT', detail: '无法解析项目文件夹真实路径' }
  }
  return { ok: true }
}

export class ProjectGrants {
  private state: GrantState = { version: STATE_VERSION, seq: 0, activeProjectId: null, projects: [] }
  private loaded = false

  constructor(private readonly stateDir: string = defaultStateDir()) {}

  get statePath(): string {
    return join(this.stateDir, 'grants.json')
  }

  get logPath(): string {
    return join(this.stateDir, 'lifecycle.log')
  }

  /** 初始化（读盘）。构造后第一次访问也会自动加载；测试里可显式调用。 */
  load(): void {
    if (this.loaded) return
    this.loaded = true
    let text: string
    try {
      text = readFileSync(this.statePath, 'utf8')
    } catch {
      return
    }
    try {
      const raw = JSON.parse(text) as Partial<GrantState>
      const projects = Array.isArray(raw.projects) ? raw.projects.filter(isRecord).slice(0, MAX_PROJECTS) : []
      this.state = {
        version: STATE_VERSION,
        seq: typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? Math.max(raw.seq, ...projects.map((p) => p.generation), 0) : 0,
        activeProjectId: typeof raw.activeProjectId === 'string' ? raw.activeProjectId : null,
        projects
      }
    } catch {
      // 损坏文件不静默丢弃：备份后从空表开始，避免把坏数据当成授权
      try {
        renameSync(this.statePath, `${this.statePath}.corrupt-${Date.now()}`)
      } catch {
        // 备份失败也不阻塞启动
      }
    }
  }

  private persist(): void {
    mkdirSync(this.stateDir, { recursive: true })
    const tmp = join(this.stateDir, `.grants.${process.pid}.${Date.now()}.tmp`)
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8')
    try {
      renameSync(tmp, this.statePath)
    } catch {
      writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), 'utf8')
      try {
        renameSync(tmp, join(this.stateDir, `.grants.${process.pid}.stale.tmp`))
      } catch {
        // 忽略清理失败
      }
    }
  }

  /** 供上层（ProjectWorkspace）记录一次审计事件 */
  log(event: string, record: ProjectRecord | null, extra: Record<string, unknown> = {}): void {
    this.load()
    this.audit(event, record, extra)
  }

  private audit(event: string, record: ProjectRecord | null, extra: Record<string, unknown> = {}): void {
    try {
      mkdirSync(this.stateDir, { recursive: true })
      appendFileSync(
        this.logPath,
        `${JSON.stringify({
          at: new Date().toISOString(),
          event,
          projectId: record?.projectId ?? null,
          root: record?.root ?? null,
          generation: record?.generation ?? null,
          activeProjectId: this.state.activeProjectId,
          ...extra
        })}\n`,
        'utf8'
      )
    } catch {
      // 审计日志失败不能影响授权语义
    }
  }

  activeProjectId(): string | null {
    this.load()
    return this.state.activeProjectId
  }

  activeRecord(): ProjectRecord | null {
    const id = this.activeProjectId()
    return id ? (this.record({ projectId: id }) ?? null) : null
  }

  /** 按 projectId 或 root（原始/规范化都试）查找 */
  record(ref: ProjectRef | string): ProjectRecord | undefined {
    this.load()
    const target = typeof ref === 'string' ? { projectId: ref } : ref
    if (target.projectId) {
      const hit = this.state.projects.find((item) => item.projectId === target.projectId)
      if (hit) return hit
    }
    if (target.root) {
      const raw = target.root.trim()
      if (raw === '') return undefined
      const hits = this.state.projects.filter((item) => samePath(item.root, raw) || samePath(item.rootRaw, raw))
      if (hits.length > 0) return hits[0]
      try {
        const real = realpathSync.native(resolve(raw))
        return this.state.projects.find((item) => samePath(item.root, real))
      } catch {
        return undefined
      }
    }
    return undefined
  }

  records(): ProjectRecord[] {
    this.load()
    return this.state.projects.map((item) => ({ ...item }))
  }

  list(): ProjectListResult {
    this.load()
    return { ok: true, projects: this.state.projects.map((item) => this.view(item)) }
  }

  status(ref: ProjectRef | string): ProjectStatusResult {
    const hit = this.record(ref)
    if (!hit) {
      return {
        ok: true,
        view: {
          projectId: typeof ref === 'string' ? ref : (ref.projectId ?? null),
          name: null,
          root: null,
          rootRaw: null,
          status: 'none',
          grantedAt: null,
          revokedAt: null,
          generation: 0,
          lifecycle: null,
          active: false,
          diskExists: false
        }
      }
    }
    return { ok: true, view: this.view(hit) }
  }

  view(record: ProjectRecord): ProjectView {
    let diskExists = false
    try {
      diskExists = statSync(record.root).isDirectory()
    } catch {
      diskExists = false
    }
    const status: ProjectGrantStatus = record.revokedAt !== null ? 'revoked' : 'granted'
    return {
      projectId: record.projectId,
      name: record.name,
      root: record.root,
      rootRaw: record.rootRaw,
      status,
      grantedAt: record.grantedAt,
      revokedAt: record.revokedAt,
      generation: record.generation,
      lifecycle: record.lifecycle,
      active: this.state.activeProjectId === record.projectId,
      diskExists
    }
  }

  /**
   * 授权：写入/刷新授权表并成为当前项目（activate 默认 true）。
   * 授权即切换，会 bump generation，旧 root 缓存与在途写令牌立即失效。
   */
  grant(input: { projectId?: string; root: string; name?: string; now?: number; activate?: boolean }): ProjectGrantResult {
    this.load()
    const canonical = canonicalProjectRoot(input.root, this.stateDir)
    if (!canonical.ok) return { ok: false, code: canonical.code, detail: `${canonical.code}：${canonical.detail}` }
    const existing = this.record({ root: canonical.root })
    // 渲染层传进来的 id 不可信：只接受未被「另一个 root」占用的显式 id，否则回落到由 root 派生的稳定 id
    const explicit = input.projectId?.trim() || ''
    const explicitTaken = explicit !== '' && this.state.projects.some((item) => item.projectId === explicit && !samePath(item.root, canonical.root))
    const projectId = existing?.projectId ?? (explicit !== '' && !explicitTaken ? explicit : projectIdForRoot(canonical.root))
    if (!existing && this.state.projects.length >= MAX_PROJECTS) {
      return { ok: false, code: 'AUTH_INVALID_ROOT', detail: 'AUTH_INVALID_ROOT：授权项目数量已达上限' }
    }
    const now = input.now ?? Date.now()
    const generation = this.nextGeneration()
    const record: ProjectRecord = {
      projectId,
      name: (input.name?.trim() || existing?.name || basename(canonical.root)).slice(0, 120),
      root: canonical.root,
      rootRaw: canonical.raw,
      grantedAt: now,
      revokedAt: null,
      generation,
      lifecycle: 'active',
      lastSwitchAt: existing?.lastSwitchAt
    }
    if (existing) {
      const index = this.state.projects.findIndex((item) => item.projectId === existing.projectId)
      this.state.projects[index] = record
    } else {
      this.state.projects.push(record)
    }
    if (input.activate !== false) this.state.activeProjectId = projectId
    this.persist()
    this.audit('grant', record, { rootRaw: canonical.raw })
    return { ok: true, view: this.view(record) }
  }

  /** 撤销授权：立即 bump generation；活动项目保持 active 以便 UI 显示「已撤销」并让工具全拒 */
  revoke(ref: ProjectRef | string, now = Date.now()): ProjectGrantResult {
    this.load()
    const record = this.record(ref)
    if (!record) return { ok: false, code: 'AUTH_REQUIRED', detail: 'AUTH_REQUIRED：没有该项目的授权记录' }
    record.revokedAt = now
    record.generation = this.nextGeneration()
    this.persist()
    this.audit('revoke', record)
    return { ok: true, view: this.view(record) }
  }

  /** 切换到某个已授权项目：校验授权、生命周期、磁盘可用性，并 bump generation */
  activate(ref: ProjectRef | string): ProjectStatusResult & { record?: ProjectRecord } {
    this.load()
    const record = this.record(ref)
    if (!record) return { ok: false, code: 'AUTH_REQUIRED', detail: 'AUTH_REQUIRED：该项目尚未授权' }
    if (record.revokedAt !== null) return { ok: false, code: 'AUTH_REVOKED', detail: 'AUTH_REVOKED：该项目授权已撤销，请重新授权' }
    if (record.lifecycle !== 'active') {
      const label = record.lifecycle === 'archived' ? '已归档' : '在回收站'
      return { ok: false, code: 'AUTH_LIFECYCLE', detail: `AUTH_LIFECYCLE：项目当前${label}，不能切换` }
    }
    const verified = verifyRootStillValid(record.root)
    if (!verified.ok) return { ok: false, code: verified.code, detail: `${verified.code}：${verified.detail}` }
    record.generation = this.nextGeneration()
    record.lastSwitchAt = Date.now()
    this.state.activeProjectId = record.projectId
    this.persist()
    this.audit('switch', record)
    return { ok: true, view: this.view(record), record: { ...record } }
  }

  leave(): void {
    this.load()
    if (this.state.activeProjectId === null) return
    const previous = this.record({ projectId: this.state.activeProjectId })
    this.state.activeProjectId = null
    this.persist()
    this.audit('leave', previous ?? null)
  }

  /**
   * 项目生命周期。只改应用内状态，绝不触碰项目文件夹里的任何文件。
   * archive/trash 会让项目离开活动状态（activeProjectId 清空），
   * restore 只恢复应用状态（不会自动重新授权），purge 只删除授权记录。
   */
  setLifecycle(
    action: ProjectLifecycleAction,
    ref: ProjectRef | string,
    now = Date.now()
  ): ProjectLifecycleResult {
    this.load()
    const record = this.record(ref)
    if (!record) return { ok: false, code: 'AUTH_REQUIRED', detail: 'AUTH_REQUIRED：没有该项目的授权记录' }
    if (action === 'archive') {
      record.lifecycle = 'archived'
      record.archivedAt = now
      record.generation = this.nextGeneration()
    } else if (action === 'trash') {
      record.lifecycle = 'trashed'
      record.trashedAt = now
      record.generation = this.nextGeneration()
    } else if (action === 'restore') {
      if (record.lifecycle === 'active') {
        return { ok: false, code: 'AUTH_LIFECYCLE', detail: 'AUTH_LIFECYCLE：项目不在归档/回收站中' }
      }
      record.lifecycle = 'active'
      record.archivedAt = undefined
      record.trashedAt = undefined
      record.generation = this.nextGeneration()
    } else {
      const index = this.state.projects.findIndex((item) => item.projectId === record.projectId)
      this.state.projects.splice(index, 1)
      if (this.state.activeProjectId === record.projectId) this.state.activeProjectId = null
      this.persist()
      this.audit('purge', record)
      return {
        ok: true,
        action,
        view: {
          projectId: record.projectId,
          name: record.name,
          root: record.root,
          rootRaw: record.rootRaw,
          status: 'none',
          grantedAt: record.grantedAt,
          revokedAt: record.revokedAt,
          generation: record.generation,
          lifecycle: null,
          active: false,
          diskExists: existsSync(record.root)
        },
        diskUntouched: true,
        rootExists: existsSync(record.root),
        before: '',
        after: ''
      }
    }
    if (this.state.activeProjectId === record.projectId) this.state.activeProjectId = null
    this.persist()
    this.audit(action, record)
    return {
      ok: true,
      action,
      view: this.view(record),
      diskUntouched: true,
      rootExists: existsSync(record.root),
      before: '',
      after: ''
    }
  }

  /** 渲染层丢弃项目时用：只清应用状态，不动磁盘 */
  forget(ref: ProjectRef | string): boolean {
    this.load()
    const record = this.record(ref)
    if (!record) return false
    this.state.projects = this.state.projects.filter((item) => item.projectId !== record.projectId)
    if (this.state.activeProjectId === record.projectId) this.state.activeProjectId = null
    this.persist()
    return true
  }

  private nextGeneration(): number {
    this.state.seq = Math.max(this.state.seq, ...this.state.projects.map((item) => item.generation), 0) + 1
    return this.state.seq
  }
}

function isRecord(value: unknown): value is ProjectRecord {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<ProjectRecord>
  return (
    typeof item.projectId === 'string' &&
    item.projectId !== '' &&
    typeof item.root === 'string' &&
    item.root !== '' &&
    typeof item.name === 'string' &&
    typeof item.generation === 'number' &&
    typeof item.grantedAt === 'number' &&
    (item.revokedAt === null || typeof item.revokedAt === 'number') &&
    (item.lifecycle === 'active' || item.lifecycle === 'archived' || item.lifecycle === 'trashed')
  )
}

export const splitRoot = (root: string): { dir: string; base: string } => ({ dir: dirname(root), base: basename(root) })
export const rootSep = sep
