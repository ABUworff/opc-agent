import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import type { ReasonCode } from '../../shared/errors'
import type { ToolContext, ToolOutcome } from './tools'
import { renderPng, renderFrames } from '../media/render'
import { detectFfmpeg, runFfmpeg } from '../media/ffmpeg'
import { synthPreset, synthesizeTts, detectTts } from '../media/audio'
import { buildTemplate, type MediaTemplate } from '../media/templates'
import { createJob, getJob, publicJob, updateJob } from '../media/jobs'
import { getAck } from '../media/privacy'

/**
 * 媒体七件（代码即媒体）。
 * 边界必须写进 observation：代码能画「信息」，画不出「现实」。
 */
export const MEDIA_BOUNDARY =
  '边界：代码能画信息（图表/示意/架构/白板/MG/片头/配音/音效），画不出现实（写实人像、实拍视频、离线自然语音、ASR）。'

const fail = (code: ReasonCode, observation: string, data?: Record<string, unknown>): ToolOutcome => ({
  ok: false,
  code,
  observation,
  data
})

const notAvail = (message: string, alternative: string): ToolOutcome =>
  fail('NOT_AVAILABLE', `${message}。替代方案：${alternative}。本轮不要换写法重试。`, { alternative, doNotRetry: true })

const sandboxAssets = (ctx: ToolContext): { dir: string; rel: string } | null => {
  const r = ctx.workspace.files.resolve('assets')
  return r.ok ? { dir: r.abs, rel: 'assets' } : null
}

const assetPathOf = (ctx: ToolContext, ref: string): string | null => {
  const name = ref.startsWith('asset:') ? ref.slice(6) : ''
  if (!name || /[\\/]|\.\./.test(name)) return null
  const r = ctx.workspace.files.resolve(`assets/${name}`)
  return r.ok ? r.abs : null
}

const safeName = (s: string): string => s.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'media'

export async function mediaRender(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const w = Number(args.w ?? 1280)
  const h = Number(args.h ?? 720)
  const dpr = Number(args.dpr ?? 2)
  const svg = typeof args.svg === 'string' ? args.svg : undefined
  const html = typeof args.html === 'string' ? args.html : undefined
  if (!svg && !html) return fail('POLICY_DENIED', 'media.render 需要 svg 或 html 源码；' + MEDIA_BOUNDARY)
  const res = await renderPng({ svg, html, w, h, dpr })
  if (!res.ok || !res.png) return fail('POLICY_DENIED', res.detail ?? '渲染失败')
  const assets = sandboxAssets(ctx)
  if (!assets) return fail('POLICY_DENIED', '沙箱 assets 目录不可用')
  const name = `render-${Date.now().toString(36)}.png`
  const written = ctx.workspace.files.writeBinary(`${assets.rel}/${name}`, res.png)
  if (!written.ok) return fail('POLICY_DENIED', written.detail ?? '写盘失败')
  ctx.ledger.appendEvent({
    at: Date.now(),
    type: 'op.applied',
    actor: `agent:${ctx.taskId}`,
    taskId: ctx.taskId,
    payload: { op: 'media.render', asset: name, w: res.w, h: res.h, bytes: res.png.length }
  })
  return {
    ok: true,
    observation: `已生成 PNG：asset:${name}（${res.w}×${res.h}，${Math.round(res.png.length / 1024)}KB，dpr=${dpr}）。${MEDIA_BOUNDARY}`,
    data: { asset: `asset:${name}`, path: `${assets.rel}/${name}`, w: res.w, h: res.h, bytes: res.png.length }
  }
}

const LIMITS = { duration: 120, w: 1920, h: 1080, frames: 3600 }

