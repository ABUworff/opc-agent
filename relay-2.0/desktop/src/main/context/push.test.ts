import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContextLayer } from './layer'
import {
  PUSH_CAPS,
  compile,
  cpLen,
  fold,
  shortDigest,
  type StepEvent,
  type WorkingSet
} from './push'

/**
 * §11.1 的 8 条单测。
 * 当前环境没有 vitest（npm 不可用），按施工单允许的退化方式写成「纯函数 + 自检脚本」：
 * 直接用 node 运行，失败以非零码退出。
 */

let passed = 0
let failed = 0

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed += 1
    console.log(`PASS ${name}`)
  } else {
    failed += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const baseWs = (over: Partial<WorkingSet> = {}): WorkingSet => ({
  goal: '',
  status: '',
  notes: [],
  pending: [],
  done: [],
  decisions: [],
  steps: [],
  observation: '',
  observationDigest: null,
  archivePath: 'context/archive/T-main.jsonl',
  archiveCount: 0,
  lastObservationDigest: null,
  ...over
})

const mkStep = (id: number, over: Partial<StepEvent> = {}): StepEvent => ({
  id,
  at: 1_700_000_000_000 + id * 1000,
  tool: 'write',
  args: {},
  rationale: `第 ${id} 步`,
  ok: true,
  observation: `观察 ${id}`,
  digest: shortDigest(`观察 ${id}`),
  chars: cpLen(`观察 ${id}`),
  ...over
})

function sectionLines(text: string, title: string): string[] {
  const lines = text.split('\n')
  const start = lines.findIndex((l) => l.startsWith(`【${title}`))
  if (start < 0) return []
  const out: string[] = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('【')) break
    out.push(lines[i])
  }
  return out
}

/* 1. 空工作集：9 个分区标题齐全，chars <= 3200 */
{
  const snap = compile(baseWs())
  const titles = ['目标', '状态', '工作笔记', '待解决', '已完成', '关键决策', '当前观测', '最近步骤', '归档']
  const missing = titles.filter((t) => !snap.text.includes(`【${t}`))
  check('1 空工作集含 9 个分区标题', missing.length === 0, missing.join(','))
  check('1 空工作集 chars <= 3200', snap.chars <= PUSH_CAPS.total, `chars=${snap.chars}`)
}

/* 2. 20 条步骤：折叠到 12 条，done 出现 #1…#8，injectedIds 不含被折叠 id */
{
  const steps = Array.from({ length: 20 }, (_, i) => mkStep(i + 1))
  const folded = fold(baseWs({ steps, archiveCount: 20 }), 12)
  const snap = compile(folded)
  check('2 workingSet.steps.length === 12', folded.steps.length === 12, `got ${folded.steps.length}`)
  const foldedIds = [1, 2, 3, 4, 5, 6, 7, 8]
  const missing = foldedIds.filter((id) => !folded.done.some((d) => d.startsWith(`#${id} `)))
  check('2 done 里出现 #1…#8 折叠行', missing.length === 0, missing.join(','))
  check('2 injectedIds 不含被折叠 id', foldedIds.every((id) => !snap.injectedIds.includes(id)), snap.injectedIds.join(','))
}

/* 3. 同一 observation 连续两轮：第二轮只留一行且明显变短 */
{
  const observation = '观测正文'.repeat(175)
  const digest = shortDigest(observation)
  const first = compile(baseWs({ observation, observationDigest: digest, lastObservationDigest: null }))
  const second = compile(baseWs({ observation, observationDigest: digest, lastObservationDigest: digest }))
  check('3 第二轮当前观测折叠为一行', second.text.includes('（与上一轮相同'), '')
  check('3 第二轮比第一轮少 >= 400 字', first.chars - second.chars >= 400, `${first.chars} vs ${second.chars}`)
}

/* 4. 决策 12 条：只输出最新 8 条，顺序从旧到新 */
{
  const decisions = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1,
    text: `决策${i + 1}`,
    rationale: `理由${i + 1}`
  }))
  const snap = compile(baseWs({ decisions }))
  const rows = sectionLines(snap.text, '关键决策').filter((l) => l.startsWith('- #'))
  check('4 关键决策只输出 8 条', rows.length === 8, `got ${rows.length}`)
  check('4 取最新 8 条且从旧到新', rows[0]?.startsWith('- #5 ') === true && rows[7]?.startsWith('- #12 ') === true, rows.map((r) => r.slice(0, 4)).join('|'))
}

