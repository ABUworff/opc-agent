import { useMemo } from 'react'

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ESC[c])

/** 内联标记：先转义再加标签；链接带 href，由主进程拦截导航并在外部打开 */
function inline(raw: string): string {
  let s = esc(raw)
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>')
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  s = s.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a data-md-link="1" href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  )
  return s
}

export function renderMarkdown(src: string): string {
  const lines = (src || '').replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let list: 'ul' | 'ol' | null = null
  let inCode = false
  let codeLang = ''
  let code: string[] = []
  const closeList = () => {
    if (list) {
      out.push(`</${list}>`)
      list = null
    }
  }

  for (const line of lines) {
    const t = line.trim()
    if (t.startsWith('```')) {
      if (!inCode) {
        inCode = true
        codeLang = t.slice(3).trim()
        code = []
      } else {
        out.push(`<pre data-lang="${esc(codeLang)}"><code>${esc(code.join('\n'))}</code></pre>`)
        inCode = false
      }
      continue
    }
    if (inCode) {
      code.push(line)
      continue
    }
    if (!t) {
      closeList()
      continue
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(t)
    if (h) {
      closeList()
      const level = h[1].length
      out.push(`<h${level}>${inline(h[2])}</h${level}>`)
      continue
    }
    if (/^(-{3,}|\*{3,})$/.test(t)) {
      closeList()
      out.push('<hr/>')
      continue
    }
    if (t.startsWith('>')) {
      closeList()
      out.push(`<blockquote>${inline(t.replace(/^>\s?/, ''))}</blockquote>`)
      continue
    }
    const ul = /^[-*+]\s+(.*)$/.exec(t)
    if (ul) {
      if (list !== 'ul') {
        closeList()
        out.push('<ul>')
        list = 'ul'
      }
      out.push(`<li>${inline(ul[1])}</li>`)
      continue
    }
    const ol = /^\d+[.)]\s+(.*)$/.exec(t)
    if (ol) {
      if (list !== 'ol') {
        closeList()
        out.push('<ol>')
        list = 'ol'
      }
      out.push(`<li>${inline(ol[1])}</li>`)
      continue
    }
    closeList()
    out.push(`<p>${inline(t)}</p>`)
  }
  closeList()
  if (inCode) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`)
  return out.join('')
}

export default function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => renderMarkdown(text), [text])
  return <div className={`md${className ? ` ${className}` : ''}`} dangerouslySetInnerHTML={{ __html: html }} />
}
