// Headless smoke test for the built Relay web UI (no external deps).
const APP = process.argv[2] || 'http://127.0.0.1:4173/'
const CDP = 'http://127.0.0.1:' + (process.argv[3] || '9223')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  let targets = []
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(CDP + '/json/list')
      targets = await res.json()
      if (targets.some((t) => t.type === 'page')) break
    } catch {}
    await sleep(200)
  }
  const page = targets.find((t) => t.type === 'page')
  if (!page) throw new Error('no page target: ' + JSON.stringify(targets))
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('ws error')) })
  let id = 0
  const pending = new Map()
  const exceptions = []
  const consoleErrors = []
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    } else if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text)
    } else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '))
    }
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id
    pending.set(mid, { resolve, reject })
    ws.send(JSON.stringify({ id: mid, method, params }))
  })
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    return res.result?.value
  }
  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.navigate', { url: APP })
  await sleep(1800)
  const body1 = await evaluate('document.body.innerText')
  const tabs = await evaluate("[...document.querySelectorAll('nav.tabs button')].map(b => b.textContent.trim())")
  const results = { tabs, body: String(body1).slice(0, 600) }
  for (const label of ['Office', 'Context', 'CU']) {
    const clicked = await evaluate(`(() => { const b = [...document.querySelectorAll('nav.tabs button')].find(x => x.textContent.trim() === '${label}'); if (!b) return false; b.click(); return true })()`)
    await sleep(1200)
    results[label] = { clicked, text: String(await evaluate('document.body.innerText')).slice(0, 700) }
  }
  results.exceptions = exceptions
  results.consoleErrors = consoleErrors
  console.log(JSON.stringify(results, null, 2))
  ws.close()
}

main().catch((err) => { console.error('SMOKE FAILED:', err); process.exit(1) })
