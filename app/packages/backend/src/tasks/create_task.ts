import { tool as taskCreate } from './task-create.js';

/** 需求 §3.2 的 create_task 名称，与 task_create 共用同一个 run 实现。 */
export const tool = { ...taskCreate, name: 'create_task' };
