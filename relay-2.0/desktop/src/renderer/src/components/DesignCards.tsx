import { useMemo, useState } from 'react'
import { Ic } from './Icon'
import type { CanvasNode } from './Canvas'
import type { RelayCtx } from '../lib/types'
import { DESIGN_LANGUAGE_PRESETS, TEMPLATE_KIND_LABEL, type DesignLanguage, type TemplateKind } from '../../../shared/design'
import { makeT } from '../lib/i18n'

type Drag = { onPointerDown: (e: React.PointerEvent) => void }

const DOC_NAME: Record<string, string> = {
  design: 'design.md',
  tokens: 'design-tokens.md',
  components: 'design-components.md',
  pages: 'design-pages.md',
  interactions: 'design-interactions.md',
  evidence: 'design-evidence.md'
}

type DesignCardInfo = {
  project?: string
  files?: { key: string; label: string; exists: boolean; assumed: boolean; chars: number }[]
  language?: DesignLanguage
  presetId?: string
  rules?: number
  superseded?: number
  pages?: number
  bound?: number
  consistency?: { total: number; issues: number; at: number } | null
  issues?: { nodeId: string; label: string; issues: string[] }[]
}

/** 与白色混合，得到浅版色（几何标识四个三角区） */
export function mixHex(hex: string, white: number): string {
  const n = parseInt(hex.replace('#', ''), 16)
  const m = (c: number): number => Math.round(c + (255 - c) * white)
  return `rgb(${m((n >> 16) & 255)}, ${m((n >> 8) & 255)}, ${m(n & 255)})`
}

/** 八-1：设计语言的几何标识（300×250，对角四色区 + 中心风格圆） */
export function DesignGeometry({ lang, width = 300 }: { lang: DesignLanguage; width?: number }) {
  const h = Math.round((width * 250) / 300)
  const short = lang.style.length > 6
  return (
    <svg className="dl-geo" viewBox="0 0 300 250" width={width} height={h} role="img" aria-label={`${lang.style} 设计语言`}>
      <rect x="0" y="0" width="300" height="250" rx="14" fill={mixHex(lang.primary, 0.86)} />
      <polygon points="0,0 300,0 150,125" fill={mixHex(lang.highlight, 0.58)} />
      <polygon points="300,0 300,250 150,125" fill={mixHex(lang.secondary, 0.66)} />
      <polygon points="300,250 0,250 150,125" fill={mixHex(lang.primary, 0.5)} />
      <polygon points="0,250 0,0 150,125" fill={mixHex(lang.primary, 0.76)} />
      <line x1="0" y1="0" x2="300" y2="250" stroke="#ffffff" strokeWidth="1.5" />
      <line x1="300" y1="0" x2="0" y2="250" stroke="#ffffff" strokeWidth="1.5" />
      <circle cx="150" cy="125" r="48" fill="#ffffff" stroke={lang.primary} strokeWidth="2" />
      <text
        x="150"
        y="125"
        textAnchor="middle"
        dominantBaseline="middle"
        fill={lang.primary}
        style={{ fontFamily: lang.font.family, fontSize: short ? 13 : 16, fontWeight: 600 }}
      >
        {lang.style}
      </text>
    </svg>
  )
}

