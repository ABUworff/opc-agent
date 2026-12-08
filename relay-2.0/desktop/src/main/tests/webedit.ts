import type { TestResult } from './types'
import { applyAgentWebOps } from '../design/webedit'
import {
  WEBEDIT_MAX_HTML,
  applyWebVisualOps,
  buildWebEditSrcDoc,
  findWebElementNode,
  isSafeSelector,
  isSafeUrl,
  parseElementTree,
  sanitizeWebHtml,
  type WebElementNode,
  type WebVisualOp
} from '../../shared/webedit'

export interface WebEditTestSummary {
  pass: number
  total: number
  failed: number
  results: TestResult[]
}

function flatten(node: WebElementNode | null, out: string[] = []): string[] {
  if (!node) return out
  out.push(node.tag)
  for (const child of node.children) flatten(child, out)
  return out
}

function pathOfTag(tree: ReturnType<typeof parseElementTree>, tag: string): number[] | null {
  const walk = (node: WebElementNode | null): WebElementNode | null => {
    if (!node) return null
    if (node.tag === tag) return node
    for (const child of node.children) {
      const found = walk(child)
      if (found) return found
    }
    return null
  }
  return walk(tree.root)?.path ?? null
}

export async function runWebEditTests(): Promise<TestResult[] & WebEditTestSummary> {
  const results: TestResult[] = []
  const check = (name: string, pass: boolean, detail: string): void => {
    results.push({ name, pass, detail })
  }

  const source =
    '<div id="card" class="card"><span id="label">hello</span><p>world</p></div>'
  const sanitized = sanitizeWebHtml(source)
  const tree = parseElementTree(sanitized.html)
  const divPath = pathOfTag(tree, 'div')
  const spanPath = pathOfTag(tree, 'span')
  const pPath = pathOfTag(tree, 'p')

  check(
    'sanitize: produces a complete document with one charset meta',
    /^<!doctype html><html>/.test(sanitized.html) &&
      (sanitized.html.match(/<meta charset="utf-8">/g) || []).length === 1,
    sanitized.html.slice(0, 160)
  )
  check(
    'sanitize: removes script tags',
    !/<script/i.test(sanitizeWebHtml('<div>x</div><script>alert(1)<\/script>').html),
    sanitizeWebHtml('<div>x</div><script>alert(1)<\/script>').html
  )
  check(
    'sanitize: drops SVG animation/handler elements that can retarget javascript URLs',
    (() => {
      const out = sanitizeWebHtml(
        '<svg><animate attributeName="href" values="javascript:alert(1)"></animate>' +
          '<set attributeName="onload" to="alert(1)"></set></svg>'
      ).html
      return !/<animate|<set|<handler|<listener/i.test(out) && !/javascript:/i.test(out)
    })(),
    'svg animation removed'
  )
  check(
    'sanitize: removes on* event attributes',
    !/onclick|onerror|onmouseover/i.test(
      sanitizeWebHtml('<div onclick="alert(1)" onmouseover="x()">x</div>').html
    ),
    sanitizeWebHtml('<div onclick="alert(1)" onmouseover="x()">x</div>').html
  )
  check(
    'sanitize: removes javascript: URLs',
    !/javascript:/i.test(
      sanitizeWebHtml('<a href="javascript:alert(1)">x</a><img src="javascript:alert(2)">').html
    ),
    sanitizeWebHtml('<a href="javascript:alert(1)">x</a>').html
  )
  check(
    'sanitize: removes data:text/html URLs but keeps data:image',
    !/data:text\/html/i.test(
      sanitizeWebHtml('<a href="data:text/html,<b>x</b>">x</a>').html
    ) &&
      /data:image\/png;base64,iVBORw0KGgo=/i.test(
        sanitizeWebHtml('<img src="data:image/png;base64,iVBORw0KGgo=">').html
      ),
    sanitizeWebHtml('<a href="data:text/html,<b>x</b>">x</a>').html
  )
  check(
    'sanitize: removes external iframe/object/embed',
    !/<(iframe|object|embed)/i.test(
      sanitizeWebHtml(
        '<iframe src="https://example.com"></iframe><object data="x"></object><embed src="x">'
      ).html
    ),
    sanitizeWebHtml('<iframe src="https://example.com"></iframe>').html
  )
  check(
    'sanitize: strips unsafe inline style declarations and style tags',
    !/javascript:|@import/i.test(
      sanitizeWebHtml(
        '<div style="color:red;background:url(javascript:alert(1))">x</div><style>@import url(x);</style>'
      ).html
    ),
    sanitizeWebHtml('<div style="color:red;background:url(javascript:alert(1))">x</div>').html
  )
  check(
    'sanitize: is idempotent',
    sanitizeWebHtml(sanitized.html).html === sanitized.html,
    'second pass equals first pass'
  )
  check(
    'sanitize: truncates oversized input',
    sanitizeWebHtml('<div>' + 'a'.repeat(WEBEDIT_MAX_HTML + 50) + '</div>').truncated === true,
    'truncated flag'
  )

  check(
    'tree: exposes html/head/body/div/span/p hierarchy',
    ['html', 'head', 'body', 'div', 'span', 'p'].every((tag) => flatten(tree.root).includes(tag)) &&
      tree.count >= 6,
    flatten(tree.root).join(' > ')
  )
  check(
    'tree: keeps id/class/text summary',
    (() => {
      const div = divPath ? tree.root && JSON.parse(JSON.stringify(tree.root)) : null
      void div
      const walk = (node: WebElementNode | null): WebElementNode | null => {
        if (!node) return null
        if (node.tag === 'div') return node
        for (const child of node.children) {
          const found = walk(child)
          if (found) return found
        }
        return null
      }
      const node = walk(tree.root)
      return !!node && node.id === 'card' && node.className === 'card' && node.text.includes('hello')
    })(),
    'div id/class/text'
  )

  check(
    'tree: findWebElementNode resolves the root and nested paths',
    (() => {
      const root = findWebElementNode(tree.root, [0])
      const span = findWebElementNode(tree.root, spanPath as number[])
      return !!root && root.tag === 'html' && !!span && span.tag === 'span'
    })(),
    'find root/span'
  )
  check(
    'setText: replaces text and escapes markup',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        { op: 'setText', path: spanPath as number[], value: '<b>safe</b>' }
      ])
      return r.applied === 1 && r.html.includes('&lt;b&gt;safe&lt;/b&gt;') && !r.html.includes('<b>safe</b>')
    })(),
    'escaped setText'
  )
  check(
    'setText: escapes ampersands as well as angle brackets',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        { op: 'setText', path: spanPath as number[], value: 'A & B < C' }
      ])
      return r.applied === 1 && r.html.includes('A &amp; B &lt; C')
    })(),
    'ampersand escape'
  )
  check(
    'srcdoc: injects the bridge in head and never carries a user script',
    (() => {
      const src = buildWebEditSrcDoc('<div id="a">x</div><script>bad()<\/script>')
      const bridgeAt = src.indexOf('<script data-relay-webedit-bridge>')
      return (
        bridgeAt >= 0 &&
        bridgeAt < src.indexOf('</head>') &&
        src.includes('<style data-relay-webedit-style>') &&
        src.includes("var CHANNEL = 'relay-webedit'") &&
        !src.includes('bad()')
      )
    })(),
    'bridge srcDoc'
  )
  check(
    'setText: accepts a selector target',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        { op: 'setText', selector: '#label', value: 'selector' }
      ])
      return r.applied === 1 && r.html.includes('>selector<')
    })(),
    'selector'
  )
  check(
    'setStyle: maps camelCase and merges into the style attribute',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        { op: 'setStyle', path: divPath as number[], prop: 'backgroundColor', value: '#fef3c7' },
        { op: 'setStyle', path: divPath as number[], prop: 'fontSize', value: '18px' }
      ])
      return (
        r.applied === 2 &&
        r.html.includes('background-color: #fef3c7') &&
        r.html.includes('font-size: 18px')
      )
    })(),
    'style merge'
  )
  check(
    'setStyle: empty value removes the declaration',
    (() => {
      const styled = applyWebVisualOps(sanitized.html, [
        { op: 'setStyle', path: divPath as number[], prop: 'color', value: 'red' }
      ]).html
      const removed = applyWebVisualOps(styled, [
        { op: 'setStyle', path: divPath as number[], prop: 'color', value: '' }
      ])
      return removed.applied === 1 && !removed.html.includes('color: red')
    })(),
    'remove style'
  )
  check(
    'insert: appends a text block under body with a returned path',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        {
          op: 'insert',
          parentPath: [0, 1],
          element: { tag: 'p', text: 'new <block>' }
        }
      ])
      return (
        r.applied === 1 &&
        Array.isArray(r.paths[0]) &&
        r.html.includes('&lt;block&gt;') &&
        r.html.includes('<p>new &lt;block&gt;</p>')
      )
    })(),
    'insert p'
  )
  check(
    'insert: lands inside the hit-tested nested div',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        {
          op: 'insert',
          parentPath: divPath as number[],
          element: { tag: 'div', text: 'nested', style: { padding: '4px' } }
        }
      ])
      return (
        r.applied === 1 &&
        !!r.paths[0] &&
        r.paths[0][0] === 0 &&
        r.paths[0][1] === 1 &&
        r.paths[0][2] === 0 &&
        r.paths[0].length === 4 &&
        r.html.includes('padding: 4px')
      )
    })(),
    'nested insert'
  )
  check(
    'insert: rejects iframe/script/object tags',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        { op: 'insert', parentPath: [0, 1], element: { tag: 'iframe' } },
        { op: 'insert', parentPath: [0, 1], element: { tag: 'script', text: 'alert(1)' } },
        { op: 'insert', parentPath: [0, 1], element: { tag: 'object' } }
      ])
      return r.applied === 0 && r.rejected.length === 3
    })(),
    'blocked insert tags'
  )
  check(
    'insert: rejects javascript: attributes',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        {
          op: 'insert',
          parentPath: [0, 1],
          element: { tag: 'a', text: 'x', attrs: { href: 'javascript:alert(1)' } }
        }
      ])
      return r.applied === 0 && r.rejected.length === 1
    })(),
    'blocked attr URL'
  )
  check(
    'remove: deletes a nested element but protects body',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [{ op: 'remove', path: pPath as number[] }])
      const body = applyWebVisualOps(sanitized.html, [{ op: 'remove', path: [0, 1] }])
      return r.applied === 1 && !r.html.includes('<p>world</p>') && body.applied === 0
    })(),
    'remove nested / body'
  )
  check(
    'move: reorders siblings and returns the new path',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        { op: 'move', path: pPath as number[], parentPath: divPath as number[], index: 0 }
      ])
      const label = r.html.indexOf('id="label"')
      const paragraph = r.html.indexOf('<p>world</p>')
      return r.applied === 1 && paragraph >= 0 && label >= 0 && paragraph < label
    })(),
    'move p before span'
  )
  check(
    'invalid/unsafe selectors and paths do not throw',
    (() => {
      const r = applyWebVisualOps(sanitized.html, [
        { op: 'setStyle', selector: 'div:not(', prop: 'color', value: 'red' },
        { op: 'setText', path: [0, 1, 99, 0], value: 'x' },
        { op: 'unknown' },
        { op: 'setStyle', path: [0, 1], prop: 'position', value: 'fixed; background: red' }
      ])
      return r.applied === 0 && r.rejected.length === 4
    })(),
    'rejections'
  )
  check(
    'idempotency/order: repeated setText and style+text pipeline are stable',
    (() => {
      const once = applyWebVisualOps(sanitized.html, [
        { op: 'setText', path: spanPath as number[], value: 'same' }
      ])
      const twice = applyWebVisualOps(once.html, [
        { op: 'setText', path: spanPath as number[], value: 'same' }
      ])
      const combined = applyWebVisualOps(sanitized.html, [
        { op: 'setStyle', path: divPath as number[], prop: 'color', value: '#111' },
        { op: 'setText', path: spanPath as number[], value: 'ordered' }
      ])
      return (
        once.html === twice.html &&
        combined.applied === 2 &&
        combined.html.includes('color: #111') &&
        combined.html.includes('>ordered<')
      )
    })(),
    'idempotent'
  )
  check(
    'agent wrapper and renderer use the same applyWebVisualOps output',
    (() => {
      const ops: WebVisualOp[] = [
        { op: 'setText', path: spanPath as number[], value: 'agent' },
        { op: 'setStyle', path: divPath as number[], prop: 'backgroundColor', value: '#fff' }
      ]
      const renderer = applyWebVisualOps(sanitized.html, ops)
      const agent = applyAgentWebOps(sanitized.html, ops)
      return renderer.html === agent.html && renderer.applied === agent.applied
    })(),
    'same function'
  )
  check(
    'url/selector helpers reject dangerous values',
    !isSafeUrl('javascript:alert(1)') &&
      !isSafeUrl('data:text/html,<b>x</b>') &&
      isSafeUrl('https://example.com') &&
      isSafeUrl('#anchor') &&
      isSafeUrl('data:image/png;base64,AAA', { allowDataImage: true }) &&
      !isSafeSelector('div:not(') &&
      isSafeSelector('#card .label')
  , 'helpers'
  )

  const pass = results.filter((item) => item.pass).length
  const summary: WebEditTestSummary = {
    pass,
    total: results.length,
    failed: results.length - pass,
    results
  }
  return Object.assign(results, summary)
}
