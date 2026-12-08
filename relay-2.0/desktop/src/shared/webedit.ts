// P2-9 Stitch-style web visual editor.
// Pure functions shared by the renderer UI, the main-process wrapper
// (src/main/design/webedit.ts) and the offline tests.  Only depends on
// node-html-parser so the same code runs in Electron and in plain Node.

import { HTMLElement, Node, NodeType, parse } from 'node-html-parser'

export const WEBEDIT_CHANNEL = 'relay-webedit'
export const WEBEDIT_PROTOCOL_VERSION = 1
export const WEBEDIT_MAX_HTML = 20000
export const WEBEDIT_EMPTY_DOC =
  '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>'

export type WebVisualOpType = 'setText' | 'setStyle' | 'insert' | 'remove' | 'move'

export interface WebElementSpec {
  tag?: string
  text?: string
  attrs?: Record<string, string | number | boolean | null | undefined>
  style?: Record<string, string | number | null | undefined>
}

export interface WebVisualOp {
  op: WebVisualOpType | string
  path?: number[]
  selector?: string
  parentPath?: number[]
  parentSelector?: string
  index?: number | null
  prop?: string
  value?: string | number | null
  element?: WebElementSpec
}

export interface WebStyleEntry {
  prop: string
  value: string
}

export interface WebElementNode {
  path: number[]
  tag: string
  id: string
  className: string
  text: string
  style: WebStyleEntry[]
  depth: number
  children: WebElementNode[]
}

export interface WebElementTree {
  root: WebElementNode | null
  count: number
  sanitized: string[]
  truncated: boolean
  html: string
}

export interface SanitizeWebHtmlResult {
  html: string
  removed: string[]
  truncated: boolean
}

export interface WebOpRejection {
  index: number
  reason: string
}

export interface WebApplyResult {
  html: string
  applied: number
  rejected: WebOpRejection[]
  paths: Array<number[] | undefined>
  sanitized: string[]
  truncated: boolean
}

const BLOCKED_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'link',
  'base',
  'frame',
  'frameset',
  'applet',
  'portal',
  // SVG animation elements can retarget href/event handlers at runtime; an
  // HTML sanitizer must drop them rather than trusting their attribute values.
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'handler',
  'listener',
])

const HEAD_TAGS = new Set(['title', 'style', 'noscript'])
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

// Tags whose content model can legally contain a block-level inserted div.
// The iframe bridge mirrors this list when it walks up from a hit target.
const CONTAINER_TAGS = new Set([
  'body',
  'div',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'form',
  'figure',
  'blockquote',
  'details',
  'summary',
  'fieldset',
  'address',
  'dd',
  'dt',
  'pre',
  'dialog',
  'template',
])

const ALLOWED_INSERT_TAGS = new Set([
  ...CONTAINER_TAGS,
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'span',
  'strong',
  'em',
  'b',
  'i',
  'u',
  'small',
  'a',
  'code',
  'label',
  'button',
  'figcaption',
  'img',
  'br',
  'hr',
])

const ALLOWED_STYLE_PROPS = new Set([
  'align-content',
  'align-items',
  'align-self',
  'aspect-ratio',
  'backdrop-filter',
  'background',
  'background-color',
  'background-image',
  'background-position',
  'background-repeat',
  'background-size',
  'border',
  'border-bottom',
  'border-color',
  'border-left',
  'border-radius',
  'border-right',
  'border-style',
  'border-top',
  'border-width',
  'bottom',
  'box-shadow',
  'box-sizing',
  'clear',
  'clip-path',
  'color',
  'columns',
  'column-gap',
  'content',
  'cursor',
  'direction',
  'display',
  'filter',
  'flex',
  'flex-basis',
  'flex-direction',
  'flex-grow',
  'flex-shrink',
  'flex-wrap',
  'float',
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'gap',
  'grid-column',
  'grid-row',
  'grid-template-columns',
  'grid-template-rows',
  'height',
  'inset',
  'justify-content',
  'left',
  'letter-spacing',
  'line-height',
  'list-style',
  'margin',
  'margin-bottom',
  'margin-left',
  'margin-right',
  'margin-top',
  'max-height',
  'max-width',
  'min-height',
  'min-width',
  'mix-blend-mode',
  'object-fit',
  'object-position',
  'opacity',
  'outline',
  'outline-offset',
  'overflow',
  'overflow-wrap',
  'overflow-x',
  'overflow-y',
  'padding',
  'padding-bottom',
  'padding-left',
  'padding-right',
  'padding-top',
  'pointer-events',
  'position',
  'right',
  'row-gap',
  'text-align',
  'text-decoration',
  'text-overflow',
  'text-transform',
  'top',
  'transform',
  'transition',
  'user-select',
  'vertical-align',
  'visibility',
  'white-space',
  'width',
  'word-break',
  'z-index',
])

