/** 敏感扫描回归：常见真实凭据必须命中，等待句柄不能被误判。 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appRoot = path.resolve(import.meta.dirname, '..');
const sensitive = await import(pathToFileURL(path.join(
  appRoot, 'packages/backend/src/agents/audit/sensitive.ts',
)).href);

const samples = {
  AWS_ACCESS_KEY: `AKIA${'A'.repeat(16)}`,
  GITHUB_TOKEN: `ghp_${'a'.repeat(36)}`,
  SLACK_TOKEN: 'xoxb-1234567890-abcdefghij',
  STRIPE_KEY: `sk_live_${'a'.repeat(24)}`,
  GOOGLE_API_KEY: `AIza${'a'.repeat(35)}`,
  JWT_TOKEN: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',
  PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----',
  URL_CREDENTIALS: 'postgres://user:pass@db.example.com:5432/app',
};

let passed = 0;
function ok(label) {
  passed++;
  console.log(`  ✓ ${label}`);
}

for (const [expected, text] of Object.entries(samples)) {
  const findings = sensitive.scanSensitiveText(text);
  assert.ok(findings.some((f) => f.rule_id === expected),
    `${expected} 未命中：${JSON.stringify(findings.map((f) => f.rule_id))}`);
}
ok('AWS/GitHub/Slack/Stripe/Google/JWT/PEM/URL 凭据均命中');

// 任务/实体 UUID 不能误判成座机号（曾导致 smoke:tasks 偶发 E_SENSITIVE_OUTPUT_BLOCKED）。
let uuidHits = 0;
for (let i = 0; i < 20_000; i++) {
  const id = `task_${crypto.randomUUID()}`;
  if (sensitive.scanSensitiveText(id).some((f) => f.rule_id === 'LANDLINE')) uuidHits++;
}
assert.equal(uuidHits, 0, `UUID 被误判为座机号：${uuidHits}/20000`);
ok('2 万个 task UUID 不触发 LANDLINE 误报');

const handleFindings = sensitive.scanSensitiveValue({ resume_token: 'wrt_abc123', wait_handle: 'wh_1' });
assert.deepEqual(handleFindings, [], `resume_token/wait_handle 不应被当作凭据：${JSON.stringify(handleFindings)}`);
ok('resume_token/wait_handle 是句柄，不触发 SECRET_FIELD');

const secretFindings = sensitive.scanSensitiveValue({ api_key: 'real-key-value' });
assert.ok(secretFindings.some((f) => f.rule_id === 'SECRET_FIELD'));
ok('真实 api_key 字段仍被 SECRET_FIELD 拦截');

const redacted = sensitive.redactSensitiveText('Authorization: Bearer abcdefghijklmnop123');
assert.equal(redacted.includes('abcdefghijklmnop123'), false);
assert.ok(redacted.includes('[REDACTED:'));
ok('脱敏输出不保留原文');

console.log(`\n[smoke-sensitive] ${passed} passed`);
