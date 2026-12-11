/**
 * 通用平台 API 子路由。由 routes.ts 在鉴权/租户校验后委托。
 * 只读列表使用白名单资源；写操作仍走具体服务/统一 invoke，不在此拼业务 SQL。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { getDb } from '../data/db.js';
import { ensureTenant } from '../data/tenant.js';
import { listPlatform, resourceNames, getPlatform } from '../data/platform-query.js';
import {
  emitPlatformEvent, listPlatformEvents, subscribePlatformEvents,
} from '../data/platform-repository.js';
import { getTool, listTools } from '../tools/registry.js';
import { invokeByName, type InvokeResult } from '../tools/invoke.js';
import { traceManagementAction, describeValue } from '../trace/management-trace.js';
import { getSession } from '../session/session.js';
import { ensureOwnerConsoleSession, OWNER_CONSOLE_SESSION_ALIAS } from './owner-session.js';
import { httpStatusForCode } from './routes.js';

export interface PlatformActor { type: 'owner' | 'admin' | 'agent'; id: string; agentId?: string }

export interface PlatformRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  segments: string[];
  body: unknown;
  actor: PlatformActor;
}

export async function handlePlatformRoute(ctx: PlatformRouteContext): Promise<boolean> {
  const { req, res, url, segments, actor } = ctx;
  const method = req.method ?? 'GET';
  // /api/platform/<resource>...
  if (segments[0] !== 'platform') return false;
  const tenantId = requireTenant(url, ctx.body);
  ensureTenant(getDb().dataRoot, tenantId);

  if (segments[1] === 'events' && method === 'GET') {
    await streamEvents(ctx, tenantId);
    return true;
  }
  if (segments[1] === 'tools' && method === 'GET') {
    const name = segments[2];
    if (name) {
      const tool = getTool(name);
      if (!tool) throw new Error('E_TOOL_MISSING: 工具不存在');
      send(res, 200, { tool: publicTool(tool, true) });
    } else {
      send(res, 200, { tools: listTools(url.searchParams.get('keyword') ?? undefined).map((t) => publicTool(t, false)) });
    }
    return true;
  }
  if (segments[1] === 'tools' && segments[2] === 'invoke' && method === 'POST') {
    return false; // 由旧 /api/tools/invoke 统一处理，避免第二执行入口
  }
  // 只读 CU 状态（owner 入口）：控制台要能显示「是否急停 / 当前执行器 / 本会话权限」。
  // 这里不新增任何执行路径：只读 cu_stops / cu_permissions 与当前 adapter 的停止标志。
  if (segments[1] === 'cu' && segments[2] === 'status' && method === 'GET') {
    const sessionId = (url.searchParams.get('session_id') ?? '').trim();
    if (!sessionId) throw new Error('E_SCHEMA_INVALID: session_id 必填');
    // 跨租户或不存在的 session 一律 404，不泄露其他租户的状态。
    if (!getSession(sessionId, tenantId)) {
      throw new Error('E_SESSION_NOT_FOUND: 该 session 不属于此租户或不存在');
    }
    const { isStopped, getSessionPermission } = await import('../tools/tools/cu-policy.js');
    const { getCuAdapter } = await import('../tools/tools/cu-adapter.js');
    const adapter = getCuAdapter();
    send(res, 200, {
      stopped: isStopped(tenantId, sessionId) || adapter.isStopped(),
      adapter: adapter.name,
      permission: getSessionPermission(tenantId, sessionId),
      session_id: sessionId,
    });
    return true;
  }
  if (segments[1] === 'cu' && segments[2] === 'permission' && method === 'POST') {
    if (actor.type === 'agent') throw new Error('E_PERMISSION_DENIED: 只有 owner/admin 可调整 CU 权限');
    const body = asRecord(ctx.body);
    const sessionId = String(body.session_id ?? '');
    const targetAgent = body.agent_id ? String(body.agent_id) : '';
    const permissionValue = String(body.permission ?? '');
    const { setSessionPermission } = await import('../tools/tools/cu-policy.js');
    // 权限变更属于管理动作：补一条 trace，input 只留谁的哪个会话改成了什么，不含理由原文。
    const permission = await traceManagementAction({
      tenantId, action: 'platform.cu.permission', actor, sessionId, agentId: targetAgent || null,
    }, {
      session_id: sessionId || null,
      agent_id: targetAgent || null,
      permission: permissionValue,
      has_reason: typeof body.reason === 'string' && body.reason.length > 0,
    }, () => setSessionPermission({
      tenantId, sessionId, agentId: targetAgent,
      permission: permissionValue, actor, reason: typeof body.reason === 'string' ? body.reason : undefined,
    }));
    send(res, 200, { permission });
    return true;
  }
  if (segments[1] === 'cu' && segments[2] === 'estop' && method === 'POST') {
    if (actor.type === 'agent') throw new Error('E_PERMISSION_DENIED: 只有 owner/admin 可急停或恢复 CU');
    const body = asRecord(ctx.body);
    const stopped = body.stopped !== false;
    const scopeSession = body.session_id ? String(body.session_id) : '';
    const { setStopped } = await import('../tools/tools/cu-policy.js');
    // 急停是全租户/全会话级的治理动作，执行器停止也放在同一条 trace 的耗时里。
    await traceManagementAction({
      tenantId, action: 'platform.cu.estop', actor, sessionId: scopeSession,
    }, {
      stopped,
      scope: scopeSession ? 'session' : 'global',
      session_id: scopeSession || null,
      has_reason: typeof body.reason === 'string' && body.reason.length > 0,
    }, async () => {
      setStopped({
        tenantId, sessionId: body.session_id ? scopeSession : undefined,
        stopped, reason: typeof body.reason === 'string' ? body.reason : undefined, actor,
      });
      const { getCuAdapter } = await import('../tools/tools/cu-adapter.js');
      if (stopped) getCuAdapter().stop();
      else getCuAdapter().reset();
      return { stopped };
    });
    send(res, 200, { stopped });
    return true;
  }
  if (segments[1] === 'owner-requests' && segments[2] && segments[3] === 'respond' && method === 'POST') {
    if (actor.type === 'agent') throw new Error('E_FORBIDDEN: 只有老板/管理员可回答');
    const body = asRecord(ctx.body);
    const response = typeof body.response === 'string' ? body.response.trim() : '';
    if (!response || response.length > 4000) throw new Error('E_SCHEMA_INVALID: response 长度必须为 1–4000');
    // 读写都走 owner_requests 仓储：路由不再自己拼 SELECT/UPDATE，也不在路由里判幂等。
    const { respondOwnerRequest } = await import('../data/owner-requests.js');
    const answered = respondOwnerRequest(tenantId, segments[2], response);
    if (answered.duplicate) {
      send(res, 200, {
        request_id: answered.request_id, status: answered.status,
        response: answered.response, duplicate: true,
      });
      return true;
    }
    const { resolveMatchingEvent } = await import('../runtime/wait-service.js');
    await resolveMatchingEvent(tenantId, 'owner', { request_id: answered.request_id }, {
      response: answered.response, responded_at: answered.responded_at,
    });
    send(res, 200, {
      request_id: answered.request_id, status: answered.status,
      response: answered.response, responded_at: answered.responded_at,
    });
    return true;
  }
  if (segments[1] === 'agents' && segments[2] === 'runs' && method === 'POST') {
    const body = asRecord(ctx.body);
    const agentId = String(body.agent_id ?? '');
    const requestedSession = typeof body.session_id === 'string' ? body.session_id.trim() : '';
    const { startAgentRun } = await import('../runtime/agent-loop.js');
    // 起运行是管理动作里唯一有真实副作用的入口：补一条 trace（只记谁/对谁/入参规模，不记正文）。
    const run = await traceManagementAction({
      tenantId, action: 'platform.agent_run.start', actor, agentId: agentId || null,
      sessionId: requestedSession
        || ((result) => String((result as { session_id?: unknown } | null)?.session_id ?? '')),
    }, {
      agent_id: agentId || null,
      session_id: requestedSession || null,
      has_idempotency_key: typeof body.idempotency_key === 'string' && body.idempotency_key.length > 0,
      input: describeValue(body.input ?? body),
    }, () => startAgentRun({
      tenantId, agentId: String(body.agent_id ?? ''), input: body.input ?? body,
      sessionId: typeof body.session_id === 'string' ? body.session_id : undefined,
      idempotencyKey: typeof body.idempotency_key === 'string' ? body.idempotency_key : undefined,
    }));
    send(res, 202, run);
    return true;
  }
  if (segments[1] === 'approvals' && segments[2] && segments[3] === 'decide' && method === 'POST') {
    if (actor.type === 'agent') throw new Error('E_FORBIDDEN: Agent 不能批准自己或同类的审批');
    const body = asRecord(ctx.body);
    const decision = body.decision === 'approved' || body.decision === 'rejected' ? body.decision : null;
    if (!decision) throw new Error('E_APPROVAL_DECISION_INVALID: decision 只能是 approved/rejected');
    const { decideApproval } = await import('../approvals/approval-service.js');
    const reason = typeof body.reason === 'string' ? body.reason : '';
    const result = await decideApproval(tenantId, segments[2], actor, decision, reason);
    if (!result.noop && result.run_id) {
      // 续跑仍在同一执行路径（executeRun）上；这里不阻塞 HTTP 响应，但失败必须可见：
      // 记录日志 + agent.run.resume_deferred 事件，由 RunRecoveryScheduler 兜底重试。
      const { resumeRunAfterApproval } = await import('../runtime/agent-loop.js');
      void resumeRunAfterApproval(result.approval_id, decision, reason)
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          const code = /^(E_[A-Z0-9_]+)/.exec(message)?.[1] ?? 'E_APPROVAL_RESUME_FAILED';
          console.error('[approval-resume]', result.approval_id, message);
          try {
            emitPlatformEvent(tenantId, 'agent.run.resume_deferred', {
              run_id: result.run_id, approval_id: result.approval_id, decision,
              error: code, retry: 'run-recovery-scheduler',
            });
          } catch (emitErr) {
            console.error('[approval-resume]', emitErr instanceof Error ? emitErr.message : String(emitErr));
          }
        });
    }
    send(res, 200, result);
    return true;
  }
  if (segments[1] === 'approvals' && method === 'GET') {
    const status = url.searchParams.get('status') ?? undefined;
    const result = listPlatform({ tenantId, resource: 'approvals', filters: { status }, limit: numberParam(url, 'limit', 50), offset: numberParam(url, 'offset', 0) });
    send(res, 200, result);
    return true;
  }
  if (segments[1] === 'agents' && segments[2] && method === 'PATCH') {
    const body = asRecord(ctx.body);
    const { updateAgent } = await import('../org/service.js');
    send(res, 200, { agent: updateAgent(tenantId, segments[2], actor, body) });
    return true;
  }
  if (segments[1] === 'agents' && segments[2] === 'grants' && method === 'PUT') {
    const body = asRecord(ctx.body);
    const agentId = String(body.agent_id ?? '');
    const grants = Array.isArray(body.grants) ? body.grants : [];
    const { setToolGrants } = await import('../org/service.js');
    send(res, 200, { grants: setToolGrants(tenantId, agentId, actor, grants) });
    return true;
  }
  if (segments[1] === 'heartbeats' && segments[2] && segments[3] === 'cancel' && method === 'POST') {
    const { cancelHeartbeat } = await import('../runtime/heartbeat-service.js');
    send(res, 200, cancelHeartbeat(tenantId, segments[2], actor));
    return true;
  }
  if (segments[1] === 'waits' && segments[2] && segments[3] === 'cancel' && method === 'POST') {
    const { cancelWait } = await import('../runtime/wait-service.js');
    send(res, 200, await cancelWait(tenantId, segments[2], actor));
    return true;
  }

  /* ------------------------------------------------------------------ *
   * 写接口（Task 11）：全部经统一 invoke 执行，不新增绕过 tool 的执行路径。
   * 身份只来自本地入口（handleRequest 固定 owner actor）；请求体里的
   * actor / agentId / trustedInternal / session 归属等字段一律不采纳。
   * ------------------------------------------------------------------ */

  if (segments[1] === 'tasks' && method === 'POST') {
    const body = asRecord(ctx.body);
    if (!segments[2]) {
      // {input:{...}} 优先（与 /api/tools/invoke 同构）；也接受扁平字段，方便表单直传。
      const input = hasObjectInput(body) ? body.input : pickFields(body, TASK_CREATE_FIELDS);
      return writeResult(res, await invokeByName('task_create', input, invokeOptions(tenantId, body, actor)), 201);
    }
    if (segments[3] === 'complete') {
      const input = routeScopedInput(body, 'task_id', segments[2]);
      const result = await invokeByName('task_complete', input, invokeOptions(tenantId, body, actor));
      return writeResult(res, result, 200);
    }
  }

  if (segments[1] === 'swarms' && method === 'POST') {
    const body = asRecord(ctx.body);
    if (!segments[2]) {
      const result = await invokeByName('swarm_spawn', toolInput(body), invokeOptions(tenantId, body, actor));
      return writeResult(res, result, 201);
    }
    if (segments[3] === 'cancel') {
      const input = routeScopedInput(body, 'swarm_id', segments[2]);
      if (input.reason === undefined || input.reason === null || input.reason === '') input.reason = '老板在控制台取消';
      const result = await invokeByName('swarm_cancel', input, invokeOptions(tenantId, body, actor));
      return writeResult(res, result, 200);
    }
    if (segments[3] === 'aggregate') {
      const input = routeScopedInput(body, 'swarm_id', segments[2]);
      const result = await invokeByName('swarm_aggregate', input, invokeOptions(tenantId, body, actor));
      return writeResult(res, result, 200);
    }
  }

  if (segments[1] === 'skills' && method === 'POST') {
    const body = asRecord(ctx.body);
    if (!segments[2]) {
      const result = await invokeByName('skill_register', toolInput(body), invokeOptions(tenantId, body, actor));
      return writeResult(res, result, 201);
    }
    const action = SKILL_ACTIONS[segments[3] ?? ''];
    if (action) {
      // 路径 id 是权威标识；body.input 里若给了不同的 id 直接 400，不静默覆盖调用方意图。
      const input = { ...routeScopedInput(body, 'skill_id', segments[2]) };
      if (action.needsAgent) input.agent_id = requireAgentId(body);
      const result = await invokeByName(action.name, input, invokeOptions(tenantId, body, actor));
      return writeResult(res, result, 200);
    }
  }

  if (segments[1] === 'plugins' && method === 'POST') {
    const body = asRecord(ctx.body);
    if (!segments[2]) {
      const result = await invokeByName('plugin_install', toolInput(body), invokeOptions(tenantId, body, actor));
      return writeResult(res, result, 201);
    }
    const action = PLUGIN_ACTIONS[segments[3] ?? ''];
    if (action) {
      const input = { ...routeScopedInput(body, 'plugin_id', segments[2]) };
      if (action.needsAgent) input.agent_id = requireAgentId(body);
      if (action.name === 'plugin_trust' && input.trusted === undefined) input.trusted = true;
      if (action.needsApproval && !input.approval_id) {
        // 审批 id 只从库里该插件的安装记录取；不接受前端随意指定别的插件/动作的审批。
        const plugin = getPlatform(tenantId, 'plugins', segments[2]);
        if (!plugin) throw new Error('E_PLUGIN_NOT_FOUND: 插件不存在或不属于当前租户');
        if (!plugin.approval_id) throw new Error('E_PLUGIN_APPROVAL_INVALID: 该插件没有登记安装审批');
        input.approval_id = String(plugin.approval_id);
      }
      const result = await invokeByName(action.name, input, invokeOptions(tenantId, body, actor));
      return writeResult(res, result, 200);
    }
  }

  const resource = segments[1];
  if (!resource || !resourceNames().includes(resource)) return false;
  if (method === 'GET' && segments[2]) {
    const item = getPlatform(tenantId, resource, segments[2]);
    if (!item) throw new Error('E_NOT_FOUND: 资源不存在或不属于当前租户');
    send(res, 200, { item });
    return true;
  }
  if (method === 'GET') {
    const filters: Record<string, string> = {};
    for (const key of ['status', 'agent_id', 'assignee_agent_id', 'group_id', 'conversation_id', 'goal_id', 'plan_id', 'swarm_id', 'session_id', 'kind', 'enabled', 'allowed', 'approved', 'parent_id']) {
      const value = url.searchParams.get(key);
      if (value !== null) filters[key] = value;
    }
    const result = listPlatform({
      tenantId, resource, filters,
      limit: numberParam(url, 'limit', 50), offset: numberParam(url, 'offset', 0),
      includeArchived: url.searchParams.get('include_archived') === '1',
    });
    send(res, 200, result);
    return true;
  }
  if (method === 'POST' && resource === 'messages') {
    const body = asRecord(ctx.body);
    const tool = body.kind === 'group' ? 'group_send' : 'dm_send';
    const result = await invokeByName(tool, body.input ?? {}, invokeOptions(tenantId, body, actor));
    // 与新增写接口一致：失败按错误码映射状态，不再一律 400。
    return writeResult(res, result, 201);
  }
  return false;
}

