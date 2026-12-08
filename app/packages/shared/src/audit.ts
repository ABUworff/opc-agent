/**
 * T5 校验层协议（闭环方案 v1.4 §4 / v2.1 §3、§6）
 * 四层不是一个布尔开关：每层保留状态、规则证据与降级原因。
 * 敏感原文不得进入结论、事件或 trace；只保留字段位置、规则编号与哈希。
 */

export type AuditLayerId = 'hard_rules' | 'experience_rules' | 'history_samples' | 'model';
export type AuditLayerStatus = 'pass' | 'fail' | 'degraded' | 'skipped_after_fail';
export type AuditVerdict = 'pass' | 'reject' | 'needs_human';

export interface AuditFinding {
  /** 稳定规则编号，如 HARD.NON_EMPTY / EXP.001 / SAMPLE.BOUNDARY */
  rule_id: string;
  /** 机器可读分类，不用于代替具体规则编号 */
  category: string;
  /** 给人看的理由；禁止拼接原始敏感值 */
  message: string;
  layer: AuditLayerId;
  severity: 'blocker' | 'warning' | 'info';
  passed: boolean;
  field?: string;
  line?: number;
  column?: number;
  /** 命中值的 SHA-256，仅用于判重；不保存原文 */
  value_sha256?: string;
  /** 用户规则文档中的规则编号或样例编号 */
  source_ref?: string;
}

export interface AuditLayerResult {
  layer: AuditLayerId;
  status: AuditLayerStatus;
  /** 本层是否实际执行；degraded 也必须有明确原因 */
  executed: boolean;
  findings: AuditFinding[];
  /** 缺失/无法解析/超时/模型不支持等降级原因 */
  degradation_reasons: string[];
  metrics: Record<string, number | boolean | string>;
  latency_ms: number;
}

export interface AuditArtifactEvidence {
  /** 待校验草稿，位于当前租户的 audit-staging 目录 */
  draft_path: string;
  /** 校验通过后允许写入的正式产物路径 */
  final_path: string;
  sha256: string;
  bytes: number;
  lines: number;
}

export interface AuditConclusion {
  verdict: AuditVerdict;
  /** 仅当所有阻断项通过且没有导致不可判定的解析/超时错误时为 true */
  passed: boolean;
  summary: string;
  plan_path: string;
  plan_sha256: string;
  artifacts: AuditArtifactEvidence[];
  layers: AuditLayerResult[];
  findings: AuditFinding[];
  degradations: string[];
  checked_at: string;
  /** 模型层标识；fake 只做确定性结论，不宣称理解内容质量 */
  model: string;
  /** 规则/样例文件及内容哈希，证明每次真实读取的是哪一版 */
  sources: AuditSource[];
}

export interface AuditSource {
  kind: 'experience_rules' | 'history_samples';
  path: string;
  present: boolean;
  sha256: string | null;
  loaded_entries: number;
  error: string | null;
}

/** audit_check 工具入参：只接受本租户路径，不接受调用方自报通过 */
export interface AuditCheckInput {
  /** 营销方案文件；校验时真实读取并计算哈希 */
  plan_path: string;
  /** 草稿 → 正式产物的绑定关系 */
  artifacts: Array<{ draft_path: string; final_path: string }>;
  /** 对应 secretary.dispatched 载荷中的任务；用于任务边界校验 */
  tasks?: Record<string, unknown>[];
  /** 秘书派活事件序号；校验通过记录绑定该次派活，防跨事件复用 */
  dispatch_seq?: number;
  purpose?: 'artifact' | 'plan' | 'memory' | 'tool_input';
  /** 毫秒；超时按不通过/人工，不允许无限等待 */
  timeout_ms?: number;
}

export interface AuditCheckOutput {
  conclusion: AuditConclusion;
  /** 服务端生成的通过记录；write_artifact 必须提交同一内容哈希核验 */
  approval: AuditApproval | null;
}

export interface AuditApproval {
  /** 不新增业务实体 id：按 session_id + 内容哈希定位服务端通过记录 */
  session_id: string;
  tenant_id: string;
  plan_sha256: string;
  dispatch_seq: number | null;
  /** key=正式产物绝对路径，value=草稿内容哈希 */
  content_hashes: Record<string, string>;
  conclusion_hash: string;
  verdict: 'pass';
  created_at: string;
  /** 有效期，防止拿旧结论给新内容 */
  expires_at: string;
}

/** write_artifact 前置核验入参；服务端按 session + 内容哈希查结论，不信任 passed 字段 */
export interface WriteArtifactGuardInput {
  plan_path: string;
  dispatch_seq: number;
  draft_path: string;
  final_path: string;
  content_sha256: string;
}

export interface WriteArtifactOutput {
  path: string;
  bytes: number;
  created: boolean;
  idempotent?: boolean;
  audit_conclusion_hash: string;
}

export interface WriteArtifactGuardResult {
  allowed: boolean;
  reason: string;
  approval: AuditApproval | null;
  conclusion: AuditConclusion | null;
}

/** 规则文件支持的最小可审计规则操作符；未知语法必须显式报错并降级，不能静默忽略 */
export type ExperienceRuleOperator =
  | 'required'
  | 'forbidden'
  | 'regex_forbidden'
  | 'regex_required'
  | 'max_length'
  /** 普通自然语言经验：只供模型层阅读，不计为已执行的确定性规则 */
  | 'advisory';

export interface ExperienceRule {
  id: string;
  enabled: boolean;
  description: string;
  operator: ExperienceRuleOperator;
  value?: string | number | string[];
  severity: 'blocker' | 'warning';
  source_line: number;
}

export interface HistorySample {
  id: string;
  title?: string;
  body: string;
  source_line: number;
  sha256: string;
}

export interface RuleDocumentLoadResult {
  source: AuditSource;
  rules: ExperienceRule[];
  parse_errors: string[];
}

export interface SampleDocumentLoadResult {
  source: AuditSource;
  samples: HistorySample[];
  parse_errors: string[];
}
