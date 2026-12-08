import { statusWordOf, type AgentInfo } from '../../../shared/agent'
import { Ic } from './Icon'
import { WAITING_TEXT } from '../lib/status'
import type { Lang } from '../lib/prefs'
import { makeT } from '../lib/i18n'

/** 顶部常驻的 Agent 状态条：一个环形图标 + 它此刻在做什么 */
export default function AgentStatus({ agent, compact, lang = 'zh' }: { agent: AgentInfo; compact?: boolean; lang?: Lang }) {
  const L = makeT(lang)
  const last = agent.steps[agent.steps.length - 1]
  // B8：状态词由当前工具名查表（创建画布 / 管理画布 / 操作 / 生成 / 查看），不由模型自称
  const word = statusWordOf(last?.tool)
  const text =
    agent.status === 'running'
      ? last
        ? `${word} · ${last.rationale || last.thought || ''}`
        : L('正在思考…', 'Thinking…')
      : agent.status === 'paused' || agent.status === 'deferred'
        ? L('已暂停 · 仍可补充给 agent', 'Paused · you can still add instructions')
        : agent.status === 'suspended'
          ? last?.rationale || L('你持有浏览器 · Agent 继续其它步骤', 'You hold the browser · agent continues elsewhere')
          : agent.status === 'waiting_user'
            ? WAITING_TEXT
            : agent.status === 'done'
              ? `${L('已完成', 'Done')}${agent.summary ? ` · ${agent.summary}` : ''}`
              : agent.status === 'failed'
                ? `${L('失败', 'Failed')}${agent.error ? ` · ${agent.error}` : ''}`
                : agent.status === 'cancelled'
                  ? L('已取消', 'Cancelled')
                  : L('待命', 'Idle')

  return (
    <div className={`agent-status${compact ? ' compact' : ''}`} data-state={agent.status} title={text} role="status" aria-live="polite">
      <span className="as-ring" data-spin={agent.status === 'running' || agent.status === 'suspended' ? 1 : undefined}>
        {agent.status === 'done' ? <Ic name="check" /> : agent.status === 'failed' ? <Ic name="x" /> : null}
      </span>
      <span className="as-text">{text}</span>
    </div>
  )
}
