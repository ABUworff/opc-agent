import type { ProjectView } from '../../../shared/ipc'

/** 左栏「项目」：文件夹 + 名称 + 界面偏好；授权状态由主进程负责（见文件底部的 authStateOf） */
export type ProjectItem = {
  id: string
  name: string
  dir: string
  trusted: boolean
  createdAt: number
  /** 置顶项目排在列表最前 */
  pinned?: boolean
}

const KEY = 'relay.projects.v1'
const ACTIVE_KEY = 'relay.activeProject.v1'
const SESSION_KEY = 'relay.sessionProject.v1'

export function loadProjects(): ProjectItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '[]') as ProjectItem[]
    return Array.isArray(raw)
      ? raw
          .filter((p) => p && typeof p.id === 'string' && typeof p.dir === 'string')
          .map((p) => ({
            id: p.id,
            name: typeof p.name === 'string' && p.name ? p.name : p.dir.split(/[\\/]/).pop() || '项目',
            dir: p.dir,
            trusted: p.trusted === true,
            createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
            pinned: p.pinned === true
          }))
      : []
  } catch {
    return []
  }
}

export function saveProjects(list: ProjectItem[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list))
  } catch {
    // 本地存储失败不影响当前界面
  }
}

export function loadActiveProject(): string {
  try {
    return localStorage.getItem(ACTIVE_KEY) || 'current'
  } catch {
    return 'current'
  }
}

export function saveActiveProject(id: string): void {
  try {
    localStorage.setItem(ACTIVE_KEY, id)
  } catch {
    // ignore
  }
}

/** 会话 → 项目 的归属映射（只存 sessionId 与 projectId） */
export function loadSessionProjects(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(SESSION_KEY) || '{}') as Record<string, string>
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [sid, pid] of Object.entries(raw)) {
      if (typeof sid === 'string' && typeof pid === 'string' && sid && pid) out[sid] = pid
    }
    return out
  } catch {
    return {}
  }
}

export function saveSessionProjects(map: Record<string, string>): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(map))
  } catch {
    // ignore
  }
}

export function baseName(dir: string): string {
  return dir.split(/[\\/]/).filter(Boolean).pop() || dir
}

/* ---------------------------------------------------------------------------
 * P1-6：项目目录授权状态。
 * 事实来源是主进程（RELAY_USERDATA/projects/grants.json），localStorage 只存
 * 名称/置顶/会话归属等界面偏好；trusted 字段不再作为授权依据。
 * ------------------------------------------------------------------------- */

/** 授权状态（archived/trashed 是生命周期，会让读写同样失效） */
export type ProjectAuthState = 'granted' | 'revoked' | 'none' | 'archived' | 'trashed'

export type ProjectGrantIndex = Record<string, ProjectView>

/** 目录比较键：统一分隔符、去尾部分隔符、Windows 不区分大小写 */
export function normalizeDir(dir: string): string {
  return dir.trim().replace(/\//g, '\\').replace(/[\\/]+$/, '').toLowerCase()
}

/** 从主进程拉授权表，按真实 root 与用户原始路径建索引；失败返回空表（= 全部未授权） */
export async function loadProjectGrants(): Promise<ProjectGrantIndex> {
  try {
    const res = await window.relay.projectList()
    if (!res.ok) return {}
    const index: ProjectGrantIndex = {}
    for (const view of res.projects) {
      for (const key of [view.root, view.rootRaw]) {
        if (typeof key === 'string' && key.trim()) index[normalizeDir(key)] = view
      }
    }
    return index
  } catch {
    return {}
  }
}

export function grantOf(index: ProjectGrantIndex, dir: string): ProjectView | null {
  if (!dir || !dir.trim()) return null
  return index[normalizeDir(dir)] ?? null
}

/** 真实授权状态：主进程没有记录就是未授权，哪怕 localStorage 里 trusted=true */
export function authStateOf(index: ProjectGrantIndex, dir: string): ProjectAuthState {
  const view = grantOf(index, dir)
  if (!view) return 'none'
  if (view.lifecycle === 'archived') return 'archived'
  if (view.lifecycle === 'trashed') return 'trashed'
  if (view.status === 'revoked') return 'revoked'
  return view.status === 'granted' ? 'granted' : 'none'
}

