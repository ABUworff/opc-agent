/**
 * 全仓库唯一的拒绝原因枚举。
 * 五道防线里每一道拒绝都必须落在这里，UI 只认这些码。
 */
export type ReasonCode =
  | 'LEASE_HELD_BY_USER'
  | 'LEASE_CONFLICT'
  | 'STALE_LEASE_EPOCH'
  | 'BASE_REV_MISMATCH'
  | 'BASE_HASH_MISMATCH'
  | 'PRESERVE_VIOLATION'
  | 'POLICY_DENIED'
  | 'DUPLICATE_OP'
  | 'TAB_EPOCH_STALE'
  | 'RESOURCE_NOT_FOUND'
  | 'TASK_CANCELLED'
  /** 第一层不认识这个 op：必须带可用 op 清单 + hint.search */
  | 'UNKNOWN_OP'
  /** office 的 ref 前缀与 op 不匹配：必须列出该前缀可用 op */
  | 'OP_REF_MISMATCH'
  /** 该 target 不接受写入（浏览器恒为不可写） */
  | 'TARGET_NOT_WRITABLE'
  /** 第一层覆盖不到的能力：带 hint.search 指路 */
  | 'UNSUPPORTED'
  /** 区域/批量超出上限，必须给建议而不是静默截断 */
  | 'RANGE_TOO_LARGE'
  | 'BUDGET_EXCEEDED'
  | 'STORAGE_FULL'
  /** 危险操作已挂起，等用户在 UI 点击确认（模型不参与「同意」） */
  | 'PENDING_CONFIRM'
  /** 能力本轮根本没实现 / 不在工具表里：不给 hint.search，直接给替代方案 */
  | 'NOT_AVAILABLE'
  /** 首次把用户内容发往第三方前，必须由用户点击确认（模型不参与） */
  | 'PRIVACY_ACK_REQUIRED'
  /** 动画页面没有实现 window.renderAt(t) */
  | 'MISSING_RENDER_AT'
  /** 同一 t 渲染两次像素不一致 */
  | 'NON_DETERMINISTIC'
  /** 单帧渲染超时 */
  | 'FRAME_TIMEOUT'

export const REASON_TEXT: Record<ReasonCode, string> = {
  LEASE_HELD_BY_USER: '目标资源正由用户持有',
  LEASE_CONFLICT: '与其它任务的写租约冲突',
  STALE_LEASE_EPOCH: '租约纪元已变化，旧动作禁止落库',
  BASE_REV_MISMATCH: 'baseRev 与库中当前版本不符',
  BASE_HASH_MISMATCH: '版本相同但内容哈希不符',
  PRESERVE_VIOLATION: '命中必须保留的用户内容',
  POLICY_DENIED: '策略拒绝（工具/尺寸/能力/语义）',
  DUPLICATE_OP: 'opId 已应用过（幂等）',
  TAB_EPOCH_STALE: '页面纪元已过期',
  RESOURCE_NOT_FOUND: '资源不存在',
  TASK_CANCELLED: '任务已取消',
  UNKNOWN_OP: '不认识这个 op',
  OP_REF_MISMATCH: 'ref 前缀与 op 不匹配',
  TARGET_NOT_WRITABLE: '该目标不接受写入',
  UNSUPPORTED: '第一层未覆盖该能力',
  RANGE_TOO_LARGE: '区域或批量超出上限',
  BUDGET_EXCEEDED: '超出预算',
  STORAGE_FULL: '存储空间已满',
  PENDING_CONFIRM: '危险操作已挂起，等待用户确认',
  NOT_AVAILABLE: '该能力本轮未实现',
  PRIVACY_ACK_REQUIRED: '首次外发内容需要用户确认隐私说明',
  MISSING_RENDER_AT: '页面没有实现 window.renderAt(t)',
  NON_DETERMINISTIC: '同一时刻两次渲染不一致',
  FRAME_TIMEOUT: '单帧渲染超时'
}
