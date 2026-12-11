import { listGoals, type ListGoalsInput } from './goals.js';
import {
  defineTaskTool, GOAL_STATUS_VALUES, goalListOutput, integer, nullableStr,
  object, statusEnum, str,
} from './tool-contracts.js';

export const tool = defineTaskTool<ListGoalsInput, unknown>({
  name: 'goal_list',
  description: '分页查询当前租户目标，可按目标 id、状态、负责人和父目标过滤',
  inputSchema: object({
    goal_id: str(),
    status: {
      anyOf: [
        statusEnum(GOAL_STATUS_VALUES),
        { type: 'array', items: statusEnum(GOAL_STATUS_VALUES), uniqueItems: true },
      ],
    },
    owner_agent_id: nullableStr(),
    parent_id: nullableStr(),
    limit: integer(1, 200),
    offset: integer(0),
  }),
  outputSchema: goalListOutput,
  read: true,
  run: (input, ctx) => listGoals(ctx, input),
});
