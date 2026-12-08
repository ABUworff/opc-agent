import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DEFAULT_CONFIG, type LlmConfig, type PublicConfig, type ReasoningEffort } from '../../shared/agent'

/** 旧版 off/medium 迁移到六档命名 */
const LEGACY_EFFORT: Record<string, ReasoningEffort> = { off: 'none', medium: 'med' }
const EFFORT_KEYS: ReasoningEffort[] = ['none', 'low', 'med', 'high', 'xhigh', 'max']

function normalizeEffort(value: unknown): ReasoningEffort {
  const raw = typeof value === 'string' ? value : ''
  const mapped = LEGACY_EFFORT[raw] ?? raw
  return (EFFORT_KEYS as string[]).includes(mapped) ? (mapped as ReasoningEffort) : 'none'
}

type StoredShape = {
  baseUrl: string
  model: string
  temperature: number
  maxTokens: number
  timeoutMs: number
  reasoningEffort?: string
  contextLength?: number
  apiKey: string
  /** 旧文件没有该字段时视为启用 */
  enabled?: boolean
}

const file = (): string => join(app.getPath('userData'), 'model-config.json')

function encryptKey(key: string): string {
  if (!key) return ''
  if (safeStorage.isEncryptionAvailable()) {
    return `enc:${safeStorage.encryptString(key).toString('base64')}`
  }
  // 系统不提供安全存储时至少不落明文（会提示用户）
  return `b64:${Buffer.from(key, 'utf8').toString('base64')}`
}

function decryptKey(value: string): string {
  if (!value) return ''
  try {
    if (value.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'))
    if (value.startsWith('b64:')) return Buffer.from(value.slice(4), 'base64').toString('utf8')
  } catch {
    return ''
  }
  return ''
}

export class ConfigStore {
  private cfg: LlmConfig = { ...DEFAULT_CONFIG }
  private loadError: string | null = null

  constructor() {
    this.load()
  }

  private load(): void {
    try {
      const path = file()
      if (!existsSync(path)) return
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredShape>
      this.cfg = {
        baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl ? raw.baseUrl : DEFAULT_CONFIG.baseUrl,
        model: typeof raw.model === 'string' && raw.model ? raw.model : DEFAULT_CONFIG.model,
        temperature: typeof raw.temperature === 'number' ? raw.temperature : DEFAULT_CONFIG.temperature,
        maxTokens: typeof raw.maxTokens === 'number' ? raw.maxTokens : DEFAULT_CONFIG.maxTokens,
        timeoutMs: typeof raw.timeoutMs === 'number' ? raw.timeoutMs : DEFAULT_CONFIG.timeoutMs,
        reasoningEffort: normalizeEffort(raw.reasoningEffort),
        contextLength: raw.contextLength === 256000 || raw.contextLength === 1000000 ? raw.contextLength : 128000,
        apiKey: decryptKey(typeof raw.apiKey === 'string' ? raw.apiKey : ''),
        enabled: raw.enabled !== false
      }
    } catch (err) {
      this.loadError = (err as Error).message
      this.cfg = { ...DEFAULT_CONFIG }
    }
  }

  get(): LlmConfig {
    return { ...this.cfg }
  }

  /** 只覆盖传入的字段；apiKey 为空字符串时表示"不改动" */
  update(patch: Partial<LlmConfig>): LlmConfig {
    if (patch.baseUrl !== undefined) this.cfg.baseUrl = patch.baseUrl.trim() || DEFAULT_CONFIG.baseUrl
    if (patch.model !== undefined) this.cfg.model = patch.model.trim() || DEFAULT_CONFIG.model
    if (patch.temperature !== undefined) this.cfg.temperature = Math.max(0, Math.min(2, patch.temperature))
    if (patch.maxTokens !== undefined) this.cfg.maxTokens = Math.max(64, Math.min(8000, Math.round(patch.maxTokens)))
    if (patch.timeoutMs !== undefined) this.cfg.timeoutMs = Math.max(5000, Math.min(180000, Math.round(patch.timeoutMs)))
    if (patch.reasoningEffort !== undefined) {
      this.cfg.reasoningEffort = normalizeEffort(patch.reasoningEffort)
    }
    if (patch.contextLength !== undefined) {
      this.cfg.contextLength = patch.contextLength === 256000 || patch.contextLength === 1000000 ? patch.contextLength : 128000
    }
    if (patch.apiKey !== undefined && patch.apiKey !== '') this.cfg.apiKey = patch.apiKey.trim()
    if (patch.enabled !== undefined) this.cfg.enabled = !!patch.enabled
    this.persist()
    return { ...this.cfg }
  }

  clearKey(): void {
    this.cfg.apiKey = ''
    this.persist()
  }

  private persist(): void {
    const path = file()
    mkdirSync(dirname(path), { recursive: true })
    const stored: StoredShape = {
      baseUrl: this.cfg.baseUrl,
      model: this.cfg.model,
      temperature: this.cfg.temperature,
      maxTokens: this.cfg.maxTokens,
      timeoutMs: this.cfg.timeoutMs,
      reasoningEffort: this.cfg.reasoningEffort,
      contextLength: this.cfg.contextLength,
      apiKey: encryptKey(this.cfg.apiKey),
      enabled: this.cfg.enabled
    }
    writeFileSync(path, JSON.stringify(stored, null, 2), 'utf8')
  }

  public(): PublicConfig {
    const key = this.cfg.apiKey
    const masked = key ? `${key.slice(0, 4)}${'•'.repeat(Math.max(0, Math.min(12, key.length - 8)))}${key.slice(-4)}` : ''
    return {
      configured: !!key,
      baseUrl: this.cfg.baseUrl,
      model: this.cfg.model,
      keyMasked: masked,
      temperature: this.cfg.temperature,
      maxTokens: this.cfg.maxTokens,
      reasoningEffort: this.cfg.reasoningEffort,
      contextLength: this.cfg.contextLength,
      enabled: this.cfg.enabled
    }
  }

  error(): string | null {
    return this.loadError
  }
}

