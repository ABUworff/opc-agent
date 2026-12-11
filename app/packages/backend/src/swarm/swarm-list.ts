/** swarm_list：列出当前身份可见的 Swarm（普通 Agent 只看自己创建的）。 */
import {
  defineSwarmTool, integer, object, swarmEntity, swarmOut, swarmStatusEnum,
} from './contracts.js';
import { listSwarms } from './service.js';

export const tool = defineSwarmTool<
{ status?: string; limit?: number; offset?: number },
Record<string, unknown>
>({
  name: 'swarm_list',
  description: '按状态分页列出可见的 Swarm；普通 Agent 只能看到自己创建的 Swarm',
  inputSchema: object({
    status: swarmStatusEnum,
    limit: integer(1, 50),
    offset: integer(0),
  }),
  outputSchema: object({
    swarms: { type: 'array', items: swarmEntity },
    total: integer(0),
    limit: integer(1),
    offset: integer(0),
  }, ['swarms', 'total', 'limit', 'offset']),
  read: true,
  timeoutMs: 10_000,
  rateLimit: { per_minute: 120, concurrency: 8 },
  permissions: ['swarm.read'],
  examples: [{ input: { status: 'running', limit: 10 }, description: '分页返回；不含其他 Agent 的 Swarm。' }],
  run: (input, ctx) => {
    const result = listSwarms(ctx, {
      status: input.status ?? null,
      limit: input.limit,
      offset: input.offset,
    });
    return {
      swarms: result.swarms.map(swarmOut),
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    };
  },
});
