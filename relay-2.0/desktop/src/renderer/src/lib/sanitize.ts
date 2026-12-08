/**
 * 渲染层兜底清洗：即便主进程漏了、或旧库/剪贴板把脏 HTML 带进来，
 * 这里在写入 innerHTML 之前再按同一份白名单过一遍。
 * 规则单一来源：src/shared/docsafe.ts。
 */
import {
  DOC_ALLOWED_TAGS,
  DOC_DROP_TAGS,
  escapeDocText,
  isAttrAllowed,
  safeStyle,
  safeUrl
} from '../../../shared/docsafe'

function unwrap(el: Element): void {
  const parent = el.parentNode
  if (!parent) {
    el.remove()
    return
  }
  while (el.firstChild) parent.insertBefore(el.firstChild, el)
  parent.removeChild(el)
}

function cleanElement(el: Element): void {
  const tag = el.tagName.toLowerCase()
  if (!DOC_ALLOWED_TAGS.has(tag)) {
    if (DOC_DROP_TAGS.has(tag)) {
      el.remove()
      return
    }
    // 未知标签：先处理子树，再拆壳
    for (const child of Array.from(el.children)) cleanElement(child)
    unwrap(el)
    return
  }

  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase()
    if (!isAttrAllowed(name)) {
      el.removeAttribute(attr.name)
      continue
    }
    if (name === 'href' || name === 'src') {
      const safe = safeUrl(attr.value, name)
      if (!safe) el.removeAttribute(attr.name)
      else if (safe !== attr.value) el.setAttribute(attr.name, safe)
      continue
    }
    if (name === 'style') {
      const safe = safeStyle(attr.value)
      if (!safe) el.removeAttribute(attr.name)
      else el.setAttribute(attr.name, safe)
    }
  }

  if (tag === 'a') {
    el.setAttribute('rel', 'noopener noreferrer')
    el.removeAttribute('target')
  }

  for (const child of Array.from(el.children)) cleanElement(child)
}

/** 清洗一段文档块 HTML，返回可直接赋给 innerHTML 的字符串 */
export function sanitizeHtmlForDom(html: string): string {
  const source = typeof html === 'string' ? html : String(html ?? '')
  if (!source) return ''
  try {
    const doc = new DOMParser().parseFromString('<body>' + source + '</body>', 'text/html')
    const body = doc.body
    for (const child of Array.from(body.children)) cleanElement(child)
    // 注释节点一律删除
    const walker = doc.createTreeWalker(body, NodeFilter.SHOW_COMMENT)
    while (walker.nextNode()) walker.currentNode.parentNode?.removeChild(walker.currentNode)
    const out = body.innerHTML
    if (/<script|\son[a-z]+\s*=|javascript:/i.test(out)) return escapeDocText(source)
    return out
  } catch {
    return escapeDocText(source)
  }
}
