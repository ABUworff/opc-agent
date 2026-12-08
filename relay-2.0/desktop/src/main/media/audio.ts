import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runFfmpeg } from './ffmpeg'

/**
 * B7.5 / B7.6：音频。
 * - audio.synth：纯 Node PCM 合成（确定性，不联网）
 * - audio.tts：edge-tts（需联网 + 外部服务）；引擎不可用时如实回 NOT_AVAILABLE
 *
 * 逐词时间轴：edge-tts CLI 的 --write-subtitles 只写句级 SRT（且时间戳用逗号），
 * 拿不到词边界。这里改为跑一个临时 Python helper，直接调
 * `Communicate(..., boundary="WordBoundary").stream()`，逐行读 WordBoundary 的
 * offset/duration（100ns 单位）。拿不到就返回空数组 + detail，绝不按字数均分。
 */

const SAMPLE_RATE = 44_100

/** edge-tts 的 WordBoundary offset/duration 以 100ns 为单位 */
const TTS_TICKS_PER_SECOND = 10_000_000

/** edge-tts 固定输出 audio-24khz-48kbitrate-mono-mp3（48kbps CBR） */
const TTS_MP3_BITS_PER_SECOND = 48_000

type Preset = 'ding' | 'whoosh' | 'pad'

export type TtsWord = { w: string; s: number; e: number }

/** 探测到的可执行入口：cmd 是 Python 解释器（helper=true）或 edge-tts CLI（helper=false） */
export type TtsRunner = { cmd: string; helper: boolean }

export type TtsProbe = { available: boolean; detail: string; runner?: TtsRunner }

const round3 = (n: number): number => Number(n.toFixed(3))

/** 按 edge-tts 固定 48kbps CBR 码率，从 MP3 字节数估算真实时长（分段拼接 offset 用） */
export function estimateMp3Seconds(bytes: number): number {
  return Math.max(0, bytes) * 8 / TTS_MP3_BITS_PER_SECOND
}

/** Float32 [-1,1] → 16-bit PCM WAV */
export function encodeWav(samples: Float32Array, sampleRate = SAMPLE_RATE): Buffer {
  const bytes = samples.length * 2
  const buf = Buffer.alloc(44 + bytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + bytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(bytes, 40)
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]))
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2)
  }
  return buf
}

/** 三个预设：ding（提示音）/ whoosh（转场）/ pad（氛围垫） */
export function synthPreset(preset: Preset, seconds = 1.2): { buffer: Buffer; seconds: number } {
  const n = Math.max(1, Math.round(seconds * SAMPLE_RATE))
  const out = new Float32Array(n)
  const decay = (i: number, tau: number): number => Math.exp(-i / (tau * SAMPLE_RATE))
  if (preset === 'ding') {
    for (let i = 0; i < n; i += 1) {
      const t = i / SAMPLE_RATE
      out[i] = 0.5 * decay(i, 0.35) * (Math.sin(2 * Math.PI * 880 * t) + 0.42 * Math.sin(2 * Math.PI * 1760 * t))
    }
  } else if (preset === 'whoosh') {
    let lp = 0
    for (let i = 0; i < n; i += 1) {
      const t = i / SAMPLE_RATE
      const env = Math.sin((Math.PI * Math.min(1, t / seconds)) ** 1.4)
      const noise = Math.sin(i * 12.9898 + Math.sin(i * 0.017) * 43758.5453) // 确定性伪噪声
      lp = lp * 0.92 + noise * 0.08
      out[i] = 0.35 * env * (lp + 0.2 * Math.sin(2 * Math.PI * (180 + 900 * (t / seconds)) * t))
    }
  } else {
    const chord = [220, 277.18, 329.63]
    for (let i = 0; i < n; i += 1) {
      const t = i / SAMPLE_RATE
      const attack = Math.min(1, t / 0.25)
      const release = Math.min(1, (seconds - t) / 0.4)
      const env = Math.max(0, Math.min(attack, release)) * 0.22
      out[i] = env * chord.reduce((s, f) => s + Math.sin(2 * Math.PI * f * t), 0)
    }
  }
  const buffer = encodeWav(out)
  return { buffer, seconds }
}

export type TtsResult = {
  ok: boolean
  available: boolean
  detail?: string
  mp3?: Buffer
  words?: TtsWord[]
  segments?: number
  /** 音频真实时长（秒，按 48kbps CBR 字节数估算）；words 均落在此范围内 */
  duration?: number
}

export function splitTtsText(text: string, maxChars = 3000): string[] {
  const out: string[] = []
  let rest = text.trim()
  while (rest.length > maxChars) {
    const head = rest.slice(0, maxChars + 1)
    const punctuation = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'), head.lastIndexOf('\n'))
    const space = head.lastIndexOf(' ')
    const cut = punctuation >= Math.floor(maxChars * 0.6) ? punctuation + 1 : space >= Math.floor(maxChars * 0.6) ? space : maxChars
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) out.push(rest)
  return out
}

