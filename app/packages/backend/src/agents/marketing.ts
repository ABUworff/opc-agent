/**
 * 营销部（方案 v2.1 §3）：接客出方案，不派活、不开发
 * 处理 lead.inbound / lead.outreach 事件，产出方案文件 + 发 marketing.plan_ready 事件
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DomainEvent, MarketingPlan, LeadPayload } from '@opc-agent/shared';
import { getDb } from '../data/db.js';
import { tenantPlansDir, assertInside } from '@opc-agent/shared';
import { activeModel } from './model/index.js';
import { writeTrace } from '../trace/tracer.js';
import { writeCheckpointDetailed } from '../session/checkpoint.js';
import { sha256 } from './audit/rules.js';

export async function handleMarketing(event: DomainEvent): Promise<Record<string, unknown>> {
  const start = performance.now();
  const { adapter: model, identity, semantic } = activeModel();
  const lead = event.payload as unknown as LeadPayload;
  const plan = await model.generatePlan(lead.name ?? '未知客户', lead.channel ?? '未知渠道', lead.intent ?? '未说明需求');

  // 真实写方案文件到租户目录（演习语义：产物是真文件）
  const { dataRoot } = getDb();
  const dir = tenantPlansDir(dataRoot, event.tenant_id, event.session_id);
  fs.mkdirSync(dir, { recursive: true });
  const file = assertInside(dir, path.join(dir, `plan-seq${event.seq}.md`));
  const content = [
    `# 营销方案 · ${plan.client_name}`,
    '',
    `- 渠道：${plan.channel}`,
    `- 需求：${plan.intent}`,
    `- 来源事件：${event.kind}#seq${event.seq}`,
    `- 线索来源：${lead.source ?? event.actor}`,
    '',
    '## 切入点',
    ...plan.approach.map((a, i) => `${i + 1}. ${a}`),
    '',
    '## 建议交付物',
    ...plan.deliverables.map((d) => `- ${d}`),
    '',
  ].join('\n');
  fs.writeFileSync(file, content, 'utf8');

  writeCheckpointDetailed(event.session_id, event.tenant_id, {
    step: 'marketing', item_key: `plan-seq${event.seq}`, status: 'generated',
    content_sha256: sha256(content), detail: { plan_path: file, event_seq: event.seq },
  });

  writeTrace({
    session_id: event.session_id,
    tenant_id: event.tenant_id,
    shard: 'marketing',
    tool: 'write_plan',
    tier: 'specific',
    input: { kind: event.kind, lead },
    output: { path: file, bytes: Buffer.byteLength(content), model: identity, semantic_judgement: semantic },
    latency_ms: Math.round(performance.now() - start),
    ok: true,
  });

  return { plan: plan as unknown as Record<string, unknown>, plan_path: file };
}