export function requireTenant(url: URL, body: unknown): string {
  const fromBody = body && typeof body === 'object' ? (body as Record<string, unknown>).tenant_id : undefined;
  const tenantId = url.searchParams.get('tenant_id') ?? (typeof fromBody === 'string' ? fromBody : '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) {
    throw new Error('E_TENANT_ID_INVALID: tenant_id 必填且只能含字母数字 _-');
  }
  return tenantId;
}

/**
 * 统一 invoke 选项（owner 入口）。
 * session 解析规则：
 * - 未传或传 `owner-console` 别名 → 该租户真实持久化的 owner 控制台 session（不再伪造 session_id）；
 * - 传了具体 session_id → 必须是本租户已存在的 session，跨租户/不存在统一 404；
 * - agent 身份必须显式带 session（不继承 owner 会话，防越权借用）。
 * 身份与 trustedInternal 不来自请求体：actor 由本地入口注入，trustedInternal 恒为 false。
 */
export function invokeOptions(tenantId: string, body: unknown, actor: PlatformActor) {
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const requested = typeof record.session_id === 'string' ? record.session_id.trim() : '';
  let sessionId: string;
  if (!requested || requested === OWNER_CONSOLE_SESSION_ALIAS) {
    if (actor.type === 'agent') throw new Error('E_SESSION_NOT_FOUND: Agent 调用必须显式提供本租户 session_id');
    sessionId = ensureOwnerConsoleSession(tenantId);
  } else {
    if (!getSession(requested, tenantId)) {
      throw new Error('E_SESSION_NOT_FOUND: 该 session 不属于此租户或不存在');
    }
    sessionId = requested;
  }
  return {
    sessionId, tenantId,
    tenantDir: path.join(getDb().dataRoot, 'tenants', tenantId),
    actor: actor.type === 'agent' ? { type: 'agent' as const, id: actor.agentId ?? actor.id, agent_id: actor.agentId ?? actor.id } : actor,
    agentId: actor.type === 'agent' ? actor.agentId ?? actor.id : null,
    trustedInternal: false,
    maxRetries: 0,
  };
}

