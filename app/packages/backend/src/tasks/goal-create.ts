import type { ToolDefinition } from '@opc-agent/shared';
import { createGoal, type CreateGoalInput } from './goals.js';
import {
  defineTaskTool, goalMutationOutput, goalMutationOutputValue, GOAL_STATUS_VALUES,
  nullableStr, object, statusEnum, str,
} from './tool-contracts.js';

export const goalCreateInput = object({
  title: str(),
  description: nullableStr(),
  parent_id: nullableStr(),
  owner_agent_id: nullableStr(),
  acceptance: nullableStr(),
  progress: { type: 'number', default: 0 },
  status: statusEnum(GOAL_STATUS_VALUES),
}, ['title']);

export function buildGoalCreateTool(name: string): ToolDefinition<CreateGoalInput, unknown> {
  return defineTaskTool<CreateGoalInput, unknown>({
    name,
    description: '创建目标；progress 统一为 0..100，progress=100 或 status=done 自动完成',
    inputSchema: goalCreateInput,
    outputSchema: goalMutationOutput,
    idempotent: false,
    run: (input, ctx) => goalMutationOutputValue(createGoal(ctx, input)),
  });
}

export const tool = buildGoalCreateTool('goal_create');