/**
 * Python helper：直接请求 WordBoundary，音频写文件、词边界逐行 JSON 到 stdout。
 * 用 ensure_ascii 默认值输出，避免 Windows 控制台编码把非 ASCII 词写成 GBK；
 * 读取文本/写 stdout 都显式 UTF-8。
 */
export const WORD_BOUNDARY_HELPER = `import asyncio, json, sys
import edge_tts

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")

async def main():
    text_path, media_path, voice, rate = sys.argv[1:5]
    with open(text_path, "r", encoding="utf-8") as fh:
        text = fh.read()
    communicate = edge_tts.Communicate(text, voice, rate=rate, boundary="WordBoundary")
    with open(media_path, "wb") as audio:
        async for chunk in communicate.stream():
            kind = chunk.get("type")
            if kind == "audio":
                audio.write(chunk["data"])
            elif kind == "WordBoundary":
                print(json.dumps({"w": chunk["text"], "o": chunk["offset"], "d": chunk["duration"]}), flush=True)
    print(json.dumps({"done": True}), flush=True)

try:
    asyncio.run(main())
except Exception as exc:
    print("EDGE_TTS_ERROR: %s" % (exc,), file=sys.stderr, flush=True)
    sys.exit(1)
`

type ExecCapture = { ok: boolean; stdout: string; stderr: string }

const execCapture = (cmd: string, args: string[], timeout: number): Promise<ExecCapture> =>
  new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
        (err, stdout, stderr) => {
          resolve({ ok: !err, stdout: stdout ?? '', stderr: stderr ?? '' })
        }
      )
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: (err as Error)?.message ?? String(err) })
    }
  })

const shortError = (stderr: string): string => stderr.replace(/\s+/g, ' ').trim().slice(-240)

/** 探测 edge-tts（优先 Python 模块，词边界 helper 需要 Python），不联网时也算不可用 */
export async function detectTts(): Promise<TtsProbe> {
  for (const cmd of ['python', 'py']) {
    const res = await execCapture(cmd, ['-m', 'edge_tts', '--version'], 8000)
    if (res.ok) return { available: true, detail: `${cmd} -m edge_tts 可用`, runner: { cmd, helper: true } }
  }
  const cli = await execCapture('edge-tts', ['--version'], 8000)
  if (cli.ok) return { available: true, detail: 'edge-tts CLI 可用（无 Python 解释器，只出句级字幕）', runner: { cmd: 'edge-tts', helper: false } }
  return { available: false, detail: '未安装 edge-tts（需要 Python 包并联网）；本轮不伪造语音' }
}

/** 解析 helper 的 JSONL：{w,o,d}；畸形/空/倒序条目直接丢弃，不生成任何替代词 */
export function parseWordBoundaryLines(stdout: string): TtsWord[] {
  const out: TtsWord[] = []
  let prevEnd = 0
  let prevStart = -1
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const rec = parsed as Record<string, unknown>
    if (rec.done === true) continue
    const w = typeof rec.w === 'string' ? rec.w.replace(/[\u0000-\u001f\u007f]/g, '').trim() : ''
    const o = typeof rec.o === 'number' ? rec.o : Number.NaN
    const d = typeof rec.d === 'number' ? rec.d : Number.NaN
    if (!w || !Number.isFinite(o) || !Number.isFinite(d) || o < 0 || d <= 0) continue
    const s = o / TTS_TICKS_PER_SECOND
    const e = (o + d) / TTS_TICKS_PER_SECOND
    if (!(e > s)) continue
    // 真实服务应严格递增；出现重叠/倒序说明该条不可信，丢弃而不是"修正"成别的词
    if (s + 1e-6 < prevEnd || s <= prevStart) continue
    out.push({ w, s: round3(s), e: round3(e) })
    prevEnd = e
    prevStart = s
  }
  return out
}

/** 解析 SRT/VTT 时间戳（句级字幕，CLI 降级路径用；不写入 words，避免把整句当逐词） */
export function parseSubtitleCues(text: string): TtsWord[] {
  const out: TtsWord[] = []
  const toSec = (hms: string, ms: string): number => {
    const [h, m, s] = hms.split(':').map(Number)
    return h * 3600 + m * 60 + s + Number(ms.padEnd(3, '0').slice(0, 3)) / 1000
  }
  for (const block of text.split(/\r?\n\r?\n/)) {
    const m = /(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)\s*\n([\s\S]+)/.exec(block)
    if (!m) continue
    const s = toSec(`${m[1]}:${m[2]}:${m[3]}`, m[4])
    const e = toSec(`${m[5]}:${m[6]}:${m[7]}`, m[8])
    const w = m[9].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    if (!w || !(e > s)) continue
    out.push({ w, s: round3(s), e: round3(e) })
  }
  return out
}