export async function mediaAnimate(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const duration = Number(args.duration ?? 6)
  const fps = Number(args.fps ?? 30)
  const w = Number((args.size as { w?: number } | undefined)?.w ?? 1280)
  const h = Number((args.size as { h?: number } | undefined)?.h ?? 720)
  const dpr = Number(args.dpr ?? 1)
  const parallel = Number(args.parallel ?? 4)
  const framesOnly = args.framesOnly === true
  const audio = typeof args.audio === 'string' ? assetPathOf(ctx, args.audio) : null
  if (args.audio && (!audio || !existsSync(audio))) return fail('RESOURCE_NOT_FOUND', 'audio 必须是沙箱内的 asset:<名字>')
  const template = typeof args.template === 'string' ? (args.template as MediaTemplate) : null
  const html =
    typeof args.html === 'string'
      ? args.html
      : template
        ? buildTemplate(
            template,
            String(args.title ?? 'Relay'),
            Array.isArray(args.items) ? (args.items as unknown[]).map(String) : []
          )
        : ''
  if (!html.trim()) {
    return fail('POLICY_DENIED', 'media.animate 需要 html，或 template:"chart|whiteboard|intro"')
  }
  if (duration <= 0 || duration > LIMITS.duration) return fail('BUDGET_EXCEEDED', `时长必须在 0..${LIMITS.duration}s（本次 ${duration}s），不静默截断`)
  if (fps < 1 || fps > 60) return fail('POLICY_DENIED', `fps 必须在 1..60（本次 ${fps}）`)
  if (w > LIMITS.w || h > LIMITS.h) return fail('BUDGET_EXCEEDED', `分辨率上限 ${LIMITS.w}×${LIMITS.h}，请降档`)
  const totalFrames = Math.round(duration * fps)
  if (totalFrames > LIMITS.frames) return fail('BUDGET_EXCEEDED', `总帧数上限 ${LIMITS.frames}（本次 ${totalFrames}）`)

  const ff = await detectFfmpeg()
  if (!ff.available && !framesOnly) {
    return notAvail('ffmpeg 未安装，无法合成 MP4', '传 framesOnly:true 先输出 PNG 序列；或安装 ffmpeg（RELAY_FFMPEG 指向可执行文件）')
  }
  const root = ctx.workspace.files.resolve(`media/${Date.now().toString(36)}`)
  if (!root.ok) return fail('POLICY_DENIED', '媒体目录不可用')
  const sourceHash = createHash('sha1').update(`${html}|${w}|${h}|${dpr}|${fps}|${totalFrames}`).digest('hex').slice(0, 12)
  const job = createJob('media.animate', totalFrames)
  const frameDir = `${root.abs}/frames`

  // 异步执行：长任务不阻塞工具调用，进度由 gen.status 查
  void (async () => {
    try {
      const frames = await renderFrames({
        html,
        w,
        h,
        dpr,
        duration,
        fps,
        parallel,
        frameDir,
        sourceHash,
        onProgress: (done) => updateJob(job.id, { done })
      })
      if (!frames.ok) {
        updateJob(job.id, { status: 'failed', error: `${frames.code}: ${frames.detail}` })
        return
      }
      if (framesOnly || !ff.available) {
        updateJob(job.id, { status: 'done', done: frames.total, path: `${frameDir}` })
        return
      }
      const out = `${root.abs}/out.mp4`
      const ffArgs = [
        '-y',
        '-framerate',
        String(fps),
        '-i',
        `${frameDir.replace(/\\/g, '/')}/f%04d.png`
      ]
      if (audio) ffArgs.push('-i', audio, '-c:a', 'aac')
      ffArgs.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', out)
      const ffRes = await runFfmpeg(ffArgs)
      if (!ffRes.ok) {
        updateJob(job.id, { status: 'failed', error: ffRes.stderr.slice(-600) })
        return
      }
      updateJob(job.id, { status: 'done', done: frames.total, path: out })
    } catch (err) {
      updateJob(job.id, { status: 'failed', error: (err as Error).message })
    }
  })()

  return {
    ok: true,
    observation: `已开始渲染：jobId=${job.id} · ${totalFrames} 帧 · ${w}×${h}@${fps}fps · 并行 ${Math.min(4, Math.max(1, parallel))}${framesOnly || !ff.available ? ' · 只出 PNG 序列' : ''}。用 gen.status 轮询进度。${MEDIA_BOUNDARY}`,
    data: { jobId: job.id, frames: totalFrames, w, h, fps, framesOnly: framesOnly || !ff.available, audio: audio ? args.audio : undefined }
  }
}

