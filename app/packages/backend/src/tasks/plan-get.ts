import { getPlan, listPlans, type ListPlansInput } from './plans.js';
import {
  defineTaskTool, integer, nullableStr, object, PLAN_STATUS_VALUES, planEntity,
  planListOutput, statusEnum, str,
} from './tool-contracts.js';

/** plan_get 带 plan_id 时返回单个计划；不带时可分页查询（便于 Agent 使用同一读取入口）。 */
interface PlanGetInput extends ListPlansInput { plan_id?: string }

export const tool = defineTaskTool<PlanGetInput, unknown>({
  name: 'plan_get',
  description: '按 plan_id 读取计划及全部步骤；省略 plan_id 时按可选过滤条件分页查询',
  inputSchema: object({
    plan_id: str(),
    goal_id: str(),
    status: {
      anyOf: [
        statusEnum(PLAN_STATUS_VALUES),
        { type: 'array', items: statusEnum(PLAN_STATUS_VALUES), uniqueItems: true },
      ],
    },
    owner_agent_id: nullableStr(),
    limit: integer(1, 200),
    offset: integer(0),
  }),
  outputSchema: object({
    plan: planEntity,
    plans: { type: 'array', items: planEntity },
    total: integer(), limit: integer(1), offset: integer(),
  }),
  read: true,
  run: (input, ctx) => {
    if (input.plan_id) return { plan: getPlan(ctx, input.plan_id) };
    return listPlans(ctx, input);
  },
});