/** 把词边界裁剪进该段真实音频时长，保证不越界（真实数据本来就在范围内，这里只兜底） */
const clampWords = (words: TtsWord[], maxSeconds: number): TtsWord[] =>
  words
    .filter((word) => word.s < maxSeconds)
    .map((word) => ({ w: word.w, s: word.s, e: round3(Math.min(word.e, maxSeconds)) }))
    .filter((word) => word.e > word.s)

/** 调 edge-tts 合成；逐词时间轴来自 WordBoundary 流，拿不到就 words=[] + detail */
export async function synthesizeTts(text: string, voice: string, rate = '+0%'): Promise<TtsResult> {
  const probe = await detectTts()
  if (!probe.available || !probe.runner) return { ok: false, available: false, detail: probe.detail }
  const parts = splitTtsText(text)
  if (!parts.length) return { ok: false, available: true, detail: '文稿为空' }
  const runner = probe.runner
  const dir = mkdtempSync(join(tmpdir(), 'relay-tts-'))
  try {
    const helper = join(dir, 'edge_word_boundary.py')
    writeFileSync(helper, WORD_BOUNDARY_HELPER, 'utf8')
    const clips: { path: string; bytes: number; words: TtsWord[] }[] = []
    const troubles: string[] = []
    for (const [index, part] of parts.entries()) {
      const txt = join(dir, `text-${index}.txt`)
      const mp3 = join(dir, `out-${index}.mp3`)
      writeFileSync(txt, part, 'utf8')
      const label = `第 ${index + 1} 段`
      if (!runner.helper) {
        // 只有 CLI（没有 Python 解释器）时退化为句级字幕：只保留音频，不伪造逐词
        const srt = join(dir, `out-${index}.srt`)
        const args = ['--file', txt, '--write-media', mp3, '--write-subtitles', srt, '--voice', voice, `--rate=${rate}`]
        const res = await execCapture(runner.cmd, args, 120_000)
        if (!res.ok) {
          return { ok: false, available: true, detail: `${label} edge-tts 调用失败（可能无网络）：${shortError(res.stderr)}` }
        }
        if (!existsSync(mp3)) return { ok: false, available: true, detail: `${label} edge-tts 没有产出音频` }
        const cues = existsSync(srt) ? parseSubtitleCues(readFileSync(srt, 'utf8')) : []
        troubles.push(`${label}：CLI 模式只有句级字幕（${cues.length} 条），未取得逐词时间轴`)
        clips.push({ path: mp3, bytes: statSync(mp3).size, words: [] })
      } else {
        const res = await execCapture(runner.cmd, [helper, txt, mp3, voice, rate], 120_000)
        if (!res.ok) {
          return { ok: false, available: true, detail: `${label} edge-tts 调用失败（可能无网络）：${shortError(res.stderr)}` }
        }
        if (!existsSync(mp3)) return { ok: false, available: true, detail: `${label} edge-tts 没有产出音频` }
        const bytes = statSync(mp3).size
        const parsed = parseWordBoundaryLines(res.stdout)
        const words = clampWords(parsed, estimateMp3Seconds(bytes))
        if (!parsed.length) troubles.push(`${label}：服务未返回 WordBoundary（只有音频）`)
        clips.push({ path: mp3, bytes, words })
      }
    }
    const totalBytes = clips.reduce((sum, clip) => sum + clip.bytes, 0)
    const duration = round3(estimateMp3Seconds(totalBytes))
    let offset = 0
    const words: TtsWord[] = []
    for (const clip of clips) {
      for (const word of clip.words) {
        words.push({ w: word.w, s: round3(word.s + offset), e: round3(word.e + offset) })
      }
      offset = round3(offset + estimateMp3Seconds(clip.bytes))
    }
    const detail = troubles.length ? troubles.join('；') : undefined
    if (clips.length === 1) {
      return { ok: true, available: true, mp3: readFileSync(clips[0].path), words, segments: 1, duration, detail }
    }
    const output = join(dir, 'out.mp3')
    const list = join(dir, 'concat.txt')
    writeFileSync(list, clips.map((clip) => `file '${clip.path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf8')
    const merged = await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', output])
    if (!merged.ok || !existsSync(output)) {
      return { ok: false, available: true, detail: `语音分段合并失败：${merged.stderr.slice(-300)}` }
    }
    return {
      ok: true,
      available: true,
      mp3: readFileSync(output),
      words,
      segments: clips.length,
      duration: round3(estimateMp3Seconds(statSync(output).size)),
      detail
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不影响合成结果
    }
  }
}
