import type { ToolDefinition } from '@opc-agent/shared';
import { createPlan, type CreatePlanInput } from './plans.js';
import {
  defineTaskTool, nullableStr, object, PLAN_STATUS_VALUES, planMutationOutput,
  planMutationOutputValue, statusEnum, str,
} from './tool-contracts.js';
import { stepInputSchema } from './plan-contracts.js';

export const planCreateInput = object({
  goal_id: nullableStr(),
  title: str(),
  steps: { type: 'array', minItems: 1, items: stepInputSchema },
  owner_agent_id: nullableStr(),
  status: statusEnum(PLAN_STATUS_VALUES),
}, ['title', 'steps']);

export function buildPlanCreateTool(name: string): ToolDefinition<CreatePlanInput, unknown> {
  return defineTaskTool<CreatePlanInput, unknown>({
    name,
    description: '创建带步骤依赖与验收标准的计划；校验 key 唯一、依赖存在且 DAG 无环',
    inputSchema: planCreateInput,
    outputSchema: planMutationOutput,
    idempotent: false,
    run: (input, ctx) => planMutationOutputValue(createPlan(ctx, input)),
  });
}

export const tool = buildPlanCreateTool('plan_create');