/* ------------------------- 写接口（Task 11）辅助 ------------------------- */

/** task_create 的扁平字段白名单：显式排除 creator_agent_id 等身份字段。 */
const TASK_CREATE_FIELDS = [
  'title', 'description', 'assignee_agent_id', 'priority', 'due_at',
  'depends_on', 'goal_id', 'parent_task_id', 'acceptance', 'idempotency_key',
] as const;

/** 请求体里的上下文/身份保留键：扁平模式下不透传进工具输入。 */
const RESERVED_INPUT_KEYS = new Set([
  'tenant_id', 'session_id', 'input', 'actor', 'actor_id',
  'agentId', 'agent_id', 'trustedInternal', 'trusted_internal',
]);

interface WriteAction { name: string; needsAgent?: boolean; needsApproval?: boolean }

const SKILL_ACTIONS: Record<string, WriteAction> = {
  enable: { name: 'skill_enable' },
  disable: { name: 'skill_disable' },
  bind: { name: 'skill_bind', needsAgent: true },
  unbind: { name: 'skill_unbind', needsAgent: true },
};

const PLUGIN_ACTIONS: Record<string, WriteAction> = {
  apply: { name: 'plugin_install_apply', needsApproval: true },
  trust: { name: 'plugin_trust' },
  enable: { name: 'plugin_enable' },
  disable: { name: 'plugin_disable' },
  bind: { name: 'plugin_bind', needsAgent: true },
  unbind: { name: 'plugin_unbind', needsAgent: true },
};