/* 5. 超长 note（500 字 emoji + 中文）：按码点截到 <=120 且没有替换符 */
{
  const long = '😀中'.repeat(250)
  const snap = compile(baseWs({ notes: [long] }))
  const row = sectionLines(snap.text, '工作笔记').find((l) => l.startsWith('- ')) ?? ''
  const body = row.slice(2)
  check('5 note 按码点截断 <= 120', cpLen(body) <= PUSH_CAPS.note, `got ${cpLen(body)}`)
  check('5 不出现半个代理对', !snap.text.includes('\uFFFD'), '')
}

/* 6. compile 纯函数：同输入两次 digest 相同，Date.now 不影响输出 */
{
  const ws = baseWs({
    goal: '建 3 张卡并连线',
    observation: '【页面】title=x\n【画布】空',
    observationDigest: shortDigest('【页面】title=x\n【画布】空')
  })
  const a = compile(ws)
  const b = compile(ws)
  const realNow = Date.now
  Date.now = () => 42
  const c = compile(ws)
  Date.now = realNow
  check('6 同输入 digest 稳定', a.digest === b.digest && a.digest === c.digest, `${a.digest}/${b.digest}/${c.digest}`)
}

/* 7. Layer.recordStep：id 从 1 单调；archive 行数 = 调用次数；超 500 保留最近 500 */
{
  const dir = mkdtempSync(join(tmpdir(), 'relay-ctx-'))
  const layer = new ContextLayer(dir, dir)
  let firstId = 0
  let lastId = 0
  for (let i = 1; i <= 501; i += 1) {
    const rec = layer.recordStep({ tool: 'write', args: {}, rationale: `r${i}`, ok: true, observation: `x${i}` })
    if (i === 1) firstId = rec.step.id
    lastId = rec.step.id
  }
  const archive = join(dir, 'context', 'archive', 'T-main.jsonl')
  const rows = readFileSync(archive, 'utf8').split('\n').filter(Boolean)
  const last = JSON.parse(rows[rows.length - 1]) as { id: number }
  check('7 id 从 1 单调递增', firstId === 1 && lastId === 501, `${firstId}..${lastId}`)
  check('7 archive 超 500 行后仍为 500 行', rows.length === 500, `got ${rows.length}`)
  check('7 最后一行 id 最大', last.id === 501, `got ${last.id}`)
  rmSync(dir, { recursive: true, force: true })
}

/* 8. context.read：push 下 latest.md 返回 ALREADY_INJECTED；force 给正文；pull 永不返回 */
{
  const dir = mkdtempSync(join(tmpdir(), 'relay-ctx-'))
  const push = new ContextLayer(dir, dir, { mode: 'push' })
  push.ensure()
  push.setGoal('g')
  push.recordStep({ tool: 'write', args: {}, rationale: 'r', ok: true, observation: '正文' })
  const snap = push.compileCurrent('T-main')
  push.writeLatest(1, snap.text)
  const blocked = push.read('context/latest.md')
  const forced = push.read('context/latest.md', undefined, { force: true })
  check('8 push 读 latest.md 返回 ALREADY_INJECTED', blocked.code === 'ALREADY_INJECTED' && blocked.ok === false, JSON.stringify(blocked.code))
  check('8 force:true 返回正文', forced.ok === true && forced.text.includes('# 当前观测 v1'), '')

  const pullDir = mkdtempSync(join(tmpdir(), 'relay-ctx-'))
  const pull = new ContextLayer(pullDir, pullDir, { mode: 'pull' })
  pull.ensure()
  pull.writeObservation(1, '【页面】title=x')
  const first = pull.read('context/latest.md')
  const second = pull.read('context/latest.md')
  check('8 pull 模式永不返回 ALREADY_INJECTED', first.ok && second.ok && !first.code && !second.code, `${first.code}/${second.code}`)
  rmSync(dir, { recursive: true, force: true })
  rmSync(pullDir, { recursive: true, force: true })
}

console.log(`\n${passed}/${passed + failed} passed`)
if (failed > 0) process.exit(1)
