import { updateTask, type UpdateTaskInput } from './service.js';
import {
  defineTaskTool, nullableStr, object, PRIORITY_VALUES, statusEnum, str, stringArray,
  TASK_STATUS_VALUES, taskMutationOutput, taskMutationOutputValue,
} from './tool-contracts.js';

export const tool = defineTaskTool<UpdateTaskInput, unknown>({
  name: 'task_update',
  description: '更新任务标题、状态、负责人、优先级、截止、验收或依赖；严格执行状态机和依赖门禁',
  inputSchema: object({
    task_id: str(),
    title: str(),
    description: nullableStr(),
    status: statusEnum(TASK_STATUS_VALUES),
    priority: statusEnum(PRIORITY_VALUES),
    assignee_agent_id: nullableStr(),
    due_at: nullableStr(),
    goal_id: nullableStr(),
    acceptance: nullableStr(),
    result: nullableStr('附带结果；正式完成建议使用 task_complete'),
    depends_on: stringArray(),
  }, ['task_id']),
  outputSchema: taskMutationOutput,
  idempotent: true,
  run: (input, ctx) => taskMutationOutputValue(updateTask(ctx, input)),
});
