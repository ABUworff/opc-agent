/**
 * T3 部门链产物协议（方案 v2.1 §3 分片 + §5 成型判据）
 * fake-model 演习语义：数据可假，但每环真实处理、真实产物、真实流转。
 */

/** 营销方案：接客后产出，交给秘书派活 */
export interface MarketingPlan {
  client_name: string;
  channel: string;
  intent: string;
  /** 方案要点（假模型生成，结构真实） */
  approach: string[];
  /** 建议交付物类型 */
  deliverables: Array<'content' | 'proposal' | 'report'>;
  created_at: string;
}

/** 秘书派活：拆方案为任务 */
export interface DispatchTask {
  task_index: number;
  type: 'write_content' | 'write_proposal' | 'write_report';
  title: string;
  spec: string;
  /** 产物布局：任务定义「几条一文件 + 格式」（v1.4 决策） */
  layout: { items_per_file: number; format: 'md' | 'txt' };
}

/** 开发部产物清单 */
export interface ArtifactManifest {
  session_id: string;
  tenant_id: string;
  task_index: number;
  files: Array<{ path: string; type: string; bytes: number }>;
  created_at: string;
}
