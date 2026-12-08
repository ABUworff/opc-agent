import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Ic } from './Icon'
import { confirmDialog } from './Dialogs'
import type { RelayCtx, SettingsSection } from '../lib/types'
import { MODEL_PRESETS, PROVIDER_PRESETS, providerOfModel, type ListedModel, type ProviderPreset } from '../lib/models'
import {
  reasoningSupportOf,
  toolGroupOf,
  toolPermissionOf,
  TOOL_CATALOG,
  type ReasoningEffort,
  type ToolGroup
} from '../../../shared/agent'
import type { PermissionCategory, PermissionMode } from '../../../shared/protocol'
import { UI_SCALE_OPTIONS, type FontChoice, type FontSize, type Lang, type Prefs, type ThemeMode } from '../lib/prefs'

type Props = {
  ctx: RelayCtx
  prefs: Prefs
  setPrefs: (patch: Partial<Prefs>) => void
  open: boolean
  onClose: () => void
  initialSection?: SettingsSection
}

type SectionKey = SettingsSection

export type { SettingsSection }

const SECTIONS: { key: SectionKey; zh: string; en: string; icon: string }[] = [
  { key: 'general', zh: '通用', en: 'General', icon: 'settings' },
  { key: 'agent', zh: '智能体与会话', en: 'Agent & sessions', icon: 'bot' },
  { key: 'model', zh: '模型供应商', en: 'Model providers', icon: 'zap' },
  { key: 'browser', zh: '浏览器', en: 'Browser', icon: 'globe' },
  { key: 'plugins', zh: '插件', en: 'Plugins', icon: 'layers' },
  { key: 'keys', zh: '快捷键', en: 'Shortcuts', icon: 'terminal' },
  { key: 'env', zh: '环境与运行时', en: 'Runtime', icon: 'terminal' },
  { key: 'about', zh: '关于', en: 'About', icon: 'circle' },
  { key: 'lab', zh: '实验室', en: 'Lab', icon: 'activity' },
  { key: 'archive', zh: '长期记忆', en: 'Memory', icon: 'database' }
]

/** 厂商副标题：只描述当前选中的厂商，不混入其它厂商信息 */
const PROVIDER_TAGLINE: Record<string, [string, string]> = {
  deepseek: ['深度求索 · DeepSeek AI 模型', 'DeepSeek AI models'],
  moonshot: ['月之暗面 · Kimi / Moonshot', 'Moonshot AI · Kimi'],
  stepfun: ['阶跃星辰 · StepFun', 'StepFun models'],
  hunyuan: ['腾讯混元大模型', 'Tencent Hunyuan'],
  volcengine: ['火山方舟 · 豆包 Seed', 'Volcengine Ark · Doubao'],
  zhipu: ['智谱 AI · GLM', 'Zhipu AI · GLM'],
  mimo: ['小米 MiMo', 'Xiaomi MiMo'],
  minimax: ['MiniMax 大模型', 'MiniMax models'],
  qwen: ['阿里云 · 通义千问', 'Alibaba Cloud · Qwen'],
  openai: ['OpenAI 官方模型', 'OpenAI models'],
  ollama: ['本地推理 · Ollama', 'Local inference · Ollama'],
  custom: ['OpenAI 兼容自定义端点', 'Custom OpenAI-compatible endpoint']
}

function Toggle({ on, onChange, disabled }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button className="st-toggle" data-on={on ? 1 : 0} disabled={disabled} onClick={() => onChange(!on)} type="button">
      <i />
    </button>
  )
}

function Seg<T extends string>({
  value,
  options,
  onChange,
  disabled
}: {
  value: T
  options: { value: T; label: string; icon?: string }[]
  onChange: (v: T) => void
  disabled?: boolean
}) {
  return (
    <div className="st-seg" data-disabled={disabled ? 1 : undefined}>
      {options.map((o) => (
        <button
          key={o.value}
          className={value === o.value ? 'active' : ''}
          onClick={() => onChange(o.value)}
          type="button"
          disabled={disabled}
        >
          {o.icon && <Ic name={o.icon} />}
          {o.label}
        </button>
      ))}
    </div>
  )
}

