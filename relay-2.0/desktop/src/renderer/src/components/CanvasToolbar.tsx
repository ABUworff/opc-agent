import { Ic } from './Icon'
import type { CanvasNode } from './Canvas'
import type { Lang } from '../lib/prefs'
import { makeT } from '../lib/i18n'

type Action = { id: string; label: string; icon: string }

/** 英文文案按 action id 查表，避免给每个动作写两遍结构 */
const EN: Record<string, string> = {
  regenerate: 'Regenerate',
  animate: 'Animated',
  deploy: 'Deploy preview',
  'doc-edit': 'Edit',
  'doc-bold': 'Bold',
  'doc-list': 'List',
  'doc-link': 'Link',
  'doc-insert': 'Insert',
  'doc-export': 'Export',
  'doc-history': 'History',
  'open-browser': 'Open browser',
  'browser-reload': 'Reload',
  'file-annotate': 'Annotate',
  'file-open': 'Open with default app',
  'file-reveal': 'Reveal',
  'html-focus': 'Focus card',
  'html-delete': 'Delete card',
  'design-refresh': 'Re-parse',
  'design-open': 'Open design.md',
  'mind-child': 'New child',
  'mind-link': 'New link',
  'mind-rename': 'Rename',
  'mind-collapse': 'Collapse / Expand',
  'mind-delete': 'Delete',
  'new-node': 'New node',
  layout: 'Auto layout',
  'layout-undo': 'Undo layout',
  'edge-label': 'Edit label',
  'edge-delete': 'Delete link'
}

const SMART_ACTIONS: Action[] = [
  { id: 'regenerate', label: '重新生成', icon: 'sparkles' },
  { id: 'animate', label: '动画版', icon: 'zap' },
  { id: 'deploy', label: '本地部署预览', icon: 'play' }
]

const DOC_ACTIONS: Action[] = [
  { id: 'doc-edit', label: '开始编辑', icon: 'pencil' },
  { id: 'doc-bold', label: '加粗', icon: 'file-text' },
  { id: 'doc-list', label: '列表', icon: 'hash' },
  { id: 'doc-link', label: '链接', icon: 'link' },
  { id: 'doc-insert', label: '插入', icon: 'plus' },
  { id: 'doc-export', label: '导出', icon: 'download' },
  { id: 'doc-history', label: '版本历史', icon: 'clock' }
]
const BROWSER_ACTIONS: Action[] = [
  { id: 'open-browser', label: '打开浏览器', icon: 'globe' },
  { id: 'browser-reload', label: '刷新预览', icon: 'rotate' }
]
const FILE_ACTIONS: Action[] = [
  { id: 'open-browser', label: '在浏览器打开', icon: 'globe' },
  { id: 'file-annotate', label: '批注', icon: 'pencil' },
  { id: 'file-open', label: '默认程序打开', icon: 'arrow-right' },
  { id: 'file-reveal', label: '定位文件', icon: 'link' },
  ...SMART_ACTIONS
]
const HTML_ACTIONS: Action[] = [
  { id: 'html-focus', label: '聚焦卡片', icon: 'mouse-pointer' },
  { id: 'open-browser', label: '浏览器标签', icon: 'globe' },
  ...SMART_ACTIONS,
  { id: 'html-delete', label: '删除卡片', icon: 'x' }
]
const TEMPLATE_ACTIONS: Action[] = [
  { id: 'regenerate', label: '按模板生成', icon: 'sparkles' },
  { id: 'deploy', label: '本地部署预览', icon: 'play' }
]
const DESIGN_ACTIONS: Action[] = [
  { id: 'design-refresh', label: '重新解析', icon: 'rotate' },
  { id: 'design-open', label: '打开 design.md', icon: 'file-text' }
]
const MIND_ACTIONS: Action[] = [
  { id: 'mind-child', label: '新建子节点', icon: 'plus' },
  { id: 'mind-link', label: '新建连线', icon: 'git-branch' },
  { id: 'mind-rename', label: '重命名', icon: 'pencil' },
  { id: 'mind-collapse', label: '折叠 / 展开', icon: 'chevron-down' },
  { id: 'mind-delete', label: '删除', icon: 'x' }
]

/** 画布顶部悬浮工具条：随当前选中节点类型切换，固定不随画布缩放 */
export default function CanvasToolbar({
  node,
  edgeSelected,
  onAction,
  lang = 'zh'
}: {
  node: CanvasNode | null
  edgeSelected: boolean
  onAction: (id: string) => void
  lang?: Lang
}) {
  const L = makeT(lang)
  const label = (a: Action): string => L(a.label, EN[a.id] ?? a.label)
  if (!node && !edgeSelected) {
    return (
      <div className="cv-toolbar">
        <span className="cv-toolbar-kind">{L('画布', 'Canvas')}</span>
        <button onClick={() => onAction('new-node')}>
          <Ic name="plus" />
          {L('新建节点', 'New node')}
        </button>
        <button onClick={() => onAction('layout')} title={L('按连线自动分区', 'Partition by links')}>
          <Ic name="layers" />
          {L('整理布局', 'Tidy layout')}
        </button>
        <button onClick={() => onAction('layout-undo')} title={L('撤销上一次布局', 'Undo last layout')}>
          <Ic name="rotate" />
          {L('撤销布局', 'Undo layout')}
        </button>
      </div>
    )
  }

  const nodeActions =
    node?.kind === 'doc'
      ? DOC_ACTIONS
      : node?.kind === 'browser'
        ? BROWSER_ACTIONS
        : node?.kind === 'html'
          ? HTML_ACTIONS
          : node?.kind === 'design'
            ? DESIGN_ACTIONS
            : node?.kind === 'template'
              ? TEMPLATE_ACTIONS
              : node?.kind === 'mind' || node?.kind === 'source' || node?.kind === 'conclusion'
                ? MIND_ACTIONS
                : FILE_ACTIONS
  // 十-4.2：选中连线时，把连线动作与节点动作分组追加，而不是替换掉节点动作
  const actions = edgeSelected
    ? [...[{ id: 'edge-label', label: '编辑标签', icon: 'pencil' }, { id: 'edge-delete', label: '删除连线', icon: 'x' }], ...nodeActions]
    : nodeActions

  const kindLabel = edgeSelected ? `${L('连线', 'Link')}${node ? ` · ${labelOf(node, L)}` : ''}` : node ? labelOf(node, L) : ''

  return (
    <div className="cv-toolbar">
      <span className="cv-toolbar-kind">{kindLabel}</span>
      {actions.map((a) => (
        <button key={a.id} onClick={() => onAction(a.id)} title={label(a)}>
          <Ic name={a.icon} />
          {label(a)}
        </button>
      ))}
    </div>
  )
}

function labelOf(node: CanvasNode, L: (zh: string, en: string) => string): string {
  if (node.kind === 'doc') return L('文档', 'Document')
  if (node.kind === 'browser') return L('浏览器', 'Browser')
  if (node.kind === 'mind') return L('思维导图', 'Mind map')
  if (node.kind === 'source') return L('来源卡', 'Source')
  if (node.kind === 'conclusion') return L('结论卡', 'Conclusion')
  if (node.kind === 'html') return L('HTML 卡片', 'HTML card')
  if (node.kind === 'design') return L('设计卡', 'Design')
  if (node.kind === 'template') return L('模板卡', 'Template')
  return L('文件', 'File')
}
