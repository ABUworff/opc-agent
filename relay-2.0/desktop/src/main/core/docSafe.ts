/**
 * 主进程侧文档块清洗（写库前 + 读库后各一道）。
 *
 * 规则来自 shared/docsafe.ts：白名单标签/属性/CSS，危险标签整棵删除，
 * 未知标签拆壳保留文字，URL 与 style 值逐条校验。这样即使历史库里
 * 已经躺着一段带 onerror 的 HTML，读出来时也会被清掉。
 */
import { parse, NodeType, type HTMLElement, type Node } from 'node-html-parser'
import {
  DOC_ALLOWED_TAGS,
  DOC_DROP_TAGS,
  escapeDocText,
  isAttrAllowed,
  safeStyle,
  safeUrl
} from '../../shared/docsafe'

export interface SanitizeResult {
  html: string
  /** 被移除的标签/属性摘要，用于日志与验收取证 */
  removed: string[]
}

function attrEntries(el: HTMLElement): [string, string][] {
  return Object.entries(el.attributes ?? {})
}

function cleanElement(el: HTMLElement, removed: string[]): void {
  const tag = (el.rawTagName || '').toLowerCase()

  if (!DOC_ALLOWED_TAGS.has(tag)) {
    if (DOC_DROP_TAGS.has(tag)) {
      removed.push('<' + tag + '>')
      el.remove()
      return
    }
    // 未知标签：先清洗子树，再把标签本身拆掉（保留文字与安全子节点）
    const kids = el.childNodes.slice()
    for (const kid of kids) {
      if (kid.nodeType === NodeType.ELEMENT_NODE) cleanElement(kid as HTMLElement, removed)
    }
    removed.push('<' + tag + '>')
    el.replaceWith(...kids)
    return
  }

  for (const [name, value] of attrEntries(el)) {
    const lower = name.toLowerCase()
    if (!isAttrAllowed(lower)) {
      el.removeAttribute(name)
      removed.push(tag + '[' + lower + ']')
      continue
    }
    if (lower === 'href' || lower === 'src') {
      const safe = safeUrl(value, lower)
      if (!safe) {
        el.removeAttribute(name)
        removed.push(tag + '[' + lower + ']')
      } else if (safe !== value) {
        el.setAttribute(name, safe)
      }
      continue
    }
    if (lower === 'style') {
      const safe = safeStyle(value)
      if (!safe) el.removeAttribute(name)
      else el.setAttribute(name, safe)
      continue
    }
    if (lower === 'id' && value.length > 80) {
      el.removeAttribute(name)
      removed.push(tag + '[id]')
    }
  }

  if (tag === 'a') {
    el.setAttribute('rel', 'noopener noreferrer')
    el.removeAttribute('target')
  }

  for (const kid of el.childNodes.slice()) {
    if (kid.nodeType === NodeType.ELEMENT_NODE) cleanElement(kid as HTMLElement, removed)
    else if (kid.nodeType === NodeType.COMMENT_NODE) kid.remove()
  }
}

function serialize(nodes: Node[]): string {
  if (nodes && typeof nodes.join === 'function') return nodes.map((n) => n.toString()).join('')
  return ''
}

export function sanitizeDocHtml(input: string): SanitizeResult {
  const source = typeof input === 'string' ? input : String(input ?? '')
  if (!source) return { html: '', removed: [] }
  const removed: string[] = []
  try {
    const root = parse(source, { comment: false, lowerCaseTagName: true })
    for (const kid of root.childNodes.slice()) {
      if (kid.nodeType === NodeType.ELEMENT_NODE) cleanElement(kid as HTMLElement, removed)
      else if (kid.nodeType === NodeType.COMMENT_NODE) kid.remove()
    }
    const html = serialize(root.childNodes)
    // 兜底：清洗后仍出现脚本/事件/伪协议，说明解析器遇到怪输入，整体转义
    if (/<script|\son[a-z]+\s*=|javascript:/i.test(html)) {
      removed.push('fallback-escape')
      return { html: escapeDocText(source), removed }
    }
    return { html, removed }
  } catch {
    removed.push('parse-error')
    return { html: escapeDocText(source), removed }
  }
}

/** 只清洗，不关心取证摘要 */
export function sanitizeHtml(html: string): string {
  return sanitizeDocHtml(html).html
}

/** 写库前比较：内容被清洗过才需要记日志 */
export function changedBySanitize(before: string, after: string): boolean {
  return before !== after
}
