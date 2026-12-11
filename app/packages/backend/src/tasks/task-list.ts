import { listTasks, type ListTasksInput } from './service.js';
import {
  defineTaskTool, integer, nullableStr, object, PRIORITY_VALUES, statusEnum, str,
  stringArray, TASK_STATUS_VALUES, taskListOutput,
} from './tool-contracts.js';

export const tool = defineTaskTool<ListTasksInput, unknown>({
  name: 'task_list',
  description: '分页查询当前租户任务；可按 id、状态、负责人、创建者、目标、优先级和截止时间过滤',
  inputSchema: object({
    task_id: str(),
    status: {
      anyOf: [
        statusEnum(TASK_STATUS_VALUES),
        { type: 'array', items: statusEnum(TASK_STATUS_VALUES), uniqueItems: true },
      ],
    },
    assignee_agent_id: nullableStr(),
    creator_agent_id: nullableStr(),
    goal_id: str(),
    priority: statusEnum(PRIORITY_VALUES),
    due_before: str('ISO8601 截止上界'),
    due_after: str('ISO8601 截止下界'),
    limit: integer(1, 200),
    offset: integer(0),
  }),
  outputSchema: taskListOutput,
  read: true,
  run: (input, ctx) => listTasks(ctx, input),
});
