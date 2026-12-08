import type { TestResult } from './types'
import { estimateMp3Seconds, parseSubtitleCues, parseWordBoundaryLines, synthesizeTts, WORD_BOUNDARY_HELPER } from '../media/audio'

/**
 * 真实 edge-tts 7.3.1 返回的 WordBoundary 原文（2026-11-27 捕获，逐行 JSONL，CRLF，末行 done）。
 * 来源：media/audio.ts 内的 WORD_BOUNDARY_HELPER 直连云服务，voice=zh-CN-XiaoxiaoNeural。
 * 这不是手写时间轴——每个 offset/duration 都是 provider 原样返回的 100ns 计数。
 */
const EDGE_TTS_WORDBOUNDARY_JSONL =
  [
    '{"w": "\\u8fd9", "o": 1000000, "d": 1750000}',
    '{"w": "\\u662f", "o": 2750000, "d": 1250000}',
    '{"w": "\\u4e00\\u4e2a", "o": 4125000, "d": 2500000}',
    '{"w": "\\u771f\\u5b9e", "o": 6875000, "d": 4000000}',
    '{"w": "\\u7684", "o": 10875000, "d": 1125000}',
    '{"w": "\\u8bed\\u97f3", "o": 12250000, "d": 3000000}',
    '{"w": "\\u65f6\\u95f4", "o": 15375000, "d": 3750000}',
    '{"w": "\\u8f74", "o": 19125000, "d": 1500000}',
    '{"w": "\\u6d4b\\u8bd5", "o": 20750000, "d": 5500000}',
    '{"w": "\\u9700\\u8981", "o": 28875000, "d": 2875000}',
    '{"w": "\\u9010\\u8bcd", "o": 32000000, "d": 3625000}',
    '{"w": "\\u8fb9\\u754c", "o": 35750000, "d": 5125000}',
    '{"done": true}'
  ].join('\r\n') + '\r\n'

/** 真实 edge-tts CLI 的 --write-subtitles 产物：7.3.1 固定写 SRT（逗号毫秒），即使后缀是 .vtt */
const EDGE_TTS_SRT = '1\r\n00:00:00,100 --> 00:00:04,662\r\n这是一个真实的语音时间轴测试，需要逐词边界。\r\n'

/** 真实音频：tts 的 mp3 为 24kHz 48kbps CBR，28080 字节对应 4.68s */
const EDGE_TTS_MP3_BYTES = 28080

