/** T5 audit_check / 写入门禁 draft-07 契约 */
import { Type } from '@sinclair/typebox';
import { DRAFT_07 } from './contracts.js';

const meta = { $schema: DRAFT_07, additionalProperties: false } as const;

const Finding = Type.Object({
  rule_id: Type.String(),
  category: Type.String(),
  message: Type.String({ maxLength: 1000 }),
  layer: Type.Union([
    Type.Literal('hard_rules'), Type.Literal('experience_rules'),
    Type.Literal('history_samples'), Type.Literal('model'),
  ]),
  severity: Type.Union([Type.Literal('blocker'), Type.Literal('warning'), Type.Literal('info')]),
  passed: Type.Boolean(),
  field: Type.Optional(Type.String()),
  line: Type.Optional(Type.Integer({ minimum: 1 })),
  column: Type.Optional(Type.Integer({ minimum: 1 })),
  value_sha256: Type.Optional(Type.String({ minLength: 64, maxLength: 64 })),
  source_ref: Type.Optional(Type.String()),
}, { ...meta });

const Layer = Type.Object({
  layer: Type.Union([
    Type.Literal('hard_rules'), Type.Literal('experience_rules'),
    Type.Literal('history_samples'), Type.Literal('model'),
  ]),
  status: Type.Union([
    Type.Literal('pass'), Type.Literal('fail'),
    Type.Literal('degraded'), Type.Literal('skipped_after_fail'),
  ]),
  executed: Type.Boolean(),
  findings: Type.Array(Finding),
  degradation_reasons: Type.Array(Type.String()),
  metrics: Type.Record(Type.String(), Type.Union([
    Type.Number(), Type.Boolean(), Type.String(),
  ])),
  latency_ms: Type.Number({ minimum: 0 }),
}, { ...meta });

const Source = Type.Object({
  kind: Type.Union([Type.Literal('experience_rules'), Type.Literal('history_samples')]),
  path: Type.String(),
  present: Type.Boolean(),
  sha256: Type.Union([Type.String(), Type.Null()]),
  loaded_entries: Type.Integer({ minimum: 0 }),
  error: Type.Union([Type.String(), Type.Null()]),
}, { ...meta });

const Evidence = Type.Object({
  draft_path: Type.String(),
  final_path: Type.String(),
  sha256: Type.String({ minLength: 64, maxLength: 64 }),
  bytes: Type.Integer({ minimum: 0 }),
  lines: Type.Integer({ minimum: 0 }),
}, { ...meta });

const Conclusion = Type.Object({
  verdict: Type.Union([Type.Literal('pass'), Type.Literal('reject'), Type.Literal('needs_human')]),
  passed: Type.Boolean(),
  summary: Type.String(),
  plan_path: Type.String(),
  plan_sha256: Type.String({ minLength: 64, maxLength: 64 }),
  artifacts: Type.Array(Evidence),
  layers: Type.Array(Layer),
  findings: Type.Array(Finding),
  degradations: Type.Array(Type.String()),
  checked_at: Type.String(),
  model: Type.String(),
  sources: Type.Array(Source),
}, { ...meta });

const Approval = Type.Object({
  session_id: Type.String(),
  tenant_id: Type.String(),
  plan_sha256: Type.String({ minLength: 64, maxLength: 64 }),
  dispatch_seq: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  content_hashes: Type.Record(Type.String(), Type.String({ minLength: 64, maxLength: 64 })),
  conclusion_hash: Type.String({ minLength: 64, maxLength: 64 }),
  verdict: Type.Literal('pass'),
  created_at: Type.String(),
  expires_at: Type.String(),
}, { ...meta });

export const AuditCheckInputSchema = Type.Object({
  plan_path: Type.String({ minLength: 1 }),
  artifacts: Type.Array(Type.Object({
    draft_path: Type.String({ minLength: 1 }),
    final_path: Type.String({ minLength: 1 }),
  }, { ...meta }), { minItems: 1, maxItems: 100 }),
  tasks: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()), { maxItems: 100 })),
  dispatch_seq: Type.Optional(Type.Integer({ minimum: 1 })),
  purpose: Type.Optional(Type.Union([
    Type.Literal('artifact'), Type.Literal('plan'),
    Type.Literal('memory'), Type.Literal('tool_input'),
  ])),
  timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 120000 })),
}, { ...meta, $id: 'https://opc.local/schema/audit-check-input.json' });

export const AuditCheckOutputSchema = Type.Object({
  conclusion: Conclusion,
  approval: Type.Union([Approval, Type.Null()]),
}, { ...meta, $id: 'https://opc.local/schema/audit-check-output.json' });

export const WriteArtifactInputSchema = Type.Object({
  plan_path: Type.String({ minLength: 1 }),
  dispatch_seq: Type.Integer({ minimum: 1 }),
  draft_path: Type.String({ minLength: 1 }),
  final_path: Type.String({ minLength: 1 }),
  content_sha256: Type.String({ minLength: 64, maxLength: 64 }),
}, { ...meta, $id: 'https://opc.local/schema/write-artifact-input.json' });

export const WriteArtifactOutputSchema = Type.Object({
  path: Type.String(),
  bytes: Type.Integer({ minimum: 0 }),
  created: Type.Boolean(),
  idempotent: Type.Optional(Type.Boolean()),
  audit_conclusion_hash: Type.String({ minLength: 64, maxLength: 64 }),
}, { ...meta, $id: 'https://opc.local/schema/write-artifact-output.json' });

export const WriteArtifactGuardOutputSchema = Type.Object({
  allowed: Type.Boolean(),
  reason: Type.String(),
  approval: Type.Union([Approval, Type.Null()]),
  conclusion: Type.Union([Conclusion, Type.Null()]),
}, { ...meta, $id: 'https://opc.local/schema/write-artifact-guard-output.json' });
