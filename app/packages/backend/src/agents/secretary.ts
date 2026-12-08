/**
 * 秘书部（方案 v2.1 §3）：拆任务派活，不改方案、不开发
 * 处理 marketing.plan_ready 事件，产出 DispatchTask 列表 + 发 secretary.dispatched 事件
 */
import type { DomainEvent, MarketingPlan, DispatchTask } from '@opc-agent/shared';
import { activeModel } from './model/index.js';
import { writeTrace } from '../trace/tracer.js';
import { writeCheckpointDetailed } from '../session/checkpoint.js';

export async function handleSecretary(event: DomainEvent): Promise<Record<string, unknown>> {
  const start = performance.now();
  const { adapter: model, identity } = activeModel();
  const plan = event.payload.plan as unknown as MarketingPlan;
  if (!plan || !plan.deliverables) {
    throw new Error('E_PLAN_MISSING: marketing.plan_ready 事件缺 plan 载荷');
  }

  // 秘书只拆任务，不修改方案内容（分片约束）
  const tasks: DispatchTask[] = await model.dispatchTasks(plan);

  writeCheckpointDetailed(event.session_id, event.tenant_id, {
    step: 'secretary', item_key: `dispatch-seq${event.seq}`, status: 'generated',
    detail: { task_count: tasks.length, plan_path: String(event.payload.plan_path) },
  });

  writeTrace({
    session_id: event.session_id,
    tenant_id: event.tenant_id,
    shard: 'secretary',
    tool: 'dispatch',
    tier: 'specific',
    input: { seq: event.seq, plan: { client: plan.client_name, deliverables: plan.deliverables } },
    output: { tasks: tasks.map((t) => ({ index: t.task_index, type: t.type, title: t.title })), model: identity },
    latency_ms: Math.round(performance.now() - start),
    ok: true,
  });

  // 方案路径随事件继续传递：T5 校验必须读取营销部真实落盘的那份文件。
  const planPath = event.payload.plan_path;
  if (typeof planPath !== 'string' || !planPath) {
    throw new Error('E_PLAN_PATH_MISSING: marketing.plan_ready 事件缺 plan_path');
  }
  return { tasks: tasks as unknown as Record<string, unknown>[], plan, plan_path: planPath };
}
