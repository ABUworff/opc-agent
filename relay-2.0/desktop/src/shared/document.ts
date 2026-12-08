/** 文档定义与空白骨架。这里没有任何示例内容，用户的文档由 Agent 或用户自己写入。 */

export const DOC = { id: 'r1', title: '未命名文档', file: '未命名文档.docx' }

export const INTENT_OPTIONS = ['作为来源 1', '作为反例', '仅作参考']

export type SeedBlock = {
  id: string
  kind: string
  label: string
  author: string | null
  rev: number
  html: string
  placeholder?: string
  position: number
}

/** 新建会话时只有空标题与空正文，没有预填文案 */
export const SEED_BLOCKS: SeedBlock[] = [
  {
    id: 'blk_01',
    kind: 'title',
    label: '标题',
    author: null,
    rev: 1,
    html: '',
    placeholder: '文档标题',
    position: 10
  },
  {
    id: 'blk_02',
    kind: 'p',
    label: '正文',
    author: null,
    rev: 1,
    html: '',
    placeholder: '正文内容',
    position: 20
  }
]
