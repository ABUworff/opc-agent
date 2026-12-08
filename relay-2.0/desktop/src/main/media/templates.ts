/**
 * B7.9：三个内置模板。模型从零写 renderAt(t) 极易出错，有模板改内容就能出片。
 * 全部是纯函数（只依赖 t），不含 Date.now / Math.random，保证确定性。
 */
export type MediaTemplate = 'chart' | 'whiteboard' | 'intro'

const safe = (s: string): string => s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] as string)

const page = (body: string, css: string, script: string): string => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0f1720;color:#e8eef5;
  font-family:"Microsoft YaHei",system-ui,sans-serif}
${css}
</style></head><body>${body}<script>${script}</script></body></html>`

export function buildTemplate(name: MediaTemplate, title: string, items: string[]): string {
  if (name === 'chart') {
    const data = items.length ? items : ['产品', '增长', '留存', '转化']
    const bars = data
      .map((d, i) => `<div class="col"><i id="b${i}"></i><span>${safe(d)}</span></div>`)
      .join('')
    // 柱高必须由数值决定。先前用 40+((i*17)%55) 是索引伪随机数，
    // 三根柱子接近等高，图表不反映数据——读图才发现。
    const nums = data.map((d) => {
      const m = String(d).match(/-?\d+(?:\.\d+)?/g)
      return m && m.length ? parseFloat(m[m.length - 1]) : NaN
    })
    const valid = nums.filter((n) => Number.isFinite(n))
    const max = valid.length ? Math.max(...valid.map((n) => Math.max(0, n)), 1) : 1
    const heights = nums.map((n) =>
      Number.isFinite(n) ? Math.round(22 + (70 * Math.max(0, n)) / max) : 55
    )
    const anim = data
      .map(
        (_d, i) =>
          `{const el=document.getElementById('b${i}');const p=Math.min(1,Math.max(0,(t-0.3-${i}*0.15)/0.8));el.style.height=(p*${heights[i]})+'%';}`
      )
      .join('')
    return page(
      `<h1 id="t">${safe(title)}</h1><div class="bars">${bars}</div>`,
      `h1{position:absolute;top:36px;left:48px;margin:0;font-size:40px;opacity:0}
       .bars{position:absolute;left:48px;right:48px;bottom:60px;height:55%;display:flex;gap:28px;align-items:flex-end}
       .col{flex:1;display:flex;flex-direction:column;align-items:center;gap:10px;height:100%;justify-content:flex-end}
       .col i{display:block;width:100%;border-radius:10px 10px 0 0;background:linear-gradient(180deg,#54d6a3,#1f8f6a);height:0}
       .col span{font-size:18px;color:#a9b8c6}`,
      `window.renderAt=(t)=>{document.querySelector('h1').style.opacity=String(Math.min(1,t/0.5));${anim}};`
    )
  }
  if (name === 'whiteboard') {
    const lines = items.length ? items : ['第一点：先说结论', '第二点：给出证据', '第三点：说明边界']
    const lis = lines.map((l, i) => `<li id="l${i}">${safe(l)}</li>`).join('')
    const anim = lines
      .map(
        (_l, i) =>
          `{const el=document.getElementById('l${i}');const p=Math.min(1,Math.max(0,(t-0.4-${i}*0.5)/0.5));el.style.opacity=String(p);el.style.transform='translateX('+(-12*(1-p))+'px)';}`
      )
      .join('')
    return page(
      `<h1 id="t">${safe(title)}</h1><ul>${lis}</ul>`,
      `body{background:#f7f5ee;color:#1f2937}
       h1{position:absolute;top:40px;left:56px;margin:0;font-size:38px;border-bottom:4px solid #1f8f6a;padding-bottom:8px;opacity:0;transform:translateY(8px)}
       ul{position:absolute;top:150px;left:64px;right:64px;margin:0;padding:0;list-style:none}
       li{font-size:28px;line-height:1.8;opacity:0;transform:translateX(-12px)}`,
      `window.renderAt=(t)=>{const h=document.querySelector('h1');const p0=Math.min(1,t/0.6);
       h.style.opacity=String(p0);h.style.transform='translateY('+(8*(1-p0))+'px)';${anim}};`
    )
  }
  return page(
    `<div class="wrap"><h1 id="t">${safe(title)}</h1><p id="s">${safe(items[0] ?? 'Relay · 代码即媒体')}</p></div>`,
    `.wrap{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px}
     body{background:radial-gradient(1200px 600px at 50% 40%,#17324a,#0b1218)}
     h1{margin:0;font-size:64px;letter-spacing:2px;opacity:0;transform:scale(0.92)}
     p{margin:0;font-size:20px;color:#8fa3b5;opacity:0}`,
    `window.renderAt=(t)=>{const p=Math.min(1,t/0.8);const h=document.querySelector('h1');
     h.style.opacity=String(p);h.style.transform='scale('+(0.92+0.08*p)+')';
     const sp=Math.min(1,Math.max(0,(t-0.6)/0.6));const s=document.querySelector('p');s.style.opacity=String(sp);};`
  )
}