function Select<T extends string>({
  value,
  options,
  onChange
}: {
  value: T
  options: { value: T; label: string }[]
  onChange: (v: T) => void
}) {
  return (
    <select className="st-select" value={value} onChange={(e) => onChange(e.target.value as T)}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}

function Row({ title, desc, children }: { title: string; desc?: string; children?: ReactNode }) {
  return (
    <div className="st-line">
      <div className="st-line-label">
        <b>{title}</b>
        {desc && <span>{desc}</span>}
      </div>
      {children && <div className="st-line-ctl">{children}</div>}
    </div>
  )
}

export default function Settings({ ctx, prefs, setPrefs, open, onClose, initialSection }: Props) {
  const { state, act, pushToast } = ctx
  const cfg = state.agent.config
  const lang: Lang = prefs.lang
  const L = (zh: string, en: string) => (lang === 'en' ? en : zh)

  const [section, setSection] = useState<SectionKey>(initialSection ?? 'general')
  const [flash, setFlash] = useState(false)
  const [baseUrl, setBaseUrl] = useState(cfg.baseUrl)
  const [model, setModel] = useState(cfg.model)
  const [apiKey, setApiKey] = useState('')
  const [temperature, setTemperature] = useState(0.2)
  const [maxTokens, setMaxTokens] = useState(1200)
  const [testing, setTesting] = useState(false)
  const [keyQuery, setKeyQuery] = useState('')
  const layerRef = useRef<HTMLDivElement>(null)

  // 十三-13：模型供应商双栏——左厂商列表 / 右选中详情
  const [providerId, setProviderId] = useState<string>(() => providerOfModel(cfg.model, cfg.baseUrl)?.id ?? 'deepseek')
  const [modelQuery, setModelQuery] = useState('')
  const [models, setModels] = useState<ListedModel[]>([])
  const [modelSource, setModelSource] = useState<'idle' | 'live' | 'fallback'>('idle')
  const [modelLoading, setModelLoading] = useState(false)
  const selectedProvider = PROVIDER_PRESETS.find((p) => p.id === providerId) ?? PROVIDER_PRESETS[0]
  const providerActive = (p: ProviderPreset): boolean =>
    p.id === 'custom'
      ? !!cfg.baseUrl && !PROVIDER_PRESETS.some((x) => x.id !== 'custom' && x.baseUrl === cfg.baseUrl)
      : cfg.baseUrl === p.baseUrl
  const active = cfg.enabled && providerActive(selectedProvider)
  const connected = active && cfg.configured
  const tagline = L(
    ...(PROVIDER_TAGLINE[selectedProvider.id] ?? ['OpenAI 兼容端点', 'OpenAI-compatible endpoint'])
  )

  const loadModels = async (base: string): Promise<void> => {
    setModelLoading(true)
    try {
      const res = await act({ type: 'models:list', baseUrl: base })
      const data = res?.data as { models?: ListedModel[]; source?: 'live' | 'fallback' } | undefined
      setModels(data?.models ?? [])
      setModelSource(data?.source === 'live' ? 'live' : 'fallback')
    } finally {
      setModelLoading(false)
    }
  }
  const selectProvider = (p: (typeof PROVIDER_PRESETS)[number]): void => {
    setProviderId(p.id)
    setModelQuery('')
    setModels([])
    setModelSource('idle')
    if (p.id === 'custom') {
      setBaseUrl('')
      return
    }
    setBaseUrl(p.baseUrl)
    if (!p.fallback.includes(model)) setModel(p.fallback[0] ?? model)
    void loadModels(p.baseUrl)
  }
  /** 图九：行本身只负责「查看」，右侧独立按钮才真正启用该厂商 */
  const enableProvider = async (p: (typeof PROVIDER_PRESETS)[number]): Promise<void> => {
    setProviderId(p.id)
    if (p.id === 'custom') {
      setBaseUrl('')
      return
    }
    const nextModel = p.fallback.includes(model) ? model : (p.fallback[0] ?? model)
    setBaseUrl(p.baseUrl)
    setModel(nextModel)
    await act({ type: 'saveConfig', config: { baseUrl: p.baseUrl, model: nextModel, enabled: true } })
    void loadModels(p.baseUrl)
  }
  /** 禁止 = 关闭厂商开关；端点与 Key 保留，随时可重新启用 */
  const disableProvider = async (p: ProviderPreset): Promise<void> => {
    if (!providerActive(p) || !cfg.enabled) return
    await act({ type: 'saveConfig', config: { enabled: false } })
    pushToast(L(`已禁止 ${p.label} 发起调用`, `${p.label} disabled`), 'warn')
  }
  const copy = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      pushToast(L('已复制端点', 'Endpoint copied'), 'success')
    } catch {
      pushToast(L('复制失败', 'Copy failed'), 'warn')
    }
  }
  useEffect(() => {
    if (!open || section !== 'model') return
    if (!models.length) void loadModels(baseUrl || cfg.baseUrl)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, section])

  // 十-3.3：打开即聚焦第一个可操作控件，Tab 在弹层内循环
  useEffect(() => {
    if (!open) return
    const t = window.setTimeout(() => {
      layerRef.current?.querySelector<HTMLElement>('button, input, select, textarea')?.focus()
    }, 60)
    return () => window.clearTimeout(t)
  }, [open])

  const shortcuts = useMemo(
    () => [
      { id: 'send', zh: '发送目标 / 补充要求', en: 'Send goal', keys: ['Enter'] },
      { id: 'newline', zh: '输入框内换行', en: 'New line in composer', keys: ['Shift', 'Enter'] },
      { id: 'escape', zh: '关闭设置 / 事件抽屉', en: 'Close panels', keys: ['Esc'] },
      { id: 'pan', zh: '平移画布', en: 'Pan canvas', keys: [lang === 'en' ? 'Drag empty area' : '拖动空白处'] },
      { id: 'zoom', zh: '缩放画布', en: 'Zoom canvas', keys: [lang === 'en' ? 'Wheel' : '滚轮'] },
      { id: 'zoom-card', zh: '在卡片上缩放画布', en: 'Zoom over a card', keys: ['Ctrl', lang === 'en' ? 'Wheel' : '滚轮'] },
      { id: 'focus', zh: '聚焦文档 / 浏览器卡片', en: 'Focus doc / browser card', keys: [lang === 'en' ? 'Top tabs' : '顶部标签'] },
      { id: 'raise', zh: '把卡片提到最前', en: 'Bring a card to front', keys: [lang === 'en' ? 'Click card' : '点击卡片'] }
    ],
    [lang]
  )

  useEffect(() => {
    if (!open) return
    setBaseUrl(state.agent.config.baseUrl)
    setModel(state.agent.config.model)
    setTemperature(state.agent.config.temperature)
    setMaxTokens(state.agent.config.maxTokens)
    setApiKey('')
  }, [open, state.agent.config.baseUrl, state.agent.config.model, state.agent.config.temperature, state.agent.config.maxTokens])

  // 自动保存：模型参数变更 500ms 后静默落盘；Key 失焦即保存
  const cfgRef = useRef(cfg)
  cfgRef.current = cfg
  const [autoSaved, setAutoSaved] = useState(false)
  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      const c = cfgRef.current
      const b = baseUrl.trim()
      const m = model.trim()
      if (!b || !m) return
      if (b === c.baseUrl && m === c.model && temperature === c.temperature && maxTokens === c.maxTokens) return
      void window.relay.action({ type: 'saveConfig', config: { baseUrl: b, model: m, temperature, maxTokens } }).then(() => {
        setAutoSaved(true)
      })
    }, 500)
    return () => window.clearTimeout(timer)
  }, [open, baseUrl, model, temperature, maxTokens])

  useEffect(() => {
    if (!open) return
    if (initialSection) setSection(initialSection)
    setFlash(true)
    const t = window.setTimeout(() => setFlash(false), 1100)
    return () => window.clearTimeout(t)
  }, [open, initialSection])

  if (!open) return null

  const patch = () => ({
    baseUrl: baseUrl.trim(),
    model: model.trim(),
    temperature,
    maxTokens,
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {})
  })

  const copyMcp = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      pushToast(L('已复制 MCP 连接信息', 'MCP info copied'), 'success')
    } catch {
      pushToast(L('复制失败，请手动选中', 'Copy failed, select manually'), 'warn')
    }
  }

  const test = async () => {
    setTesting(true)
    try {
      await act({ type: 'testConfig', config: patch() })
    } finally {
      setTesting(false)
    }
  }

  const save = async () => {
    const res = await act({ type: 'saveConfig', config: patch() })
    if (res && res.ok) {
      setApiKey('')
      void act({ type: 'dismissIntro' })
    }
  }

  const saveKeyOnBlur = () => {
    const key = apiKey.trim()
    if (!key) return
    void window.relay
      .action({
        type: 'saveConfig',
        config: { baseUrl: baseUrl.trim() || cfg.baseUrl, model: model.trim() || cfg.model, apiKey: key }
      })
      .then(() => {
        setApiKey('')
        setAutoSaved(true)
      })
  }

  const permission = state.permissions
  const catOn = (c: PermissionCategory): boolean =>
    permission.mode === 'auto' || (permission.mode === 'partial' && permission.allowlist.includes(c))
  const setMode = (m: PermissionMode) => void act({ type: 'setPermissions', permissions: { mode: m } })
  const toggleCat = (c: PermissionCategory) => {
    const base: PermissionCategory[] =
      permission.mode === 'auto'
        ? CATS.map((x) => x.key)
        : permission.mode === 'partial'
          ? permission.allowlist
          : []
    const next = base.includes(c) ? base.filter((x) => x !== c) : [...base, c]
    void act({ type: 'setPermissions', permissions: { mode: 'partial', allowlist: next } })
  }
  const CATS: { key: PermissionCategory; zh: string; en: string; desc: string }[] = [
    { key: 'browser', zh: '浏览器操作', en: 'Browser', desc: 'navigate / click / type / extract' },
    { key: 'doc', zh: '文档写入', en: 'Document writes', desc: 'append / replace / insert' },
    { key: 'canvas', zh: '画布操作', en: 'Canvas', desc: '新建卡片 / 连线 / 更新' },
    { key: 'files', zh: '文件读写', en: 'Files', desc: 'files.read / list / write（沙箱内）' },
    { key: 'bash', zh: '命令执行', en: 'Shell', desc: 'bash.run（白名单 + 沙箱）' },
    { key: 'export', zh: '导出', en: 'Export', desc: 'DOCX 导出' }
  ]
  const support = reasoningSupportOf(cfg.model)
  const effort: ReasoningEffort = cfg.reasoningEffort
  const tokens = state.agent.usage.promptTokens + state.agent.usage.completionTokens
  const isPreset = MODEL_PRESETS.some((p) => p.model === cfg.model && p.baseUrl === cfg.baseUrl)

  const shownShortcuts = shortcuts.filter(
    (s) => !keyQuery || `${s.zh}${s.en}${s.keys.join(' ')}`.toLowerCase().includes(keyQuery.toLowerCase())
  )

  const renderGeneral = () => (
    <>
      <div className="st-group">
        <h4 className="st-group-title">{L('外观', 'Appearance')}</h4>
        <div className="st-rows">
          <Row title={L('外观', 'Theme')} desc={L('纸面阅读或夜间连续作业', 'Paper-like reading or low-light work')}>
            <Seg<ThemeMode>
              value={prefs.theme}
              onChange={(v) => setPrefs({ theme: v })}
              options={[
                { value: 'light', label: L('纸面', 'Paper'), icon: 'file-text' },
                { value: 'dark', label: L('墨色', 'Ink'), icon: 'circle' },
                { value: 'system', label: L('跟随系统', 'System') }
              ]}
            />
          </Row>
          <Row title={L('语言', 'Language')} desc={L('整个应用的界面语言，不改写用户内容', 'Language of the whole app interface; user content is unchanged')}>
            <Seg<Lang>
              value={prefs.lang}
              onChange={(v) => setPrefs({ lang: v })}
              options={[
                { value: 'en', label: 'English' },
                { value: 'zh', label: '简体中文' }
              ]}
            />
          </Row>
          <Row title={L('用户界面缩放', 'UI scale')} desc={L('整个界面按比例放大或缩小，立即生效', 'Scale the whole interface instantly')}>
            <Select<string>
              value={String(prefs.uiScale)}
              onChange={(v) => setPrefs({ uiScale: Number(v) })}
              options={UI_SCALE_OPTIONS.map((n) => ({ value: String(n), label: `${n}%` }))}
            />
          </Row>
        </div>
      </div>

      <div className="st-group">
        <h4 className="st-group-title">{L('字体与字型', 'Fonts & type')}</h4>
        <div className="st-rows">
          <Row title={L('字体大小', 'Font size')} desc={L('画布卡片与输入框的文字大小', 'Text size in cards and composer')}>
            <Seg<FontSize>
              value={prefs.fontSize}
              onChange={(v) => setPrefs({ fontSize: v })}
              options={[
                { value: 'sm', label: L('小', 'S') },
                { value: 'md', label: L('标准', 'M') },
                { value: 'lg', label: L('大', 'L') },
                { value: 'xl', label: L('特大', 'XL') }
              ]}
            />
          </Row>
          <Row title={L('界面字体', 'UI font')} desc={L('侧栏、标签页、文件树等界面文字', 'Sidebar, tabs and file tree')}>
            <Select<FontChoice>
              value={prefs.fontUi}
              onChange={(v) => setPrefs({ fontUi: v })}
              options={[
                { value: 'default', label: L('系统默认', 'System default') },
                { value: 'serif', label: L('衬线', 'Serif') },
                { value: 'mono', label: L('等宽', 'Monospace') }
              ]}
            />
          </Row>
          <Row title={L('对话字体', 'Composer font')} desc={L('输入框与文档正文的文字', 'Composer and document body text')}>
            <Select<FontChoice>
              value={prefs.fontChat}
              onChange={(v) => setPrefs({ fontChat: v })}
              options={[
                { value: 'default', label: L('与界面字体相同', 'Same as UI') },
                { value: 'serif', label: L('衬线', 'Serif') },
                { value: 'mono', label: L('等宽', 'Monospace') }
              ]}
            />
          </Row>
          <Row title={L('代码字体', 'Code font')} desc={L('事件账本、交接包与块指纹', 'Ledger, handoff packet and hashes')}>
            <Select<'mono' | 'ui'>
              value={prefs.fontCode}
              onChange={(v) => setPrefs({ fontCode: v })}
              options={[
                { value: 'mono', label: L('等宽（默认）', 'Monospace (default)') },
                { value: 'ui', label: L('与界面字体相同', 'Same as UI') }
              ]}
            />
          </Row>
          <Row title={L('终端字体', 'Status bar font')} desc={L('底部状态栏与命令行式文字', 'Status bar and command-like text')}>
            <Select<'inherit' | 'ui'>
              value={prefs.fontTerm}
              onChange={(v) => setPrefs({ fontTerm: v })}
              options={[
                { value: 'inherit', label: L('与代码字体相同', 'Same as code') },
                { value: 'ui', label: L('与界面字体相同', 'Same as UI') }
              ]}
            />
          </Row>
        </div>
      </div>

      <div className="st-group">
        <h4 className="st-group-title">{L('通知', 'Notifications')}</h4>
        <div className="st-rows">
          <Row
            title={L('系统通知', 'System notifications')}
            desc={L('任务完成、失败或需要你确认时提醒', 'Alert when a task finishes or needs your answer')}
          >
            <Toggle on={prefs.notify} onChange={(v) => setPrefs({ notify: v })} />
          </Row>
          <Row title={L('通知提示音', 'Notification sound')} desc={L('跟随系统声音播放提示音', 'Play the system notification sound')}>
            <Toggle on={prefs.notifySound} onChange={(v) => setPrefs({ notifySound: v })} disabled={!prefs.notify} />
          </Row>
          <Row title={L('音效方案', 'Sound pack')} desc={L('内置两套轻量音效；自定义可逐事件绑定', 'Two built-in packs; custom per event')}>
            <Seg<'default' | 'soft' | 'none' | 'custom'>
              value={prefs.soundPack}
              onChange={(v) => setPrefs({ soundPack: v })}
              options={[
                { value: 'default', label: L('清脆', 'Crisp') },
                { value: 'soft', label: L('柔和', 'Soft') },
                { value: 'none', label: L('静音', 'Mute') },
                { value: 'custom', label: L('自定义', 'Custom') }
              ]}
            />
          </Row>
          <Row title={L('音量', 'Volume')} desc={L('只影响应用内提示音', 'In-app sounds only')}>
            <Select<'0.3' | '0.6' | '0.9'>
              value={`${prefs.soundVolume}` as '0.3' | '0.6' | '0.9'}
              onChange={(v) => setPrefs({ soundVolume: Number(v) })}
              options={[
                { value: '0.3', label: L('低', 'Low') },
                { value: '0.6', label: L('中', 'Medium') },
                { value: '0.9', label: L('高', 'High') }
              ]}
            />
          </Row>
          {prefs.soundPack === 'custom' && (
            <Row title={L('自定义音效', 'Custom sounds')} desc={L('选择本地 WAV / MP3（≤1MB）', 'Pick local WAV / MP3 (≤1MB)')}>
              <div className="st-sounds">
                {(
                  [
                    { key: 'taskDone', label: L('完成', 'Done') },
                    { key: 'approval', label: L('审批', 'Approval') },
                    { key: 'failed', label: L('失败', 'Failed') }
                  ] as const
                ).map((s) => (
                  <button
                    key={s.key}
                    className="btn ghost"
                    onClick={() => {
                      void window.relay.action({ type: 'sound:choose', category: s.key }).then((res) => {
                        const url = res.data?.dataUrl
                        if (res.ok && typeof url === 'string') {
                          setPrefs({ soundFiles: { ...prefs.soundFiles, [s.key]: url } })
                          pushToast(`已绑定${s.label}音效`, 'success')
                        } else if (res.message) pushToast(res.message, 'warn')
                      })
                    }}
                  >
                    <Ic name="activity" />
                    {s.label}
                    {prefs.soundFiles[s.key] ? ' ✓' : ''}
                  </button>
                ))}
              </div>
            </Row>
          )}
        </div>
      </div>
    </>
  )

  const renderAgent = () => (
    <>
      <div className="st-group">
        <h4 className="st-group-title">{L('Agent 默认值', 'Agent defaults')}</h4>
        <div className="st-rows">
          <Row title={L('默认模型', 'Default model')} desc={L('每轮决策都会重新读取', 'Re-read on every decision round')}>
            <Select
              value={cfg.model}
              onChange={(v) => {
                const p = MODEL_PRESETS.find((x) => x.model === v)
                void act({ type: 'saveConfig', config: p ? { baseUrl: p.baseUrl, model: p.model } : { model: v } })
              }}
              options={[
                ...(isPreset ? [] : [{ value: cfg.model, label: `${cfg.model}${L('（当前）', ' (current)')}` }]),
                ...MODEL_PRESETS.map((p) => ({ value: p.model, label: `${p.label} · ${p.model}` }))
              ]}
            />
          </Row>
          <Row title={L('权限档位', 'Permission mode')} desc={L('只读 / 部分批准 / 完全批准', 'Read-only / partial / full approval')}>
            <Seg<PermissionMode>
              value={permission.mode}
              onChange={setMode}
              options={[
                { value: 'readonly', label: L('只读', 'Read-only') },
                { value: 'partial', label: L('部分批准', 'Partial') },
                { value: 'auto', label: L('完全批准', 'Full') }
              ]}
            />
          </Row>
          {permission.mode === 'partial' &&
            CATS.map((c) => (
              <Row key={c.key} title={L(c.zh, c.en)} desc={c.desc}>
                <Toggle on={permission.allowlist.includes(c.key)} onChange={() => toggleCat(c.key)} />
              </Row>
            ))}
          {permission.mode === 'auto' && (
            <Row title={L('当前策略', 'Current policy')} desc={L('所有内置工具直接执行，不弹确认', 'Every built-in tool runs without confirmation')}>
              <span className="st-value mono">allow-all</span>
            </Row>
          )}
          {permission.mode === 'readonly' && (
            <Row
              title={L('当前策略', 'Current policy')}
              desc={L('只允许查看文档 / 页面 / 文件；写入类工具直接拒绝', 'Read-only: document, page and file writes are rejected')}
            >
              <span className="st-value mono">read-only</span>
            </Row>
          )}
          <Row title={L('最大步数', 'Max steps')} desc={L('超过上限会终止任务', 'Task stops after this many steps')}>
            <span className="st-value">{state.agent.limits.maxSteps}</span>
          </Row>
          <Row
            title={L('重新生成提示词', 'Regenerate prompt')}
            desc={L('工具栏「重新生成」直接发送；支持 {{design}} / {{node}} / {{kind}} / {{note}}', 'Sent directly by the toolbar; supports {{design}} / {{node}} / {{kind}} / {{note}}')}
          >
            <textarea
              className="st-textarea"
              rows={3}
              value={prefs.regeneratePrompt}
              onChange={(e) => setPrefs({ regeneratePrompt: e.target.value })}
              spellCheck={false}
            />
          </Row>
        </div>
      </div>

      <div className="st-group">
        <h4 className="st-group-title">{L('画布与输入', 'Canvas & composer')}</h4>
        <div className="st-rows">
          <Row title={L('画布自动跟随', 'Follow on canvas')} desc={L('Agent 操作文档 / 浏览器时自动聚焦对应卡片', 'Focus the matching card while the agent works')}>
            <Toggle on={prefs.follow} onChange={(v) => setPrefs({ follow: v })} />
          </Row>
          <Row title={L('发送与换行', 'Send & newline')} desc={L('Enter 发送目标，Shift + Enter 换行', 'Enter sends, Shift + Enter adds a line')}>
            <span className="st-kbd">Enter / Shift + Enter</span>
          </Row>
          <Row title={L('运行中补充', 'Messages while running')} desc={L('补充要求插入下一步观测，不打断当前步骤', 'Queued into the next observation')}>
            <span className="st-value mono">insert-next</span>
          </Row>
        </div>
      </div>

      <div className="st-group">
        <h4 className="st-group-title">{L('会话', 'Session')}</h4>
        <div className="st-rows">
          <Row title={L('当前会话', 'Current session')} desc={`${state.doc.title}.docx`}>
            <span className="st-value mono">
              {state.blocks.length} 块 · {state.events.length} 事件
            </span>
          </Row>
          <Row title={L('本次消耗', 'Usage')} desc={L('轮次 / 模型调用 / tokens', 'steps / calls / tokens')}>
            <span className="st-value mono">
              {state.agent.usage.steps} · {state.agent.usage.calls} · {tokens}
            </span>
          </Row>
          <Row title={L('新建会话', 'New session')} desc={L('清空账本与画布内容，权限保持不变', 'Clears ledger and canvas, keeps permissions')}>
            <button
              className="btn ghost"
              onClick={() =>
                void confirmDialog({
                  title: '新建会话？',
                  body: `当前账本的 ${state.events.length} 条事件与画布上的 ${state.canvas.nodes.length} 张卡片会被清空，此操作不可撤销。`,
                  danger: true,
                  okText: '清空并新建'
                }).then((ok) => ok && void act({ type: 'reset' }))
              }
            >
              <Ic name="plus" />
              {L('新建', 'Create')}
            </button>
          </Row>
        </div>
      </div>
    </>
  )

  const renderModel = () => (
    <>
      <div className={`st-status${cfg.configured ? ' ok' : ''}`}>
        <Ic name={cfg.configured ? 'shield' : 'shield-alert'} />
        {cfg.configured ? `${L('已配置', 'Configured')} · ${cfg.keyMasked}` : L('尚未配置密钥，Agent 无法运行', 'No API key yet')}
      </div>

      <div className="st-split">
        <aside className="st-providers-col">
          <div className="st-search">
            <Ic name="search" />
            <input
              value={modelQuery}
              onChange={(e) => setModelQuery(e.target.value)}
              placeholder={L('搜索厂商', 'Search providers')}
              spellCheck={false}
            />
          </div>
          <div className="st-provider-list">
            {PROVIDER_PRESETS.filter((p) => !modelQuery.trim() || p.label.toLowerCase().includes(modelQuery.trim().toLowerCase())).map((p) => (
              <div
                key={p.id}
                className="st-provider-row"
                data-on={providerId === p.id ? 1 : undefined}
                role="button"
                tabIndex={0}
                onClick={() => selectProvider(p)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    selectProvider(p)
                  }
                }}
              >
                <span className="st-provider-mark">{p.label.slice(0, 1)}</span>
                <span className="st-provider-name">{p.label}</span>
                {cfg.enabled && providerActive(p) ? (
                  <button
                    className="st-disable"
                    title={L('禁用该厂商', 'Disable provider')}
                    onClick={(e) => {
                      e.stopPropagation()
                      void disableProvider(p)
                    }}
                  >
                    {L('禁用', 'Disable')}
                  </button>
                ) : (
                  <button
                    className="st-enable"
                    onClick={(e) => {
                      e.stopPropagation()
                      void enableProvider(p)
                    }}
                  >
                    {L('启用', 'Enable')}
                  </button>
                )}
              </div>
            ))}
          </div>
        </aside>
        <section className="st-detail-col">
          <div className="st-detail-head">
            <div className="st-detail-name">
              <b>{selectedProvider.label}</b>
              <span className="st-provider-sub">{tagline}</span>
            </div>
            <span className="st-conn" data-on={connected ? 1 : 0}>
              {connected ? L('已连接', 'Connected') : active ? L('已启用 · 未配置 Key', 'Enabled · no key') : L('未启用', 'Disabled')}
            </span>
            {active && cfg.model && (
              <span className="st-provider-current">
                {L('当前选用', 'Current')}
                <Ic name="check" />
              </span>
            )}
            <div className="st-detail-switch">
              <span>{active ? L('启用', 'Enabled') : L('禁止', 'Disabled')}</span>
              <Toggle
                on={active}
                onChange={(v) => {
                  if (v) void enableProvider(selectedProvider)
                  else void disableProvider(selectedProvider)
                }}
              />
            </div>
          </div>
          {selectedProvider.note && <p className="st-note">{selectedProvider.note}</p>}
          <div className="st-group">
            <h4 className="st-group-title">{L('API 端点', 'API endpoint')}</h4>
            <div className="st-endpoint">
              <span>{L('OpenAI 兼容端点', 'OpenAI-compatible endpoint')}</span>
              <code>{selectedProvider.baseUrl || L('在下方填写 Base URL', 'Fill Base URL below')}</code>
              {selectedProvider.baseUrl ? (
                <button className="btn ghost" onClick={() => void copy(selectedProvider.baseUrl)}>
                  {L('复制', 'Copy')}
                </button>
              ) : null}
              {selectedProvider.docs ? (
                <button className="btn ghost" onClick={() => void act({ type: 'openExternal', url: selectedProvider.docs })}>
                  {L('API 文档', 'Docs')}
                </button>
              ) : null}
            </div>
          </div>
          <div className="st-models">
            <div className="st-models-head">
              <span>
                {L('模型', 'Models')}
                {modelSource === 'live' ? ' · live' : modelSource === 'fallback' ? ' · fallback' : ''}
              </span>
              <button className="btn ghost" disabled={modelLoading} onClick={() => void loadModels(baseUrl || selectedProvider.baseUrl)}>
                <Ic name={modelLoading ? 'activity' : 'rotate'} />
                {L('重新拉取', 'Reload')}
              </button>
            </div>
            <div className="st-model-chips">
              {models.length ? (
                models.slice(0, 24).map((m) => (
                  <button
                    key={m.id}
                    className="st-model-chip"
                    data-on={cfg.model === m.id ? 1 : undefined}
                    onClick={() => {
                      setModel(m.id)
                      // 图九：先点行「查看」不会启用；选中模型时才把端点与模型一起落库
                      void act({ type: 'saveConfig', config: { baseUrl: (baseUrl.trim() || selectedProvider.baseUrl) as string, model: m.id } })
                    }}
                  >
                    {m.id}
                  </button>
                ))
              ) : (
                <span className="st-model-empty">
                  {selectedProvider.id === 'custom'
                    ? L('自定义端点没有预置模型，直接在下方填写模型 ID', 'Custom endpoint: fill the model ID below')
                    : L('暂无清单，可手填模型 ID', 'No list; type a model id')}
                </span>
              )}
            </div>
          </div>

      <div className="st-group">
        <h4 className="st-group-title">{L('端点与密钥', 'Endpoint & key')}</h4>
        <label className="st-field">
          <span>Base URL</span>
          <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.deepseek.com/v1" spellCheck={false} />
        </label>

        <label className="st-field">
          <span>{L('模型', 'Model')}</span>
          <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="deepseek-v4-pro" spellCheck={false} />
        </label>

        {selectedProvider.id !== 'ollama' && (
          <label className="st-field">
            <span>API Key</span>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              onBlur={saveKeyOnBlur}
              placeholder={cfg.configured ? L('已保存，留空表示不修改', 'Saved · leave empty to keep') : 'sk-…'}
              spellCheck={false}
            />
          </label>
        )}
      </div>

      <div className="st-group">
        <h4 className="st-group-title">{L('生成参数', 'Generation')}</h4>
        <div className="st-row">
          <label className="st-field compact">
            <span>{L('温度', 'Temperature')}</span>
            <input type="number" step="0.1" min="0" max="2" value={temperature} onChange={(e) => setTemperature(Number(e.target.value))} />
          </label>
          <label className="st-field compact">
            <span>{L('最大输出 tokens', 'Max output tokens')}</span>
            <input type="number" step="100" min="64" max="8000" value={maxTokens} onChange={(e) => setMaxTokens(Number(e.target.value))} />
          </label>
        </div>
        {support && (
          <div className="st-rows">
            <Row
              title={L('思考强度', 'Reasoning effort')}
              desc={L(
                support === 'reasoning_effort' ? '会按厂商协议发送 reasoning_effort' : '会发送 thinking.budget_tokens',
                'Sends a real reasoning parameter with each request'
              )}
            >
              <Seg<ReasoningEffort>
                value={effort}
                onChange={(v) => void window.relay.action({ type: 'saveConfig', config: { reasoningEffort: v } })}
                options={[
                  { value: 'none', label: 'none' },
                  { value: 'low', label: 'low' },
                  { value: 'med', label: 'med' },
                  { value: 'high', label: 'high' },
                  { value: 'xhigh', label: 'xhigh' },
                  { value: 'max', label: 'max' }
                ]}
              />
            </Row>
          </div>
        )}
      </div>
        </section>
      </div>

      <div className="st-actions">
        {cfg.configured && (
          <button
            className="btn ghost"
            onClick={() =>
              void confirmDialog({
                title: '清除模型密钥？',
                body: '将删除本机保存的 API Key（model-config.json），之后需要重新填写才能调用模型。',
                danger: true,
                okText: '清除密钥'
              }).then((ok) => ok && void act({ type: 'clearKey' }))
            }
          >
            {L('清除 Key', 'Clear key')}
          </button>
        )}
        <span className="st-autosave">{autoSaved ? L('自动保存已开启', 'Autosave on') : ''}</span>
        <span className="grow" />
        <button className="btn" onClick={() => void test()} disabled={testing}>
          <Ic name={testing ? 'activity' : 'zap'} />
          {testing ? L('测试中…', 'Testing…') : L('测试连接', 'Test')}
        </button>
        <button className="btn btn-primary" onClick={() => void save()}>
          <Ic name="check" />
          {L('保存', 'Save')}
        </button>
      </div>

      <p className="st-note">
        {L(
          '密钥写入 userData/model-config.json，由 Electron safeStorage（Windows DPAPI）加密；渲染进程与网页都无法读取。任何 OpenAI 兼容端点都可以接入。',
          'The key is encrypted with Electron safeStorage (Windows DPAPI) and never exposed to the renderer. Any OpenAI-compatible endpoint works.'
        )}
      </p>
    </>
  )

  const renderBrowser = () => (
    <>
      <div className="st-group">
        <h4 className="st-group-title">{L('控制权', 'Control')}</h4>
        <div className="st-rows">
          <Row title={L('浏览器权限', 'Browser permission')} desc={L('由权限档位控制；部分批准档会询问未勾选的类别', 'Controlled by the permission mode; partial asks for unchecked categories')}>
            <button className="btn ghost" onClick={() => ctx.openSettings('agent')}>
              {permission.mode === 'auto' ? L('完全批准', 'Full approval') : permission.mode === 'partial' ? L('部分批准', 'Partial') : L('只读', 'Read-only')}
            </button>
          </Row>
          <Row title={L('当前地址', 'Current URL')} desc={state.browser.title || L('未打开页面', 'No page opened')}>
            <span className="st-value mono st-ellipsis">{state.browser.url}</span>
          </Row>
          <Row title={L('接管', 'Take over')} desc={L('接管入口在画布浏览器卡片底部，随时可换手', 'The takeover pill lives at the bottom of the browser card')}>
            <span className="st-value">{state.browser.takenOver ? L('你正在接管', 'You hold it') : L('Agent 持有', 'Agent holds it')}</span>
          </Row>
        </div>
      </div>

      <div className="st-group">
        <h4 className="st-group-title">{L('工具层', 'Tool layer')}</h4>
        <div className="st-rows">
          <Row title={L('驱动方式', 'Driver')} desc={L('Playwright 经 CDP 接管内置 WebContentsView', 'Playwright drives the built-in WebContentsView over CDP')}>
            <span className="st-value mono">browser:tab_1 · epoch {state.browser.epoch}</span>
          </Row>
          <Row title={L('证据', 'Evidence')} desc={L('接管与交接时的截图会写入账本目录', 'Screenshots are stored beside the ledger')}>
            <span className="st-value mono">evidence/</span>
          </Row>
          <Row title={L('写权规则', 'Write rules')} desc={L('按步骤申请租约，写入前过闸门', 'Per-step leases with a commit gate')}>
            <span className="st-value mono">{catOn('doc') ? 'gate:on' : 'gate:approval'}</span>
          </Row>
        </div>
      </div>
    </>
  )

  const renderPlugins = () => (
    <>
      <div className="st-group">
        <h4 className="st-group-title">{L('内置工具', 'Built-in tools')}</h4>
        <div className="st-rows">
          {(['画布', '浏览器', '办公', 'coding', '媒体'] as ToolGroup[]).map((group) => {
            const tools = TOOL_CATALOG.filter((t) => toolGroupOf(t.name) === group)
            return (
              <Row key={group} title={group} desc={L(`${tools.length} 个工具`, `${tools.length} tools`)}>
                <div className="st-tool-list">
                  {tools.map((t) => (
                    <span key={t.name} className="st-tool" title={t.desc}>
                      <b>{t.name}</b>
                      <em data-perm={toolPermissionOf(t.name)}>{toolPermissionOf(t.name)}</em>
                    </span>
                  ))}
                  {!tools.length && <span className="st-model-empty">{L('暂无', 'none')}</span>}
                </div>
              </Row>
            )
          })}
          <Row
            title={L('高级 · 系统底座', 'Advanced · system')}
            desc={L('横切能力（会话/记忆/工具元数据/结束），不属于五个能力面', 'Cross-cutting capabilities, not part of the five faces')}
          >
            <details>
              <summary className="st-value">{TOOL_CATALOG.filter((t) => toolGroupOf(t.name) === '系统底座').length} 个</summary>
              <div className="st-tool-list">
                {TOOL_CATALOG.filter((t) => toolGroupOf(t.name) === '系统底座').map((t) => (
                  <span key={t.name} className="st-tool" title={t.desc}>
                    <b>{t.name}</b>
                    <em data-perm={toolPermissionOf(t.name)}>{toolPermissionOf(t.name)}</em>
                  </span>
                ))}
              </div>
            </details>
          </Row>
          <Row title={L('浏览器类别', 'Browser category')} desc={L('partial 档是否自动放行浏览器动作', 'Auto-allow browser actions in partial mode')}>
            <Toggle on={catOn('browser')} onChange={() => toggleCat('browser')} />
          </Row>
          <Row title={L('文档类别', 'Document category')} desc={L('partial 档是否自动放行文档写入', 'Auto-allow document writes in partial mode')}>
            <Toggle on={catOn('doc')} onChange={() => toggleCat('doc')} />
          </Row>
        </div>
      </div>
      <div className="st-group">
        <h4 className="st-group-title">{L('插件与技能', 'Plugins & skills')}</h4>
        <div className="st-rows">
          <Row title={L('插件包', 'Plugin packages')} desc={L('声明式插件：不执行任意代码，导入时静态扫描', 'Declarative packages: no arbitrary code, scanned on import')}>
            <div className="st-sounds">
              <button className="btn ghost" onClick={() => void act({ type: 'plugin:install' })}>
                <Ic name="plus" />
                {L('导入 ZIP', 'Import ZIP')}
              </button>
              <button className="btn ghost" onClick={() => void act({ type: 'plugin:exportDev' })}>
                <Ic name="download" />
                {L('开发者模板', 'Dev template')}
              </button>
            </div>
          </Row>
          {(state.plugins ?? []).map((p) => (
            <Row key={p.id} title={`${p.name} · v${p.version}`} desc={`${p.author} · ${p.license} · ${p.skills} skills / ${p.resources} resources`}>
              <div className="st-sounds">
                <Toggle on={p.enabled} onChange={(v) => void act({ type: 'plugin:enable', id: p.id, enabled: v })} />
                <button
                  className="btn ghost"
                  onClick={() =>
                    void confirmDialog({
                      title: `卸载插件「${p.name}」？`,
                      body: `将移除该插件的 ${p.skills} 个技能与 ${p.resources} 个模板资源，已导出的文件不受影响。`,
                      danger: true,
                      okText: '卸载'
                    }).then((ok) => ok && void act({ type: 'plugin:uninstall', id: p.id }))
                  }
                >
                  <Ic name="x" />
                  {L('卸载', 'Remove')}
                </button>
              </div>
            </Row>
          ))}
          {(state.skills ?? []).map((s) => (
            <Row key={s.id} title={`${s.name} · ${s.id}`} desc={`${s.description}${s.soft ? ' · 软 skill（走模型）' : ` · ${s.steps.length} 步（不消耗模型）`}`}>
              <button className="btn ghost" onClick={() => void act({ type: 'skill:invoke', id: s.id, input: {} })}>
                <Ic name="play" />
                {L('运行', 'Run')}
              </button>
            </Row>
          ))}
        </div>
      </div>
      <div className="st-group">
        <h4 className="st-group-title">{L('MCP · 设计-only server', 'MCP · design-only server')}</h4>
        <div className="st-rows">
          <Row
            title={L('HTTP 连接', 'HTTP endpoint')}
            desc={
              state.mcp.running
                ? L('常驻 127.0.0.1，只暴露设计工具', 'Bound to 127.0.0.1, design tools only')
                : L(`未启动${state.mcp.error ? `：${state.mcp.error}` : ''}`, `Not running${state.mcp.error ? `: ${state.mcp.error}` : ''}`)
            }
          >
            <div className="st-mcp-line">
              <code>{state.mcp.httpUrl}</code>
              <button className="btn ghost" onClick={() => void copyMcp(state.mcp.httpUrl)}>
                {L('复制', 'Copy')}
              </button>
            </div>
          </Row>
          <Row
            title={L('stdio 启动命令', 'stdio command')}
            desc={L('TRAE 用 command + args 直接拉起；只写 design/ 目录', 'TRAE launches it as command + args; only writes design/')}
          >
            <div className="st-mcp-line">
              <code className="st-mcp-cmd">{state.mcp.stdioCommand}</code>
              <button className="btn ghost" onClick={() => void copyMcp(state.mcp.stdioCommand)}>
                {L('复制', 'Copy')}
              </button>
            </div>
          </Row>
        </div>
        <p className="st-note">
          {L(
            '设计-only：只提供 relay.design.init / setTokens / template.* / canvas.planLayout / checkConsistency / exportPlan；files.write、bash.run、浏览器等执行类调用一律 POLICY_DENIED。',
            'Design-only: design init / setTokens / template / planLayout / checkConsistency / exportPlan. Execution calls such as files.write, bash.run and browser.* return POLICY_DENIED.'
          )}
        </p>
      </div>
      <p className="st-note">
        {L(
          '启用状态与「智能体与会话」里的权限是同一份状态。第三方插件通道尚未开放；内置工具集包含 bash.run / script.run（受权限审批约束）。',
          'Switches share state with Agent permissions. Third-party plugins are not open yet; the built-in tool set includes bash.run / script.run, gated by permission approval.'
        )}
      </p>
    </>
  )

  const renderKeys = () => (
    <>
      <div className="st-search">
        <Ic name="search" />
        <input
          value={keyQuery}
          onChange={(e) => setKeyQuery(e.target.value)}
          placeholder={L('搜索快捷键', 'Search shortcuts')}
          spellCheck={false}
        />
      </div>
      <div className="st-rows">
        {shownShortcuts.length ? (
          shownShortcuts.map((s) => (
            <Row key={s.id} title={L(s.zh, s.en)}>
              <span className="st-keys">
                {s.keys.map((k) => (
                  <kbd key={k}>{k}</kbd>
                ))}
              </span>
            </Row>
          ))
        ) : (
          <div className="st-empty">
            <Ic name="search" />
            <span>{L('没有匹配的快捷键', 'No matching shortcuts')}</span>
          </div>
        )}
      </div>
    </>
  )

  const renderAbout = () => (
    <>
      <div className="st-rows">
        <Row title="Relay · 接力" desc={L('人机共享工具所有权的桌面工作台', 'A desktop workbench for shared tool ownership')}>
          <span className="st-value mono">v2.0.0</span>
        </Row>
        <Row title={L('运行时', 'Runtime')} desc="Electron 30 · Chromium · better-sqlite3 · Rust 2.0 MCP">
          <span className="st-value mono">win32 · x64</span>
        </Row>
        <Row title={L('事件账本', 'Event ledger')} desc={state.dbPath}>
          <span className="st-value mono">{state.events.length} events</span>
        </Row>
        <Row title={L('文档', 'Document')} desc={state.doc.file}>
          <span className="st-value mono">{state.blocks.length} blocks</span>
        </Row>
      </div>
      <p className="st-note">
        {L(
          '关键操作写入事件账本；视图状态（缩放 / 标签切换）不写账本。网页内容视为不可信输入，只作为事实来源。密钥保存在本机；使用远程模型时，网页正文会作为 prompt 的一部分发送给服务商。',
          'Key operations are written to the ledger; view state (zoom, tab switches) is not. Web content is untrusted input. Keys stay on this machine; with a remote model, page text is sent to the provider as part of the prompt.'
        )}
      </p>
    </>
  )

  const renderLab = () => (
    <>
      <div className="st-rows">
        <Row title={L('画布点阵网格', 'Canvas dot grid')} desc={L('关闭后画布变成纯色背景', 'Turn the dotted grid off')}>
          <Toggle on={prefs.canvasGrid} onChange={(v) => setPrefs({ canvasGrid: v })} />
        </Row>
        <Row title={L('输入框毛玻璃', 'Composer glass')} desc={L('关闭后输入框使用不透明底色', 'Use an opaque composer background')}>
          <Toggle on={prefs.glass} onChange={(v) => setPrefs({ glass: v })} />
        </Row>
        <Row title={L('高对比', 'High contrast')} desc={L('进一步拉高文字与背景差，适合弱光/投屏', 'Stronger text contrast for low light or projection')}>
          <Toggle on={prefs.highContrast} onChange={(v) => setPrefs({ highContrast: v })} />
        </Row>
      </div>
      <p className="st-note">{L('实验项会随版本调整，默认值经过验证。', 'Experimental options may change between versions.')}</p>
    </>
  )

  const renderEnv = () => {
    const env = state.environment
    const sourceLabel = (s: string): string =>
      s === 'system' ? L('系统', 'System') : s === 'bundled' ? L('内置', 'Bundled') : s === 'user-override' ? L('用户指定', 'User') : L('缺失', 'Missing')
    return (
      <>
        <div className="st-actions">
          <button className="btn" onClick={() => void act({ type: 'environment:check' })} disabled={env.checking}>
            <Ic name="activity" />
            {env.checking ? L('检测中…', 'Checking…') : L('重新检测', 'Re-check')}
          </button>
          <span className="grow" />
          <button
            className="btn ghost"
            onClick={() =>
              void confirmDialog({
                title: '清理内置运行时缓存？',
                body: '只删除可再生的 Node / 工具链缓存，下次执行会自动重新准备；会话、文件与账本不受影响。',
                okText: '清理'
              }).then((ok) => ok && void act({ type: 'runtime:clean' }))
            }
          >
            {L('清理内置运行时缓存', 'Clean bundled runtime')}
          </button>
        </div>
        <div className="st-rows">
          {env.toolchains.map((t) => (
            <Row key={t.id} title={`${t.id} · ${t.version || L('不可用', 'Unavailable')}`} desc={t.path || L('未找到', 'Not found')}>
              <span className="st-badge" data-ok={t.available ? 1 : 0}>
                {sourceLabel(t.source)}
              </span>
            </Row>
          ))}
        </div>
        {env.issues.length > 0 && (
          <div className="st-rows">
            {env.issues.map((i, n) => (
              <Row key={`${i.tool}-${n}`} title={`${i.tool} · ${i.message}`} desc={i.fix}>
                <span className="st-badge" data-ok={0}>
                  issue
                </span>
              </Row>
            ))}
          </div>
        )}
        <div className="st-rows">
          <Row title={L('当前工作区', 'Current workspace')} desc={state.workspace.dir}>
            <span className="st-value mono">{state.workspace.sessionId}</span>
          </Row>
          <Row title={L('命令沙箱', 'Command sandbox')} desc={state.workspace.sandboxDir}>
            <span className="st-value mono">sandbox/</span>
          </Row>
          <Row title={L('本机首次检测', 'Last check')} desc={env.lastCheckAt ? new Date(env.lastCheckAt).toLocaleString() : '—'}>
            <span className="st-value mono">{env.toolchains.filter((t) => t.available).length}/{env.toolchains.length}</span>
          </Row>
        </div>
        <p className="st-note">
          {L(
            '探测会实际运行版本命令；已有系统运行时不会被重复解压，只有缺失时才用内置副本。命令与文件都锁在会话沙箱内。',
            'Each candidate is actually executed. System runtimes are preferred; bundled copies are only extracted when missing.'
          )}
        </p>
      </>
    )
  }

  const renderArchive = () => (
    <>
      <div className="st-group">
        <h4 className="st-group-title">{L('长期记忆', 'Memory pool')} · {state.memory.count}</h4>
        <div className="st-rows">
          {state.memory.facts.length ? (
            state.memory.facts
              .slice()
              .reverse()
              .map((f, i) => (
                <Row key={`${f.createdAt}-${i}`} title={f.content} desc={f.sessionId}>
                  <span className="st-value mono">{new Date(f.createdAt).toLocaleDateString()}</span>
                </Row>
              ))
          ) : (
            <div className="st-empty">
              <Ic name="layers" />
              <span>{L('还没有长期记忆。对话里说「记住：…」即可写入。', 'No facts yet. Say “remember: …” in chat.')}</span>
            </div>
          )}
        </div>
      </div>
      <p className="st-note">
        {L(
          '会话与归档列表已移到左栏；这里只保留跨会话的长期记忆。每个会话独立 relay.db 与 context.jsonl，归档会移入回收站（30 天内可恢复）。',
          'Sessions and archives now live in the left column; this page only holds long-term memory.'
        )}
      </p>
    </>
  )

  const title = SECTIONS.find((s) => s.key === section)!

  return (
    <div
      className="settings-layer"
      role="dialog"
      aria-modal="true"
      ref={layerRef}
      onKeyDown={(e) => {
        if (e.key !== 'Tab') return
        const nodes = layerRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]'
        )
        if (!nodes || !nodes.length) return
        const list = Array.from(nodes)
        const first = list[0]
        const last = list[list.length - 1]
        if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        } else if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        }
      }}
    >
      <div className="settings-backdrop" onClick={onClose} />
      <div className="settings-card settings-shell">
        <aside className="st-nav">
          <h2>{L('设置', 'Settings')}</h2>
          {SECTIONS.map((s) => (
            <button key={s.key} className={`st-nav-item${section === s.key ? ' active' : ''}`} onClick={() => setSection(s.key)}>
              <Ic name={s.icon} />
              <span>{L(s.zh, s.en)}</span>
            </button>
          ))}
        </aside>

        <div className="st-main">
          <header className="st-main-head">
            <h3>{L(title.zh, title.en)}</h3>
            <button className="btn ghost icon-only" id="settingsClose" onClick={onClose} title={L('关闭', 'Close')}>
              <Ic name="x" />
            </button>
          </header>
          <div className={`st-scroll${flash ? ' flash' : ''}`}>
            {section === 'general' && renderGeneral()}
            {section === 'agent' && renderAgent()}
            {section === 'model' && renderModel()}
            {section === 'browser' && renderBrowser()}
            {section === 'plugins' && renderPlugins()}
            {section === 'keys' && renderKeys()}
            {section === 'env' && renderEnv()}
            {section === 'about' && renderAbout()}
            {section === 'lab' && renderLab()}
            {section === 'archive' && renderArchive()}
          </div>
        </div>
      </div>
    </div>
  )
}
