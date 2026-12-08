import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { TemplateKind, TemplateView } from '../../shared/design'
import { TEMPLATE_KIND_LABEL } from '../../shared/design'
import type { Ledger } from '../core/ledger'
import type { CanvasOps } from '../agent/tools'
import type { CanvasSnapshot } from '../../shared/protocol'
import { readZip } from '../skills/zip'
import { buildPptx, buildTemplatePack, buildXlsx } from './office'
import { BUILTIN } from './builtin'

export { BUILTIN } from './builtin'

export type TemplateDeps = {
  ledger: Ledger
  canvas: () => CanvasSnapshot
  canvasOps: CanvasOps
}

/** 模板库：内置 12 款 + 社区模板（userData/templates/community） */
export class TemplateService {
  readonly communityDir: string

  constructor(private deps: TemplateDeps) {
    this.communityDir = join(app.getPath('userData'), 'templates', 'community')
    mkdirSync(this.communityDir, { recursive: true })
  }

  list(): TemplateView[] {
    const out: TemplateView[] = BUILTIN.map((t) => ({ ...t, source: 'builtin' as const, version: '1.0.0' }))
    try {
      for (const f of readdirSync(this.communityDir)) {
        if (!f.endsWith('.json')) continue
        try {
          const raw = JSON.parse(readFileSync(join(this.communityDir, f), 'utf8')) as TemplateView
          if (!raw || !raw.id || !raw.name) continue
          out.push({ ...raw, source: 'community' })
        } catch {
          // 跳过坏文件
        }
      }
    } catch {
      // 目录不存在时只用内置
    }
    return out
  }

  byId(id: string): TemplateView | null {
    return this.list().find((t) => t.id === id) ?? null
  }

  preview(id: string): { ok: boolean; template?: TemplateView; detail?: string } {
    const t = this.byId(id)
    return t ? { ok: true, template: t } : { ok: false, detail: `模板 ${id} 不存在` }
  }

