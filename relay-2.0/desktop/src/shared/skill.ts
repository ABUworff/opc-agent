/** Skill / Plugin 统一接口：Skill 是工具编排，Plugin 是分发包 */

export type SkillStep = {
  /** 调用的工具名（必须在 ToolRegistry 内） */
  tool: string
  /** 参数模板，支持 {{input.xxx}} 与 {{prev.xxx}} */
  args?: Record<string, unknown>
  note: string
  /** 失败是否中断 */
  required?: boolean
}

export type SkillManifest = {
  id: string
  version: string
  name: string
  description: string
  author: string
  license: string
  /** 输入契约（字段名 → 说明；用于人读与必填检查） */
  input: Record<string, { type: 'string' | 'number' | 'boolean'; required?: boolean; desc?: string }>
  output: Record<string, string>
  tools: string[]
  prompt: string
  steps?: SkillStep[]
  permissions?: { mode?: 'readonly' | 'partial' | 'auto'; categories?: string[] }
  ui?: { label: string; icon: string; panel?: string }
  source?: 'builtin' | 'community'
}

export type SkillResult = {
  ok: boolean
  output: Record<string, unknown>
  steps: { tool: string; ok: boolean; observation: string }[]
  durationMs: number
  calls: number
  detail?: string
}

export type PluginResource = { path: string; type: 'template' | 'design' | 'icon' | 'data' }

export type PluginManifest = {
  id: string
  version: string
  name: string
  description: string
  author: string
  license: string
  relayVersion: string
  tools?: { name: string; desc: string; args?: string }[]
  skills?: SkillManifest[]
  resources?: PluginResource[]
  ui?: { panels?: string[]; toolbarButtons?: string[] }
  /** 社区插件可声明入口，但本应用不执行任意代码 */
  entry?: string
}

export type PluginPackage = {
  manifest: PluginManifest
  /** 资源文件相对路径 → 文本内容 */
  files: Record<string, string>
}
