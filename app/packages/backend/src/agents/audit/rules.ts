/**
 * 第二层：用户经验规则文档。
 * 路径：tenants/<tenant>/audit/experience-rules.md；每次 audit_check 重新读取，不缓存。
 *
 * 支持两类条目：
 * 1) 可执行规则（明确操作符，逐条产生通过/违规证据）
 *    - 禁止词：承诺成交, 稳赚
 *    - 必须包含：来源
 *    - 正则禁止：/保证\d+单/
 *    - 正则必须：来源[:：]
 *    - 最大长度：2000
 *    可加 [EXP-001] 与 [BLOCKER]/[WARNING]，缺省 BLOCKER。
 * 2) 自然语言经验：普通段落/列表原文保留为 advisory，交给第四层模型阅读。
 *    不会把看不懂的自然语言静默当成“已执行规则”。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AuditSource, ExperienceRule, ExperienceRuleOperator, RuleDocumentLoadResult,
} from '@opc-agent/shared';
import { tenantAuditDir } from '@opc-agent/shared';

export const RULES_FILE = 'experience-rules.md';
const MAX_DOC_BYTES = 1024 * 1024;

type ParsedOperator = ExperienceRule['operator'] | 'advisory';

export async function loadExperienceRules(dataRoot: string, tenantId: string): Promise<RuleDocumentLoadResult> {
  const file = path.join(tenantAuditDir(dataRoot, tenantId), RULES_FILE);
  const source: AuditSource = {
    kind: 'experience_rules', path: file, present: false,
    sha256: null, loaded_entries: 0, error: null,
  };
  let raw: string;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_DOC_BYTES) {
      source.error = stat.isFile() ? 'E_DOC_TOO_LARGE' : 'E_NOT_FILE';
      return { source, rules: [], parse_errors: [source.error] };
    }
    raw = await fs.readFile(file, 'utf8');
    source.present = true;
    source.sha256 = sha256(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      source.error = 'E_EXPERIENCE_RULES_MISSING';
      return { source, rules: [], parse_errors: [] };
    }
    source.error = 'E_EXPERIENCE_RULES_UNREADABLE';
    return { source, rules: [], parse_errors: [source.error] };
  }

  const rules: ExperienceRule[] = [];
  const parseErrors: string[] = [];
  const lines = raw.split(/\r?\n/);
  let currentParagraph: { start: number; text: string[] } | null = null;

  const flushParagraph = () => {
    if (!currentParagraph) return;
    const text = currentParagraph.text.join(' ').trim();
    if (text) {
      rules.push({
        id: `EXP-L${currentParagraph.start}`,
        enabled: true,
        description: text,
        operator: 'advisory',
        value: text,
        severity: 'warning',
        source_line: currentParagraph.start,
      });
    }
    currentParagraph = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const original = lines[i]!;
    const trimmed = original.trim();
    if (!trimmed || /^<!--[\s\S]*-->$/.test(trimmed)) { flushParagraph(); continue; }
    if (/^#{1,6}\s+/.test(trimmed)) { flushParagraph(); continue; }

    const item = trimmed
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)、]\s+/, '')
      .trim();
    if (!item) { flushParagraph(); continue; }

    const parsed = parseExecutableRule(item, lineNo);
    if (parsed.kind === 'executable') {
      flushParagraph();
      if (parsed.rule) rules.push(parsed.rule);
      else parseErrors.push(`EXP-L${lineNo}: ${parsed.error}`);
      continue;
    }
    if (parsed.kind === 'looks_executable_bad') {
      flushParagraph();
      parseErrors.push(`EXP-L${lineNo}: ${parsed.error}`);
      continue;
    }

    // 连续普通行合并为一条经验；列表项各自成条，便于模型引用行号。
    const wasListItem = /^[-*+]\s+/.test(trimmed) || /^\d+[.)、]\s+/.test(trimmed);
    if (wasListItem || !currentParagraph) {
      flushParagraph();
      currentParagraph = { start: lineNo, text: [item] };
      if (wasListItem) flushParagraph();
    } else {
      currentParagraph.text.push(item);
    }
  }
  flushParagraph();

  source.loaded_entries = rules.length;
  return { source, rules, parse_errors: parseErrors };
}

interface ParsedLine {
  kind: 'executable' | 'advisory' | 'looks_executable_bad';
  rule?: ExperienceRule;
  error?: string;
}

function parseExecutableRule(text: string, line: number): ParsedLine {
  const match = /^(?:\[(?<id>[^\]]{1,64})\]\s*)?(?:\[(?<severity>BLOCKER|WARNING|阻断|警告)\]\s*)?(?<op>禁止词|必须包含|正则禁止|正则必须|最大长度|forbidden|required|regex_forbidden|regex_required|max_length)\s*[：:]\s*(?<value>.*)$/i.exec(text);
  if (!match?.groups) {
    // 明显使用了支持的操作符但值为空/格式不完整，必须报错，不能静默忽略。
    if (/^(?:\[[^\]]+\]\s*)?(?:\[(?:BLOCKER|WARNING|阻断|警告)\]\s*)?(?:禁止词|必须包含|正则禁止|正则必须|最大长度|forbidden|required|regex_forbidden|regex_required|max_length)\s*[：:]?\s*$/i.test(text)) {
      return { kind: 'looks_executable_bad', error: '规则缺少值' };
    }
    return { kind: 'advisory' };
  }

  const g = match.groups;
  const opRaw = g.op!.toLowerCase();
  const operator: ExperienceRuleOperator =
    opRaw === '禁止词' || opRaw === 'forbidden' ? 'forbidden'
      : opRaw === '必须包含' || opRaw === 'required' ? 'required'
        : opRaw === '正则禁止' || opRaw === 'regex_forbidden' ? 'regex_forbidden'
          : opRaw === '正则必须' || opRaw === 'regex_required' ? 'regex_required'
            : 'max_length';
  const rawValue = g.value!.trim();
  if (!rawValue) return { kind: 'looks_executable_bad', error: '规则缺少值' };

  let value: string | number | string[];
  if (operator === 'max_length') {
    const n = Number(rawValue);
    if (!Number.isSafeInteger(n) || n <= 0 || n > 5_000_000) {
      return { kind: 'looks_executable_bad', error: '最大长度必须是 1..5000000 的整数' };
    }
    value = n;
  } else if (operator === 'forbidden' || operator === 'required') {
    value = splitTerms(rawValue);
    if (!value.length) return { kind: 'looks_executable_bad', error: '词表为空' };
  } else {
    try { compileUserRegex(rawValue); }
    catch { return { kind: 'looks_executable_bad', error: '正则表达式非法' }; }
    value = rawValue;
  }

  const severityRaw = (g.severity ?? '').toLowerCase();
  const severity = /warning|警告/.test(severityRaw) ? 'warning' : 'blocker';
  return {
    kind: 'executable',
    rule: {
      id: g.id ?? `EXP-L${line}`,
      enabled: true,
      description: text,
      operator,
      value,
      severity,
      source_line: line,
    },
  };
}

export function splitTerms(raw: string): string[] {
  return raw.split(/\s*(?:,|，|、|;|；|\|)\s*/u).map((s) => s.trim()).filter(Boolean);
}

/** 用户规则由租户作者提供；去掉 g/y，避免跨产物 lastIndex 状态。 */
export function compileUserRegex(raw: string): RegExp {
  const slash = /^\/(.*)\/([ims]*)$/s.exec(raw);
  const source = slash?.[1] ?? raw;
  const flags = slash?.[2] ?? 'ims';
  if (source.length > 1000) throw new Error('regex too long');
  return new RegExp(source, flags.replace(/[gy]/g, ''));
}

export function sha256(text: string | Buffer): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}
