export const AGENT_ROUND_CREATE_CAP = 60
export const AGENT_TASK_CREATE_CAP = 2000
export const RENDER_CAP = 3000

export function canvasCreateBudgetError(roundAdds: number, taskCreated: number): string | null {
  if (roundAdds > AGENT_ROUND_CREATE_CAP) return `本轮最多新建 ${AGENT_ROUND_CREATE_CAP} 张卡片`
  if (taskCreated + roundAdds > AGENT_TASK_CREATE_CAP) return `单任务最多新建 ${AGENT_TASK_CREATE_CAP} 张卡片`
  return null
}
