import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { PluginManifest, PluginPackage, SkillManifest } from '../../shared/skill'
import type { PluginView } from '../../shared/design'
import type { Ledger } from '../core/ledger'
import { zipBuffer } from '../workspace/evidence'
import { scanText } from '../design/templates'
import { readZip, type ZipEntry } from './zip'

export type PluginDeps = {
  ledger: Ledger
  exportsDir: string
  canvas: () => { nodes: { id: string; kind: string; label: string }[] }
  designDigest: () => string
}

type PluginState = { enabled: Record<string, boolean> }

/** 插件管理：声明式插件包，不执行第三方代码（安全边界） */
export class PluginService {
  readonly root: string
  private stateFile: string
  private state: PluginState = { enabled: {} }

  constructor(private deps: PluginDeps) {
    this.root = join(app.getPath('userData'), 'plugins')
    this.stateFile = join(this.root, 'state.json')
    mkdirSync(this.root, { recursive: true })
    try {
      this.state = JSON.parse(readFileSync(this.stateFile, 'utf8')) as PluginState
    } catch {
      this.state = { enabled: {} }
    }
  }

  private save(): void {
    writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2), 'utf8')
  }

  list(): PluginView[] {
    const out: PluginView[] = []
    for (const name of readdirSync(this.root, { withFileTypes: true })) {
      if (!name.isDirectory()) continue
      const file = join(this.root, name.name, 'plugin.json')
      if (!existsSync(file)) continue
      try {
        const manifest = JSON.parse(readFileSync(file, 'utf8')) as PluginManifest
        out.push({
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          description: manifest.description,
          author: manifest.author,
          license: manifest.license,
          relayVersion: manifest.relayVersion,
          source: 'community',
          enabled: this.state.enabled[manifest.id] ?? false,
          trusted: false,
          tools: manifest.tools?.length ?? 0,
          skills: manifest.skills?.length ?? 0,
          resources: manifest.resources?.length ?? 0
        })
      } catch {
        // 坏 manifest 跳过
      }
    }
    return out
  }

  skillsOf(enabledOnly = true): SkillManifest[] {
    const out: SkillManifest[] = []
    for (const view of this.list()) {
      if (enabledOnly && !view.enabled) continue
      try {
        const manifest = JSON.parse(readFileSync(join(this.root, view.id, 'plugin.json'), 'utf8')) as PluginManifest
        for (const s of manifest.skills ?? []) out.push({ ...s, source: 'community' })
      } catch {
        // 忽略
      }
    }
    return out
  }

  enable(id: string, enabled: boolean): boolean {
    const view = this.list().find((p) => p.id === id)
    if (!view) return false
    this.state.enabled[id] = enabled
    this.save()
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: enabled ? 'plugin.enabled' : 'plugin.disabled',
      actor: 'user',
      payload: { pluginId: id, name: view.name }
    })
    return true
  }

  uninstall(id: string): boolean {
    const view = this.list().find((p) => p.id === id)
    if (!view) return false
    try {
      rmSync(join(this.root, id), { recursive: true, force: true })
    } catch {
      return false
    }
    delete this.state.enabled[id]
    this.save()
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'plugin.uninstalled',
      actor: 'user',
      payload: { pluginId: id, name: view.name }
    })
    return true
  }

  /** 安装：校验 manifest + 静态扫描 + 落盘（不执行 entry） */
  installZip(file: string): { ok: boolean; id?: string; detail?: string } {
    let entries: ZipEntry[]
    try {
      entries = readZip(readFileSync(file))
    } catch (err) {
      return this.reject('', `无法读取 ZIP：${(err as Error).message}`)
    }
    const manifestEntry = entries.find((e) => e.name === 'plugin.json' || e.name.endsWith('/plugin.json'))
    if (!manifestEntry) return this.reject('', '缺少 plugin.json')
    let manifest: PluginManifest
    try {
      manifest = JSON.parse(manifestEntry.data.toString('utf8')) as PluginManifest
    } catch {
      return this.reject('', 'plugin.json 不是合法 JSON')
    }
    const issues: string[] = []
    for (const k of ['id', 'version', 'name', 'description', 'author', 'license', 'relayVersion'] as const) {
      if (!manifest[k]) issues.push(`缺少字段 ${k}`)
    }
    if (!manifest.license || /gpl/i.test(manifest.license)) issues.push('许可证缺失或为 GPL 类（请确认后再发布）')
    if (manifest.entry) issues.push('本版不执行插件代码（entry 会被忽略）')
    for (const e of entries) {
      const scan = scanText(e.data.toString('utf8'))
      if (scan) issues.push(`${e.name}: ${scan}`)
    }
    if (issues.length) return this.reject(manifest.id ?? '', issues.join('；'))
    const dir = join(this.root, manifest.id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8')
    for (const e of entries) {
      if (e.name === manifestEntry.name) continue
      const safe = e.name.replace(/^.*?plugin\//, '').replace(/\.\./g, '')
      const target = join(dir, safe)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, e.data)
    }
    this.state.enabled[manifest.id] = true
    this.save()
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'plugin.installed',
      actor: 'user',
      payload: { pluginId: manifest.id, name: manifest.name, skills: manifest.skills?.length ?? 0, file }
    })
    return { ok: true, id: manifest.id }
  }

  private reject(id: string, detail: string): { ok: false; detail: string } {
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'plugin.rejected',
      actor: 'user',
      payload: { pluginId: id, detail }
    })
    return { ok: false, detail }
  }

  /** 开发者模板包：复制改 manifest 即可跑 hello-world */
  exportDevTemplate(): { ok: boolean; file?: string; detail?: string } {
    const manifest: PluginManifest = {
      id: 'relay.hello-world',
      version: '0.1.0',
      name: 'Hello World 插件',
      description: '最小插件模板：一个 tool 声明 + 一个 skill',
      author: 'you',
      license: 'MIT',
      relayVersion: '>=1.0.0',
      tools: [{ name: 'hello.echo', desc: '回显输入', args: '{ "text": string }' }],
      skills: [
        {
          id: 'relay.hello',
          version: '0.1.0',
          name: 'Hello',
          description: '写一句话到画布',
          author: 'you',
          license: 'MIT',
          input: { text: { type: 'string', required: true } },
          output: { node: 'string' },
          tools: ['canvas.addNode'],
          prompt: '在画布上写「{{input.text}}」',
          steps: [{ tool: 'canvas.addNode', args: { kind: 'mind', label: '{{input.text}}' }, note: '建一张卡' }],
          source: 'community'
        }
      ],
      resources: [],
      ui: { panels: ['hello'] }
    }
    const dir = join(this.deps.exportsDir, 'plugin-template')
    mkdirSync(dir, { recursive: true })
    const readme = `# Relay 插件模板\n\n1. 改 plugin.json 的 id / name / author。\n2. 改 skills/hello.md 或 plugin.json 里的 skill。\n3. 打成 ZIP（根目录 plugin.json）后在设置-插件里导入。\n\n本版插件为声明式：不执行任意代码，越权访问会被静态扫描拒绝。\n`
    const zip = zipBuffer([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      { name: 'README.md', data: Buffer.from(readme, 'utf8') },
      { name: 'skills/hello.md', data: Buffer.from('# Hello\n\n在画布写一张卡。\n', 'utf8') }
    ])
    const file = join(dir, 'plugin-template.zip')
    writeFileSync(file, zip)
    return { ok: true, file }
  }

  /** 把画布上的设计卡 / 模板卡 / 产物打包成插件草稿 */
  compileFromCanvas(name = '画布插件'): PluginPackage {
    const nodes = this.deps.canvas().nodes
    const resources: PluginManifest['resources'] = nodes.slice(0, 20).map((n) => ({
      path: `resources/${n.id}.md`,
      type: n.kind === 'design' ? 'design' : n.kind === 'template' ? 'template' : 'data'
    }))
    const manifest: PluginManifest = {
      id: `relay.canvas-${Date.now().toString(36)}`,
      version: '0.1.0',
      name,
      description: `由画布 ${nodes.length} 张卡生成的插件草稿`,
      author: 'agent:T-main',
      license: 'MIT',
      relayVersion: '>=1.0.0',
      resources,
      skills: [],
      tools: []
    }
    const files: Record<string, string> = {}
    for (const n of nodes.slice(0, 20)) files[`resources/${n.id}.md`] = `# ${n.label}\n\nkind=${n.kind}\n`
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'skill.compiled',
      actor: 'agent:T-main',
      payload: { kind: 'plugin', pluginId: manifest.id, resources: resources.length }
    })
    return { manifest, files }
  }
}