const STYLE_ALIASES: Record<string, string> = {
  backgroundcolor: 'background-color',
  backgroundimage: 'background-image',
  borderradius: 'border-radius',
  boxshadow: 'box-shadow',
  boxsizing: 'box-sizing',
  flexdirection: 'flex-direction',
  flexwrap: 'flex-wrap',
  fontfamily: 'font-family',
  fontsize: 'font-size',
  fontstyle: 'font-style',
  fontweight: 'font-weight',
  gridtemplatecolumns: 'grid-template-columns',
  gridtemplaterows: 'grid-template-rows',
  justifycontent: 'justify-content',
  letterspacing: 'letter-spacing',
  lineheight: 'line-height',
  marginbottom: 'margin-bottom',
  marginleft: 'margin-left',
  marginright: 'margin-right',
  margintop: 'margin-top',
  maxheight: 'max-height',
  maxwidth: 'max-width',
  minheight: 'min-height',
  minwidth: 'min-width',
  objectfit: 'object-fit',
  objectposition: 'object-position',
  outlineoffset: 'outline-offset',
  paddingbottom: 'padding-bottom',
  paddingleft: 'padding-left',
  paddingright: 'padding-right',
  paddingtop: 'padding-top',
  textalign: 'text-align',
  textdecoration: 'text-decoration',
  textoverflow: 'text-overflow',
  texttransform: 'text-transform',
  whitespace: 'white-space',
  wordbreak: 'word-break',
}