  /** 模板 ZIP 包：template.json + template.md + preview.html，可被 template:import 再导入 */
  async exportPack(id: string): Promise<{ ok: boolean; file?: string; detail?: string }> {
    const t = this.byId(id)
    if (!t) return { ok: false, detail: `模板 ${id} 不存在` }
    try {
      const dir = join(app.getPath('userData'), 'templates', 'exports')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `Relay-tpl-${t.id}.zip`)
      const md = `# ${t.name}\n\n${t.structure}\n\n## 槽位\n${t.slots.map((s) => `- {{${s}}}`).join('\n')}\n`
      writeFileSync(file, await buildTemplatePack({ ...t }, md, t.preview))
      return { ok: true, file }
    } catch (err) {
      return { ok: false, detail: (err as Error).message }
    }
  }

  /** 真二进制模板：pptx / xlsx 直接写 OOXML，Excel / PowerPoint 可打开 */
  async exportBinary(id: string): Promise<{ ok: boolean; file?: string; detail?: string }> {
    const t = this.byId(id)
    if (!t) return { ok: false, detail: `模板 ${id} 不存在` }
    if (t.kind !== 'pptx' && t.kind !== 'xlsx') return { ok: false, detail: '真二进制模板只覆盖 pptx / xlsx' }
    try {
      const dir = join(app.getPath('userData'), 'templates', 'exports')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `Relay-${t.id}.${t.kind}`)
      const buf =
        t.kind === 'xlsx'
          ? await buildXlsx(t.name, [
              ['槽位', '说明'],
              ...t.slots.map((s) => [`{{${s}}}`, '需要填充的内容']),
              ['来源', `${t.source} · ${t.author} · v${t.version}`]
            ])
          : await buildPptx(
              t.name,
              `${t.scenario} · ${t.source === 'builtin' ? '内置模板' : '社区模板'}`,
              `${t.structure}\n${t.slots.map((s) => `槽位 {{${s}}}`).join(' / ')}`.split(/\n+/).filter(Boolean)
            )
      writeFileSync(file, buf)
      return { ok: true, file }
    } catch (err) {
      return { ok: false, detail: (err as Error).message }
    }
  }

  /** 把模板放到画布：一张可预览的模板卡 */
  insert(id: string, canvasOps = this.deps.canvasOps, at?: { x?: number; y?: number }): { ok: boolean; nodeId?: string; detail?: string } {
    const t = this.byId(id)
    if (!t) return { ok: false, detail: `模板 ${id} 不存在` }
    const payload = JSON.stringify({
      id: t.id,
      kind: t.kind,
      name: t.name,
      scenario: t.scenario,
      slots: t.slots,
      structure: t.structure,
      preview: t.preview.slice(0, 2600)
    })
    const res = canvasOps.addNode({
      kind: 'template',
      label: `${t.name} · ${TEMPLATE_KIND_LABEL[t.kind]}模板`,
      content: payload.slice(0, 3950),
      x: at?.x,
      y: at?.y,
      w: t.kind === 'pptx' ? 420 : 400,
      h: t.kind === 'xlsx' ? 280 : 340
    })
    if (res.ok) {
      this.deps.ledger.appendEvent({
        at: Date.now(),
        type: 'template.applied',
        actor: 'user',
        payload: { templateId: t.id, kind: t.kind, nodeId: res.nodeId ?? '', source: t.source }
      })
    }
    return res
  }

  /** 导入社区模板 ZIP（根目录 template.json） */
  importZip(file: string): { ok: boolean; id?: string; detail?: string } {
    let entries: { name: string; data: Buffer }[]
    try {
      entries = readZip(readFileSync(file))
    } catch (err) {
      return { ok: false, detail: `无法读取 ZIP：${(err as Error).message}` }
    }
    const raw = entries.find((e) => /(^|\/)template\.json$/.test(e.name))
    if (!raw) return { ok: false, detail: '模板包缺少 template.json' }
    let tpl: TemplateView
    try {
      tpl = JSON.parse(raw.data.toString('utf8')) as TemplateView
    } catch {
      return { ok: false, detail: 'template.json 不是合法 JSON' }
    }
    if (!tpl.id || !tpl.name || !tpl.kind) return { ok: false, detail: '模板缺少 id / name / kind' }
    const blocked = scanText(`${tpl.preview}\n${tpl.structure}`)
    if (blocked) {
      this.deps.ledger.appendEvent({
        at: Date.now(),
        type: 'template.rejected',
        actor: 'user',
        payload: { templateId: tpl.id, reason: blocked }
      })
      return { ok: false, detail: `安全扫描拒绝：${blocked}` }
    }
    writeFileSync(
      join(this.communityDir, `${tpl.id}.json`),
      JSON.stringify({ ...tpl, source: 'community' }, null, 2),
      'utf8'
    )
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'template.published',
      actor: 'user',
      payload: { templateId: tpl.id, name: tpl.name, kind: tpl.kind, source: 'import' }
    })
    return { ok: true, id: tpl.id }
  }

  /** 把画布上定稿的产物卡打包为社区模板（离线导出） */
  publish(nodeId: string): { ok: boolean; file?: string; detail?: string } {
    const node = this.deps.canvas().nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, detail: '找不到要发布的卡片' }
    const kind: TemplateKind = node.kind === 'template' ? 'html' : node.kind === 'html' ? 'html' : 'docx'
    const id = `community-${createHash('sha1').update(`${node.id}:${Date.now()}`).digest('hex').slice(0, 8)}`
    const tpl: TemplateView = {
      id,
      kind,
      name: node.label.replace(/\s*·.*$/, '') || '社区模板',
      scenario: '来自画布的定稿成品',
      tags: ['社区', '画布'],
      author: 'relay-user',
      license: 'CC-BY-4.0',
      source: 'community',
      version: '1.0.0',
      preview: node.content?.slice(0, 2400) ?? '',
      structure: `# ${node.label}\n由画布卡片发布；内容见 preview。`,
      slots: [],
      fileExt: kind === 'html' ? '.html' : '.docx'
    }
    const scan = scanText(`${tpl.preview}\n${tpl.structure}`)
    if (scan) {
      this.deps.ledger.appendEvent({
        at: Date.now(),
        type: 'template.rejected',
        actor: 'user',
        payload: { nodeId, reason: scan }
      })
      return { ok: false, detail: `模板被安全扫描拒绝：${scan}` }
    }
    const file = join(this.communityDir, `${id}.json`)
    writeFileSync(file, JSON.stringify(tpl, null, 2), 'utf8')
    this.deps.ledger.appendEvent({
      at: Date.now(),
      type: 'template.published',
      actor: 'user',
      payload: { templateId: id, nodeId, name: tpl.name, kind }
    })
    return { ok: true, file }
  }
}

/** 社区内容静态扫描：宏 / 脚本 / 自动外链直接拒绝 */
export function scanText(text: string): string | null {
  if (/<script[\s>]/i.test(text)) return '包含 <script> 脚本'
  if (/\beval\s*\(/i.test(text)) return '包含 eval 调用'
  if (/\brequire\s*\(|child_process|process\.env/i.test(text)) return '包含 Node 运行时访问'
  if (/https?:\/\/[^\s"']+\.(js|mjs)(\?|$)/i.test(text)) return '包含自动执行的外部脚本'
  if (/AutoOpen|AutoExec|Document_Open/i.test(text)) return '包含 Office 宏'
  return null
}
