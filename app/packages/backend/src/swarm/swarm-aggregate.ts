/**
 * swarm_aggregate：汇总成员结果，并在终态把汇总结果写入 swarms.result（只写一次）。
 * 重启后再次调用返回同一份持久化汇总，不重新编造结果。
 */
import {
  countsEntity, countsOut, defineSwarmTool, memberOut, membersArray, object, str, swarmEntity, swarmOut,
  swarmStatusEnum,
} from './contracts.js';
import { summarizeCounts, swarmAggregate } from './service.js';

export const tool = defineSwarmTool<{ swarm_id: string }, Record<string, unknown>>({
  name: 'swarm_aggregate',
  description: '汇总 Swarm 各成员状态与结果；终态汇总持久化在 swarms.result，重复调用返回同一份',
  inputSchema: object({ swarm_id: str('Swarm id') }, ['swarm_id']),
  outputSchema: object({
    swarm: swarmEntity,
    swarm_id: str(),
    status: swarmStatusEnum,
    complete: { type: 'boolean', description: '全部成员是否已终态' },
    result: { type: ['object', 'null'], description: '终态汇总（与 swarms.result 一致）；未结束为 null' },
    summary_text: str(),
    members: membersArray,
    counts: countsEntity,
  }, ['swarm', 'swarm_id', 'status', 'complete', 'result', 'summary_text', 'members', 'counts']),
  idempotent: true,
  timeoutMs: 10_000,
  rateLimit: { per_minute: 120, concurrency: 8 },
  permissions: ['swarm.read'],
  examples: [{ input: { swarm_id: 'swarm_example' }, description: '未结束返回 result=null 与真实 counts。' }],
  run: (input, ctx) => {
    const detail = swarmAggregate(ctx, input.swarm_id);
    const complete = ['completed', 'failed', 'canceled'].includes(detail.swarm.status);
    return {
      swarm: swarmOut(detail.swarm),
      swarm_id: detail.swarm.swarm_id,
      status: detail.swarm.status,
      complete,
      result: detail.swarm.result,
      summary_text: summarizeCounts(detail.counts, detail.swarm.status),
      members: detail.members.map(memberOut),
      counts: countsOut(detail.counts),
    };
  },
});
