/**
 * 触发器分片（方案 v2.1 §3：trigger 不产内容，只注入事件）
 * 双向触发：被动来客（customer）+ 主动找（agent）
 * fake 阶段：数据可假，但事件必须真实进队列、真实落库、真实留 trace。
 */
import type { InjectEventInput, LeadPayload } from '@opc-agent/shared';
import { eventQueue } from './queue.js';

/** 被动来客：客户主动发消息进来 */
export async function triggerInbound(
  sessionId: string,
  tenantId: string,
  lead: LeadPayload
): Promise<{ seq: number; kind: string }> {
  const input: InjectEventInput = {
    tenant_id: tenantId,
    session_id: sessionId,
    kind: 'lead.inbound',
    actor: 'customer',
    payload: { ...lead, source: 'inbound' } as unknown as Record<string, unknown>,
  };
  const event = await eventQueue.enqueue(input, sessionId);
  return { seq: event.seq, kind: event.kind };
}

/** 主动找：agent 主动发现的线索（fake 阶段用预置线索池） */
export async function triggerOutreach(
  sessionId: string,
  tenantId: string,
  lead: LeadPayload,
  autoProcess = true
): Promise<{ seq: number; kind: string }> {
  const input: InjectEventInput = {
    tenant_id: tenantId,
    session_id: sessionId,
    kind: 'lead.outreach',
    actor: 'agent',
    payload: { ...lead, source: 'outreach' } as unknown as Record<string, unknown>,
  };
  const event = await eventQueue.enqueue(input, sessionId, autoProcess);
  return { seq: event.seq, kind: event.kind };
}

/** fake 线索池：数据可假，结构与真实一致 */
export const FAKE_LEADS: LeadPayload[] = [
  { name: '李老板', channel: '小红书', intent: '想做一人公司内容自动化', source: 'inbound' },
  { name: '王女士', channel: '即刻', intent: '咨询 agent 应用落地', source: 'inbound' },
  { name: '陈总', channel: '微信', intent: '需要客户跟进自动化方案', source: 'outreach' },
];

/**
 * 主动找 fake 模拟：从线索池取一条，注入 lead.outreach 事件。
 * 不常驻、不定时（方案否掉定时心跳驱动内容），由显式调用触发。
 */
export async function simulateOutreach(
  sessionId: string,
  tenantId: string,
  index = 0,
  autoProcess = true
): Promise<{ seq: number; kind: string; lead: LeadPayload }> {
  const lead = FAKE_LEADS[index % FAKE_LEADS.length]!;
  const result = await triggerOutreach(sessionId, tenantId, lead, autoProcess);
  return { ...result, lead };
}
