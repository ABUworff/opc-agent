/**
 * swarm_wait：异步等待到全部成员终态或超时。
 * 用 setTimeout 轮询，不阻塞事件循环；已结束的 Swarm 立即返回，不返回 status=waiting，
 * 因此不会意外挂起调用方的 Agent 运行。
 */
import {
  bool, countsEntity, countsOut, defineSwarmTool, integer, memberOut, membersArray, object, str,
  swarmEntity, swarmOut, swarmStatusEnum,
} from './contracts.js';
import { waitForSwarm } from './service.js';

/** 单次工具调用最多等待 55s（小于工具超时 60s，避免被统一执行器判超时）。 */
const MAX_WAIT_MS = 55_000;

export const tool = defineSwarmTool<{ swarm_id: string; wait_ms?: number }, Record<string, unknown>>({
  name: 'swarm_wait',
  description: '等待 Swarm 全部成员进入终态或超时（异步轮询，不阻塞）；已结束时立即返回真实状态',
  inputSchema: object({
    swarm_id: str('Swarm id'),
    wait_ms: integer(1, MAX_WAIT_MS),
  }, ['swarm_id']),
  outputSchema: object({
    swarm: swarmEntity,
    swarm_id: str(),
    status: swarmStatusEnum,
    timed_out: bool('true 表示在 wait_ms 内仍未全部终态，status 为真实未完成状态'),
    waited_ms: integer(0),
    members: membersArray,
    counts: countsEntity,
  }, ['swarm', 'swarm_id', 'status', 'timed_out', 'waited_ms', 'members', 'counts']),
  read: true,
  timeoutMs: 60_000,
  rateLimit: { per_minute: 60, concurrency: 4 },
  permissions: ['swarm.read'],
  examples: [{
    input: { swarm_id: 'swarm_example', wait_ms: 20_000 },
    output: { status: 'completed', timed_out: false },
    description: '超时返回 timed_out=true 与真实未完成状态，不用假成功代替。',
  }],
  run: async (input, ctx) => {
    const waitMs = Math.min(MAX_WAIT_MS, Math.max(1, Math.trunc(input.wait_ms ?? 30_000)));
    const result = await waitForSwarm(ctx, input.swarm_id, waitMs);
    return {
      swarm: swarmOut(result.detail.swarm),
      swarm_id: result.detail.swarm.swarm_id,
      status: result.detail.swarm.status,
      timed_out: result.timed_out,
      waited_ms: result.waited_ms,
      members: result.detail.members.map(memberOut),
      counts: countsOut(result.detail.counts),
    };
  },
});
