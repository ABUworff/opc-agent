/** 通用审批中心 draft-07 契约（工具补全需求 v1.0 §4.10 / §5.4）。 */
import { Type } from '@sinclair/typebox';
import { DRAFT_07 } from './contracts.js';

const meta = { $schema: DRAFT_07, additionalProperties: false } as const;

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const;
export const APPROVAL_RISKS = ['low', 'medium', 'high'] as const;
export const APPROVAL_EXECUTION_STATUSES = ['not_started', 'running', 'completed', 'failed'] as const;

export const ApprovalStatusSchema = Type.Union(
  APPROVAL_STATUSES.map((status) => Type.Literal(status)),
);
export const ApprovalRiskSchema = Type.Union(
  APPROVAL_RISKS.map((risk) => Type.Literal(risk)),
);
export const ApprovalExecutionStatusSchema = Type.Union(
  APPROVAL_EXECUTION_STATUSES.map((status) => Type.Literal(status)),
);

/** 审批记录的安全视图：payload/execution_result 已在服务层脱敏。 */
export const ApprovalRecordSchema = Type.Object({
  approval_id: Type.String({ minLength: 1, maxLength: 128 }),
  id: Type.String({ minLength: 1, maxLength: 128 }),
  tenant_id: Type.String(),
  agent_id: Type.Union([Type.String(), Type.Null()]),
  session_id: Type.Union([Type.String(), Type.Null()]),
  run_id: Type.Union([Type.String(), Type.Null()]),
  wait_id: Type.Union([Type.String(), Type.Null()]),
  action: Type.String(),
  action_key: Type.String(),
  action_hash: Type.String({ minLength: 64, maxLength: 64 }),
  summary: Type.String(),
  payload: Type.Unknown(),
  risk: ApprovalRiskSchema,
  status: ApprovalStatusSchema,
  requested_at: Type.String(),
  expires_at: Type.Union([Type.String(), Type.Null()]),
  decided_at: Type.Union([Type.String(), Type.Null()]),
  decided_by: Type.Union([Type.String(), Type.Null()]),
  decision_reason: Type.Union([Type.String(), Type.Null()]),
  resume_state: Type.Union([Type.String(), Type.Null()]),
  execution_status: ApprovalExecutionStatusSchema,
  execution_result: Type.Unknown(),
  executed_at: Type.Union([Type.String(), Type.Null()]),
  noop: Type.Optional(Type.Boolean()),
}, { ...meta, $id: 'https://opc.local/schema/approval-record.json' });

export const RequestApprovalInputSchema = Type.Object({
  action: Type.String({
    minLength: 1,
    maxLength: 160,
    pattern: '^[A-Za-z0-9_.:-]+$',
  }),
  summary: Type.String({ minLength: 1, maxLength: 1000 }),
  payload: Type.Record(Type.String(), Type.Unknown()),
  risk: Type.Optional(ApprovalRiskSchema),
  expires_in_ms: Type.Optional(Type.Integer({ minimum: 1 })),
}, { ...meta, $id: 'https://opc.local/schema/request-approval-input.json' });

export const RequestApprovalOutputSchema = Type.Object({
  approval_id: Type.String({ minLength: 1, maxLength: 128 }),
  status: Type.Literal('pending'),
  summary: Type.String(),
  action_key: Type.String(),
}, { ...meta, $id: 'https://opc.local/schema/request-approval-output.json' });

export const ApprovalStatusInputSchema = Type.Object({
  approval_id: Type.String({ minLength: 1, maxLength: 128 }),
}, { ...meta, $id: 'https://opc.local/schema/approval-status-input.json' });

export const ApprovalStatusOutputSchema = ApprovalRecordSchema;

export const DecideApprovalInputSchema = Type.Object({
  decision: Type.Union([Type.Literal('approved'), Type.Literal('rejected')]),
  reason: Type.Optional(Type.String({ maxLength: 2000 })),
  expected_hash: Type.Optional(Type.String({ minLength: 64, maxLength: 64 })),
}, { ...meta, $id: 'https://opc.local/schema/decide-approval-input.json' });
