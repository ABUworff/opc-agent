/**
 * swarm_spawn：父 Agent 创建受硬限制约束的小队，并为每个成员建立子 Session、任务与真实运行。
 * 成员数/深度/预算上限来自 HARD_LIMITS，入参只能收紧；成员运行由 startAgentRun 真实驱动。
 */
import { HARD_LIMITS } from '@opc-agent/shared';
import {
  bool, countsEntity, countsOut, defineSwarmTool, integer, memberOut, membersArray, nested,
  nullableStr, number, object, str, swarmEntity, swarmOut, swarmStatusEnum,
} from './contracts.js';
import { spawnSwarm, type SpawnSwarmInput } from './service.js';
import { SWARM_MEMBER_READONLY_TOOLS, SWARM_MEMBER_WRITE_TOOLS } from './member-grants.js';

const memberSpec = nested({
  name: str('成员名称，同一 Swarm 内唯一（1..60 字）'),
  role: str('成员角色，默认 worker'),
  task: str('该成员要执行的具体任务（1..20000 字）'),
  budget: number(1, HARD_LIMITS.maxSwarmBudget),
}, ['name', 'task']);

export const tool = defineSwarmTool<SpawnSwarmInput, Record<string, unknown>>({
  name: 'swarm_spawn',
  description: '创建受成员数/深度/预算硬限制约束的 Swarm 小队：每个成员获得独立 Session、任务与真实 Agent 运行',
  inputSchema: object({
    goal: str('小队目标（1..2000 字）'),
    members: {
      type: 'array', minItems: 1, items: memberSpec,
      description: `成员定义；硬上限 ${HARD_LIMITS.maxSwarmAgents} 名，超过由服务端拒绝（E_SWARM_LIMIT_EXCEEDED）`,
    },
    max_agents: integer(1),
    max_depth: integer(0),
    budget: number(1),
    parent_swarm_id: nullableStr(`嵌套时传入父 Swarm id；子 Swarm depth=父+1，硬上限 ${HARD_LIMITS.maxSwarmDepth}`),
    member_tools: {
      type: 'array', items: str(), uniqueItems: true, maxItems: 32,
      description: `成员工具子集，必须在只读模板内（默认 ${SWARM_MEMBER_READONLY_TOOLS.join('/')}）；`
        + `写类 ${SWARM_MEMBER_WRITE_TOOLS.join('/')} 默认不授予，声明超集返回 E_SWARM_TOOL_NOT_ALLOWED`,
    },
  }, ['goal', 'members']),
  outputSchema: object({
    swarm: swarmEntity,
    swarm_id: str(),
    status: swarmStatusEnum,
    depth: integer(0),
    members: membersArray,
    counts: countsEntity,
    member_tools: { type: 'array', items: str(), description: '本次真实授予每个成员的只读工具集合' },
    duplicate: bool('保留字段：spawn 不做幂等复用，重复调用会创建新的 Swarm'),
  }, ['swarm', 'swarm_id', 'status', 'depth', 'members', 'counts', 'member_tools', 'duplicate']),
  risk: 'medium',
  idempotent: false,
  timeoutMs: 30_000,
  rateLimit: { per_minute: 30, concurrency: 2 },
  /**
   * 自主 Agent 创建小队 = 创建多个真实 Agent/任务/运行，属于需要老板确认的治理动作：
   * 声明 required 后由 invoke → policy → approval-service 走既有审批中心（E_APPROVAL_REQUIRED），
   * owner/trustedInternal 直接执行，不用裸 SQL 绕过审批。
   */
  approval: 'required',
  permissions: ['swarm.write'],
  limits: {
    max_members: HARD_LIMITS.maxSwarmAgents,
    max_depth: HARD_LIMITS.maxSwarmDepth,
    max_budget: HARD_LIMITS.maxSwarmBudget,
    default_member_budget: 50_000,
  },
  examples: [{
    input: {
      goal: '完成官网改版方案',
      members: [
        { name: 'researcher', role: 'research', task: '调研竞品信息架构' },
        { name: 'designer', role: 'design', task: '输出三套首页方案' },
      ],
      budget: 120_000,
    },
    output: { swarm_id: 'swarm_example', status: 'running', depth: 0 },
    description: '成员并行运行；用 swarm_status / swarm_wait 获取真实终态。',
  }],
  run: async (input, ctx) => {
    const detail = await spawnSwarm(ctx, input);
    return {
      swarm: swarmOut(detail.swarm),
      swarm_id: detail.swarm.swarm_id,
      status: detail.swarm.status,
      depth: detail.swarm.depth,
      members: detail.members.map(memberOut),
      counts: countsOut(detail.counts),
      member_tools: [...detail.member_tools],
      duplicate: false,
    };
  },
});
