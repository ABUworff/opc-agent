import { Type } from '@sinclair/typebox';
import type { ToolDefinition } from '@opc-agent/shared';
import { HARD_LIMITS } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';
import { recordAudit, emitPlatformEvent, newId, nowIso } from '../../data/platform-repository.js';

const meta = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' as const, additionalProperties: false };


export const whoami: ToolDefinition = {
  name: 'whoami', shard: 'system', tier: 'system', family: 'identity',
  description: '查看当前已认证的用户、Agent、租户、Session 与权限边界',
  inputSchema: Type.Object({}, meta),
  outputSchema: Type.Object({
    tenant_id: Type.String(), actor_type: Type.String(), actor_id: Type.String(),
    agent_id: Type.Union([Type.String(), Type.Null()]), session_id: Type.String(),
    role: Type.String(), autonomy: Type.String(), grants: Type.Array(Type.String()),
  }, meta),
  errors: [{ code: 'E_AGENT_NOT_FOUND', meaning: 'Agent 不存在或跨租户' }],
  retryable: false, risk: 'low', sideEffects: 'read', idempotent: true, approval: 'none',
  exposures: ['agent', 'http', 'internal'],
  run: async (_input, ctx) => {
    const agentId = ctx.agentId ?? null;
    const agent = agentId ? getDb().sqlite.prepare(`
      SELECT role, autonomy, status FROM agents WHERE id=? AND tenant_id=? AND archived_at IS NULL
    `).get(agentId, ctx.tenantId) as { role: string; autonomy: string; status: string } | undefined : undefined;
    if (agentId && !agent) throw new Error('E_AGENT_NOT_FOUND: 当前 Agent 不属于该租户');
    const grants = agentId ? (getDb().sqlite.prepare(`
      SELECT tool_name FROM tool_grants WHERE tenant_id=? AND agent_id=? AND allowed=1 ORDER BY tool_name
    `).all(ctx.tenantId, agentId) as Array<{ tool_name: string }>).map((r) => r.tool_name) : [];
    return {
      tenant_id: ctx.tenantId, actor_type: ctx.actor?.type ?? 'system', actor_id: ctx.actor?.id ?? 'system',
      agent_id: agentId, session_id: ctx.sessionId,
      role: agent?.role ?? (ctx.actor?.type === 'owner' ? 'owner' : 'system'),
      autonomy: agent?.autonomy ?? 'low', grants,
    };
  },
};

export const budgetStatus: ToolDefinition = {
  name: 'budget_status', shard: 'system', tier: 'system', family: 'budget',
  description: '查看当前 Agent 当日/单次预算和实际工具、模型用量',
  inputSchema: Type.Object({ agent_id: Type.Optional(Type.String()) }, meta),
  outputSchema: Type.Object({
    agent_id: Type.String(), daily_limit: Type.Number(), run_limit: Type.Number(),
    daily_used: Type.Number(), run_used: Type.Number(), currency_unit: Type.String(),
    exhausted: Type.Boolean(), hard_max_tool_turns: Type.Integer(),
  }, meta),
  errors: [{ code: 'E_FORBIDDEN', meaning: '不能查询其他 Agent 预算' }],
  retryable: false, risk: 'low', sideEffects: 'read', idempotent: true, approval: 'none',
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    const requested = (input as { agent_id?: string }).agent_id;
    const agentId = ctx.agentId ?? requested;
    if (!agentId) throw new Error('E_AGENT_IDENTITY_REQUIRED: 缺少 agent_id');
    if (ctx.agentId && agentId !== ctx.agentId) throw new Error('E_FORBIDDEN: 只能查看自己的预算');
    const agent = getDb().sqlite.prepare(`
      SELECT budget_daily, budget_per_run FROM agents WHERE id=? AND tenant_id=?
    `).get(agentId, ctx.tenantId) as { budget_daily: number | null; budget_per_run: number | null } | undefined;
    if (!agent) throw new Error('E_AGENT_NOT_FOUND');
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const daily = getDb().sqlite.prepare(`
      SELECT COALESCE(SUM(cost),0) AS n FROM budget_usage WHERE tenant_id=? AND agent_id=? AND at>=?
    `).get(ctx.tenantId, agentId, start.toISOString()) as { n: number };
    const run = ctx.runId ? getDb().sqlite.prepare(`
      SELECT COALESCE(SUM(cost),0) AS n FROM budget_usage WHERE tenant_id=? AND run_id=?
    `).get(ctx.tenantId, ctx.runId) as { n: number } : { n: 0 };
    return {
      agent_id: agentId, daily_limit: agent.budget_daily ?? 1_000_000,
      run_limit: agent.budget_per_run ?? 100_000, daily_used: daily.n, run_used: run.n,
      currency_unit: 'credit', exhausted: daily.n >= (agent.budget_daily ?? 1_000_000)
        || run.n >= (agent.budget_per_run ?? 100_000),
      hard_max_tool_turns: HARD_LIMITS.maxToolTurnsPerRun,
    };
  },
};

