const APP = process.argv[2] || 'http://127.0.0.1:4173/'
const CDP = 'http://127.0.0.1:' + (process.argv[3] || '9225')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const list = await (await fetch(CDP + '/json/list')).json()
const page = list.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')) })
let id = 0
const pending = new Map()
const exceptions = []
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result) }
  else if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)
}
const send = (method, params = {}) => new Promise((resolve, reject) => { const mid = ++id; pending.set(mid, { resolve, reject }); ws.send(JSON.stringify({ id: mid, method, params })) })
const evaluate = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.value
await send('Runtime.enable')
await send('Page.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `(() => {
    const real = window.fetch.bind(window)
    const fixture = { ok: true, chain: 'office', server: null, files: { files: [{ id: 'demo-1', name: 'demo.docx', version: 'v3', size: 2048, updated_at: 1730000000 }] } }
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || ''
      if (url.indexOf('/api/office/files') >= 0) return Promise.resolve(new Response(JSON.stringify(fixture), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      return real(input, init)
    }
  })()`
})
await send('Page.navigate', { url: APP })
await sleep(1200)
const clicked = await evaluate("(() => { const b = [...document.querySelectorAll('nav.tabs button')].find(x => x.textContent.trim() === 'Office'); if (!b) return false; b.click(); return true })()")
await sleep(1500)
const fileName = await evaluate("(document.querySelector('.file-name') || {}).textContent || null")
await sleep(4500)
const text = String(await evaluate('document.body.innerText'))
console.log(JSON.stringify({ clicked, fileName, hasFallback: text.includes('需部署 ONLYOFFICE'), snippet: text.slice(0, 900), exceptions }, null, 2))
ws.close()
