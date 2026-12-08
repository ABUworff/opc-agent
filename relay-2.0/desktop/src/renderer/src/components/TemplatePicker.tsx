import { useMemo, useState } from 'react'
import { Ic } from './Icon'
import type { RelayCtx } from '../lib/types'
import { TEMPLATE_KIND_LABEL, type TemplateKind } from '../../../shared/design'
import { makeT } from '../lib/i18n'

const KINDS: { key: TemplateKind | 'all'; label: string; en: string }[] = [
  { key: 'all', label: '全部', en: 'All' },
  { key: 'html', label: '网页', en: 'Web' },
  { key: 'docx', label: 'Word', en: 'Word' },
  { key: 'pptx', label: 'PPT', en: 'PPT' },
  { key: 'xlsx', label: 'Excel', en: 'Excel' }
]

/** 右栏模板库：可筛选的卡片墙，点击插入画布（真实排版预览） */
export default function TemplatePicker({ ctx }: { ctx: RelayCtx }) {
  const L = makeT(ctx.prefs.lang)
  const [kind, setKind] = useState<TemplateKind | 'all'>('all')
  const [q, setQ] = useState('')
  const list = useMemo(() => {
    const all = ctx.state.templates ?? []
    const key = q.trim().toLowerCase()
    return all.filter(
      (t) =>
        (kind === 'all' || t.kind === kind) &&
        (!key || `${t.name}${t.scenario}${t.tags.join(' ')}`.toLowerCase().includes(key))
    )
  }, [ctx.state.templates, kind, q])

  return (
    <div className="tpl-picker">
      <div className="tpl-picker-head">
        <div className="tpl-kinds">
          {KINDS.map((k) => (
            <button key={k.key} data-on={kind === k.key ? 1 : undefined} onClick={() => setKind(k.key)}>
              {L(k.label, k.en)}
            </button>
          ))}
        </div>
        <label className="tpl-search">
          <Ic name="search" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={L('搜索模板 / 场景 / 标签', 'Search templates / scenarios / tags')} />
        </label>
        <button className="tpl-import" onClick={() => void ctx.act({ type: 'template:import' })}>
          <Ic name="plus" />
          {L('导入模板 ZIP', 'Import template ZIP')}
        </button>
      </div>
      <div className="tpl-list">
        {list.map((t) => (
          <article className="tpl-card" key={t.id}>
            <div className="tpl-thumb">
              <iframe title={t.name} srcDoc={t.preview} sandbox="" loading="lazy" />
            </div>
            <div className="tpl-meta">
              <b>{t.name}</b>
              <span>
                {TEMPLATE_KIND_LABEL[t.kind]} · {t.source === 'community' ? L('社区', 'Community') : L('内置', 'Built-in')} · {t.license}
              </span>
              <em>{t.scenario}</em>
            </div>
            <button className="tpl-insert" onClick={() => void ctx.act({ type: 'template:insert', templateId: t.id })}>
              <Ic name="plus" />
              {L('插入画布', 'Insert to canvas')}
            </button>
          </article>
        ))}
        {!list.length && <p className="tpl-empty-note">{L('没有匹配的模板；换个关键词或类型。', 'No matching templates. Try another keyword or type.')}</p>}
      </div>
    </div>
  )
}
