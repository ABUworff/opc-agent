/**
 * list_departments（Task 3 / FR-4）：分页列出当前租户的部门。
 *
 * 边界：
 * - 查询恒定带 tenant_id，跨租户不可见；已归档默认不返回，需显式 include_archived。
 * - 只读工具但属于组织管理信息，仍要求 org.manage（owner/admin/system 天然满足）。
 */
import type { ToolDefinition } from '@opc-agent/shared';
import {
  assertCanManageOrg, contextFromTool, departmentView, listDepartmentsPaged,
} from './service.js';
import {
  limitProperty, objectSchema, offsetProperty, ORG_ERRORS, ORG_SHARD, orgGovernance,
} from './tool-contract.js';

const departmentProperties = {
  department_id: { type: 'string' },
  name: { type: 'string' },
  parent_id: { type: ['string', 'null'] },
  manager_agent_id: { type: ['string', 'null'] },
  created_at: { type: 'string' },
  archived_at: { type: ['string', 'null'] },
};
const departmentRequired = ['department_id', 'name', 'parent_id', 'manager_agent_id', 'created_at', 'archived_at'];

export interface ListDepartmentsInput {
  include_archived?: boolean;
  limit?: number;
  offset?: number;
}

export interface ListDepartmentsOutput {
  departments: Array<Record<string, unknown>>;
  total: number;
  limit: number;
  offset: number;
}

export const tool: ToolDefinition<ListDepartmentsInput, ListDepartmentsOutput> = {
  name: 'list_departments',
  shard: ORG_SHARD,
  tier: 'specific',
  family: orgGovernance.family,
  description: '分页列出当前租户的部门（默认不含已归档）；只返回本租户数据，需要 org.manage 或 owner/admin 身份',
  inputSchema: objectSchema({
    include_archived: { type: 'boolean', default: false, description: '是否包含已归档部门' },
    limit: limitProperty,
    offset: offsetProperty,
  }),
  outputSchema: objectSchema({
    departments: {
      type: 'array',
      items: { type: 'object', properties: departmentProperties, required: departmentRequired },
    },
    total: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
    offset: { type: 'integer', minimum: 0 },
  }, ['departments', 'total', 'limit', 'offset']),
  errors: ORG_ERRORS,
  retryable: true,
  risk: 'low',
  sideEffects: 'read',
  idempotent: true,
  approval: 'none',
  rateLimit: { per_minute: 60, concurrency: 2 },
  timeoutMs: orgGovernance.timeoutMs,
  exposures: [...orgGovernance.exposures],
  permissions: ['org.manage'],
  limits: { max_page_size: 100, default_page_size: 50 },
  run: async (input, ctx) => {
    const serviceCtx = contextFromTool(ctx);
    // 读取也要求组织管理权限；listDepartmentsPaged 自身恒定按 tenant 过滤。
    assertCanManageOrg(serviceCtx, '只有 owner/admin、可信内部身份或有 org.manage 权限的 Agent 可以列出部门');
    const page = listDepartmentsPaged(serviceCtx.tenantId, {
      includeArchived: input.include_archived === true,
      limit: input.limit,
      offset: input.offset,
    });
    return {
      departments: page.departments.map((row) => ({ ...departmentView(row) })),
      total: page.total,
      limit: page.limit,
      offset: page.offset,
    };
  },
};