const DANGEROUS_CSS_RE =
  /javascript:|vbscript:|expression\(|@import|behavior:|-moz-binding|data:text\/html|data:image\/svg|url\(|image-set\(/

function isElement(node: Node): node is HTMLElement {
  return node.nodeType === NodeType.ELEMENT_NODE
}

function tagOf(el: HTMLElement): string {
  return (el.localName || el.tagName || '').toLowerCase()
}

function elementChildren(el: HTMLElement): HTMLElement[] {
  return el.childNodes.filter(isElement)
}

function isMetaText(node: Node): boolean {
  return node.nodeType === NodeType.TEXT_NODE && /^\s*<[!?]/i.test(node.textContent || '')
}

function normalizeText(value: string): string {
  return (typeof value === 'string' ? value : '')
    .replace(/\u200b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtmlText(value).replace(/"/g, '&quot;')
}

function compactCss(value: string): string {
  return value.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase()
}

export function isUnsafeStyleValue(value: string): boolean {
  const text = typeof value === 'string' ? value : ''
  if (!text) return false
  if (/[<>]/.test(text)) return true
  if (text.includes(';') || text.includes('{') || text.includes('}')) return true
  return DANGEROUS_CSS_RE.test(compactCss(text))
}

export function isUnsafeStyleText(text: string): boolean {
  return DANGEROUS_CSS_RE.test(compactCss(typeof text === 'string' ? text : ''))
}

export function isSafeUrl(raw: string, options: { allowDataImage?: boolean } = {}): boolean {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return true
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  const compact = compactCss(value)
  const colon = compact.indexOf(':')
  if (colon < 0) return true
  const slash = compact.indexOf('/')
  const hash = compact.indexOf('#')
  const question = compact.indexOf('?')
  const candidates = [slash, hash, question].filter((n) => n >= 0)
  const firstDelimiter = candidates.length ? Math.min(...candidates) : Infinity
  if (colon > firstDelimiter) return true
  const scheme = compact.slice(0, colon)
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel') {
    return true
  }
  if (scheme === 'data' && options.allowDataImage) {
    return /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(compact)
  }
  return false
}

export function isSafeSelector(selector: string): boolean {
  if (typeof selector !== 'string') return false
  const text = selector.trim()
  if (!text || text.length > 200) return false
  if (/[<>{}\\]/.test(text)) return false
  if (/[()]/.test(text)) return false
  if (/[\u0000-\u001f\u007f]/.test(text)) return false
  return true
}

export function normalizeStyleProperty(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const kebab = trimmed.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
  const compact = kebab.replace(/-/g, '')
  const candidate = STYLE_ALIASES[compact] || kebab
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(candidate)) return null
  if (!ALLOWED_STYLE_PROPS.has(candidate)) return null
  return candidate
}

export function parseStyleDeclarations(raw: string): WebStyleEntry[] {
  const text = typeof raw === 'string' ? raw : ''
  const out: WebStyleEntry[] = []
  let depth = 0
  let quote = ''
  let start = 0
  const push = (part: string) => {
    const idx = part.indexOf(':')
    if (idx <= 0) return
    const prop = part.slice(0, idx).trim().toLowerCase()
    let value = part.slice(idx + 1).trim()
    if (!prop || !value) return
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(prop)) return
    if (value.length > 300) value = value.slice(0, 300)
    out.push({ prop, value })
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === ';' && depth === 0) {
      push(text.slice(start, i))
      start = i + 1
    }
  }
  push(text.slice(start))
  return out
}

export function sanitizeInlineStyle(raw: string): string {
  return parseStyleDeclarations(raw)
    .filter((entry) => !isUnsafeStyleValue(entry.value))
    .map((entry) => entry.prop + ': ' + entry.value)
    .join('; ')
}

function sanitizeAttributes(el: HTMLElement, removed: string[]): void {
  const attributes = el.attributes
  for (const name of Object.keys(attributes)) {
    const lower = name.toLowerCase()
    const value = el.getAttribute(name) || ''
    if (lower.startsWith('on')) {
      el.removeAttribute(name)
      removed.push('attr:' + lower)
      continue
    }
    if (lower === 'style') {
      const clean = sanitizeInlineStyle(value)
      if (clean !== value) {
        if (clean) el.setAttribute(name, clean)
        else el.removeAttribute(name)
        removed.push('attr:style')
      }
      continue
    }
    if (
      lower === 'srcdoc' ||
      lower === 'srcset' ||
      lower === 'ping' ||
      lower === 'formaction' ||
      lower === 'xlink:href' ||
      lower === 'manifest' ||
      lower === 'profile' ||
      lower === 'codebase' ||
      lower === 'archive' ||
      lower === 'longdesc' ||
      lower === 'usemap' ||
      lower === 'background' ||
      lower === 'data' ||
      lower === 'poster' ||
      lower === 'action'
    ) {
      el.removeAttribute(name)
      removed.push('attr:' + lower)
      continue
    }
    if (lower === 'href' || lower === 'src' || lower === 'cite') {
      if (!isSafeUrl(value, { allowDataImage: lower === 'src' })) {
        el.removeAttribute(name)
        removed.push('url:' + lower)
      }
    }
  }
}

function sanitizeTree(parent: HTMLElement, removed: string[]): void {
  const children = parent.childNodes.slice()
  for (const child of children) {
    if (!isElement(child)) continue
    const tag = tagOf(child)
    if (BLOCKED_TAGS.has(tag)) {
      child.remove()
      removed.push('tag:' + tag)
      continue
    }
    if (tag === 'meta') {
      child.remove()
      removed.push('tag:meta')
      continue
    }
    if (tag === 'style' && isUnsafeStyleText(child.textContent)) {
      child.remove()
      removed.push('tag:style')
      continue
    }
    sanitizeAttributes(child, removed)
    sanitizeTree(child, removed)
  }
}

interface NormalizedHtml {
  root: HTMLElement
  removed: string[]
  truncated: boolean
}

function copyContainerAttributes(source: HTMLElement, target: HTMLElement): void {
  for (const name of Object.keys(source.attributes)) {
    const lower = name.toLowerCase()
    if (
      lower === 'class' ||
      lower === 'id' ||
      lower === 'style' ||
      lower === 'dir' ||
      lower === 'title' ||
      lower === 'role' ||
      lower.startsWith('data-') ||
      lower.startsWith('aria-')
    ) {
      target.setAttribute(name, source.getAttribute(name) || '')
    }
  }
}

function normalizeHtml(input: string): NormalizedHtml {
  const source = typeof input === 'string' ? input : String(input || '')
  const truncated = source.length > WEBEDIT_MAX_HTML
  const clipped = truncated ? source.slice(0, WEBEDIT_MAX_HTML) : source
  const removed: string[] = []
  let parsed: HTMLElement
  try {
    parsed = parse(clipped, { lowerCaseTagName: true, comment: false })
  } catch {
    return {
      root: parse(WEBEDIT_EMPTY_DOC, { lowerCaseTagName: true }),
      removed: ['parse:error'],
      truncated,
    }
  }
  sanitizeTree(parsed, removed)

  const doc = parse(WEBEDIT_EMPTY_DOC, { lowerCaseTagName: true })
  const outHtml = elementChildren(doc).find((el) => tagOf(el) === 'html')
  if (!outHtml) {
    return { root: doc, removed, truncated }
  }
  let outHead = elementChildren(outHtml).find((el) => tagOf(el) === 'head')
  let outBody = elementChildren(outHtml).find((el) => tagOf(el) === 'body')
  if (!outHead) {
    outHead = new HTMLElement('head', {})
    outHtml.appendChild(outHead)
  }
  if (!outBody) {
    outBody = new HTMLElement('body', {})
    outHtml.appendChild(outBody)
  }

  const sourceHtml = elementChildren(parsed).find((el) => tagOf(el) === 'html')
  const headSources: Node[] = []
  const bodySources: Node[] = []
  const headContainers: HTMLElement[] = []
  const bodyContainers: HTMLElement[] = []

  const addHead = (el: HTMLElement) => {
    headContainers.push(el)
    for (const child of el.childNodes.slice()) {
      if (isElement(child)) {
        if (HEAD_TAGS.has(tagOf(child))) headSources.push(child)
        else bodySources.push(child)
      } else if (child.nodeType === NodeType.TEXT_NODE && !isMetaText(child) && (child.textContent || '').trim()) {
        // Browsers move non-whitespace text out of head.
        bodySources.push(child)
      } else if (child.nodeType === NodeType.TEXT_NODE) {
        headSources.push(child)
      }
    }
  }
  const addBody = (el: HTMLElement) => {
    bodyContainers.push(el)
    for (const child of el.childNodes.slice()) bodySources.push(child)
  }

  if (sourceHtml) {
    for (const child of elementChildren(sourceHtml)) {
      const tag = tagOf(child)
      if (tag === 'head') addHead(child)
      else if (tag === 'body') addBody(child)
      else bodySources.push(child)
    }
    for (const node of sourceHtml.childNodes.slice()) {
      if (!isElement(node) && node.nodeType === NodeType.TEXT_NODE && !isMetaText(node) && (node.textContent || '').trim()) {
        bodySources.push(node)
      }
    }
    for (const node of parsed.childNodes.slice()) {
      if (node === sourceHtml) continue
      if (isElement(node)) {
        const tag = tagOf(node)
        if (tag === 'head') addHead(node)
        else if (tag === 'body') addBody(node)
        else bodySources.push(node)
      } else if (node.nodeType === NodeType.TEXT_NODE && !isMetaText(node) && (node.textContent || '').trim()) {
        bodySources.push(node)
      }
    }
  } else {
    for (const node of parsed.childNodes.slice()) {
      if (isElement(node)) {
        const tag = tagOf(node)
        if (tag === 'head') addHead(node)
        else if (tag === 'body') addBody(node)
        else bodySources.push(node)
      } else if (node.nodeType === NodeType.TEXT_NODE && !isMetaText(node) && (node.textContent || '').trim()) {
        bodySources.push(node)
      }
    }
  }

  if (sourceHtml) copyContainerAttributes(sourceHtml, outHtml)
  if (headContainers.length) copyContainerAttributes(headContainers[0], outHead)
  if (bodyContainers.length) copyContainerAttributes(bodyContainers[0], outBody)

  for (const node of headSources) outHead.appendChild(node)
  for (const node of bodySources) outBody.appendChild(node)

  // A title only belongs in head; keep one and move the first body title there.
  const headTitles = outHead.querySelectorAll('title')
  for (let i = 1; i < headTitles.length; i += 1) headTitles[i].remove()
  const bodyTitles = outBody.querySelectorAll('title')
  if (headTitles.length === 0 && bodyTitles.length > 0) {
    outHead.appendChild(bodyTitles[0])
    for (let i = 1; i < bodyTitles.length; i += 1) bodyTitles[i].remove()
  } else if (headTitles.length > 0) {
    for (const title of bodyTitles) title.remove()
  }

  const lang = sourceHtml ? (sourceHtml.getAttribute('lang') || '').trim() : ''
  if (lang && /^[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*$/.test(lang)) {
    outHtml.setAttribute('lang', lang)
  } else if (lang) {
    outHtml.removeAttribute('lang')
    removed.push('attr:lang')
  }

  return { root: doc, removed, truncated }
}

export function sanitizeWebHtml(input: string): SanitizeWebHtmlResult {
  const normalized = normalizeHtml(input)
  return {
    html: normalized.root.toString(),
    removed: normalized.removed,
    truncated: normalized.truncated,
  }
}

function elementPath(el: HTMLElement): number[] {
  const path: number[] = []
  let cur: HTMLElement | null = el
  while (cur && cur.parentNode) {
    const parent: HTMLElement = cur.parentNode
    const index = elementChildren(parent).indexOf(cur)
    if (index < 0) return []
    path.unshift(index)
    cur = parent
  }
  return path
}

function getAtPath(root: HTMLElement, path: readonly number[]): HTMLElement | null {
  if (!Array.isArray(path) || path.length === 0) return null
  let cur: HTMLElement = root
  for (const rawIndex of path) {
    if (!Number.isInteger(rawIndex) || rawIndex < 0) return null
    const children = elementChildren(cur)
    if (rawIndex >= children.length) return null
    cur = children[rawIndex]
  }
  return cur
}

function findBody(root: HTMLElement): HTMLElement | null {
  const html = elementChildren(root).find((el) => tagOf(el) === 'html')
  if (!html) return null
  return elementChildren(html).find((el) => tagOf(el) === 'body') || null
}

function containerFor(root: HTMLElement, el: HTMLElement): HTMLElement {
  let cur: HTMLElement | null = el
  while (cur) {
    const tag = tagOf(cur)
    if (tag === 'body') return cur
    if (tag === 'html' || tag === 'head') return findBody(root) || cur
    if (CONTAINER_TAGS.has(tag)) return cur
    cur = cur.parentNode
  }
  return findBody(root) || el
}

function isAncestor(a: HTMLElement, b: HTMLElement): boolean {
  let cur: HTMLElement | null = b
  while (cur) {
    if (cur === a) return true
    cur = cur.parentNode
  }
  return false
}

function insertAt(parent: HTMLElement, el: HTMLElement, index?: number | null): void {
  el.remove()
  const children = parent.childNodes
  const elementIndexes: number[] = []
  for (let i = 0; i < children.length; i += 1) {
    if (isElement(children[i])) elementIndexes.push(i)
  }
  let position = children.length
  if (typeof index === 'number' && Number.isInteger(index) && index >= 0) {
    position = index < elementIndexes.length ? elementIndexes[index] : children.length
  }
  children.splice(position, 0, el)
  el.parentNode = parent
}

function resolveTarget(
  root: HTMLElement,
  op: WebVisualOp,
): { el: HTMLElement | null; reason?: string } {
  if (Array.isArray(op.path)) {
    const el = getAtPath(root, op.path)
    if (!el) return { el: null, reason: 'path not found' }
    return { el }
  }
  if (typeof op.selector === 'string' && op.selector.trim()) {
    if (!isSafeSelector(op.selector)) return { el: null, reason: 'unsafe selector' }
    try {
      const el = root.querySelector(op.selector)
      if (!el) return { el: null, reason: 'selector not found' }
      return { el }
    } catch {
      return { el: null, reason: 'invalid selector' }
    }
  }
  return { el: null, reason: 'missing path or selector' }
}

function resolveParent(
  root: HTMLElement,
  op: WebVisualOp,
): { el: HTMLElement | null; reason?: string } {
  if (Array.isArray(op.parentPath)) {
    const el = getAtPath(root, op.parentPath)
    if (!el) return { el: null, reason: 'parent path not found' }
    return { el }
  }
  if (typeof op.parentSelector === 'string' && op.parentSelector.trim()) {
    if (!isSafeSelector(op.parentSelector)) return { el: null, reason: 'unsafe parent selector' }
    try {
      const el = root.querySelector(op.parentSelector)
      if (!el) return { el: null, reason: 'parent selector not found' }
      return { el }
    } catch {
      return { el: null, reason: 'invalid parent selector' }
    }
  }
  const body = findBody(root)
  if (!body) return { el: null, reason: 'body not found' }
  return { el: body }
}

function applyStyleMap(el: HTMLElement, style: Record<string, string>): void {
  const existing = parseStyleDeclarations(el.getAttribute('style') || '')
  const map = new Map<string, string>()
  for (const entry of existing) map.set(entry.prop, entry.value)
  for (const [prop, value] of Object.entries(style)) {
    if (value === '') map.delete(prop)
    else map.set(prop, value)
  }
  const text = Array.from(map.entries())
    .map(([prop, value]) => prop + ': ' + value)
    .join('; ')
  if (text) el.setAttribute('style', text)
  else el.removeAttribute('style')
}

function applyElementSpec(
  spec: WebElementSpec,
): { el: HTMLElement | null; reason?: string } {
  if (!spec || typeof spec !== 'object') return { el: null, reason: 'missing element' }
  const tag = String(spec.tag || 'div').toLowerCase()
  if (!/^[a-z][a-z0-9-]{0,20}$/.test(tag)) return { el: null, reason: 'invalid tag' }
  if (!ALLOWED_INSERT_TAGS.has(tag)) return { el: null, reason: 'tag not allowed: ' + tag }
  const el = new HTMLElement(tag, {})
  if (spec.attrs && typeof spec.attrs === 'object') {
    for (const [rawName, rawValue] of Object.entries(spec.attrs)) {
      const name = String(rawName).toLowerCase()
      const value = String(rawValue == null ? '' : rawValue)
      if (!/^[a-z][a-z0-9:_-]{0,60}$/.test(name)) return { el: null, reason: 'invalid attribute' }
      if (name === 'style') return { el: null, reason: 'use style field' }
      if (name === 'id' || name === 'class') {
        if (value.length > 200) return { el: null, reason: 'attribute too long' }
        el.setAttribute(name, escapeHtmlAttribute(value))
        continue
      }
      if (name === 'title' || name === 'alt' || name === 'role') {
        el.setAttribute(name, escapeHtmlAttribute(value.slice(0, 300)))
        continue
      }
      if (name.startsWith('data-') || name.startsWith('aria-')) {
        el.setAttribute(name, escapeHtmlAttribute(value.slice(0, 500)))
        continue
      }
      if (name === 'href' || name === 'src') {
        if (!isSafeUrl(value, { allowDataImage: name === 'src' })) {
          return { el: null, reason: 'unsafe url: ' + name }
        }
        el.setAttribute(name, escapeHtmlAttribute(value))
        continue
      }
      if (name === 'target') {
        if (value !== '_blank' && value !== '_self') return { el: null, reason: 'invalid target' }
        el.setAttribute(name, value)
        continue
      }
      if (name === 'rel') {
        if (!/^[a-z -]{0,120}$/i.test(value)) return { el: null, reason: 'invalid rel' }
        el.setAttribute(name, escapeHtmlAttribute(value))
        continue
      }
      if (name === 'colspan' || name === 'rowspan') {
        if (!/^\d{1,2}$/.test(value)) return { el: null, reason: 'invalid span' }
        el.setAttribute(name, value)
        continue
      }
      return { el: null, reason: 'attribute not allowed: ' + name }
    }
  }
  if (spec.style && typeof spec.style === 'object') {
    const style: Record<string, string> = {}
    for (const [rawProp, rawValue] of Object.entries(spec.style)) {
      const prop = normalizeStyleProperty(rawProp)
      if (!prop) return { el: null, reason: 'style prop not allowed: ' + rawProp }
      const value = String(rawValue == null ? '' : rawValue).trim()
      if (!value) continue
      if (value.length > 300) return { el: null, reason: 'style value too long' }
      if (isUnsafeStyleValue(value)) return { el: null, reason: 'unsafe style value' }
      style[prop] = value
    }
    applyStyleMap(el, style)
  }
  if (spec.text !== undefined && spec.text !== null) {
    const text = String(spec.text)
    if (VOID_TAGS.has(tag)) return { el: null, reason: 'void tag cannot have text' }
    if (text.length > 10000) return { el: null, reason: 'text too long' }
    el.textContent = escapeHtmlText(text)
  }
  return { el }
}

function applyOne(
  root: HTMLElement,
  op: WebVisualOp,
): { ok: boolean; path?: number[]; reason?: string } {
  if (!op || typeof op !== 'object') return { ok: false, reason: 'op must be an object' }
  const type = String(op.op || '')
  if (type === 'setText') {
    const target = resolveTarget(root, op)
    if (!target.el) return { ok: false, reason: target.reason }
    const el = target.el
    const tag = tagOf(el)
    if (
      !tag ||
      tag === 'html' ||
      tag === 'head' ||
      tag === 'body' ||
      tag === 'style' ||
      tag === 'script' ||
      tag === 'title' ||
      tag === 'meta' ||
      tag === 'link' ||
      VOID_TAGS.has(tag)
    ) {
      return { ok: false, reason: 'text target is not editable' }
    }
    const value = op.value == null ? '' : String(op.value)
    if (value.length > 10000) return { ok: false, reason: 'text too long' }
    el.textContent = escapeHtmlText(value)
    return { ok: true, path: elementPath(el) }
  }
  if (type === 'setStyle') {
    const target = resolveTarget(root, op)
    if (!target.el) return { ok: false, reason: target.reason }
    const prop = normalizeStyleProperty(String(op.prop || ''))
    if (!prop) return { ok: false, reason: 'style prop not allowed' }
    const value = op.value == null ? '' : String(op.value)
    if (value.length > 300) return { ok: false, reason: 'style value too long' }
    if (value && isUnsafeStyleValue(value)) return { ok: false, reason: 'unsafe style value' }
    const map: Record<string, string> = { [prop]: value }
    applyStyleMap(target.el, map)
    return { ok: true, path: elementPath(target.el) }
  }
  if (type === 'insert') {
    const parent = resolveParent(root, op)
    if (!parent.el) return { ok: false, reason: parent.reason }
    const container = containerFor(root, parent.el)
    const spec = op.element
    const created = applyElementSpec(spec as WebElementSpec)
    if (!created.el) return { ok: false, reason: created.reason }
    insertAt(container, created.el, op.index)
    return { ok: true, path: elementPath(created.el) }
  }
  if (type === 'remove') {
    const target = resolveTarget(root, op)
    if (!target.el) return { ok: false, reason: target.reason }
    const el = target.el
    const tag = tagOf(el)
    if (!tag || tag === 'html' || tag === 'head' || tag === 'body') {
      return { ok: false, reason: 'cannot remove document structure' }
    }
    el.remove()
    return { ok: true }
  }
  if (type === 'move') {
    const target = resolveTarget(root, op)
    if (!target.el) return { ok: false, reason: target.reason }
    const el = target.el
    const tag = tagOf(el)
    if (!tag || tag === 'html' || tag === 'head' || tag === 'body') {
      return { ok: false, reason: 'cannot move document structure' }
    }
    const parent = resolveParent(root, op)
    if (!parent.el) return { ok: false, reason: parent.reason }
    const parentTag = tagOf(parent.el)
    if (parentTag === 'html' || parentTag === 'head' || VOID_TAGS.has(parentTag)) {
      return { ok: false, reason: 'invalid move parent' }
    }
    if (parent.el === el || isAncestor(el, parent.el)) {
      return { ok: false, reason: 'cannot move into itself' }
    }
    insertAt(parent.el, el, op.index)
    return { ok: true, path: elementPath(el) }
  }
  return { ok: false, reason: 'unknown op: ' + type }
}

export function applyWebVisualOps(input: string, ops: readonly WebVisualOp[]): WebApplyResult {
  const normalized = normalizeHtml(input)
  const baseHtml = normalized.root.toString()
  const list = Array.isArray(ops) ? ops.slice(0, 200) : []
  const rejected: WebOpRejection[] = []
  const paths: Array<number[] | undefined> = []
  let applied = 0
  for (let i = 0; i < list.length; i += 1) {
    const result = applyOne(normalized.root, list[i])
    if (result.ok) {
      applied += 1
      paths.push(result.path)
    } else {
      rejected.push({ index: i, reason: result.reason || 'rejected' })
      paths.push(undefined)
    }
  }
  if (Array.isArray(ops) && ops.length > 200) {
    rejected.push({ index: 200, reason: 'too many ops' })
  }
  const html = normalized.root.toString()
  if (html.length > WEBEDIT_MAX_HTML) {
    return {
      html: baseHtml,
      applied: 0,
      rejected: [{ index: -1, reason: 'html-too-large' }, ...rejected],
      paths: list.map(() => undefined),
      sanitized: normalized.removed,
      truncated: normalized.truncated,
    }
  }
  return {
    html,
    applied,
    rejected,
    paths,
    sanitized: normalized.removed,
    truncated: normalized.truncated,
  }
}

function countNodes(node: WebElementNode): number {
  let total = 1
  for (const child of node.children) total += countNodes(child)
  return total
}

export function parseElementTree(input: string): WebElementTree {
  const normalized = normalizeHtml(input)
  const html = elementChildren(normalized.root).find((el) => tagOf(el) === 'html')
  if (!html) {
    return {
      root: null,
      count: 0,
      sanitized: normalized.removed,
      truncated: normalized.truncated,
      html: normalized.root.toString(),
    }
  }
  const convert = (el: HTMLElement, path: number[], depth: number): WebElementNode => ({
    path,
    tag: tagOf(el),
    id: el.getAttribute('id') || '',
    className: el.getAttribute('class') || '',
    text: normalizeText(el.textContent),
    style: parseStyleDeclarations(el.getAttribute('style') || ''),
    depth,
    children: elementChildren(el).map((child, index) =>
      convert(child, [...path, index], depth + 1),
    ),
  })
  const root = convert(html, [0], 0)
  return {
    root,
    count: countNodes(root),
    sanitized: normalized.removed,
    truncated: normalized.truncated,
    html: normalized.root.toString(),
  }
}

export function findWebElementNode(
  root: WebElementNode | null,
  path: readonly number[] | null | undefined,
): WebElementNode | null {
  if (!root || !Array.isArray(path) || path.length === 0 || path[0] !== 0) return null
  let cur: WebElementNode | null = root
  for (let i = 1; i < path.length; i += 1) {
    const index = path[i]
    if (!Number.isInteger(index) || index < 0 || index >= cur.children.length) return null
    cur = cur.children[index]
  }
  return cur
}

export const WEBEDIT_BRIDGE_STYLE = [
  '[data-relay-selected="1"]{outline:2px solid #2563eb !important;outline-offset:-2px}',
  '[data-relay-hover="1"]{outline:1px dashed #60a5fa !important;outline-offset:-2px}',
  '[contenteditable="plaintext-only"]{cursor:text;outline:2px solid #16a34a !important;background:rgba(22,163,74,.06)}',
].join('')

export const WEBEDIT_BRIDGE_SCRIPT = String.raw`(function () {
  'use strict';
  var CHANNEL = 'relay-webedit';
  var VERSION = 1;
  var invalid = 0;
  var selected = null;
  var hovered = null;
  var editing = null;
  var editingOriginal = '';
  var CONTAINERS = ['body','div','section','article','main','header','footer','aside','nav','ul','ol','li','table','thead','tbody','tfoot','tr','td','th','form','figure','blockquote','details','summary','fieldset','address','dd','dt','pre','dialog','template'];

  function isEl(n) { return !!n && n.nodeType === 1; }
  function tag(el) { return (el.tagName || '').toLowerCase(); }

  function post(msg) {
    msg.channel = CHANNEL;
    msg.v = VERSION;
    try { window.parent.postMessage(msg, '*'); } catch (err) {}
  }

  function reportInvalid() {
    invalid += 1;
    post({ type: 'invalid', count: invalid });
  }

  function pathOf(el) {
    var path = [];
    var cur = el;
    while (cur && cur.parentElement) {
      var parent = cur.parentElement;
      var index = -1;
      for (var i = 0; i < parent.children.length; i += 1) {
        if (parent.children[i] === cur) { index = i; break; }
      }
      if (index < 0) return null;
      path.unshift(index);
      cur = parent;
    }
    if (!cur || cur !== document.documentElement) return null;
    path.unshift(0);
    return path;
  }

  function atPath(path) {
    if (!path || !path.length || path[0] !== 0) return null;
    var cur = document.documentElement;
    for (var i = 1; i < path.length; i += 1) {
      var index = path[i];
      if (typeof index !== 'number' || index < 0 || index >= cur.children.length) return null;
      cur = cur.children[index];
    }
    return cur;
  }

  function clearMarks() {
    if (selected) selected.removeAttribute('data-relay-selected');
    if (hovered) hovered.removeAttribute('data-relay-hover');
    selected = null;
    hovered = null;
  }

  function select(el) {
    if (!isEl(el)) return;
    if (selected && selected !== el) selected.removeAttribute('data-relay-selected');
    selected = el;
    el.setAttribute('data-relay-selected', '1');
    var path = pathOf(el);
    if (path) post({ type: 'select', path: path });
  }

  function clearSelection() {
    if (selected) selected.removeAttribute('data-relay-selected');
    selected = null;
    post({ type: 'select', path: null });
  }

  function findContainer(el) {
    var cur = el;
    while (cur && cur !== document.documentElement) {
      if (CONTAINERS.indexOf(tag(cur)) >= 0) return cur;
      cur = cur.parentElement;
    }
    return document.body;
  }

  function absoluteOrigin(el) {
    var cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      var pos = window.getComputedStyle(cur).position;
      if (pos && pos !== 'static') break;
      cur = cur.parentElement;
    }
    if (!cur || cur === document.documentElement) cur = document.body;
    if (cur === document.body && window.getComputedStyle(cur).position === 'static') {
      return { left: 0, top: 0 };
    }
    var rect = cur.getBoundingClientRect();
    return { left: rect.left + cur.clientLeft, top: rect.top + cur.clientTop };
  }

  function commitEdit() {
    if (!editing) return;
    var el = editing;
    var text = el.textContent || '';
    el.removeAttribute('contenteditable');
    el.textContent = text;
    editing = null;
    var path = pathOf(el);
    if (path) post({ type: 'commitText', path: path, text: text });
  }

  function cancelEdit() {
    if (!editing) return;
    var el = editing;
    el.removeAttribute('contenteditable');
    el.textContent = editingOriginal;
    editing = null;
    var path = pathOf(el);
    if (path) post({ type: 'select', path: path });
  }

  function startEdit(el) {
    if (!isEl(el) || el === document.body || el === document.documentElement || el === document.head) return;
    if (editing) commitEdit();
    select(el);
    editing = el;
    editingOriginal = el.textContent || '';
    el.setAttribute('contenteditable', 'plaintext-only');
    el.focus();
    try {
      var range = document.createRange();
      range.selectNodeContents(el);
      var sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(range); }
    } catch (err) {}
  }

  function onMessage(event) {
    var data = event.data;
    if (!data || typeof data !== 'object' || data.channel !== CHANNEL || data.v !== VERSION || event.source !== window.parent) {
      reportInvalid();
      return;
    }
    if (data.type === 'select') {
      if (data.path) {
        var el = atPath(data.path);
        if (el) select(el); else reportInvalid();
      } else {
        clearSelection();
      }
      return;
    }
    if (data.type === 'clearSelection') { clearSelection(); return; }
    if (data.type === 'setText') {
      var textEl = atPath(data.path);
      if (!textEl) { reportInvalid(); return; }
      textEl.textContent = data.value == null ? '' : String(data.value);
      return;
    }
    if (data.type === 'setStyle') {
      var styleEl = atPath(data.path);
      if (!styleEl || typeof data.prop !== 'string') { reportInvalid(); return; }
      var value = data.value == null ? '' : String(data.value);
      try {
        if (value === '') styleEl.style.removeProperty(data.prop);
        else styleEl.style.setProperty(data.prop, value);
      } catch (err) { reportInvalid(); }
      return;
    }
    if (data.type === 'hit') {
      var x = Number(data.x);
      var y = Number(data.y);
      var w = Number(data.w);
      var h = Number(data.h);
      if (!isFinite(x) || !isFinite(y) || !isFinite(w) || !isFinite(h)) { reportInvalid(); return; }
      var viewX = x + (window.scrollX || 0);
      var viewY = y + (window.scrollY || 0);
      var top = document.elementFromPoint(viewX, viewY) || document.body;
      var parent = findContainer(top);
      var path = pathOf(parent);
      if (!path) { reportInvalid(); return; }
      var index = 0;
      for (var ci = 0; ci < parent.children.length; ci += 1) {
        var child = parent.children[ci];
        var rect = child.getBoundingClientRect();
        if (viewY >= rect.top + rect.height / 2) index += 1;
      }
      var origin = absoluteOrigin(parent);
      post({ type: 'hitResult', id: data.id, path: path, index: index, x: x - origin.left, y: y - origin.top, w: w, h: h, tag: tag(parent) });
      return;
    }
    reportInvalid();
  }

  function onClick(event) {
    if (editing) {
      if (editing.contains(event.target)) return;
      commitEdit();
    }
    var el = event.target;
    if (!isEl(el) || el === document.documentElement || el === document.head) return;
    if (el === document.body) { clearSelection(); return; }
    select(el);
    event.stopPropagation();
  }

  function onDblClick(event) {
    if (editing) return;
    var el = event.target;
    if (!isEl(el) || el === document.body || el === document.documentElement || el === document.head) return;
    event.preventDefault();
    event.stopPropagation();
    startEdit(el);
  }

  function onOver(event) {
    if (editing) return;
    var el = event.target;
    if (!isEl(el) || el === document.body || el === document.documentElement) return;
    if (hovered && hovered !== el) hovered.removeAttribute('data-relay-hover');
    hovered = el;
    el.setAttribute('data-relay-hover', '1');
  }

  function onOut(event) {
    var el = event.target;
    if (hovered && hovered === el) {
      hovered.removeAttribute('data-relay-hover');
      hovered = null;
    }
  }

  function onKeyDown(event) {
    if (!editing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelEdit();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      commitEdit();
    }
  }

  function onBlur(event) {
    if (editing && event.target === editing) commitEdit();
  }

  function onPaste(event) {
    if (!editing) return;
    event.preventDefault();
    var text = '';
    try {
      text = (event.clipboardData || window.clipboardData).getData('text/plain') || '';
    } catch (err) { text = ''; }
    document.execCommand('insertText', false, text);
  }

  function init() {
    if (!document.body) { window.setTimeout(init, 0); return; }
    document.addEventListener('click', onClick, true);
    document.addEventListener('dblclick', onDblClick, true);
    document.addEventListener('mouseover', onOver, true);
    document.addEventListener('mouseout', onOut, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('blur', onBlur, true);
    document.addEventListener('paste', onPaste, true);
    window.addEventListener('message', onMessage);
    post({ type: 'ready' });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();`

export function buildWebEditSrcDoc(input: string): string {
  const sanitized = sanitizeWebHtml(input).html
  const styleTag = '<style data-relay-webedit-style>' + WEBEDIT_BRIDGE_STYLE + '</style>'
  const scriptTag = '<script data-relay-webedit-bridge>' + WEBEDIT_BRIDGE_SCRIPT + '</script>'
  const headClose = sanitized.indexOf('</head>')
  if (headClose < 0) {
    return sanitized.replace(/<body([^>]*)>/i, '<head>' + styleTag + scriptTag + '</head><body$1>')
  }
  return sanitized.slice(0, headClose) + styleTag + scriptTag + sanitized.slice(headClose)
}