export function audioSynth(args: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const preset = (typeof args.preset === 'string' ? args.preset : 'ding') as 'ding' | 'whoosh' | 'pad'
  if (!['ding', 'whoosh', 'pad'].includes(preset)) return fail('POLICY_DENIED', 'audio.synth 只支持 ding / whoosh / pad')
  const seconds = Math.min(30, Math.max(0.1, Number(args.seconds ?? (preset === 'pad' ? 4 : 1.2))))
  const { buffer } = synthPreset(preset, seconds)
  const name = `synth-${preset}-${Date.now().toString(36)}.wav`
  const written = ctx.workspace.files.writeBinary(`assets/${name}`, buffer)
  if (!written.ok) return fail('POLICY_DENIED', written.detail ?? '写盘失败')
  return {
    ok: true,
    observation: `已合成 ${preset}（${seconds}s，${Math.round(buffer.length / 1024)}KB）：asset:${name}。纯本地合成，未联网。`,
    data: { asset: `asset:${name}`, preset, seconds, bytes: buffer.length }
  }
}

export const TTS_PRIVACY_VERSION = 'tts-v1'
export const TTS_PRIVACY_PROMPT =
  '首次使用语音合成：文稿全文会发送至微软语音服务（境外），不在本地处理。确认后不再提示；可在设置里关闭。'

export async function audioTts(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const text = String(args.text ?? '').trim()
  if (!text) return fail('POLICY_DENIED', 'audio.tts 需要 text')
  if (text.length > 20_000) return fail('BUDGET_EXCEEDED', '文稿超过 20000 字，请分段')
  const probe = await detectTts()
  if (!probe.available) {
    return notAvail(probe.detail, '先用 audio.synth 做无声版；要配音需安装 edge-tts 并联网（境外服务）')
  }
  const ack = getAck('tts', TTS_PRIVACY_VERSION)
  if (!ack) {
    const pending = ctx.requestPrivacy?.('tts', TTS_PRIVACY_PROMPT, TTS_PRIVACY_VERSION)
    if (!pending?.ok) return fail('PRIVACY_ACK_REQUIRED', '需要先确认隐私说明，但确认通道不可用', { doNotRetry: true })
    return fail(
      'PRIVACY_ACK_REQUIRED',
      `已挂起语音合成，等待你确认隐私说明（含「境外」）：${TTS_PRIVACY_PROMPT}。本轮到此结束。`,
      { pendingId: pending.pendingId, doNotRetry: true }
    )
  }
  const voice = typeof args.voice === 'string' ? args.voice : 'zh-CN-XiaoxiaoNeural'
  const rate = typeof args.rate === 'string' ? args.rate : '+0%'
  const res = await synthesizeTts(text, voice, rate)
  if (!res.ok || !res.mp3) return fail('POLICY_DENIED', res.detail ?? '合成失败')
  const name = `tts-${Date.now().toString(36)}.mp3`
  const written = ctx.workspace.files.writeBinary(`assets/${name}`, res.mp3)
  if (!written.ok) return fail('POLICY_DENIED', written.detail ?? '写盘失败')
  const words = res.words ?? []
  const duration = res.duration ?? 0
  // 直接落一张真音频卡：只返回 asset: 的话用户和模型都看不到播放器
  let cardId: string | undefined
  let cardError = ''
  try {
    const card = ctx.canvas.addNode({ kind: 'audio', label: `语音 ${name}`, path: written.path })
    if (card.ok) cardId = card.nodeId
    else cardError = card.detail ?? '新建音频卡失败'
  } catch (err) {
    cardError = (err as Error).message
  }
  const axis = words.length
    ? `${words.length} 个逐词时间轴词条（${words[0].s.toFixed(2)}–${words[words.length - 1].e.toFixed(2)}s，共 ${duration.toFixed(2)}s）`
    : `未取得逐词时间轴（${res.detail ?? '服务未返回词边界'}）`
  const cardNote = cardId
    ? `音频卡 ${cardId} 已加入画布，用户可直接播放；不要重复建卡。`
    : `自动建卡失败（${cardError || '未知原因'}）；如需卡片，用 write target=canvas 加 kind:"audio"、path:"asset:${name}"。`
  return {
    ok: true,
    observation:
      `已合成语音 asset:${name}（${Math.round(res.mp3.length / 1024)}KB，${axis}）。${cardNote}` +
      `本次调用向外部发送了 ${text.length} 字文稿（provider=edge-tts，境外）。`,
    data: {
      asset: `asset:${name}`,
      external: true,
      provider: 'edge-tts',
      chars: text.length,
      words,
      segments: res.segments ?? 1,
      duration,
      detail: res.detail,
      cardId,
      ...(cardError ? { cardError } : {})
    }
  }
}

