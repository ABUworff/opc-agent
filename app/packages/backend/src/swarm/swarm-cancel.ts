/**
 * swarm_cancel：级联取消父/子 Swarm、成员、运行、等待与成员任务。
 * 幂等：全部副作用都是条件 UPDATE + 计数，重复调用返回 changed=false / noop=true，
 * 不重复写审计与事件，也不重复取消已终态的运行。
 */
import {
  bool, countsEntity, countsOut, defineSwarmTool, integer, memberOut, membersArray, object, str,
  swarmEntity, swarmOut, swarmStatusEnum,
} from './contracts.js';
import { cancelSwarm } from './service.js';

export const tool = defineSwarmTool<
{ swarm_id: string; reason?: string; cascade?: boolean },
Record<string, unknown>
>({
  name: 'swarm_cancel',
  description: '级联取消 Swarm：成员运行、等待、成员任务与子 Swarm 一并取消；重复调用幂等且不重复副作用',
  inputSchema: object({
    swarm_id: str('Swarm id'),
    reason: str('取消原因（1..500 字，写入审计与事件）'),
    cascade: bool('是否级联取消子 Swarm，默认 true'),
  }, ['swarm_id']),
  outputSchema: object({
    changed: bool('本次调用是否真的改变了状态'),
    noop: bool('true 表示此前已取消，本次没有产生任何副作用'),
    swarm: swarmEntity,
    swarm_id: str(),
    status: swarmStatusEnum,
    members: membersArray,
    counts: countsEntity,
    canceled_members: integer(0),
    canceled_runs: integer(0),
    canceled_waits: integer(0),
    canceled_tasks: integer(0),
    canceled_child_swarms: integer(0),
  }, [
    'changed', 'noop', 'swarm', 'swarm_id', 'status', 'members', 'counts',
    'canceled_members', 'canceled_runs', 'canceled_waits', 'canceled_tasks', 'canceled_child_swarms',
  ]),
  risk: 'medium',
  idempotent: true,
  timeoutMs: 30_000,
  rateLimit: { per_minute: 60, concurrency: 2 },
  permissions: ['swarm.write'],
  examples: [{
    input: { swarm_id: 'swarm_example', reason: '目标已变更' },
    output: { changed: true, noop: false, status: 'canceled', canceled_runs: 2 },
    description: '再次调用同一参数得到 changed=false、noop=true。',
  }],
  run: async (input, ctx) => {
    const reason = String(input.reason ?? '').trim() || '父 Agent 请求取消';
    if (reason.length > 500) throw new Error('E_SWARM_INVALID: reason 最长 500 字');
    const result = await cancelSwarm(ctx, input.swarm_id, reason, input.cascade !== false);
    return {
      changed: result.changed,
      noop: result.noop,
      swarm: swarmOut(result.detail.swarm),
      swarm_id: result.detail.swarm.swarm_id,
      status: result.detail.swarm.status,
      members: result.detail.members.map(memberOut),
      counts: countsOut(result.detail.counts),
      canceled_members: result.canceled_members,
      canceled_runs: result.canceled_runs,
      canceled_waits: result.canceled_waits,
      canceled_tasks: result.canceled_tasks,
      canceled_child_swarms: result.canceled_child_swarms,
    };
  },
});
