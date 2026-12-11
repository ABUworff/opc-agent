/**
 * 敏感信息扫描（T5 / 记忆入库前复用）。
 * 零依赖、无全局正则状态；只返回规则编号、字段/位置与命中值 SHA-256。
 *
 * 能力边界：可可靠识别联系方式、证件/卡号、凭据与明确标签的隐私字段；
 * 不试图仅凭中文姓名或普通文本判断“可识别自然人”，这部分由模型/人工复核。
 * 调用方不得把原始命中值拼进 message 或错误。
 */
import crypto from 'node:crypto';

export type SensitiveCategory = 'contact' | 'identity' | 'financial' | 'credential' | 'privacy';

export interface SensitiveFinding {
  rule_id: string;
  category: SensitiveCategory;
  message: string;
  field?: string;
  line?: number;
  column?: number;
  value_sha256: string;
}

interface Rule {
  id: string;
  category: SensitiveCategory;
  message: string;
  re: RegExp;
  /** 从匹配中取实际敏感值；默认整个匹配 */
  value?: (m: RegExpExecArray) => string;
  validate?: (value: string, m: RegExpExecArray) => boolean;
}

const MOBILE = /(?<![\dA-Za-z])(?:\+?86[- ]?)?1[3-9]\d(?:[- ]?\d){8}(?![\dA-Za-z])/g;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z0-9.-])/g;
// 前后都不能紧邻十六进制/连字符：UUID 段、长 hex id、时间戳片段不应被当成座机号。
const LANDLINE = /(?<![\dA-Za-z-])0\d{2,3}[- ]?\d{7,8}(?![\dA-Za-z-])/g;
const ID_CARD = /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g;
const BANK_CARD = /(?<![\dA-Za-z-])(?:\d[ -]?){15,19}(?![\dA-Za-z-])/g;
const LABELED_CONTACT = /(?:微信|微信号|wechat|qq|QQ|联系电话|手机号|手机号码|电话|邮箱|住址|地址)\s*(?:是|为|：|:|=)\s*([^\s,，;；。|]{4,80})/g;
const LABELED_SECRET = /(?:^|[^A-Za-z0-9])(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|密码|口令|密钥|令牌)\s*(?:是|为|：|:|=)\s*(['"]?)([^\s'";，。]{6,200})\1/gi;
const BEARER = /\bBearer\s+([A-Za-z0-9._~+/-]{12,500}=*)/gi;
const SK_KEY = /\bsk-[A-Za-z0-9_-]{12,200}\b/g;
const AWS_ACCESS_KEY = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g;
const GITHUB_TOKEN = /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g;
const SLACK_TOKEN = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const STRIPE_KEY = /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g;
const GOOGLE_API_KEY = /\bAIza[0-9A-Za-z_-]{30,}\b/g;
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const PRIVATE_KEY_BLOCK = /-----BEGIN (?:[A-Z0-9 ]*)PRIVATE KEY-----/g;
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]{1,64}:[^\s@/]{1,128}@[^\s/]+/gi;

const RULES: Rule[] = [
  { id: 'MOBILE', category: 'contact', message: '疑似中国大陆手机号码', re: MOBILE, validate: (v) => /^1[3-9]\d{9}$/.test(v.replace(/\D/g, '')) },
  { id: 'EMAIL', category: 'contact', message: '疑似电子邮箱地址', re: EMAIL },
  { id: 'LANDLINE', category: 'contact', message: '疑似固定电话号码', re: LANDLINE },
  {
    id: 'ID_CARD', category: 'identity', message: '疑似居民身份证号码', re: ID_CARD,
    validate: (v) => validChineseId(v.toUpperCase()),
  },
  {
    id: 'BANK_CARD', category: 'financial', message: '疑似银行卡/支付账号', re: BANK_CARD,
    validate: (v) => {
      const digits = v.replace(/\D/g, '');
      if (digits.length < 16 || digits.length > 19) return false;
      if (/^(\d)\1+$/.test(digits)) return false;
      // 年份/日期、UUID 片段、普通长订单号不应仅因长度被当作银行卡。
      if (/^(?:19|20)\d{6}/.test(digits.slice(0, 8))) return false;
      return luhn(digits);
    },
  },
  {
    id: 'LABELED_CONTACT', category: 'privacy', message: '带明确隐私/联系方式标签的字段值',
    re: LABELED_CONTACT, value: (m) => m[1]!,
    validate: (v) => !/^(?:无|未提供|未知|null|undefined|n\/a)$/i.test(v)
      && !/^(?:小红书|即刻|微信公众号|平台|官网|本会话|无)$/.test(v),
  },
  {
    id: 'CREDENTIAL', category: 'credential', message: '疑似密码、令牌或 API 密钥',
    re: LABELED_SECRET, value: (m) => m[2] ?? m[1] ?? m[0],
    validate: (v) => !/^(?:无|未设置|未知|null|undefined|example|placeholder|your[_-]?.*)$/i.test(v),
  },
  { id: 'BEARER', category: 'credential', message: '疑似 Bearer 访问令牌', re: BEARER, value: (m) => m[1]! },
  { id: 'API_KEY', category: 'credential', message: '疑似 API 私钥', re: SK_KEY },
  { id: 'AWS_ACCESS_KEY', category: 'credential', message: '疑似 AWS 访问密钥', re: AWS_ACCESS_KEY },
  { id: 'GITHUB_TOKEN', category: 'credential', message: '疑似 GitHub 令牌', re: GITHUB_TOKEN },
  { id: 'SLACK_TOKEN', category: 'credential', message: '疑似 Slack 令牌', re: SLACK_TOKEN },
  { id: 'STRIPE_KEY', category: 'credential', message: '疑似 Stripe 密钥', re: STRIPE_KEY },
  { id: 'GOOGLE_API_KEY', category: 'credential', message: '疑似 Google API 密钥', re: GOOGLE_API_KEY },
  { id: 'JWT_TOKEN', category: 'credential', message: '疑似 JWT 访问令牌', re: JWT_TOKEN },
  { id: 'PRIVATE_KEY', category: 'credential', message: '疑似 PEM 私钥块', re: PRIVATE_KEY_BLOCK },
  { id: 'URL_CREDENTIALS', category: 'credential', message: 'URL 内嵌账号密码', re: URL_CREDENTIALS },
];

const MAX_TEXT_BYTES = 1024 * 1024;

export function scanSensitiveText(text: string, field?: string): SensitiveFinding[] {
  if (typeof text !== 'string' || !text) return [];
  const input = text.length > MAX_TEXT_BYTES ? text.slice(0, MAX_TEXT_BYTES) : text;
  const findings: SensitiveFinding[] = [];
  const seen = new Set<string>();

  for (const rule of RULES) {
    // 每次新建 RegExp，彻底避免 lastIndex 与并发调用互相影响。
    const re = new RegExp(rule.re.source, rule.re.flags);
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(input)) && guard++ < 1000) {
      const raw = rule.value ? rule.value(m) : m[0];
      if (!raw || raw.length > 500) continue;
      if (rule.validate && !rule.validate(raw, m)) continue;
      const offset = m.index + (rule.value && m[0].indexOf(raw) > 0 ? m[0].indexOf(raw) : 0);
      const pos = lineColumn(input, offset);
      const hash = sha256(raw);
      const key = `${rule.id}:${field ?? ''}:${pos.line}:${pos.column}:${hash}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        rule_id: rule.id,
        category: rule.category,
        message: rule.message,
        field,
        line: pos.line,
        column: pos.column,
        value_sha256: hash,
      });
      // 零长度保护，防止异常规则死循环。
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return findings;
}

export function scanSensitiveValue(value: unknown): SensitiveFinding[] {
  const findings: SensitiveFinding[] = [];
  const seenObjects = new WeakSet<object>();
  const seen = new Set<string>();

  const walk = (v: unknown, path: string, depth: number) => {
    if (depth > 20 || findings.length >= 1000) return;
    if (typeof v === 'string') {
      for (const f of scanSensitiveText(v, path || undefined)) {
        const key = `${f.rule_id}:${f.field}:${f.line}:${f.column}:${f.value_sha256}`;
        if (!seen.has(key)) { seen.add(key); findings.push(f); }
      }
      return;
    }
    if (!v || typeof v !== 'object') return;
    if (seenObjects.has(v)) return;
    seenObjects.add(v);
    if (Array.isArray(v)) {
      for (let i = 0; i < Math.min(v.length, 1000); i++) walk(v[i], `${path}[${i}]`, depth + 1);
      return;
    }
    for (const [key, child] of Object.entries(v as Record<string, unknown>)) {
      const childPath = path ? `${path}.${key}` : key;
      if (isSecretKey(key) && child !== null && child !== '' && child !== undefined) {
        const raw = String(child);
        if (!/^(?:无|未设置|未知|null|undefined|example|placeholder)$/i.test(raw)) {
          const f: SensitiveFinding = {
            rule_id: 'SECRET_FIELD', category: 'credential',
            message: '敏感字段名包含密码/密钥/令牌且值非空',
            field: childPath, value_sha256: sha256(raw),
          };
          const dedupe = `${f.rule_id}:${f.field}:${f.value_sha256}`;
          if (!seen.has(dedupe)) { seen.add(dedupe); findings.push(f); }
        }
      }
      walk(child, childPath, depth + 1);
    }
  };
  walk(value, '', 0);
  return findings;
}

export function redactSensitiveText(text: string): string {
  if (typeof text !== 'string') return '';
  let out = text;
  // 按匹配区间从后往前替换，避免位置漂移；只替换明确命中，保留可读性。
  const replacements: Array<{ start: number; end: number; id: string }> = [];
  for (const rule of RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags);
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(out)) && guard++ < 1000) {
      const raw = rule.value ? rule.value(m) : m[0];
      if (!raw || (rule.validate && !rule.validate(raw, m))) continue;
      const start = m.index + (rule.value ? m[0].indexOf(raw) : 0);
      replacements.push({ start, end: start + raw.length, id: rule.id });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  replacements.sort((a, b) => b.start - a.start);
  let lastStart = Number.POSITIVE_INFINITY;
  for (const r of replacements) {
    if (r.end > lastStart) continue; // 重叠区间只保留靠后的一个
    out = out.slice(0, r.start) + `[REDACTED:${r.id}]` + out.slice(r.end);
    lastStart = r.start;
  }
  return out;
}

export function redactSensitiveValue<T>(value: T): T {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 20) return '[TRUNCATED:DEPTH]';
    if (typeof v === 'string') {
      const clipped = v.length > MAX_TEXT_BYTES ? `${v.slice(0, MAX_TEXT_BYTES)}…[TRUNCATED]` : v;
      return redactSensitiveText(clipped);
    }
    if (!v || typeof v !== 'object') return v;
    if (seen.has(v)) return '[REDACTED:CIRCULAR]';
    seen.add(v);
    if (Array.isArray(v)) return v.slice(0, 1000).map((x) => walk(x, depth + 1));
    const result: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (isSecretKey(k) && child !== null && child !== '' && child !== undefined) {
        result[k] = '[REDACTED:SECRET_FIELD]';
      } else result[k] = walk(child, depth + 1);
    }
    return result;
  };
  return walk(value, 0) as T;
}

/** resume_token 是等待/问答的幂等句柄，不是凭据；其值本身仍会过正则规则。 */
const SAFE_HANDLE_KEYS = /^(?:resume_token|wait_handle)$/i;

function isSecretKey(key: string): boolean {
  if (SAFE_HANDLE_KEYS.test(key)) return false;
  return /(?:^|[_-])(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)(?:$|[_-])|密码|口令|密钥|令牌/i.test(key);
}

function lineColumn(text: string, index: number): { line: number; column: number } {
  const before = text.slice(0, Math.max(0, index));
  const lines = before.split(/\r?\n/);
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (double) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
function validChineseId(value: string): boolean {
  if (!/^\d{17}[\dX]$/.test(value)) return false;
  const year = Number(value.slice(6, 10));
  const month = Number(value.slice(10, 12));
  const day = Number(value.slice(12, 14));
  if (year < 1900 || year > new Date().getFullYear() || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const sum = ID_WEIGHTS.reduce((acc, w, i) => acc + w * Number(value[i]), 0);
  return ID_CHECK[sum % 11] === value[17];
}
