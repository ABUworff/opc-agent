import { cancelTask } from './service.js';
import {
  defineTaskTool, object, str, taskMutationOutput, taskMutationOutputValue,
} from './tool-contracts.js';

export const tool = defineTaskTool<{ task_id: string }, unknown>({
  name: 'task_cancel',
  description: '取消未完成任务；重复取消幂等，done 任务不能取消',
  inputSchema: object({ task_id: str() }, ['task_id']),
  outputSchema: taskMutationOutput,
  idempotent: true,
  run: (input, ctx) => taskMutationOutputValue(cancelTask(ctx, input.task_id)),
});
