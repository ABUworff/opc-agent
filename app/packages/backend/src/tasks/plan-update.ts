import { updatePlan, type UpdatePlanInput } from './plans.js';
import {
  defineTaskTool, nullableStr, object, PLAN_STATUS_VALUES, planMutationOutput,
  planMutationOutputValue, statusEnum, str,
} from './tool-contracts.js';
import { stepUpdateSchema } from './plan-contracts.js';

export const tool = defineTaskTool<UpdatePlanInput, unknown>({
  name: 'plan_update',
  description: '更新计划标题、目标、负责人、状态或步骤定义/状态；重新验证完整 DAG、前置依赖和终态保护',
  inputSchema: object({
    plan_id: str(),
    title: str(),
    goal_id: nullableStr(),
    owner_agent_id: nullableStr(),
    status: statusEnum(PLAN_STATUS_VALUES),
    steps: { type: 'array', minItems: 1, items: stepUpdateSchema },
  }, ['plan_id']),
  outputSchema: planMutationOutput,
  idempotent: true,
  run: (input, ctx) => planMutationOutputValue(updatePlan(ctx, input)),
});
