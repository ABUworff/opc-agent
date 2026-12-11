/**
 * TypeBox 契约 —— 产出原生 JSON Schema draft-07（组件选型 §2.2）
 * 所有 schema 显式 $schema + additionalProperties:false（工具规范 §3 强制）
 */
import { Type, type Static } from '@sinclair/typebox';

export const DRAFT_07 = 'http://json-schema.org/draft-07/schema#';

const meta = { $schema: DRAFT_07, additionalProperties: false } as const;

/* ---------- HTTP API 契约 ---------- */

export const HealthOutput = Type.Object(
  {
    ok: Type.Boolean(),
    service: Type.Literal('opc-agent-backend'),
    version: Type.String(),
    /** 当前后端实际使用的数据根；前端据此拒绝复用数据根不一致的后端。 */
    data_root: Type.String(),
    node: Type.String(),
    time: Type.String(),
  },
  { ...meta, $id: 'https://opc.local/schema/health.json' }
);
export type HealthOutput = Static<typeof HealthOutput>;

export const CreateSessionInput = Type.Object(
  {
    tenant_id: Type.String({ minLength: 1, maxLength: 64 }),
  },
  { ...meta, $id: 'https://opc.local/schema/create-session.json' }
);
export type CreateSessionInput = Static<typeof CreateSessionInput>;

export const SessionOutput = Type.Object(
  {
    session_id: Type.String(),
    tenant_id: Type.String(),
    status: Type.String(),
    created_at: Type.String(),
    updated_at: Type.String(),
    checkpoint: Type.Null(),
  },
  { ...meta, $id: 'https://opc.local/schema/session.json' }
);
export type SessionOutput = Static<typeof SessionOutput>;

export const TraceQueryInput = Type.Object(
  {
    session_id: Type.Optional(Type.String()),
    tenant_id: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 100 })),
  },
  { ...meta, $id: 'https://opc.local/schema/trace-query.json' }
);
export type TraceQueryInput = Static<typeof TraceQueryInput>;

export const ApiError = Type.Object(
  {
    error: Type.Object({
      code: Type.String(),
      message: Type.String(),
    }),
  },
  { ...meta }
);

/* ---------- 系统工具契约（工具规范 §8） ---------- */

export const SessionCreateToolInput = Type.Object(
  {
    tenant_id: Type.String({ minLength: 1, maxLength: 64 }),
  },
  { ...meta }
);

export const TraceWriteToolInput = Type.Object(
  {
    session_id: Type.String(),
    tenant_id: Type.String(),
    shard: Type.String(),
    tool: Type.String(),
    tier: Type.Union([Type.Literal('specific'), Type.Literal('general'), Type.Literal('system')]),
    input: Type.Unknown(),
    output: Type.Unknown(),
    error: Type.Union([Type.String(), Type.Null()]),
    latency_ms: Type.Number({ minimum: 0 }),
    ok: Type.Boolean(),
  },
  { ...meta }
);

export const ToolSearchInput = Type.Object(
  {
    keyword: Type.Optional(Type.String()),
    shard: Type.Optional(Type.String()),
  },
  { ...meta }
);

export const SendMessageInput = Type.Object(
  {
    session_id: Type.String(),
    tenant_id: Type.String(),
    type: Type.String(),
    payload: Type.Unknown(),
  },
  { ...meta }
);

export const CheckpointWriteInput = Type.Object(
  {
    session_id: Type.String(),
    tenant_id: Type.String(),
    checkpoint: Type.String(),
  },
  { ...meta }
);

/* ---------- T2 事件契约 ---------- */

export const InjectEventApiInput = Type.Object(
  {
    tenant_id: Type.String({ minLength: 1, maxLength: 64 }),
    session_id: Type.Optional(Type.String({ minLength: 1 })),
    kind: Type.Union([
      Type.Literal('lead.inbound'),
      Type.Literal('lead.outreach'),
      Type.Literal('marketing.started'),
      Type.Literal('marketing.plan_ready'),
      Type.Literal('secretary.dispatched'),
      Type.Literal('dev.artifact_ready'),
      Type.Literal('audit.requested'),
      Type.Literal('audit.passed'),
      Type.Literal('review.requested'),
      Type.Literal('session.delivered'),
      Type.Literal('health.ping'),
      Type.Literal('error.raised'),
    ]),
    actor: Type.Union([
      Type.Literal('customer'),
      Type.Literal('agent'),
      Type.Literal('system'),
      Type.Literal('reviewer'),
    ]),
    payload: Type.Record(Type.String(), Type.Unknown()),
    /** 是否立即分发（默认 true）；false 用于只入队不处理，如 T7 续跑准备 */
    auto_process: Type.Optional(Type.Boolean()),
  },
  { ...meta, $id: 'https://opc.local/schema/inject-event.json' }
);
export type InjectEventApiInput = Static<typeof InjectEventApiInput>;

export const SimulateOutreachInput = Type.Object(
  {
    tenant_id: Type.String({ minLength: 1, maxLength: 64 }),
    session_id: Type.Optional(Type.String()),
    index: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000, default: 0 })),
    auto_process: Type.Optional(Type.Boolean()),
  },
  { ...meta, $id: 'https://opc.local/schema/simulate-outreach.json' }
);
export type SimulateOutreachInput = Static<typeof SimulateOutreachInput>;
