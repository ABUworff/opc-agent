/** T6 记忆协议：独立 memory session / 严格类别 / 租户隔离 / 敏感信息不入库 */

export type MemoryCategory =
  | 'user_experience'
  | 'review_method'
  | 'agent_lesson'
  | 'client_preference'
  | 'client_requirement'
  | 'client_demand'
  | 'published_artifact'
  | 'decision_reason'
  | 'audit_history';

export interface MemoryWriteInput {
  category: MemoryCategory;
  /** 稳定查询键；只允许字母数字点下划线短横线，不得放原始敏感值 */
  key: string;
  /** 抽象后的经验/偏好/结论，不得包含原始敏感信息或可识别自然人信息 */
  value: string;
  /** 来源业务 session；只做溯源，不授予跨租户读取权限 */
  source_session_id?: string;
  /** 同 key 更新时必填期望版本，防并发覆盖；首次写入可为空 */
  expected_version?: number;
}

export interface MemoryRecordView {
  tenant_id: string;
  category: MemoryCategory;
  key: string;
  value: string;
  version: number;
  source_session_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryWriteOutput {
  record: MemoryRecordView;
  created: boolean;
  idempotent: boolean;
}

export interface MemoryReadInput {
  key?: string;
  category?: MemoryCategory;
  /** 默认 100，最大 500；读取不按业务 session 过滤，但强制 tenant */
  limit?: number;
}

export interface MemoryReadOutput {
  memories: MemoryRecordView[];
  memory_session_id: string;
}

export interface MemoryMessageInput {
  type: 'memory.write.request' | 'memory.read.request';
  payload: Record<string, unknown>;
  /** 业务调用方 session；只用于审计，不改变写入者为 memory agent */
  source_session_id?: string;
}

export interface MemoryMessageOutput {
  accepted: boolean;
  memory_session_id: string;
  result: unknown;
}
