import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Entry = { name: string; data: Buffer }

let CRC_TABLE: Uint32Array | null = null
function crc32(buf: Buffer): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256)
    for (let i = 0; i < 256; i += 1) {
      let c = i
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[i] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** 最小 ZIP（store，不压缩）：避免为证据包 / 模板包 / 插件包引入额外依赖 */
export function zipBuffer(entries: Entry[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const crc = crc32(e.data) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(e.data.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, e.data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(e.data.length, 20)
    central.writeUInt32LE(e.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + e.data.length
  }
  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBuf, end])
}

const README = `Relay 证据包
============

events.json        事件账本（全部 op.applied / op.rejected / task.* / llm.call / bash.run）
verdict.json       判定结果与 criteria（agent-finished / objective-output / recovered /
                   handoff-effective / handoff-progress / canvas-authored / multitask-parallel）
packet.json        最近一次交接包（PromotePacket）
context.jsonl      模型每轮看到与想到的内容（observation / decision / result / handoff）
heartbeat.csv      接管期 50ms 心跳采样（H#9：最大间隔 < 120ms）
canvas.json        画布节点与连线（含 author = user | agent:<taskId>）
screenshots/       接管、指针、画布等关键帧
handoff.json       交接包序列

对应关系：
- H#7 一次且仅一次消费交接包 → verdict.handoff-effective + events 中 promote.consumed == 1
- H#9 真并行/心跳      → heartbeat.csv + verdict.multitask-parallel
- N.1 可验证产出       → verdict.objective-output + events 中 block.commit / files.write

说明：本包由 Relay 内置 evidence.bundle 生成，可直接作为竞赛/答辩材料。
`

export type EvidenceInput = {
  dir: string
  events: unknown
  verdict: unknown
  packet: unknown
  canvas: unknown
  contextFile: string
  handoffFile: string
  heartbeat: { at: number; gap: number }[]
  screenshotsDir: string
  /** 设计过程 / 模板参照 / 前后对比等额外条目 */
  extras?: { name: string; data: string }[]
}

export function buildEvidenceBundle(input: EvidenceInput): { file: string; entries: string[] } {
  mkdirSync(input.dir, { recursive: true })
  const entries: Entry[] = []
  const add = (name: string, data: string): void => {
    entries.push({ name, data: Buffer.from(data, 'utf8') })
  }
  add('events.json', JSON.stringify(input.events, null, 2))
  add('verdict.json', JSON.stringify(input.verdict, null, 2))
  add('packet.json', JSON.stringify(input.packet, null, 2))
  add('canvas.json', JSON.stringify(input.canvas, null, 2))
  add('README.txt', README)
  add(
    'heartbeat.csv',
    ['at,gapMs', ...input.heartbeat.map((h) => `${h.at},${h.gap}`)].join('\n') + '\n'
  )
  try {
    if (existsSync(input.contextFile)) entries.push({ name: 'context.jsonl', data: readFileSync(input.contextFile) })
    if (existsSync(input.handoffFile)) entries.push({ name: 'handoff.json', data: readFileSync(input.handoffFile) })
  } catch {
    // 缺文件不阻断
  }
  if (existsSync(input.screenshotsDir)) {
    for (const f of readdirSync(input.screenshotsDir)) {
      if (!/\.(png|jpg|jpeg|webp)$/i.test(f)) continue
      try {
        entries.push({ name: `screenshots/${f}`, data: readFileSync(join(input.screenshotsDir, f)) })
      } catch {
        // 忽略坏文件
      }
    }
  }
  for (const e of input.extras ?? []) add(e.name, e.data)
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
  const file = join(input.dir, `Relay-evidence-${stamp}.zip`)
  writeFileSync(file, zipBuffer(entries))
  return { file, entries: entries.map((e) => e.name) }
}

const DEMO_SCRIPTS: { name: string; title: string; lines: string[] }[] = [
  {
    name: '01-handoff.md',
    title: '第一段 · 接管换手（15–30s）',
    lines: [
      '0s  输入目标："整理竞品团队版定价，写成简报"',
      '3s  Agent 打开页面、输入查询、开始抽取定价表',
      '8s  用户点「我来接管」，浏览器底部胶囊变为「你正在接管浏览器」',
      '10s 用户筛选 Enterprise；画布上 Agent 继续写文档、建来源卡（不抢浏览器）',
      '16s 用户点「交还 Agent」；交接包出现，Agent 带着用户筛选结果继续',
      '22s 账本显示 promote.consumed=1、task.suspend / task.resume 各一条'
    ]
  },
  {
    name: '02-parallel.md',
    title: '第二段 · 并行不被覆盖（15–30s）',
    lines: [
      '0s  主任务与侧线任务同时启动（T-main / T-side-1）',
      '4s  两条泳道出现交错的 op.applied，画布同时出现两套卡片',
      '9s  用户拖动其中一张卡；另一条任务继续写自己的块，互不覆盖',
      '14s 心跳条保持绿色，最大间隔 < 120ms',
      '20s 账本按 taskId 过滤，能看到两条任务各自的完整轨迹'
    ]
  },
  {
    name: '03-canvas.md',
    title: '第三段 · Agent 自己建卡连线（15–30s）',
    lines: [
      '0s  目标："读 3 个竞品页，写简报"',
      '5s  Agent 新建「竞品 A 定价」来源卡，并写入抽取结果',
      '10s 新建「竞品 B 定价」卡，再建一条「对比」连线',
      '15s 新建「结论卡」，虚拟指针依次落在这些卡上',
      '22s 结束时画布留下完整工作痕迹，每张卡标注 author=agent:T-main'
    ]
  }
]

const SRT = (title: string, lines: string[]): string =>
  lines
    .map((l, i) => {
      const [t, ...rest] = l.split(/\s+/)
      const sec = parseFloat(t.replace('s', '')) || i * 4
      const fmt = (n: number): string => {
        const s = Math.floor(n % 60)
        const m = Math.floor(n / 60)
        return `00:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},000`
      }
      return `${i + 1}\n${fmt(sec)} --> ${fmt(sec + 4)}\n${rest.join(' ')}\n`
    })
    .join('\n')

/** 生成 3 段演示脚本 + 字幕；MP4 需要外部录屏器，这里产出可直接开录的脚本与场景 */
export function writeDemoScripts(dir: string): { files: string[] } {
  mkdirSync(dir, { recursive: true })
  const files: string[] = []
  for (const d of DEMO_SCRIPTS) {
    const md = join(dir, d.name)
    writeFileSync(md, `# ${d.title}\n\n${d.lines.map((l) => `- ${l}`).join('\n')}\n`, 'utf8')
    files.push(md)
    const srt = join(dir, d.name.replace(/\.md$/, '.srt'))
    writeFileSync(srt, SRT(d.title, d.lines), 'utf8')
    files.push(srt)
  }
  const readme = join(dir, 'README.txt')
  writeFileSync(
    readme,
    '演示脚本说明\n\n直接按 md 里的时间轴操作并录屏即可；同名 .srt 可直接作为字幕导入。\n' +
      '本构建不内置录屏器，MP4 需要用系统/课题组录制工具按脚本录制。\n',
    'utf8'
  )
  files.push(readme)
  return { files }
}
