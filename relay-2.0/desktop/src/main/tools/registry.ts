import { TOOL_CATALOG, TOOL_NAMES, type ToolName } from '../../shared/agent'

export type ToolArchetype = 'mergeable' | 'atomic' | 'append' | 'observable' | 'control' | 'input'

export type ToolManifest = {
  tool: ToolName
  manifestVersion: 'M1'
  archetype: ToolArchetype
  address: { kind: string; path: string }
  capabilities: string[]
  semantics: { idempotent: boolean; cas: boolean; reversible: boolean }
  limits: { timeoutMs: number; maxBytes: number }
  ui: { label: string; group: string }
}

export type ToolAdapter<P = unknown> = {
  manifest: ToolManifest
  snapshot: () => Promise<unknown>
  diff: () => Promise<unknown>
  apply: (payload: P) => Promise<unknown>
  act: (payload: P) => Promise<unknown>
  observe: () => Promise<unknown>
  describe: () => string
  schema: () => Record<string, unknown>
}

const ARCHETYPES: Record<string, ToolArchetype> = {
  'files.read': 'mergeable',
  'files.list': 'observable',
  'files.write': 'atomic',
  'bash.run': 'atomic',
  'code.search': 'observable',
  'code.patch': 'atomic',
  lint: 'observable',
  typecheck: 'observable',
  test: 'observable',
  'git.status': 'observable',
  'doc.read': 'observable',
  'doc.append': 'append',
  'doc.replace': 'mergeable',
  'doc.insert': 'append',
  'doc.export': 'atomic',
  'doc.exportPDF': 'atomic',
  'xlsx.export': 'atomic',
  'pptx.export': 'atomic',
  // B1：第一层三通用
  look: 'observable',
  read: 'observable',
  write: 'atomic',
  'browser.snapshot': 'observable',
  'browser.extract': 'observable',
  'browser.navigate': 'atomic',
  // B1：浏览器输入类必须登记 input —— 它们不是幂等的写，点两次不等于点一次
  'browser.click': 'input',
  'browser.type': 'input',
  'browser.press': 'input',
  'browser.hover': 'input',
  'browser.select': 'input',
  'browser.scroll': 'input',
  'browser.back': 'input',
  'browser.wait': 'input',
  'browser.upload': 'input',
  'browser.waitStable': 'control',
  'canvas.addNode': 'append',
  'canvas.read': 'observable',
  'canvas.addEdge': 'append',
  'canvas.updateNode': 'atomic',
  'canvas.focus': 'control',
  'session.list': 'observable',
  'session.search': 'observable',
  'session.recall': 'observable',
  'memory.query': 'observable',
  'memory.remember': 'append',
  'evidence.bundle': 'atomic',
  'demo.script': 'atomic',
  'design.learnFromDiff': 'append',
  'design.generatePage': 'atomic',
  'design.checkConsistency': 'observable',
  'template.list': 'observable',
  'template.preview': 'observable',
  'template.apply': 'append',
  'template.publish': 'atomic',
  'canvas.autoLayout': 'atomic',
  'doc.continuePage': 'append',
  'skill.list': 'observable',
  'skill.invoke': 'control',
  'skill.compileFromHistory': 'atomic',
  'skill.validate': 'observable',
  'skill.testRun': 'control',
  'skill.publishToCommunity': 'atomic',
  'media.render': 'atomic',
  'media.animate': 'atomic',
  'audio.tts': 'atomic',
  'audio.synth': 'atomic',
  'media.compose': 'atomic',
  'media.edit': 'atomic',
  'gen.status': 'observable',
  'plugin.compileFromCanvas': 'atomic',
  'tools.search': 'observable',
  'tools.describe': 'observable',
  'context.read': 'observable',
  'relay.status': 'observable',
  'relay.context': 'append',
  'relay.office': 'atomic',
  'relay.cu': 'input',
  'script.run': 'atomic',
  ask_user: 'control',
  finish: 'control'
}

const GROUPS: Record<string, string> = {
  browser: '浏览器',
  doc: '文档',
  canvas: '画布',
  files: '文件',
  bash: '命令',
  session: '会话',
  memory: '记忆',
  evidence: '证据',
  demo: '演示',
  design: '设计',
  template: '模板',
  skill: '技能',
  plugin: '插件',
  tools: '工具元数据',
  context: '上下文',
  relay: 'Relay 2.0',
  script: '沙箱',
  ask_user: '交互',
  finish: '交互'
}

export function manifestOf(name: ToolName): ToolManifest {
  const catalog = TOOL_CATALOG.find((t) => t.name === name)
  const [group] = name.split('.')
  const archetype = ARCHETYPES[name] ?? 'atomic'
  return {
    tool: name,
    manifestVersion: 'M1',
    archetype,
    address: { kind: group, path: name },
    capabilities: [group, archetype],
    semantics: {
      idempotent: archetype !== 'append' && archetype !== 'input',
      cas: archetype === 'mergeable' || archetype === 'atomic',
      reversible: name !== 'bash.run'
    },
    limits: {
      timeoutMs: name === 'bash.run' ? 120_000 : 30_000,
      maxBytes: name === 'bash.run' ? 256 * 1024 : 1_000_000
    },
    ui: { label: catalog?.desc.slice(0, 40) ?? name, group: GROUPS[group] ?? group }
  }
}

/** 统一适配器：现有工具的执行逻辑仍在 executeTool，这里补齐七方法与清单 */
function adapterOf(name: ToolName): ToolAdapter {
  const manifest = manifestOf(name)
  const catalog = TOOL_CATALOG.find((t) => t.name === name)
  return {
    manifest,
    snapshot: async () => ({ tool: name, registered: true }),
    diff: async () => ({ changed: false }),
    apply: async () => ({ delegated: 'executeTool' }),
    act: async () => ({ delegated: 'executeTool' }),
    observe: async () => ({ tool: name, status: 'ready' }),
    describe: () => catalog?.desc ?? name,
    schema: () => ({ args: catalog?.args ?? '{}', returns: 'ToolOutcome' })
  }
}

export class ToolRegistry {
  private adapters = new Map<ToolName, ToolAdapter>()

  register(adapter: ToolAdapter): void {
    this.adapters.set(adapter.manifest.tool, adapter)
  }

  get(name: ToolName): ToolAdapter | undefined {
    return this.adapters.get(name)
  }

  list(): ToolAdapter[] {
    return [...this.adapters.values()]
  }

  names(): ToolName[] {
    return [...this.adapters.keys()]
  }
}

export function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  for (const name of TOOL_NAMES) registry.register(adapterOf(name))
  return registry
}
