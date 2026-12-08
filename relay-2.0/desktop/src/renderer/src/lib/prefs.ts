import { useCallback, useEffect, useRef, useState } from 'react'

export type ThemeMode = 'light' | 'dark' | 'system'
export type FontSize = 'sm' | 'md' | 'lg' | 'xl'
export type Lang = 'zh' | 'en'
export type FontChoice = 'default' | 'serif' | 'mono'

/** 八-2：右栏自定义标签（新建 / 关闭 / 排序，localStorage 持久化） */
export type RightTabKind = 'note' | 'web' | 'file' | 'doc'
export type RightTabDef = { id: string; kind: RightTabKind; title: string; payload: string }

export type Prefs = {
  theme: ThemeMode
  lang: Lang
  fontSize: FontSize
  /** 用户界面缩放（百分比：50 / 75 / 100 / 125 / 150 / 200） */
  uiScale: number
  /** Agent 操作时画布是否自动聚焦对应卡片 */
  follow: boolean
  fontUi: FontChoice
  fontChat: FontChoice
  fontCode: 'mono' | 'ui'
  fontTerm: 'inherit' | 'ui'
  /** 任务结束 / 等待确认时发系统通知 */
  notify: boolean
  notifySound: boolean
  /** 实验室：画布点阵网格 */
  canvasGrid: boolean
  /** 实验室：输入框毛玻璃 */
  glass: boolean
  /** 高对比：进一步拉高文字与背景差 */
  highContrast: boolean
  /** 右栏宽度（像素） */
  panelWidth: number
  /** 左栏折叠状态（重启保持） */
  railCollapsed: boolean
  /** 右栏折叠状态（重启保持） */
  rightCollapsed: boolean
  /** 右栏最大化：占满画布区域（抽屉展开 + 最大化双态） */
  rightMax: boolean
  /** 工具栏「重新生成」预置提示词（模板可改） */
  regeneratePrompt: string
  /** 提示音方案 */
  soundPack: 'default' | 'soft' | 'none' | 'custom'
  soundVolume: number
  /** custom 模式下按事件绑定的音频（data URL） */
  soundFiles: { taskDone?: string; approval?: string; failed?: string }
  /** 右栏自定义标签与当前激活标签（files / browser / templates / 自定义 id） */
  rightTabs: RightTabDef[]
  rightActive: string
  /** 十-4.2：一切用户可调的视图状态落 prefs */
  railFilter: 'active' | 'done'
  /** 置顶的任务 / 会话（按 sessionId 持久化） */
  pinnedSessions: string[]
  railFold: { info: boolean; sessions: boolean }
  dockTab: 'timeline' | 'ledger' | 'packet' | 'usage'
}

export const DEFAULT_PREFS: Prefs = {
  theme: 'light',
  lang: 'zh',
  fontSize: 'md',
  uiScale: 100,
  follow: true,
  fontUi: 'default',
  fontChat: 'default',
  fontCode: 'mono',
  fontTerm: 'inherit',
  notify: true,
  notifySound: true,
  canvasGrid: true,
  glass: true,
  highContrast: false,
  panelWidth: 348,
  railCollapsed: false,
  rightCollapsed: false,
  rightMax: false,
  regeneratePrompt:
    '基于设计卡 {{design}} 的规范和当前卡 {{node}}（{{kind}}）的内容，重新生成 {{kind}}，保持已确认的 evidence 规则，修正：{{note}}',
  soundPack: 'default',
  soundVolume: 0.6,
  soundFiles: {},
  rightTabs: [],
  rightActive: 'home',
  railFilter: 'active',
  pinnedSessions: [],
  railFold: { info: true, sessions: true },
  dockTab: 'timeline'
}

const KEY = 'relay.prefs.v1'

export const UI_SCALE_OPTIONS = [50, 75, 100, 125, 150, 200] as const

/** 首次启动按屏幕高度自动缩放，之后尊重用户选择 */
function autoUiScale(): number {
  const auto = typeof window !== 'undefined' && window.relay ? Math.round(window.relay.uiScale * 100) : 100
  return (UI_SCALE_OPTIONS as readonly number[]).includes(auto) ? auto : 100
}

export function loadPrefs(): Prefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '{}') as Partial<Prefs>
    const merged = { ...DEFAULT_PREFS, ...raw }
    if (typeof raw.uiScale !== 'number' || !(UI_SCALE_OPTIONS as readonly number[]).includes(raw.uiScale)) {
      merged.uiScale = autoUiScale()
    }
    // 旧版本默认落在「项目文件」；升级后首次打开改为「从这里开始」
    if (merged.rightActive === 'files') {
      try {
        if (!localStorage.getItem('relay.rightHome.v1')) {
          merged.rightActive = 'home'
          localStorage.setItem('relay.rightHome.v1', '1')
        }
      } catch {
        // ignore
      }
    }
    return merged
  } catch {
    return { ...DEFAULT_PREFS, uiScale: autoUiScale() }
  }
}

export function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode !== 'system') return mode
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function applyPrefs(p: Prefs): void {
  const body = document.body
  document.documentElement.lang = p.lang === 'en' ? 'en' : 'zh-CN'
  body.dataset.theme = resolveTheme(p.theme)
  body.dataset.fs = p.fontSize
  body.dataset.fui = p.fontUi
  body.dataset.fchat = p.fontChat
  body.dataset.fcode = p.fontCode
  body.dataset.fterm = p.fontTerm
  body.dataset.grid = p.canvasGrid ? '1' : '0'
  body.dataset.glass = p.glass ? '1' : '0'
  body.dataset.contrast = p.highContrast ? 'high' : 'normal'
}

/** 界面偏好：localStorage 持久化，同时写到 body 上供 CSS 使用 */
export function usePrefs(): { prefs: Prefs; setPrefs: (patch: Partial<Prefs>) => void } {
  const [prefs, setState] = useState<Prefs>(loadPrefs)
  const pending = useRef(new Map<string, { from: string; to: string }>())
  const timer = useRef(0)

  useEffect(() => {
    localStorage.setItem(KEY, JSON.stringify(prefs))
    applyPrefs(prefs)
    if (prefs.theme !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => applyPrefs(prefs)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [prefs])

  // 偏好变化写进事件账本（200ms 防抖，避免拖动滑块刷屏）
  const setPrefs = useCallback((patch: Partial<Prefs>) => {
    setState((prev) => {
      const next = { ...prev, ...patch }
      for (const key of Object.keys(patch) as (keyof Prefs)[]) {
        if (prev[key] === next[key]) continue
        pending.current.set(key, { from: String(prev[key]), to: String(next[key]) })
      }
      return next
    })
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      const entries = [...pending.current.entries()]
      pending.current.clear()
      for (const [key, v] of entries) {
        void window.relay.action({ type: 'prefs:change', key, from: v.from, to: v.to })
      }
    }, 200)
  }, [])

  return { prefs, setPrefs }
}
