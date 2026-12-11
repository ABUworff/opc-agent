const http = require('http'), fs = require('fs'), path = require('path');
const root = './app/design/demos';
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
http.createServer((q, s) => {
  let p = decodeURIComponent(q.url.split('?')[0]);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(root, p);
  fs.readFile(f, (e, d) => {
    if (e) { s.writeHead(404); s.end('not found'); return; }
    s.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
    s.end(d);
  });
}).listen(4599, '127.0.0.1', () => console.log('serving 4599'));
