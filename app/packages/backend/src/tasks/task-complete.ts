import { completeTask, type CompleteTaskInput } from './service.js';
import {
  defineTaskTool, nullableStr, object, str, taskMutationOutput, taskMutationOutputValue,
} from './tool-contracts.js';

export const tool = defineTaskTool<CompleteTaskInput, unknown>({
  name: 'task_complete',
  description: '在全部依赖 done 且验收标准存在时完成任务并保存 result；相同结果重复完成 noop，不同结果冲突',
  inputSchema: object({
    task_id: str(),
    result: nullableStr('完成结果；省略时复用已有 result 或 acceptance'),
    acceptance: nullableStr('本次补充的验收标准；任务已有 acceptance 时可省略'),
  }, ['task_id']),
  outputSchema: taskMutationOutput,
  idempotent: true,
  run: (input, ctx) => taskMutationOutputValue(completeTask(ctx, input)),
});
