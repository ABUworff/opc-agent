/**
 * fake-model（方案 v2.1 §1：fake-model 假输出，后续补真）
 * 设计约束：确定性输出（相同输入 → 相同输出），让回归用例可断言。
 * 抽象为 ModelAdapter 接口，T-P2 接真模型时只换实现，不改部门链代码。
 */
import type { MarketingPlan, DispatchTask, AuditFinding, AuditLayerStatus } from '@opc-agent/shared';

export interface AuditModelInput {
  plan: string;
  artifacts: Array<{ path: string; content: string }>;
  rules: Array<{ id: string; description: string; operator: string }>;
  samples: Array<{ id: string; body: string }>;
  prior_findings: AuditFinding[];
}

export interface AuditModelDecision {
  status: Extract<AuditLayerStatus, 'pass' | 'fail' | 'degraded'>;
  findings: Array<Omit<AuditFinding, 'layer'>>;
  degradations: string[];
}

export interface ModelAdapter {
  generatePlan(clientName: string, channel: string, intent: string): Promise<MarketingPlan>;
  dispatchTasks(plan: MarketingPlan): Promise<DispatchTask[]>;
  generateArtifact(task: DispatchTask, plan: MarketingPlan): Promise<string>;
  audit(input: AuditModelInput): Promise<AuditModelDecision>;
}

/** 确定性假模型：模板 + 输入拼接，无随机、无网络 */
export class FakeModel implements ModelAdapter {
  async generatePlan(clientName: string, channel: string, intent: string): Promise<MarketingPlan> {
    return {
      client_name: clientName,
      channel,
      intent,
      approach: [
        `针对「${intent}」梳理 3 个可落地切入点`,
        `按 ${channel} 渠道特性调整表达节奏`,
        '产出前先过一遍硬规则校验（T5 接入）',
      ],
      deliverables: ['content'],
      created_at: new Date().toISOString(),
    };
  }

  async dispatchTasks(plan: MarketingPlan): Promise<DispatchTask[]> {
    return plan.deliverables.map((type, i) => ({
      task_index: i + 1,
      type: type === 'content' ? 'write_content' : type === 'proposal' ? 'write_proposal' : 'write_report',
      title: `${plan.client_name} · ${plan.channel} 交付物 ${i + 1}`,
      spec: `基于方案「${plan.approach[0] ?? plan.intent}」产出 ${type} 内容`,
      layout: { items_per_file: 1, format: 'md' },
    }));
  }

  async audit(input: AuditModelInput): Promise<AuditModelDecision> {
    // fake 阶段只验证第四层真实调用、输入齐全与结论可追溯；
    // 不声称具备语义/风格判断能力，也不把这一降级藏成“模型已认可”。
    const findings: Array<Omit<AuditFinding, 'layer'>> = [{
      rule_id: 'MODEL.FAKE_DETERMINISTIC',
      category: 'model_scope',
      message: `模型层已接收 ${input.artifacts.length} 份产物、${input.rules.length} 条经验、${input.samples.length} 段样例；fake-model 不做语义/风格质量判断`,
      severity: 'warning',
      passed: true,
    }];
    if (!input.artifacts.length || !input.plan.trim()) {
      findings.push({
        rule_id: 'MODEL.INPUT_INCOMPLETE', category: 'model_input',
        message: '模型层缺少方案或产物，不能给出通过结论',
        severity: 'blocker', passed: false,
      });
      return { status: 'fail', findings, degradations: [] };
    }
    return {
      // 调用本身成功并给出确定性结论；语义能力边界作为 warning/降级说明公开，
      // 不把“fake 模型”伪装成真实质量判断，也不因此阻塞演习产物进入人工复核。
      status: 'pass',
      findings,
      degradations: ['fake-model 未提供真实语义/风格结论：第四层仅验证调用与证据汇总，内容质量需接真模型或人工复核'],
    };
  }

  async generateArtifact(task: DispatchTask, plan: MarketingPlan): Promise<string> {
    const lines = [
      `# ${task.title}`,
      '',
      `- 客户代号：${plan.client_name}`,
      `- 渠道：${plan.channel}`,
      `- 需求：${plan.intent}`,
      '- 素材来源：本会话来客需求与营销方案；未使用未经核验的外部事实',
      '',
      '## 内容',
      '',
      `本文件由开发部基于任务 #${task.task_index} 真实生成（演习：数据可假，产物真实）。`,
      '',
      task.spec,
      '',
      '> 本产物尚未经过人工复核，请勿直接对外发布。',
      '',
    ];
    return lines.join('\n');
  }
}

/** 全局单例：接真模型时替换此处 */
export const model: ModelAdapter = new FakeModel();