export function genStatus(args: Record<string, unknown>): ToolOutcome {
  const id = String(args.jobId ?? '')
  const job = id ? getJob(id) : null
  if (!job) return fail('RESOURCE_NOT_FOUND', `任务 ${id || '(未给)'} 不存在（进程重启后旧 jobId 会失效，不伪造 done）`)
  const view = publicJob(job)
  return {
    ok: true,
    observation: `${job.kind} · ${job.status} · ${job.done}/${job.total}（${view.percent}%）${view.etaMs !== null ? ` · ETA ${Math.round(view.etaMs / 1000)}s` : ''}${job.error ? `\n错误：${job.error}` : ''}${job.path ? `\n产物：${job.path}` : ''}`,
    data: view
  }
}

export function buildComposeArgs(input: { video: string; audio?: string; subtitle?: string; transition?: string; out: string }): { args: string[]; warning?: string } {
  const args = ['-y', '-i', input.video]
  if (input.audio) args.push('-i', input.audio)
  if (input.subtitle) args.push('-i', input.subtitle)
  args.push('-map', '0:v:0')
  if (input.audio) args.push('-map', '1:a:0')
  if (input.subtitle) args.push('-map', `${input.audio ? 2 : 1}:0`)
  if (input.transition === 'fade') args.push('-vf', 'fade=t=in:st=0:d=0.3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p')
  else args.push('-c:v', 'copy')
  if (input.audio) args.push('-c:a', 'aac')
  if (input.subtitle) args.push('-c:s', 'mov_text')
  args.push(input.out)
  return {
    args,
    warning: input.audio ? '音视频时长不同时按较长者输出，不使用 -shortest，尾音不会被静默截断' : undefined
  }
}

export function buildEditArgs(input: { source: string; out: string; trim?: number[]; speed?: number; size?: { w: number; h: number } }): string[] {
  const speed = input.speed ?? 1
  const args = ['-y']
  if (input.trim?.length === 2) args.push('-ss', String(input.trim[0]), '-to', String(input.trim[1]))
  args.push('-i', input.source)
  const videoFilters: string[] = []
  if (input.size) videoFilters.push(`scale=${input.size.w}:${input.size.h}`, 'setsar=1')
  if (speed !== 1) videoFilters.push(`setpts=${(1 / speed).toFixed(4)}*PTS`)
  if (videoFilters.length) args.push('-filter:v', videoFilters.join(','))
  if (speed !== 1) args.push('-af', `atempo=${speed.toFixed(4)}`)
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', input.out)
  return args
}

