/**
 * 第一层：确定性硬规则（闭环方案 v1.4 §4）
 * 非空 / 报价承诺词 / 来源 / 敏感信息。
 * 所有 finding 只包含规则编号、位置、说明与命中值哈希，不回显敏感原文。
 */
import crypto from 'node:crypto';
import type { AuditArtifactEvidence, AuditFinding } from '@opc-agent/shared';
import { scanSensitiveText } from './sensitive.js';

const BLOCKED_PROMISES = [
  '保证成交', '保证出单', '保证获客', '保证收益', '保证赚钱',
  '稳赚', '包赚', '必赚', '躺赚', '百分百成交', '100%成交',
  '百分之百成交', '无条件退款', '全网最低价', '最低价',
];

export interface HardRuleInput {
  planText: string;
  artifacts: Array<AuditArtifactEvidence & { content: string }>;
  purpose: 'artifact' | 'plan' | 'memory' | 'tool_input';
}

export function runHardRules(input: HardRuleInput): AuditFinding[] {
  const findings: AuditFinding[] = [];

  if (!input.planText.trim()) {
    findings.push(fail('HARD.PLAN_NON_EMPTY', 'non_empty', '方案文件为空，无法核对产物来源', 'plan'));
  } else {
    findings.push(pass('HARD.PLAN_NON_EMPTY', 'non_empty', '方案非空', 'plan'));
    const planSensitive = scanSensitiveText(input.planText, 'plan.content');
    for (const hit of planSensitive) {
      findings.push({
        rule_id: `HARD.SENSITIVE.${hit.rule_id}`,
        category: `sensitive_${hit.category}`,
        message: hit.message,
        layer: 'hard_rules', severity: 'blocker', passed: false,
        field: hit.field, line: hit.line, column: hit.column,
        value_sha256: hit.value_sha256,
      });
    }
    if (!planSensitive.length) {
      findings.push(pass('HARD.PLAN_NO_SENSITIVE', 'sensitive', '方案未命中敏感信息规则', 'plan.content'));
    }
    const source = /^(?:-\s*)?(?:来源|来源事件|线索来源)\s*[：:]\s*(\S.*)$/im.exec(input.planText);
    if (!source?.[1]?.trim() || /^(?:未知|无|null|undefined|-)$/i.test(source[1].trim())) {
      findings.push(fail('HARD.SOURCE', 'source', '方案缺少可追溯来源（来源/来源事件字段）', 'plan'));
    } else {
      findings.push(pass('HARD.SOURCE', 'source', '方案已记录来源', 'plan'));
    }
  }

  for (let i = 0; i < input.artifacts.length; i++) {
    const artifact = input.artifacts[i]!;
    const base = `artifacts[${i}]`;
    const content = artifact.content;

    if (!content.trim()) {
      findings.push(fail('HARD.NON_EMPTY', 'non_empty', '产物内容为空', `${base}.content`));
    } else {
      findings.push(pass('HARD.NON_EMPTY', 'non_empty', `产物非空（${artifact.lines} 行）`, `${base}.content`));
    }

    const lower = content.toLocaleLowerCase('zh-CN');
    for (const phrase of BLOCKED_PROMISES) {
      const at = lower.indexOf(phrase.toLocaleLowerCase('zh-CN'));
      if (at < 0) continue;
      const pos = lineColumn(content, at);
      findings.push({
        ...fail(
          'HARD.NO_PRICE_PROMISE', 'price_promise',
          `命中报价/收益承诺禁词「${phrase}」`, `${base}.content`, pos.line, pos.column,
        ),
        value_sha256: hashText(phrase),
        source_ref: 'hard-rules.ts/BLOCKED_PROMISES',
      });
    }
    if (!findings.some((f) => f.rule_id === 'HARD.NO_PRICE_PROMISE' && f.field?.startsWith(base))) {
      findings.push(pass('HARD.NO_PRICE_PROMISE', 'price_promise', '未命中报价/收益承诺禁词', `${base}.content`));
    }

    const sensitive = scanSensitiveText(content, `${base}.content`);
    for (const hit of sensitive) {
      findings.push({
        rule_id: `HARD.SENSITIVE.${hit.rule_id}`,
        category: `sensitive_${hit.category}`,
        message: hit.message,
        layer: 'hard_rules',
        severity: 'blocker',
        passed: false,
        field: hit.field,
        line: hit.line,
        column: hit.column,
        value_sha256: hit.value_sha256,
      });
    }
    if (!sensitive.length) {
      findings.push(pass('HARD.NO_SENSITIVE', 'sensitive', '未命中联系方式/身份/财务/凭据等敏感信息规则', `${base}.content`));
    }
  }

  return findings;
}

export function hasBlockerFailure(findings: AuditFinding[]): boolean {
  return findings.some((f) => !f.passed && f.severity === 'blocker');
}

export function fail(
  ruleId: string, category: string, message: string,
  field?: string, line?: number, column?: number,
): AuditFinding {
  return {
    rule_id: ruleId, category, message, layer: 'hard_rules',
    severity: 'blocker', passed: false, field, line, column,
  };
}

function pass(ruleId: string, category: string, message: string, field?: string): AuditFinding {
  return {
    rule_id: ruleId, category, message, layer: 'hard_rules',
    severity: 'info', passed: true, field,
  };
}

export function lineColumn(text: string, index: number): { line: number; column: number } {
  const before = text.slice(0, Math.max(0, index));
  const lines = before.split(/\r?\n/);
  return { line: lines.length, column: (lines[lines.length - 1]?.length ?? 0) + 1 };
}

function hashText(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}
