import { tool as planCreate } from './plan-create.js';

/** 需求 §3.2 的 create_plan 名称，与 plan_create 共用同一个 run 实现。 */
export const tool = { ...planCreate, name: 'create_plan' };
