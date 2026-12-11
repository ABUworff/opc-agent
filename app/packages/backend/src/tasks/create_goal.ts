import { tool as goalCreate } from './goal-create.js';

/** 需求 §3.2 的 create_goal 名称，与 goal_create 共用同一个 run 实现。 */
export const tool = { ...goalCreate, name: 'create_goal' };