export const ownerNotify: ToolDefinition = {
  name: 'owner_notify', shard: 'system', tier: 'system', family: 'owner',
  description: '向老板工作台发送持久化通知；不视为已获答复',
  inputSchema: Type.Object({
    title: Type.String({ minLength: 1, maxLength: 160 }),
    body: Type.String({ minLength: 1, maxLength: 4000 }),
    kind: Type.Optional(Type.Union([Type.Literal('info'), Type.Literal('warning'), Type.Literal('approval')])),
  }, meta),
  outputSchema: Type.Object({ request_id: Type.String(), status: Type.String(), at: Type.String() }, meta),
  errors: [{ code: 'E_FORBIDDEN', meaning: '身份无效' }],
  retryable: false, risk: 'low', sideEffects: 'write', idempotent: false, approval: 'none',
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    const i = input as { title: string; body: string; kind?: string };
    const id = newId('owner'); const at = nowIso();
    getDb().sqlite.prepare(`
      INSERT INTO owner_requests (id,tenant_id,agent_id,run_id,kind,title,body,status,created_at)
      VALUES (?,?,?,?,?,?,?,'pending',?)
    `).run(id, ctx.tenantId, ctx.agentId ?? null, ctx.runId ?? null, i.kind ?? 'info', i.title, i.body, at);
    emitPlatformEvent(ctx.tenantId, 'owner.requested', { request_id: id, kind: i.kind ?? 'info', title: i.title, agent_id: ctx.agentId });
    return { request_id: id, status: 'pending', at };
  },
};

export const ownerAsk: ToolDefinition = {
  name: 'owner_ask', shard: 'system', tier: 'system', family: 'owner',
  description: '向老板提问并持久化等待答复；首次调用返回 waiting，resume_token 可续查',
  inputSchema: Type.Object({
    question: Type.String({ minLength: 1, maxLength: 4000 }),
    title: Type.Optional(Type.String({ maxLength: 160 })),
    timeout_ms: Type.Optional(Type.Integer({ minimum: 1000, maximum: 86_400_000 })),
    resume_token: Type.Optional(Type.String()),
  }, meta),
  outputSchema: Type.Object({
    request_id: Type.String(), status: Type.String(), answer: Type.Union([Type.String(), Type.Null()]),
    wait_id: Type.Union([Type.String(), Type.Null()]), resume_token: Type.Union([Type.String(), Type.Null()]),
  }, meta),
  errors: [{ code: 'E_OWNER_REQUEST_NOT_FOUND', meaning: '问题不存在或跨租户' }],
  retryable: false, risk: 'medium', sideEffects: 'write', idempotent: true, approval: 'none',
  exposures: ['agent', 'http', 'internal'],
  run: async (input, ctx) => {
    const i = input as { question: string; title?: string; timeout_ms?: number; resume_token?: string };
    if (i.resume_token) {
      const wait = getDb().sqlite.prepare(`
        SELECT * FROM waits WHERE tenant_id=? AND resume_token=? AND session_id=?
      `).get(ctx.tenantId, i.resume_token, ctx.sessionId) as Record<string, unknown> | undefined;
      if (!wait) throw new Error('E_WAIT_NOT_FOUND');
      const request = getDb().sqlite.prepare('SELECT * FROM owner_requests WHERE id=? AND tenant_id=?')
        .get(String(wait.condition_json ? JSON.parse(String(wait.condition_json)).request_id : ''), ctx.tenantId) as Record<string, unknown> | undefined;
      return {
        request_id: String(request?.id ?? ''), status: String(wait.status), answer: request?.response ? String(request.response) : null,
        wait_id: String(wait.id), resume_token: i.resume_token,
      };
    }
    const id = newId('ask'); const at = nowIso();
    getDb().sqlite.prepare(`
      INSERT INTO owner_requests (id,tenant_id,agent_id,run_id,kind,title,body,status,created_at,expires_at)
      VALUES (?,?,?,?,'question',?,?,'pending',?,?)
    `).run(id, ctx.tenantId, ctx.agentId ?? null, ctx.runId ?? null, i.title ?? '员工提问', i.question, at,
      new Date(Date.now() + (i.timeout_ms ?? 30 * 60_000)).toISOString());
    let wait: { id: string; resume_token: string } | null = null;
    try {
      const runtime = await import('../../runtime/wait-service.js');
      wait = runtime.createWait({
        tenantId: ctx.tenantId, agentId: ctx.agentId, sessionId: ctx.sessionId, runId: ctx.runId,
        kind: 'owner', condition: { request_id: id }, timeoutMs: i.timeout_ms ?? 30 * 60_000,
      });
    } catch { /* runtime 尚未加载时仍保留 owner_request；由 API 答复接口直接查询 */ }
    emitPlatformEvent(ctx.tenantId, 'owner.asked', { request_id: id, title: i.title ?? '员工提问', agent_id: ctx.agentId });
    recordAudit({ tenantId: ctx.tenantId, actor: ctx.actor ?? { type: 'system', id: 'system' }, action: 'owner.ask', entityType: 'owner_request', entityId: id, summary: i.title ?? '员工提问', risk: 'low' });
    return { request_id: id, status: wait ? 'waiting' : 'pending', answer: null, wait_id: wait?.id ?? null, resume_token: wait?.resume_token ?? null };
  },
};

export const tools = [whoami, budgetStatus, ownerNotify, ownerAsk];
