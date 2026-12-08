import type { TemplateKind, TemplateView } from '../../shared/design'

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

const pageShell = (body: string, extra = ''): string => `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;font:13px/1.7 "Segoe UI","PingFang SC",sans-serif;color:#17221d;background:#eef1ee}
.paper{width:100%;min-height:100%;background:#fff;padding:18px 20px}
h1{font-size:19px;margin:0 0 10px}h2{font-size:14px;margin:14px 0 6px;color:#0b7a4e}
p{margin:0 0 7px;color:#4b5851}.meta{font:10px/1.6 Consolas,monospace;color:#6a756f;display:flex;gap:10px;border-bottom:1px solid #d9e2dc;padding-bottom:8px;margin-bottom:12px}
table{width:100%;border-collapse:collapse;margin:8px 0}th,td{border:1px solid #d9e2dc;padding:5px 7px;text-align:left;font-size:11px}th{background:#f1f4f1}
li{margin:2px 0;color:#4b5851}.slide{background:#0f1713;color:#e9f5ef;padding:22px;min-height:100%;display:flex;flex-direction:column;justify-content:center}
.slide h1{font-size:24px;color:#e9f5ef}.slide p{color:#a9c9ba}.bar{height:5px;width:52px;background:#0f9d63;border-radius:4px;margin-bottom:12px}
${extra}</style></head><body>${body}</body></html>`

