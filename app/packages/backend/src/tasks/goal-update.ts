import { updateGoal, type UpdateGoalInput } from './goals.js';
import {
  defineTaskTool, goalMutationOutput, goalMutationOutputValue, GOAL_STATUS_VALUES,
  nullableStr, object, statusEnum, str,
} from './tool-contracts.js';

export const tool = defineTaskTool<UpdateGoalInput, unknown>({
  name: 'goal_update',
  description: '更新目标标题、描述、负责人、状态、0..100 进度或验收；100 自动 done，done 自动 100',
  inputSchema: object({
    goal_id: str(),
    title: str(),
    description: nullableStr(),
    parent_id: nullableStr(),
    owner_agent_id: nullableStr(),
    status: statusEnum(GOAL_STATUS_VALUES),
    acceptance: nullableStr(),
    progress: { type: 'number', minimum: 0, maximum: 100 },
  }, ['goal_id']),
  outputSchema: goalMutationOutput,
  idempotent: true,
  run: (input, ctx) => goalMutationOutputValue(updateGoal(ctx, input)),
});
