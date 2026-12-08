import type { AgentInfo } from '../../../shared/agent'
import { makeT } from './i18n'
import type { Lang } from './prefs'

/** 把 Agent 最近几步与结论拼成一段可读的回复（Markdown） */
export function agentReply(agent: AgentInfo, lang: Lang = 'zh'): string {
  const L = makeT(lang)
  const parts: string[] = []
  if (agent.status === 'running' && agent.steps.length) {
    const last = agent.steps[agent.steps.length - 1]
    parts.push(`**${L('第', 'Step')} ${last.index + 1} ${L('步', '')} · \`${last.tool}\`**`)
    if (last.thought) parts.push(last.thought)
  } else {
    for (const step of agent.steps.slice(-3)) {
      if (!step.thought?.trim()) continue
      parts.push(`**${step.index + 1}. \`${step.tool}\`**`)
      parts.push(step.thought.trim())
    }
  }
  if (agent.summary?.trim()) {
    parts.push(`**${L('结论', 'Summary')}**`)
    parts.push(agent.summary.trim())
  }
  if (agent.question?.trim()) {
    parts.push(`**${L('需要你确认', 'Confirmation needed')}**`)
    parts.push(agent.question.trim())
  }
  if (!parts.length) {
    return agent.status === 'running'
      ? L('正在思考…', 'Thinking…')
      : L('还没有回复。输入目标后，模型的思考和结论会常驻在这里。', 'No reply yet. Start a task and the model’s reasoning and summary will stay here.')
  }
  return parts.join('\n\n')
}

export function replyTitle(agent: AgentInfo): string {
  if (agent.status === 'running') return '正在回复'
  if (agent.status === 'waiting_user') return '等你确认'
  if (agent.status === 'done') return '已完成'
  if (agent.status === 'failed') return '失败'
  if (agent.status === 'paused' || agent.status === 'deferred') return '已暂停（可补充）'
  if (agent.status === 'suspended') return '你持有浏览器，Agent 在做别的'
  if (agent.status === 'cancelled') return '已取消'
  return '待开始'
}
