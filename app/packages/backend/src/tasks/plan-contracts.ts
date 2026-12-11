/** 计划步骤的写入 schema；更新时 key 必填，其余字段可局部提供。 */
import {
  bool, nullableStr, object, PLAN_STEP_STATUS_VALUES, statusEnum, str, stringArray,
} from './tool-contracts.js';

export const stepInputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['key', 'title'],
  properties: {
    key: str('步骤内唯一 key'),
    title: str(),
    depends_on: stringArray(),
    acceptance: nullableStr(),
    status: statusEnum(PLAN_STEP_STATUS_VALUES),
    task_id: nullableStr(),
    result: nullableStr(),
  },
};

export const stepUpdateSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['key'],
  properties: {
    key: str(),
    title: str(),
    depends_on: stringArray(),
    acceptance: nullableStr(),
    status: statusEnum(PLAN_STEP_STATUS_VALUES),
    task_id: nullableStr(),
    result: nullableStr(),
  },
};

export const createTaskFields = {
  create_task: bool('完成步骤时若未关联任务，自动创建并关联真实任务'),
  task_title: str('自动创建任务标题；默认使用步骤标题'),
  assignee_agent_id: nullableStr('自动创建任务的负责人；默认计划负责人'),
};