export async function mediaCompose(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const video = typeof args.video === 'string' ? assetPathOf(ctx, args.video) : null
  const audio = typeof args.audio === 'string' ? assetPathOf(ctx, args.audio) : null
  if (!video || !existsSync(video)) return fail('RESOURCE_NOT_FOUND', 'video 必须是沙箱内的 asset:<名字>')
  const ff = await detectFfmpeg()
  if (!ff.available) return notAvail('ffmpeg 未安装，无法合成 MP4', '先安装 ffmpeg 或设置 RELAY_FFMPEG')
  const subtitle = typeof args.subtitle === 'string' ? assetPathOf(ctx, args.subtitle) : null
  if (args.subtitle && (!subtitle || !existsSync(subtitle))) return fail('RESOURCE_NOT_FOUND', 'subtitle 必须是沙箱内的 asset:<名字>')
  const transition = typeof args.transition === 'string' ? args.transition : 'none'
  if (!['none', 'fade'].includes(transition)) return fail('POLICY_DENIED', 'transition 只支持 none / fade')
  const outName = `compose-${Date.now().toString(36)}.mp4`
  const out = ctx.workspace.files.resolve(`assets/${outName}`)
  if (!out.ok) return fail('POLICY_DENIED', '输出路径不可用')
  const command = buildComposeArgs({ video, audio: audio && existsSync(audio) ? audio : undefined, subtitle: subtitle ?? undefined, transition, out: out.abs })
  const res = await runFfmpeg(command.args)
  if (!res.ok) return fail('POLICY_DENIED', `合成失败：${res.stderr.slice(-400)}`)
  return {
    ok: true,
    observation: `已合成 asset:${outName}（${Math.round((statSync(out.abs).size ?? 0) / 1024)}KB）${command.warning ? `。${command.warning}` : ''}`,
    data: { asset: `asset:${outName}`, warning: command.warning }
  }
}

export async function mediaEdit(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const source = typeof args.asset === 'string' ? assetPathOf(ctx, args.asset) : null
  if (!source || !existsSync(source)) return fail('RESOURCE_NOT_FOUND', 'asset 必须是沙箱内的 asset:<名字>')
  const ff = await detectFfmpeg()
  if (!ff.available) return notAvail('ffmpeg 未安装，无法裁剪/变速/抽帧', '先安装 ffmpeg 或设置 RELAY_FFMPEG')
  const trim = Array.isArray(args.trim) ? (args.trim as unknown[]).map(Number) : null
  const speed = Number(args.speed ?? 1)
  const frameAt = typeof args.frameAt === 'number' ? args.frameAt : null
  const base = source.replace(/\.[^.]+$/, '')
  if (frameAt !== null) {
    const outName = `frame-${Date.now().toString(36)}.png`
    const out = ctx.workspace.files.resolve(`assets/${outName}`)
    if (!out.ok) return fail('POLICY_DENIED', '输出路径不可用')
    const res = await runFfmpeg(['-y', '-ss', String(frameAt), '-i', source, '-frames:v', '1', out.abs])
    if (!res.ok) return fail('POLICY_DENIED', res.stderr.slice(-300))
    return { ok: true, observation: `已抽帧 asset:${outName}（t=${frameAt}s）`, data: { asset: `asset:${outName}` } }
  }
  if (speed <= 0 || speed > 4) return fail('POLICY_DENIED', 'speed 必须在 0..4 之间')
  const size = args.size && typeof args.size === 'object' ? (args.size as { w?: number; h?: number }) : null
  const outName = `edit-${Date.now().toString(36)}.mp4`
  const out = ctx.workspace.files.resolve(`assets/${outName}`)
  if (!out.ok) return fail('POLICY_DENIED', '输出路径不可用')
  const ffArgs = buildEditArgs({
    source,
    out: out.abs,
    trim: trim ?? undefined,
    speed,
    size: size?.w && size?.h ? { w: Number(size.w), h: Number(size.h) } : undefined
  })
  const res = await runFfmpeg(ffArgs)
  if (!res.ok) return fail('POLICY_DENIED', res.stderr.slice(-300))
  return {
    ok: true,
    observation: `已编辑 asset:${outName}${trim ? `（裁剪 ${trim[0]}–${trim[1]}s）` : ''}${speed !== 1 ? `（${speed}x）` : ''}`,
    data: { asset: `asset:${outName}`, source: base }
  }
}