export async function runMediaTests(): Promise<TestResult[]> {
  const results: TestResult[] = []
  const check = (name: string, pass: boolean, detail: string): void => {
    results.push({ name, pass, detail })
  }

  // 1) 真实 provider 输出：非空、严格递增、不重叠、落在真实音频时长内
  const words = parseWordBoundaryLines(EDGE_TTS_WORDBOUNDARY_JSONL)
  const duration = estimateMp3Seconds(EDGE_TTS_MP3_BYTES)
  check(
    'TTS 逐词：真实 edge-tts JSONL 解析出非空词轴',
    words.length === 12,
    `期望 12 条，实际 ${words.length} 条；首条 ${words[0]?.w ?? '(空)'}@${words[0]?.s ?? '-'}s`
  )
  check(
    'TTS 逐词：时间严格递增且互不重叠',
    words.every((w, i) => w.e > w.s && (i === 0 || (w.s > words[i - 1].s && w.s + 1e-6 >= words[i - 1].e))),
    words.map((w) => `${w.w}:${w.s}-${w.e}`).join(' ')
  )
  check(
    'TTS 逐词：末条 end 不超过真实音频时长',
    words.length > 0 && words[words.length - 1].e <= duration + 1e-6,
    `末条 end=${words[words.length - 1]?.e}s，音频时长=${duration}s（${EDGE_TTS_MP3_BYTES} bytes @48kbps）`
  )
  // provider 的 WordBoundary 不返回标点条目（逗号不在词轴里），因此按真实 token 序列比对
  const expectedTokens = ['这', '是', '一个', '真实', '的', '语音', '时间', '轴', '测试', '需要', '逐词', '边界']
  check(
    'TTS 逐词：词条文本与 provider 原文一致（没有改写/均分）',
    JSON.stringify(words.map((w) => w.w)) === JSON.stringify(expectedTokens),
    `解析结果：${words.map((w) => w.w).join('|')}（共 ${words.length} 条；provider 不返回标点条目）`
  )
  check(
    'TTS 逐词：时长估算与 CBR 码率一致',
    Math.abs(duration - 4.68) < 1e-9,
    `${EDGE_TTS_MP3_BYTES} bytes → ${duration}s`
  )

  // 2) 空/垃圾字幕：必须返回空数组，而不是编造词
  check(
    'TTS 逐词：空字幕/垃圾行不产出伪造词',
    parseWordBoundaryLines('').length === 0 &&
      parseWordBoundaryLines('not json\n{}\n{"done":true}\n').length === 0 &&
      parseWordBoundaryLines('null\n[]\n{"w":123,"o":1,"d":1}').length === 0,
    '空字符串、非 JSON、空对象、done、类型错误的条目都应被丢弃'
  )

  // 3) 畸形/重叠条目：丢弃该条，不"修正"成别的词，也不影响后续合法条目
  const malformed = [
    '{"w": "这", "o": 0, "d": 1000000}',
    'not json',
    '{"w": "是", "o": 900000, "d": 100000}', // 早于上一条 end（0.09 < 0.10）
    '{"w": "坏", "o": 5000000, "d": 0}', // duration=0
    '{"w": "坏2", "o": -1, "d": 1000000}', // 负 offset
    '{"w": "", "o": 6000000, "d": 1000000}', // 空词
    '{"w": "倒", "o": 8000000, "d": -5}', // 负 duration
    '{"w": "好", "o": 10000000, "d": 1000000}',
    '{"w": "叠", "o": 10500000, "d": 200000}', // 与上一条重叠（1.05 < 1.10）
    '{"done": true}'
  ].join('\n')
  const kept = parseWordBoundaryLines(malformed)
  check(
    'TTS 逐词：畸形/重叠条目被丢弃而不是改写',
    kept.length === 2 && kept[0].w === '这' && kept[0].s === 0 && kept[0].e === 0.1 && kept[1].w === '好' && kept[1].s === 1,
    `保留 ${kept.length} 条：${kept.map((w) => `${w.w}@${w.s}-${w.e}`).join(', ')}`
  )
  check(
    'TTS 逐词：保留下来的词都能在输入里找到（无凭空生成）',
    kept.every((w) => malformed.includes(`"${w.w}"`)),
    kept.map((w) => w.w).join(',')
  )

  // 4) 句级 SRT（CLI 降级路径）可解析，但只作为诊断；空/畸形不产出词
  const cues = parseSubtitleCues(EDGE_TTS_SRT)
  check(
    'TTS 句级字幕：真实 SRT（逗号毫秒）可解析',
    cues.length === 1 && cues[0].s === 0.1 && cues[0].e === 4.662 && cues[0].w.includes('语音时间轴'),
    cues.map((c) => `${c.s}-${c.e} ${c.w}`).join(' | ')
  )
  check(
    'TTS 句级字幕：VTT（点号毫秒）兼容解析',
    parseSubtitleCues('WEBVTT\r\n\r\n00:00:00.100 --> 00:00:04.662\r\n你好\r\n').length === 1 &&
      parseSubtitleCues('WEBVTT\n\n00:00:00.100 --> 00:00:04.662\n你好\n')[0]?.w === '你好',
    '历史 parseVtt 只认点号；现在应同时兼容 VTT 点号与 SRT 逗号'
  )
  check(
    'TTS 句级字幕：空/畸形字幕不产出词',
    parseSubtitleCues('').length === 0 &&
      parseSubtitleCues('1\n00:00:00,100 --> \n').length === 0 &&
      parseSubtitleCues('00:00:00,100 --> 00:00:00,100\nzero').length === 0,
    '空文本、缺结束时间、零时长都应返回空数组'
  )

  // 5) 防止回退到 CLI 句级模式：helper 必须显式请求 WordBoundary
  check(
    'TTS 逐词：helper 走 WordBoundary 流而不是 CLI 句级字幕',
    WORD_BOUNDARY_HELPER.includes('boundary="WordBoundary"') &&
      WORD_BOUNDARY_HELPER.includes('communicate.stream()') &&
      !WORD_BOUNDARY_HELPER.includes('write-subtitles'),
    'helper 必须传 boundary="WordBoundary" 并逐行输出 offset/duration'
  )

  // 6) 真实联网验证默认跳过；RELAY_TTS_LIVE=1 才跑（selftest 环境可能无网络）
  if (process.env.RELAY_TTS_LIVE === '1') {
    const text = '这是一个真实的语音时间轴测试，需要逐词边界。'
    const live = await synthesizeTts(text, 'zh-CN-XiaoxiaoNeural', '+0%')
    if (!live.available) {
      results.push({ name: 'TTS 联网实测（RELAY_TTS_LIVE=1）', pass: false, detail: `环境阻塞：${live.detail ?? 'edge-tts 不可用'}` })
    } else if (!live.ok || !live.mp3) {
      results.push({ name: 'TTS 联网实测（RELAY_TTS_LIVE=1）', pass: false, detail: `合成失败：${live.detail ?? '(无 detail)'}` })
    } else {
      const liveWords = live.words ?? []
      const liveDuration = live.duration ?? 0
      const ok =
        liveWords.length > 0 &&
        liveWords.every((w, i) => w.e > w.s && text.includes(w.w) && (i === 0 || (w.s > liveWords[i - 1].s && w.s + 1e-6 >= liveWords[i - 1].e))) &&
        liveWords[liveWords.length - 1].e <= liveDuration + 1e-6 &&
        liveDuration > 4 && liveDuration < 6
      results.push({
        name: 'TTS 联网实测（RELAY_TTS_LIVE=1）',
        pass: ok,
        detail: `${liveWords.length} 词，${live.mp3.length} bytes，${liveDuration}s，末词 ${liveWords[liveWords.length - 1]?.e}s；detail=${live.detail ?? '(无)'}`
      })
    }
  } else {
    results.push({
      name: 'TTS 联网实测（RELAY_TTS_LIVE=1，默认跳过，不计入通过）',
      pass: true,
      detail: '已跳过：默认只跑离线 fixture；设置 RELAY_TTS_LIVE=1 才联网调用真实 provider（本项 pass 仅表示跳过，不代表 provider 可用）'
    })
  }

  return results
}
