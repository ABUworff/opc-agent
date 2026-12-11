/**
 * create_department（Task 3 / FR-4）：在当前租户创建部门。
 *
 * 边界：
 * - 创建者只来自已认证 ctx，不接受 input.created_by 之类字段。
 * - 自主 Agent 需 org.manage（服务层强制）且动作先走老板审批；owner/admin/system 可直接执行。
 * - 同租户重名、跨租户 parent/manager、每租户 100 个未归档部门上限均在服务层拦截。
 * - 审计与平台事件和实体写入同一 SQLite 事务（由 service 保证）。
 */
import type { ToolDefinition } from '@opc-agent/shared';
import { createDepartment, contextFromTool, departmentView } from './service.js';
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
  name: 'create_department',
  shard: ORG_SHARD,
  tier: 'specific',
  family: orgGovernance.family,
  description: '在当前租户创建部门（parent/manager 可选）；普通 Agent 需 org.manage 且需老板审批，owner/admin 可直接创建',
  inputSchema: objectSchema({
    name: { type: 'string', minLength: 1, maxLength: 80 },
    parent_id: { type: ['string', 'null'], maxLength: 128 },
    manager_agent_id: { type: ['string', 'null'], maxLength: 128 },
  }, ['name']),
  outputSchema: objectSchema(departmentProperties, departmentRequired),
  errors: [...ORG_ERRORS, { code: 'E_APPROVAL_REQUIRED', meaning: '自主 Agent 创建部门的动作等待老板批准' }],
  retryable: false,
  risk: 'high',
  sideEffects: 'write',
  idempotent: false,
  approval: 'required',
  rateLimit: { per_minute: 10, concurrency: 1 },
  timeoutMs: orgGovernance.timeoutMs,
  exposures: [...orgGovernance.exposures],
  permissions: ['org.manage'],
  limits: { max_departments_per_tenant: 100 },
  run: async (input, ctx) => {
    const department = createDepartment(
      contextFromTool(ctx),
      input as Parameters<typeof createDepartment>[1],
    );
    return departmentView(department);
  },
};