function hasObjectInput(body: Record<string, unknown>): boolean {
  const nested = body.input;
  return Boolean(nested) && typeof nested === 'object' && !Array.isArray(nested);
}

/** {input:{...}} 优先；否则取扁平字段并剔除上下文/身份保留键。 */
function toolInput(body: Record<string, unknown>): Record<string, unknown> {
  if (hasObjectInput(body)) return body.input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!RESERVED_INPUT_KEYS.has(key)) out[key] = value;
  }
  return out;
}

/** 白名单取值：body.input 优先，其次扁平字段。 */
function pickFields(body: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const nested = hasObjectInput(body) ? body.input as Record<string, unknown> : {};
  const out: Record<string, unknown> = {};
  for (const key of fields) {
    if (nested[key] !== undefined) out[key] = nested[key];
    else if (body[key] !== undefined) out[key] = body[key];
  }
  return out;
}

/**
 * 以路径 id 为准构造入参；body.input/扁平字段里给了不同 id 时返回 400（E_PATH_*_MISMATCH），
 * 避免“路由指向 A、实际改了 B”的静默错位。
 */
function routeScopedInput(body: Record<string, unknown>, key: string, pathId: string): Record<string, unknown> {
  const input = { ...toolInput(body) };
  const provided = input[key];
  if (provided !== undefined && provided !== null && String(provided) !== pathId) {
    throw new Error(`E_PATH_${key.toUpperCase()}_MISMATCH: 路径 ${key}=${pathId} 与请求体 ${String(provided)} 不一致`);
  }
  input[key] = pathId;
  return input;
}