const docPreview = (title: string, h2s: string[], rows: string[][]): string =>
  pageShell(`<div class="paper"><div class="meta"><span>Relay 模板预览</span><span>Word · DOCX</span><span>1 / 3</span></div>
<h1>${esc(title)}</h1>${h2s.map((h) => `<h2>${esc(h)}</h2><p>这里是可替换的正文段落，agent 生成时会读模板结构并保持章节顺序。</p>`).join('')}
${rows.length ? `<table><thead><tr>${rows[0].map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.slice(1).map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>` : ''}
</div>`)

const slidePreview = (title: string, bullets: string[]): string =>
  pageShell(`<div class="slide"><div class="bar"></div><h1>${esc(title)}</h1>${bullets.map((b) => `<p>· ${esc(b)}</p>`).join('')}
<p style="margin-top:14px;font-size:10px;color:#5f7a6c">PPT · 16:9 · 可翻页</p></div>`)

const sheetPreview = (title: string, headers: string[], rows: string[][]): string =>
  pageShell(`<div class="paper"><div class="meta"><span>Relay 模板预览</span><span>Excel · XLSX</span><span>Sheet1</span></div>
<h1>${esc(title)}</h1><table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`)

const htmlPreview = (title: string, sub: string, cards: string[]): string =>
  pageShell(`<div class="paper"><div class="meta"><span>Relay 模板预览</span><span>HTML · 网页</span><span>实时渲染</span></div>
<h1>${esc(title)}</h1><p>${esc(sub)}</p><div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-top:12px">
${cards.map((c) => `<div style="border:1px solid #d9e2dc;border-radius:10px;padding:10px"><b style="font-size:12px">${esc(c)}</b><p style="font-size:10px;margin-top:4px">按设计规范生成的区块</p></div>`).join('')}</div></div>`)

type Seed = Omit<TemplateView, 'source' | 'version'> & { kind: TemplateKind }

export const BUILTIN: Seed[] = [
  {
    id: 'docx-brief',
    kind: 'docx',
    name: '竞品研究简报',
    scenario: '竞品分析 / 调研汇报',
    tags: ['研究', '竞品', '周报'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.docx',
    preview: docPreview('竞品研究简报', ['结论摘要', '定价对比', '差异与机会'], [
      ['竞品', '团队版', '差异'],
      ['A', '$20', '基础协作'],
      ['B', '$40', 'SSO + 审计']
    ]),
    structure: `# 竞品研究简报
## 1 结论摘要（≤120 字）
## 2 定价对比表（竞品 / 版本 / 单价 / 关键差异）
## 3 差异与机会（3 条）
## 4 来源清单（URL + 抓取时间）
槽位：{{product}} {{competitors}} {{date}}`,
    slots: ['product', 'competitors', 'date']
  },
  {
    id: 'docx-minutes',
    kind: 'docx',
    name: '会议纪要',
    scenario: '周会 / 评审会',
    tags: ['会议', '纪要', '行动项'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.docx',
    preview: docPreview('会议纪要', ['议题与结论', '行动项'], [
      ['行动项', '负责人', '截止'],
      ['补定价数据', 'A', '周五'],
      ['出首页初稿', 'B', '下周一']
    ]),
    structure: `# 会议纪要 {{date}}
## 参会人
## 议题与结论（逐条）
## 行动项表（事项 / 负责人 / 截止）
槽位：{{date}} {{attendees}} {{topic}}`,
    slots: ['date', 'attendees', 'topic']
  },
  {
    id: 'docx-weekly',
    kind: 'docx',
    name: '项目周报',
    scenario: '研发 / 产品周报',
    tags: ['周报', '进度', '风险'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.docx',
    preview: docPreview('项目周报', ['本周进展', '风险与阻塞', '下周计划'], [
      ['状态', '事项', '备注'],
      ['进行中', '设计规范', '六件套已 seed'],
      ['风险', '沙箱路径', '已修复']
    ]),
    structure: `# 项目周报 · 第 {{week}} 周
## 本周进展（3–5 条，状态用彩色标签）
## 风险与阻塞
## 下周计划
槽位：{{week}} {{project}}`,
    slots: ['week', 'project']
  },
  {
    id: 'pptx-defense',
    kind: 'pptx',
    name: '答辩 10 页',
    scenario: '竞赛 / 毕业答辩',
    tags: ['答辩', '竞赛', '演示'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.pptx',
    preview: slidePreview('Relay · 人机接力', ['问题：Agent 抢工具，人不敢插话', '方案：换手 + 事件账本', '证据：7/7 判定 + 99% 缓存']),
    structure: `# 答辩 10 页
1 封面 2 问题 3 方案 4 架构 5 演示 6 指标 7 证据 8 对比 9 路线 10 致谢
槽位：{{title}} {{team}} {{date}}`,
    slots: ['title', 'team', 'date']
  },
  {
    id: 'pptx-launch',
    kind: 'pptx',
    name: '产品发布',
    scenario: '发布会 / 内测说明',
    tags: ['发布', '产品', '市场'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.pptx',
    preview: slidePreview('Relay 1.0 发布', ['设计驱动建站', '模板即画布卡片', '本地部署预览']),
    structure: `# 产品发布
1 一句话 2 痛点 3 关键特性 4 现场演示 5 价格 6 CTA
槽位：{{product}} {{version}} {{cta}}`,
    slots: ['product', 'version', 'cta']
  },
  {
    id: 'pptx-course',
    kind: 'pptx',
    name: '教学课件',
    scenario: '课程 / 培训',
    tags: ['教学', '课件', '培训'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.pptx',
    preview: slidePreview('第 3 讲 · 上下文外置', ['静态层逐字节稳定', 'history 只存指针', '100 轮不压缩']),
    structure: `# 教学课件
1 目标 2 概念 3 例子 4 练习 5 小结
槽位：{{course}} {{lesson}}`,
    slots: ['course', 'lesson']
  },
  {
    id: 'xlsx-compare',
    kind: 'xlsx',
    name: '竞品对比表',
    scenario: '选型 / 竞品',
    tags: ['竞品', '对比', '表格'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.xlsx',
    preview: sheetPreview('竞品对比表', ['竞品', '团队版', 'SSO', '审计'], [
      ['A', '$20', '否', '否'],
      ['B', '$40', '是', '是'],
      ['Relay', '¥49', '是', '是']
    ]),
    structure: `# 竞品对比表
列：竞品 / 版本 / 单价 / SSO / 审计 / 备注
槽位：{{competitors}} {{date}}`,
    slots: ['competitors', 'date']
  },
  {
    id: 'xlsx-schedule',
    kind: 'xlsx',
    name: '项目排期',
    scenario: '迭代 / 里程碑',
    tags: ['排期', '计划', '甘特'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.xlsx',
    preview: sheetPreview('项目排期', ['任务', '开始', '结束', '负责人'], [
      ['设计规范', '11-24', '11-26', 'A'],
      ['页面生成', '11-26', '11-28', 'B'],
      ['验收', '11-29', '11-30', 'C']
    ]),
    structure: `# 项目排期
列：任务 / 开始 / 结束 / 负责人 / 状态
槽位：{{project}} {{startDate}}`,
    slots: ['project', 'startDate']
  },
  {
    id: 'xlsx-dict',
    kind: 'xlsx',
    name: '数据字典',
    scenario: '接口 / 数据建模',
    tags: ['数据', '字典', '接口'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.xlsx',
    preview: sheetPreview('数据字典', ['字段', '类型', '必填', '说明'], [
      ['sessionId', 'string', '是', '会话 id'],
      ['goal', 'string', '否', '任务目标'],
      ['status', 'enum', '是', 'idle/running/done']
    ]),
    structure: `# 数据字典
列：字段 / 类型 / 必填 / 默认 / 说明
槽位：{{entity}}`,
    slots: ['entity']
  },
  {
    id: 'html-home',
    kind: 'html',
    name: '官网首页',
    scenario: '产品官网 / 落地页',
    tags: ['官网', '首页', '转化'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.html',
    preview: htmlPreview('把人机接力做成工作流', '设计先定，页面后生；改一次首页，整站都学会。', ['换手不抢工具', '设计约束', '证据可回放']),
    structure: `# 官网首页
区块：吸顶导航 / Hero / 三个能力 / 证据带 / CTA / 页脚
槽位：{{product}} {{tagline}} {{cta}}`,
    slots: ['product', 'tagline', 'cta']
  },
  {
    id: 'html-portfolio',
    kind: 'html',
    name: '作品集',
    scenario: '个人 / 团队展示',
    tags: ['作品集', '展示', '个人'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.html',
    preview: htmlPreview('作品集 · 2026', '用同一套设计令牌收束所有项目。', ['项目 A', '项目 B', '项目 C']),
    structure: `# 作品集
区块：个人简介 / 项目网格 / 过程与方法 / 联系
槽位：{{name}} {{role}}`,
    slots: ['name', 'role']
  },
  {
    id: 'html-docs',
    kind: 'html',
    name: '文档站',
    scenario: '产品文档 / 知识库',
    tags: ['文档', '知识库', '导航'],
    author: 'Relay',
    license: 'MIT',
    fileExt: '.html',
    preview: htmlPreview('Relay 文档', '左侧目录，右侧正文，代码块可复制。', ['快速开始', '工具层', '设计规范']),
    structure: `# 文档站
区块：左侧目录 / 正文 / 代码块 / 页内锚点
槽位：{{product}} {{version}}`,
    slots: ['product', 'version']
  }
]
