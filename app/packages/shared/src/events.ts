/**
 * T2 事件协议（方案 v2.1 §3/§4）
 * 设计来源：E:/jelly/harness/schema/event_envelope.json 的「seq 严格递增 + actor 来源」模式，
 * 但按本项目硬约束精简：只有 session_id 一个显式 id，其他实体不分配 id，
 * 因果链靠 session→shard→tool 的 trace 三件套定位（HANDOFF §4）。
 */

/** 事件来源：对应方案 v2.1 的双向触发（主动/被动） */
export type EventActor =
  | 'customer'     // 被动来客（真实客户消息，fake 阶段由假数据模拟）
  | 'agent'        // 主动找（agent 主动发现的线索）
  | 'system'       // 系统内部（心跳/健康检查/检查点）
  | 'reviewer';    // 人工复核

/** 事件种类：部门链 + 系统事件 */
export type EventKind =
  | 'lead.inbound'        // 被动来客：来客事件进入队列
  | 'lead.outreach'       // 主动找：agent 主动发现的线索
  | 'marketing.started'   // 营销部接客
  | 'marketing.plan_ready'// 营销部方案就绪
  | 'secretary.dispatched'// 秘书派活
  | 'dev.artifact_ready'  // 开发部产物就绪
  | 'audit.requested'     // 请求校验
  | 'audit.passed'        // 校验通过
  | 'review.requested'    // 请求人工复核
  | 'session.delivered'   // 交付
  | 'health.ping'         // 健康检查（不产内容）
  | 'error.raised';       // 错误

/** 事件信封：seq 在 session 内严格递增，由队列串行分配，落库后不可修改 */
export interface DomainEvent {
  session_id: string;
  tenant_id: string;
  /** session 内严格递增的事件序号（借鉴 harness 的 seq 对账设计） */
  seq: number;
  kind: EventKind;
  actor: EventActor;
  /** 事件载荷：fake 阶段数据可假，但结构必须真实 */
  payload: Record<string, unknown>;
  at: string;
}

/** 来客/线索载荷（被动 + 主动共用） */
export interface LeadPayload {
  name: string;
  channel: string;
  intent: string;
  source: 'inbound' | 'outreach';
}

/** 事件入队请求（HTTP/CLI 共用） */
export interface InjectEventInput {
  tenant_id: string;
  session_id?: string;
  kind: EventKind;
  actor: EventActor;
  payload: Record<string, unknown>;
}
