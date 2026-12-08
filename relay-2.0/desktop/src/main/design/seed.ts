import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 六份 design 文件的最小可用模板：非空、可编辑、带 [assumed] 标记 */
export const SEED_DESIGN: Record<string, string> = {
  'design.md': `# 设计总纲

- 产品一句话：把重复的网页 / 文档工作交给 Agent，人只在关键处换手。
- 目标用户：独立开发者、产品经理、需要频繁产出材料的小团队。
- 视觉调性：克制、可信、留白充分；主色偏绿，强调动作，不用大面积渐变。
- 不做清单：不用营销式弹窗、不用低对比灰字、不用超过 3 种强调色。

> 本文件由 Relay 自动 seed。带 [assumed] 的条目是推断值，可直接改。
`,
  'design-tokens.md': `# 设计令牌

## 颜色
| token | value | 用途 |
|---|---|---|
| --brand | #0f9d63 | 主色 / 主按钮 |
| --brand-strong | #0b7a4e | 悬停 |
| --ink | #17221d | 正文 |
| --ink-sub | #4b5851 | 次要文字 |
| --paper | #fffdf7 | 纸面背景 |
| --bg | #f1f4f1 | 页面背景 |
| --line | #d9e2dc | 分隔线 |

## 字号阶
| token | value |
|---|---|
| --fs-hero | 56px |
| --fs-h1 | 40px |
| --fs-h2 | 28px |
| --fs-body | 16px |
| --fs-small | 13px |

## 间距 / 圆角 / 阴影
- 间距阶：8 / 16 / 24 / 40 / 64
- 圆角：卡片 14px，按钮 10px，标签 999px
- 阴影：0 18px 40px -24px rgba(20,38,29,.35)
- 动画：160ms / 240ms，缓动 cubic-bezier(.2,.8,.2,1)

> [assumed] 以上数值来自通用官网基线，改第一页后由 design-evidence 覆盖。
`,
  'design-components.md': `# 组件规格

## 按钮
- 主按钮：背景 --brand，文字 #04170e，圆角 10px，高 40px，左右 18px。
- 次按钮：透明背景，1px --line 边框。
- 危险按钮：文字 #d04646，不用实心红底。

## 卡片
- 背景 #ffffff，1px --line，圆角 14px，内边距 24px。
- 悬停：阴影加深，不放大。

## 导航
- 顶部固定，高 64px，左侧品牌，右侧 4–6 个入口，当前项用主色下划线。

## 表单
- 输入框高 40px，圆角 10px，focus 时 2px 主色描边。

> agent 生成组件前先读本文件；与 evidence 冲突时以 evidence 为准。
`,
  'design-pages.md': `# 页面清单

| 页面 | 类型 | 区块 | 状态 |
|---|---|---|---|
| 首页 | home | Hero / 三个能力 / 证据 / CTA | 草稿 |
| 功能 | features | 三栏特性 + 对比表 | 待生成 |
| 演示 | demo | 步骤时间线 + 截图 | 待生成 |
| 定价 | pricing | 三档价格 + FAQ | 待生成 |
| 关于 | about | 使命 + 团队 | 待生成 |
| 联系 | contact | 表单 + 邮箱 | 待生成 |

> 状态：草稿 / 已定稿 / 需改。页面生成后回写这里。
`,
  'design-interactions.md': `# 交互规则

- 悬停：按钮变深一档，卡片阴影加深；不做位移动画。
- 点击：主按钮有 1px 下沉；提交后出现行内反馈，不用 toast 弹窗。
- 滚动：Hero 之后出现吸顶导航；分节淡入 240ms。
- 反馈文案：动作成功写“已完成”，失败写“没做成 + 原因”，不写“操作成功”。
- 无障碍：正文对比度 ≥ 4.5:1；键盘可达；焦点环 2px 主色。
`,
  'design-evidence.md': `# 偏好证据

> 由 design.learnFromDiff 自动维护。这里记录用户实际改动推导出的规则，优先级高于 design-tokens.md。

| 规则 | 类型 | 作用域 | 置信度 | 来源 |
|---|---|---|---|---|
| （还没有规则，先改第一页） | - | - | - | - |

## 来源明细

- 暂无。
`
}

/** 首次进入会话时补齐 design 六件套（已存在的不覆盖） */
export function seedDesignFiles(dir: string): { created: string[] } {
  mkdirSync(dir, { recursive: true })
  const created: string[] = []
  for (const [name, content] of Object.entries(SEED_DESIGN)) {
    const file = join(dir, name)
    if (existsSync(file)) continue
    writeFileSync(file, content, 'utf8')
    created.push(name)
  }
  return { created }
}