/** bind/unbind 的目标 Agent：只从请求体读，作为工具入参由工具自身校验存在/启用/同租户。 */
function requireAgentId(body: Record<string, unknown>): string {
  const nested = hasObjectInput(body) ? body.input as Record<string, unknown> : {};
  const raw = nested.agent_id ?? body.agent_id;
  const agentId = typeof raw === 'string' ? raw.trim() : '';
  if (!agentId) throw new Error('E_SCHEMA_INVALID: agent_id 必填（string）');
  return agentId;
}

/**
 * 写接口统一响应：invoke 结果原样返回（{ok:true,output} / {ok:false,error}），
 * HTTP 状态用与入口异常一致的错误码映射（400/402/403/404/409/429），不吞异常、不伪造成功。
 */
function writeResult(res: ServerResponse, result: InvokeResult<unknown>, okStatus: number): true {
  send(res, result.ok ? okStatus : httpStatusForCode(result.error.code), result);
  return true;
}

function publicTool(tool: ReturnType<typeof getTool>, detail: boolean): Record<string, unknown> {
  if (!tool) return {};
  return {
    name: tool.name, shard: tool.shard, family: tool.family, tier: tool.tier,
    description: tool.description, risk: tool.risk, side_effects: tool.sideEffects,
    idempotent: tool.idempotent, approval: tool.approval, rate_limit: tool.rateLimit,
    timeout_ms: tool.timeoutMs, permissions: tool.permissions, limits: tool.limits,
    ...(detail ? { inputSchema: tool.inputSchema, outputSchema: tool.outputSchema, errors: tool.errors, examples: tool.examples ?? [] } : {}),
  };
}

async function streamEvents(ctx: PlatformRouteContext, tenantId: string): Promise<void> {
  const { req, res, url } = ctx;
  const origin = req.headers.origin;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // 入口已拒绝跨站 Origin；这里只回显已允许的本地源，不再通配。
    ...(origin ? { 'access-control-allow-origin': origin } : {}),
  });
  res.write('retry: 2000\n\n');
  let lastId = Number(req.headers['last-event-id'] ?? url.searchParams.get('after_id') ?? 0);
  for (const event of listPlatformEvents(tenantId, lastId, 200)) {
    res.write(`id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
    lastId = event.id;
  }
  const unsubscribe = subscribePlatformEvents(tenantId, (event) => {
    if (event.id <= lastId) return;
    lastId = event.id;
    res.write(`id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 25_000);
  req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
}

function numberParam(url: URL, key: string, fallback: number): number {
  const raw = Number(url.searchParams.get(key) ?? fallback);
  return Number.isFinite(raw) ? Math.trunc(raw) : fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('E_SCHEMA_INVALID: 请求体必须是对象');
  return value as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}
