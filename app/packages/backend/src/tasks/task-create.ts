import type { ToolDefinition } from '@opc-agent/shared';
import { createTask, type CreateTaskInput } from './service.js';
import {
  bool, defineTaskTool, nullableStr, object, PRIORITY_VALUES, str, stringArray,
  taskMutationOutput, taskMutationOutputValue, statusEnum,
} from './tool-contracts.js';

export const taskCreateInput = object({
  title: str('任务标题'),
  description: nullableStr('任务描述'),
  assignee_agent_id: nullableStr('负责 Agent；向其他 Agent 派活需 tasks.assign'),
  creator_agent_id: nullableStr('兼容字段；若提供必须等于已鉴权 Agent，不信任其作为身份来源'),
  priority: statusEnum(PRIORITY_VALUES),
  due_at: nullableStr('ISO8601 截止时间'),
  depends_on: stringArray(),
  goal_id: nullableStr(),
  parent_task_id: nullableStr(),
  acceptance: nullableStr('完成验收标准'),
  idempotency_key: nullableStr('同一创建者内唯一；重复键比对标题和负责人'),
}, ['title']);

export function buildTaskCreateTool(name: string): ToolDefinition<CreateTaskInput, unknown> {
  return defineTaskTool<CreateTaskInput, unknown>({
    name,
    description: '创建任务、分配负责人并校验依赖 DAG；支持同创建者幂等键',
    inputSchema: taskCreateInput,
    outputSchema: taskMutationOutput,
    idempotent: true,
    run: (input, ctx) => taskMutationOutputValue(createTask(ctx, input)),
  });
}

export const tool = buildTaskCreateTool('task_create');
