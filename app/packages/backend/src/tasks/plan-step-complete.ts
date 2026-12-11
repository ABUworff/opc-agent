import { completePlanStep, type CompleteStepInput } from './plans.js';
import {
  defineTaskTool, nullableStr, object, planStepCompleteOutput, str,
} from './tool-contracts.js';
import { createTaskFields } from './plan-contracts.js';

export const tool = defineTaskTool<CompleteStepInput, unknown>({
  name: 'plan_step_complete',
  description: '前置步骤全部 done 后完成指定步骤并保存结果；可关联或自动创建任务，全部完成时计划自动 completed',
  inputSchema: object({
    plan_id: str(),
    step_key: str(),
    result: nullableStr('完成结果；省略时复用已有 result/acceptance'),
    task_id: nullableStr('关联的同租户任务 id'),
    ...createTaskFields,
  }, ['plan_id', 'step_key']),
  outputSchema: planStepCompleteOutput,
  idempotent: true,
  run: (input, ctx) => completePlanStep(ctx, input),
});