/** 设计卡：几何标识 + 四行设计语言字段 + 六件套编辑 */
export function DesignCard({ ctx, node, drag }: { ctx: RelayCtx; node: CanvasNode; drag: Drag }) {
  const L = makeT(ctx.prefs.lang)
  const info = useMemo<DesignCardInfo>(() => {
    try {
      return JSON.parse(node.content || '{}') as DesignCardInfo
    } catch {
      return {}
    }
  }, [node.content])
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [saving, setSaving] = useState(false)
  const files = info.files ?? []
  const issues = info.consistency?.issues ?? 0
  const lang = info.language ?? DESIGN_LANGUAGE_PRESETS[0].lang
  const preset = DESIGN_LANGUAGE_PRESETS.find((p) => p.id === (info.presetId ?? 'relay'))

  const openTab = async (name: string) => {
    if (tab === name) {
      setTab(null)
      return
    }
    const res = await ctx.act({ type: 'design:readFile', doc: name })
    setTab(name)
    setText(String(res.data?.content ?? ''))
  }
  const saveTab = async () => {
    if (!tab) return
    setSaving(true)
    try {
      const res = await ctx.act({ type: 'design:writeFile', doc: tab, content: text })
      ctx.pushToast(res.message ?? '已保存', res.tone)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="cv-card" data-kind="design">
      <header className="cv-head" onPointerDown={drag.onPointerDown}>
        <Ic name="layers" />
        <b>{info.project || L('设计规范', 'Design system')}</b>
        <span className="cv-live" data-state={issues ? 'failed' : info.rules ? 'done' : 'idle'}>
          {info.rules ?? 0} {L('条规则', 'rules')}
        </span>
        <div className="cv-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button className="cv-btn" onClick={() => void ctx.act({ type: 'design:refresh' })} title={L('重新解析六件套', 'Re-parse the design files')}>
            <Ic name="rotate" />
            {L('重解析', 'Re-parse')}
          </button>
        </div>
      </header>
      <div className="cv-body cv-design">
        <div className="design-lang">
          <DesignGeometry lang={lang} width={252} />
          <div className="dl-fields">
            <div className="dl-row">
              <span>{L('字体', 'Font')}</span>
              <b className="dl-fonts">
                {lang.font.levels.map((c, i) => (
                  <i key={i} style={{ fontSize: lang.font.sizes[i] ?? 11, fontFamily: lang.font.family }}>
                    {c}
                  </i>
                ))}
                <em>{lang.font.family}</em>
              </b>
            </div>
            <div className="dl-row">
              <span>{L('主题色', 'Primary')}</span>
              <b>
                <i className="dl-swatch" style={{ background: lang.primary }} /> <code>{lang.primary}</code>
              </b>
            </div>
            <div className="dl-row">
              <span>{L('次级色', 'Secondary')}</span>
              <b>
                <i className="dl-swatch" style={{ background: lang.secondary }} /> <code>{lang.secondary}</code>
              </b>
            </div>
            <div className="dl-row">
              <span>{L('高亮', 'Highlight')}</span>
              <b>
                <i className="dl-swatch" style={{ background: lang.highlight }} /> <code>{lang.highlight}</code>
              </b>
            </div>
            <div className="dl-preset">{preset ? preset.name : L('自定义', 'Custom')}</div>
          </div>
        </div>
        <div className="design-files">
          {files.map((f) => (
            <button
              key={f.key}
              className="design-file"
              data-on={f.exists ? 1 : 0}
              data-tab={tab === DOC_NAME[f.key] ? 1 : 0}
              onClick={() => void openTab(DOC_NAME[f.key] ?? 'design.md')}
              title={`${f.label} · ${f.chars} ${L('字', 'chars')}${f.assumed ? ' · [assumed]' : ''} · ${L('点击在卡内编辑', 'click to edit in card')}`}
            >
              <i className="df-dot" data-on={f.exists ? 1 : 0} />
              {f.label}
            </button>
          ))}
        </div>
        {tab && (
          <div className="design-editor">
            <div className="de-head">
              <b>{tab}</b>
              <button onClick={() => void ctx.act({ type: 'design:open', doc: tab })} title={L('用系统默认应用打开', 'Open with the default app')}>
                {L('外部打开', 'Open externally')}
              </button>
              <button onClick={() => setTab(null)}>{L('收起', 'Close')}</button>
            </div>
            <textarea
              className="de-text"
              value={text}
              spellCheck={false}
              onChange={(e) => setText(e.target.value)}
              placeholder={L('在这里编辑 Markdown；保存后自动重解析规则', 'Edit Markdown here; rules re-parse after saving')}
            />
            <div className="de-foot">
              <span>{text.length} {L('字', 'chars')}</span>
              <button className="de-save" disabled={saving} onClick={() => void saveTab()}>
                {saving ? L('保存中…', 'Saving…') : L('保存', 'Save')}
              </button>
            </div>
          </div>
        )}
        <div className="design-stats">
          <span>{L('规则', 'Rules')} <b>{info.rules ?? 0}</b></span>
          <span>{L('已替代', 'Superseded')} <b>{info.superseded ?? 0}</b></span>
          <span>{L('页面', 'Pages')} <b>{info.pages ?? 0}</b></span>
          <span>{L('绑定', 'Bound')} <b>{info.bound ?? 0}</b></span>
          <span className={issues ? 'is-bad' : 'is-ok'}>
            {L('一致性', 'Consistency')} <b>{info.consistency ? (issues ? `${issues} ${L('违规', 'violations')}` : L('通过', 'pass')) : L('未检查', 'not checked')}</b>
          </span>
        </div>
        {!!info.issues?.length && (
          <button className="design-issues" onClick={() => setOpen((v) => !v)}>
            <Ic name="alert-triangle" />
            {info.issues.length} {L('张卡违规', 'cards violate rules')} · {open ? L('收起', 'Collapse') : L('展开', 'Expand')}
          </button>
        )}
        {open && (
          <div className="design-issue-list">
            {info.issues?.map((i) => (
              <div key={i.nodeId}>
                <b>{i.label}</b>
                <span>{i.issues.join('；')}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

type TemplateInfo = {
  id?: string
  kind?: TemplateKind
  name?: string
  scenario?: string
  slots?: string[]
  structure?: string
  preview?: string
}

/** 模板卡：真实排版预览（iframe srcDoc），点按钮可直接让 agent 按此生成 */
export function TemplateCard({ ctx, node, drag }: { ctx: RelayCtx; node: CanvasNode; drag: Drag }) {
  const L = makeT(ctx.prefs.lang)
  const info = useMemo<TemplateInfo>(() => {
    try {
      return JSON.parse(node.content || '{}') as TemplateInfo
    } catch {
      return {}
    }
  }, [node.content])
  const [showStruct, setShowStruct] = useState(false)
  const kind = (info.kind ?? 'html') as TemplateKind
  const generate = () => {
    const prompt = `参考模板 ${info.id}（${info.name}）的 template.md 与真实排版，生成一份同类产物；保持章节顺序、槽位与样式约束，生成后用 template.publish 或 canvas 卡片留下结果。`
    void ctx.act({ type: 'startFromPrompt', goal: `按模板生成：${info.name}`, prompt, intent: 'regenerate', nodeId: node.id })
  }
  return (
    <div className="cv-card" data-kind="template">
      <header className="cv-head" onPointerDown={drag.onPointerDown}>
        <Ic name={kind === 'xlsx' ? 'table' : kind === 'html' ? 'globe' : 'file-text'} />
        <b>{info.name || node.label || L('模板', 'Template')}</b>
        <span className="chip">{TEMPLATE_KIND_LABEL[kind]}</span>
        <div className="cv-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button className="cv-btn" onClick={generate} title={L('让 agent 按此模板生成', 'Ask the agent to generate from this template')}>
            <Ic name="sparkles" />
            {L('生成', 'Generate')}
          </button>
        </div>
      </header>
      <div className="cv-body cv-template">
        {info.preview ? (
          <iframe className="tpl-preview" title={info.name} srcDoc={info.preview} sandbox="" />
        ) : (
          <div className="tpl-empty">{L('模板没有预览', 'This template has no preview')}</div>
        )}
        <div className="tpl-slots">
          {(info.slots ?? []).map((s) => (
            <span key={s} className="chip">{`{{${s}}}`}</span>
          ))}
          <button className="tpl-struct-toggle" onClick={() => setShowStruct((v) => !v)}>
            {showStruct ? L('收起结构', 'Hide structure') : L('查看结构', 'Show structure')}
          </button>
        </div>
        {showStruct && <pre className="tpl-struct">{info.structure}</pre>}
        <div className="tpl-export">
          <button
            onClick={() => {
              if (!info.id) return
              void ctx.act({ type: 'template:exportZip', templateId: info.id }).then((r) => ctx.pushToast(r.message ?? '', r.tone))
            }}
            title={L('导出 template.json + template.md + preview.html 的 ZIP', 'Export a ZIP of template.json + template.md + preview.html')}
          >
            {L('导出 ZIP', 'Export ZIP')}
          </button>
          {(kind === 'pptx' || kind === 'xlsx') && (
            <button
              onClick={() => {
                if (!info.id) return
                void ctx.act({ type: 'template:exportBinary', templateId: info.id }).then((r) => ctx.pushToast(r.message ?? '', r.tone))
              }}
              title={`${L('导出可直接用 Office 打开的真', 'Export a real')} .${kind}`}
            >
              {L('真', 'Real')} .{kind}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/** Word / PPT / Excel 卡底部：滚到底或点击自动续页，HTML 不显示 */
export function ContinueZone({
  ctx,
  node,
  kind,
  compact
}: {
  ctx: RelayCtx
  node: CanvasNode
  kind: 'word' | 'ppt' | 'excel'
  compact?: boolean
}) {
  const L = makeT(ctx.prefs.lang)
  const pages = node.pages ?? 1
  const act = () => void ctx.act({ type: 'doc:continuePage', nodeId: node.id, kind })
  return (
    <div
      className={`continue-zone${compact ? ' compact' : ''}`}
      role="button"
      tabIndex={0}
      title={L('到最底下时自动续页', 'Auto-continue when scrolled to the end')}
      onClick={(e) => {
        e.stopPropagation()
        act()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          act()
        }
      }}
      onWheel={(e) => {
        if (e.deltaY > 0 && e.currentTarget.scrollTop + e.currentTarget.clientHeight >= e.currentTarget.scrollHeight - 8) act()
      }}
    >
      <span>{L('继续下一页 ↓', 'Continue to next page ↓')}</span>
      <em>{L(`第 ${pages} 页 · 滚动到底或点击`, `Page ${pages} · scroll to the end or click`)}</em>
    </div>
  )
}
