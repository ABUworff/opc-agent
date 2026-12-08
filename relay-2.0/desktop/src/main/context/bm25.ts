import { TOOL_CATALOG } from '../../shared/agent'

const K1 = 1.2
const B = 0.75

/**
 * 中文没有空格，整句会被切成一个长 token，查询「画布 卡片」就永远命不中。
 * 对连续 CJK 段额外产出二元组，索引侧与查询侧用同一套切分。
 */
const cjkBigrams = (seg: string): string[] =>
  seg.length < 2 ? [seg] : Array.from({ length: seg.length - 1 }, (_, i) => seg.slice(i, i + 2))

const tokenize = (s: string): string[] => {
  const raw = s
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  const out: string[] = []
  for (const tok of raw) {
    out.push(tok)
    if (/^[\u4e00-\u9fa5]+$/.test(tok)) out.push(...cjkBigrams(tok))
  }
  return out
}

type Doc = { name: string; desc: string; args: string; tokens: string[] }

const DOCS: Doc[] = TOOL_CATALOG.map((t) => ({
  name: t.name,
  desc: t.desc,
  args: t.args,
  tokens: tokenize(`${t.name} ${t.desc} ${t.args}`)
}))

const idf = new Map<string, number>()
const avgLen = DOCS.reduce((s, d) => s + d.tokens.length, 0) / Math.max(1, DOCS.length)
for (const d of DOCS) {
  for (const t of new Set(d.tokens)) idf.set(t, (idf.get(t) ?? 0) + 1)
}
for (const [t, df] of idf) idf.set(t, Math.log(1 + (DOCS.length - df + 0.5) / (df + 0.5)))

/** BM25 检索工具；零命中退回子串匹配，再没有就返回空 */
export function searchTools(query: string, limit = 5): { name: string; desc: string; score: number; fallback?: boolean }[] {
  const q = tokenize(query)
  if (!q.length) return []
  const scored = DOCS.map((d) => {
    let score = 0
    for (const t of q) {
      const tf = d.tokens.filter((x) => x === t || x.startsWith(t)).length
      if (!tf) continue
      const len = d.tokens.length
      score += (idf.get(t) ?? 0) * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * len) / avgLen)))
    }
    return { name: d.name, desc: d.desc, score }
  })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
  if (scored.length) return scored
  const lower = query.toLowerCase()
  return DOCS.filter((d) => d.name.toLowerCase().includes(lower) || d.desc.toLowerCase().includes(lower))
    .slice(0, limit)
    .map((d) => ({ name: d.name, desc: d.desc, score: 0, fallback: true }))
}
