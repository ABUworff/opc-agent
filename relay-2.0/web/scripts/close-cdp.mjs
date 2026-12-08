const url = process.argv[2]
if (!url) { console.error('usage: node close-cdp.mjs <ws-url>'); process.exit(2) }
const ws = new WebSocket(url)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('open failed')) })
ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
await new Promise((res) => setTimeout(res, 600))
console.log('browser close requested')
process.exit(0)
