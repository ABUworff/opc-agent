/**
 * 文档块 HTML 白名单 —— 主进程清洗与渲染层兜底共用同一份规则。
 *
 * 文档块只承载排版：不允许脚本、事件处理器、外链加载器、任意协议跳转。
 * 任何新增标签/属性都必须先在这里登记，再由 docSafe.ts / lib/sanitize.ts 执行。
 */

/** 允许保留的标签（未知标签一律拆壳保留文字，危险标签整棵删除） */
export const DOC_ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'p', 'br', 'hr',
  'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'code', 'pre', 'kbd', 'samp', 'var', 'blockquote', 'q', 'cite', 'abbr', 'time',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'a', 'img', 'span', 'div', 'figure', 'figcaption'
])

/** 整棵删除（连内容一起）的标签：能执行脚本、加载外部资源或提交表单 */
export const DOC_DROP_TAGS: ReadonlySet<string> = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'link', 'meta', 'base', 'form', 'input', 'button', 'textarea', 'select', 'option',
  'optgroup', 'label', 'fieldset', 'legend', 'svg', 'math', 'template', 'noscript',
  'video', 'audio', 'source', 'track', 'canvas', 'portal', 'dialog', 'slot'
])

/** 允许保留的属性（不含 data-* / aria-*，它们由 isAttrAllowed 放行） */
export const DOC_ALLOWED_ATTRS: ReadonlySet<string> = new Set([
  'class', 'style', 'title', 'id', 'role', 'lang', 'dir',
  'href', 'src', 'alt', 'width', 'height',
  'colspan', 'rowspan', 'align', 'valign', 'start', 'reversed', 'scope', 'headers'
])

/** 允许保留的 CSS 属性（值里再挡 url()/expression/@import 等） */
export const DOC_ALLOWED_STYLE_PROPS: ReadonlySet<string> = new Set([
  'color', 'background-color', 'background', 'text-align', 'font-weight', 'font-style',
  'font-size', 'font-family', 'font-variant', 'text-decoration', 'text-decoration-color',
  'line-height', 'letter-spacing', 'text-indent', 'white-space', 'vertical-align',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-color', 'border-width', 'border-style', 'border-radius', 'border-collapse',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height',
  'list-style-type', 'list-style-position', 'table-layout', 'word-break', 'overflow-wrap'
])

const STYLE_VALUE_DENY = /(url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding|image-set\s*\()/i

export function isAttrAllowed(name: string): boolean {
  const n = name.toLowerCase()
  if (n.startsWith('data-') || n.startsWith('aria-')) return true
  return DOC_ALLOWED_ATTRS.has(n)
}

/** 返回安全 URL；不安全返回 null。相对路径原样保留，协议相对路径升级为 https。 */
export function safeUrl(raw: string, kind: 'href' | 'src'): string | null {
  const value = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!value) return null
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(value)
  if (scheme) {
    const s = scheme[1].toLowerCase()
    if (s === 'http' || s === 'https') return value
    if (s === 'mailto' && kind === 'href') return value
    if (s === 'data' && kind === 'src') {
      return /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i.test(value) ? value : null
    }
    return null
  }
  if (value.startsWith('//')) return 'https:' + value
  return value
}

/** 逐条过滤 style，只留下白名单属性且值安全的声明。 */
export function safeStyle(raw: string): string {
  const kept: string[] = []
  for (const decl of raw.split(';')) {
    const idx = decl.indexOf(':')
    if (idx <= 0) continue
    const prop = decl.slice(0, idx).trim().toLowerCase()
    const value = decl.slice(idx + 1).trim()
    if (!DOC_ALLOWED_STYLE_PROPS.has(prop)) continue
    if (!value || value.length > 240) continue
    if (STYLE_VALUE_DENY.test(value)) continue
    if (/[<>]/.test(value)) continue
    const tooBig = /(\d+(?:\.\d+)?)px/i.exec(value)
    if (tooBig && Number(tooBig[1]) > 2000) continue
    kept.push(prop + ': ' + value)
  }
  return kept.join('; ')
}

/** 把任意文本转义成可安全放进 innerHTML 的形式。 */
export function escapeDocText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
