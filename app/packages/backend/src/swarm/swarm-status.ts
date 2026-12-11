/** swarm_status：查询 swarm 与成员的真实状态（运行状态以 agent_runs 为准并回写）。 */
import {
  countsEntity, countsOut, defineSwarmTool, memberOut, membersArray, object, str, swarmEntity, swarmOut,
  swarmStatusEnum,
} from './contracts.js';
import { swarmStatus } from './service.js';

export const tool = defineSwarmTool<{ swarm_id: string }, Record<string, unknown>>({
  name: 'swarm_status',
  description: '查询 Swarm 与全部成员的真实状态：成员状态由 agent_runs 运行终态回写，不返回推测值',
  inputSchema: object({ swarm_id: str('Swarm id') }, ['swarm_id']),
  outputSchema: object({
    swarm: swarmEntity,
    swarm_id: str(),
    status: swarmStatusEnum,
    members: membersArray,
    counts: countsEntity,
  }, ['swarm', 'swarm_id', 'status', 'members', 'counts']),
  read: true,
  timeoutMs: 10_000,
  rateLimit: { per_minute: 120, concurrency: 8 },
  permissions: ['swarm.read'],
  examples: [{ input: { swarm_id: 'swarm_example' }, description: '任意时刻可查；终态汇总结果在 swarm.result。' }],
  run: (input, ctx) => {
    const detail = swarmStatus(ctx, input.swarm_id);
    return {
      swarm: swarmOut(detail.swarm),
      swarm_id: detail.swarm.swarm_id,
      status: detail.swarm.status,
      members: detail.members.map(memberOut),
      counts: countsOut(detail.counts),
    };
  },
});
