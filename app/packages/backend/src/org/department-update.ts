/**
 * update_department（Task 3 / FR-4）：改名、改父部门、改部门经理、归档/恢复。
 *
 * 边界：
 * - 只接受已认证 ctx 的操作者；自主 Agent 需 org.manage（服务层强制）且动作先走老板审批。
 * - 跨租户/已归档目标统一按“不存在”处理（E_DEPARTMENT_NOT_FOUND）。
 * - 重名、自身为父、层级成环、跨租户 manager 均拒绝；归档只写 archived_at，不删除引用。
 */
import type { ToolDefinition } from '@opc-agent/shared';
import { contextFromTool, departmentView, updateDepartment } from './service.js';
import { objectSchema, ORG_ERRORS, ORG_SHARD, orgGovernance } from './tool-contract.js';

const departmentProperties = {
  department_id: { type: 'string' },
  name: { type: 'string' },
  parent_id: { type: ['string', 'null'] },
  manager_agent_id: { type: ['string', 'null'] },
  created_at: { type: 'string' },
  archived_at: { type: ['string', 'null'] },
};
const departmentRequired = ['department_id', 'name', 'parent_id', 'manager_agent_id', 'created_at', 'archived_at'];

export const tool: ToolDefinition = {
  name: 'update_department',
  shard: ORG_SHARD,
  tier: 'specific',
  family: orgGovernance.family,
  description: '更新部门名称/父部门/部门经理，或用 archived 归档与恢复；普通 Agent 需 org.manage 且需老板审批，owner/admin 可直接执行',
  inputSchema: objectSchema({
    department_id: { type: 'string', minLength: 1, maxLength: 128 },
    name: { type: 'string', minLength: 1, maxLength: 80 },
    parent_id: { type: ['string', 'null'], maxLength: 128 },
    manager_agent_id: { type: ['string', 'null'], maxLength: 128 },
    archived: { type: 'boolean', description: 'true 归档（只写 archived_at），false 恢复' },
  }, ['department_id']),
  outputSchema: objectSchema(departmentProperties, departmentRequired),
  errors: [...ORG_ERRORS, { code: 'E_APPROVAL_REQUIRED', meaning: '自主 Agent 更新部门的动作等待老板批准' }],
  retryable: false,
  risk: 'high',
  sideEffects: 'write',
  idempotent: false,
  approval: 'required',
  rateLimit: { per_minute: 20, concurrency: 1 },
  timeoutMs: orgGovernance.timeoutMs,
  exposures: [...orgGovernance.exposures],
  permissions: ['org.manage'],
  limits: { max_departments_per_tenant: 100 },
  run: async (input, ctx) => {
    const { department_id: departmentId, ...patch } = input as {
      department_id: string; name?: string; parent_id?: string | null;
      manager_agent_id?: string | null; archived?: boolean;
    };
    const department = updateDepartment(contextFromTool(ctx), departmentId, patch);
    return departmentView(department);
  },
};
