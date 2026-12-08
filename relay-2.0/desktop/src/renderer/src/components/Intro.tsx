import { useEffect, useRef } from 'react'
import { Ic } from './Icon'
import { BoboMark } from './BoboMark'
import type { RelayCtx } from '../lib/types'
import { makeT } from '../lib/i18n'

export default function Intro({ ctx, onConfigure }: { ctx: RelayCtx; onConfigure: () => void }) {
  const { state, act } = ctx
  const L = makeT(ctx.prefs.lang)
  const configured = state.agent.config.configured
  const rootRef = useRef<HTMLDivElement>(null)
  // 十-3.3：关闭时不可 Tab 聚焦；Escape 可关闭
  useEffect(() => {
    const el = rootRef.current as (HTMLDivElement & { inert?: boolean }) | null
    if (el) el.inert = !state.intro
  }, [state.intro])
  useEffect(() => {
    if (!state.intro) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        void act({ type: 'dismissIntro' })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [state.intro, act])
  return (
    <div
      className={`intro${state.intro ? '' : ' hide'}`}
      id="intro"
      ref={rootRef}
      role="dialog"
      aria-modal={state.intro ? 'true' : undefined}
      aria-hidden={state.intro ? undefined : 'true'}
      onClick={(e) => {
        if (e.target === e.currentTarget) void act({ type: 'dismissIntro' })
      }}
    >
      <div className="intro-card">
        <div className="intro-glow" aria-hidden="true" />
        <div className="intro-top">
          <span className="logo-mark big">
            <BoboMark size={46} title="波波 · Relay" />
          </span>
          <div className="intro-title">
            <h1>
              Relay <em>{L('接力', 'Handoff')}</em>
            </h1>
            <p>{L('不和人抢工具，和人换手。', 'Share tool ownership with a human, not fight over it.')}</p>
          </div>
          <span className="chip" data-tone={configured ? 'agent' : 'user'}>
            {configured ? `${L('已连接', 'Connected')} ${state.agent.config.model}` : L('未配置模型', 'No model configured')}
          </span>
        </div>

        <p className="intro-lead">
          {L(
            '这是一个真实的桌面 Agent：它在真实 Chromium 里点击、输入、抽取，在真实文档里按块写入，所有动作都过租约与提交闸门，随时可以被人接管。',
            'A real desktop agent: it clicks, types and extracts inside a real Chromium, writes a real document block by block, and every action goes through leases and commit gates — you can take over at any time.'
          )}
        </p>

        <div className="intro-points">
          <span><i data-tone="danger" />{L('模型自己决定每一步', 'The model decides every step')}</span>
          <span><i data-tone="agent" />{L('浏览器动作可验证', 'Browser actions are verifiable')}</span>
          <span><i data-tone="user" />{L('你的字不会被覆盖', 'Your words are never overwritten')}</span>
        </div>

        <div className="intro-scene">
          <span className="sc-label">{L('开始前', 'Before you start')}</span>
          <span>{configured ? L('直接输入目标即可，模型会自己规划', 'Just enter a goal; the model plans the rest') : L('先填一个 OpenAI 兼容端点与 Key', 'First add an OpenAI-compatible endpoint and key')}</span>
          <span className="sc-hint">{L('密钥由系统加密存储，渲染层拿不到', 'The key is encrypted by the OS and never exposed to the renderer')}</span>
        </div>

        <div className="intro-actions">
          <button className="btn ghost" id="btnIntroBrowse" onClick={() => void act({ type: 'dismissIntro' })}>
            {L('先看看界面', 'Take a look first')}
          </button>
          {configured ? (
            <button className="btn btn-primary lg" onClick={() => void act({ type: 'dismissIntro' })}>
              <Ic name="play" />
              {L('开始使用', 'Start')}
            </button>
          ) : (
            <button className="btn btn-primary lg" onClick={onConfigure}>
              <Ic name="settings" />
              {L('配置模型', 'Configure model')}
            </button>
          )}
        </div>
        <div className="intro-note">
          {L('不支持 shell / 任意代码执行；网页内容视为不可信输入，只作为事实来源', 'No arbitrary shell / code execution; web content is untrusted input used only as evidence')}
        </div>
      </div>
    </div>
  )
}
