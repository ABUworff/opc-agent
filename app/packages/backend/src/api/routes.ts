/**
 * HTTP API 层：Node 原生 http，Ajv draft-07 入参校验
 * 职责边界：只做参数校验 + 调系统工具 + 返回结果，不含业务逻辑（分片约束）
 */
import AjvModule from 'ajv';

const Ajv = AjvModule as unknown as new (opts?: object) => import('ajv').default;
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { Static } from '@sinclair/typebox';
import {
  CreateSessionInput, TraceQueryInput, InjectEventApiInput, SimulateOutreachInput,
  type HealthOutput,
} from '@opc-agent/shared';
import { queryTraces } from '../trace/tracer.js';
import { getSession, createSession } from '../session/session.js';
import { ensureOwnerConsoleSession, OWNER_CONSOLE_SESSION_ALIAS } from './owner-session.js';
import { ensureTenant } from '../data/tenant.js';
import { getDb } from '../data/db.js';
import { eventQueue } from '../trigger/queue.js';
import { simulateOutreach } from '../trigger/index.js';
import { LOCAL_TOKEN_HEADER } from './local-token.js';

const ajv = new Ajv({ allErrors: true, strict: false });
const validateCreateSession = ajv.compile(CreateSessionInput);
const validateTraceQuery = ajv.compile(TraceQueryInput);
const validateInjectEvent = ajv.compile(InjectEventApiInput);
const validateSimulateOutreach = ajv.compile(SimulateOutreachInput);

/**
 * HTTP /api/tools/invoke 只暴露 6 个外部基础工具。
 * 系统 / 审核 / 记忆工具（trace_write、checkpoint_write、send_message、audit_check、memory_* …）
 * 只能通过各自内部接口调用，避免外部请求伪造 trace/checkpoint/消息等内部状态。
 */
const HTTP_EXPOSED_TOOLS = new Set([
  'read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'cu',
  'create_agent', 'create_group', 'group_add_member', 'group_remove_member',
  'group_list_members', 'group_send', 'group_read', 'group_update',
  'dm_send', 'dm_read', 'dm_list', 'dm_mark_read',
  'task_create', 'create_task', 'task_update', 'task_list', 'task_cancel', 'task_complete',
  'goal_create', 'create_goal', 'goal_update', 'goal_list',
  'plan_create', 'create_plan', 'plan_update', 'plan_get', 'plan_step_complete',
  'request_approval', 'approval_status', 'whoami', 'owner_notify', 'owner_ask',
  'memory_search', 'memory_list', 'memory_forget', 'budget_status',
  'wait_for_event', 'wait_for_task', 'wait_for_agent', 'sleep',
  'heartbeat_register', 'heartbeat_cancel', 'heartbeat_list',
  'swarm_spawn', 'swarm_status', 'swarm_wait', 'swarm_aggregate', 'swarm_cancel',
  'skill_list', 'skill_get', 'skill_install', 'skill_enable', 'skill_disable',
  'plugin_list', 'plugin_install', 'plugin_enable', 'plugin_disable',
  'tool_search', 'tool_describe', 'tool_invoke',
  'web_search', 'fetch_url', 'browser',
]);
const TENANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface RouteContext {
  version: string;
}

type Route = (req: IncomingMessage, res: ServerResponse, url: URL, ctx: RouteContext) => Promise<void>;

const routes: Record<string, Partial<Record<string, Route>>> = {
  '/api/health': {
    GET: async (_req, res, _url, ctx) => {
      sendJson(res, 200, {
        ok: true,
        service: 'opc-agent-backend',
        version: ctx.version,
        data_root: getDb().dataRoot,
        node: process.version,
        time: new Date().toISOString(),
      } satisfies HealthOutput);
    },
  },
  '/api/sessions': {
    GET: async (_req, res, url) => {
      const tenantId = url.searchParams.get('tenant_id') ?? '';
      if (!TENANT_ID_PATTERN.test(tenantId)) {
        sendJson(res, 400, { error: { code: 'E_TENANT_ID_INVALID', message: 'tenant_id 必填且只能含字母数字 _-' } });
        return;
      }
      // 只列业务会话：独立 agent session（§10-2）与 memory session 不混入业务列表。
      const rows = getDb().sqlite.prepare(`
        SELECT session_id, tenant_id, status, created_at, updated_at, checkpoint
        FROM sessions
        WHERE tenant_id = ? AND kind = 'business' AND session_id NOT LIKE 'memory-%'
        ORDER BY updated_at DESC LIMIT 20
      `).all(tenantId);
      sendJson(res, 200, { sessions: rows });
    },
    POST: async (req, res, _url) => {
      const body = await readBody(req);
      if (!validateCreateSession(body)) {
        sendJson(res, 400, { error: { code: 'E_SCHEMA_INVALID', message: ajv.errorsText(validateCreateSession.errors) } });
        return;
      }
      const input = body as Static<typeof CreateSessionInput>;
      // 统一走 invoke（唯一工具出口）：输入契约、trace、错误归类都不再绕过。
      // session 尚不存在，trace 无处归属，与工具自身失败分支一致记到 bootstrap；
      // maxRetries=0：建会话有副作用，重试可能重复创建。
      const { invokeByName } = await import('../tools/invoke.js');
      const result = await invokeByName<{ session_id: string }>('session_create', input, {
        sessionId: 'bootstrap',
        tenantId: input.tenant_id,
        tenantDir: path.join(getDb().dataRoot, 'tenants', input.tenant_id),
        shard: 'system',
        // 内部固定工作流：身份只来自本机入口，不继承调用方 actor。
        trustedInternal: true,
        maxRetries: 0,
      });
      if (!result.ok) {
        sendJson(res, result.error.code === 'E_TOOL_MISSING' ? 500 : 400, result);
        return;
      }
      // 公开响应结构不变：仍返回完整 session 对象，从库里读，不依赖工具输出字段增减。
      const session = getSession(result.output.session_id, input.tenant_id) ?? result.output;
      sendJson(res, 201, session);
    },
  },
  '/api/sessions/:id': {
    GET: async (_req, res, url) => {
      const id = url.pathname.split('/')[3] ?? '';
      const tenantId = url.searchParams.get('tenant_id') ?? '';
      // tenant_id 必填：缺省时不能退化成“按 session_id 全局查”，否则可跨租户读取。
      if (!TENANT_ID_PATTERN.test(tenantId)) {
        sendJson(res, 400, { error: { code: 'E_TENANT_ID_INVALID', message: 'tenant_id 必填且只能含字母数字 _-' } });
        return;
      }
      const session = getSession(id, tenantId);
      if (!session) { sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: `未找到 session ${id}` } }); return; }
      sendJson(res, 200, session);
    },
  },
  /** T2：注入事件（被动来客 / 部门链事件）；不传 session_id 则自动新建 */
  '/api/events': {
    POST: async (req, res) => {
      const body = await readBody(req);
      if (!validateInjectEvent(body)) {
        sendJson(res, 400, { error: { code: 'E_SCHEMA_INVALID', message: ajv.errorsText(validateInjectEvent.errors) } });
        return;
      }
      const input = body as Static<typeof InjectEventApiInput>;
      const { dataRoot } = getDb();
      ensureTenant(dataRoot, input.tenant_id);
      const sessionId = input.session_id ?? createSession(input.tenant_id).session_id;
      if (input.session_id && !getSession(sessionId, input.tenant_id)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: '该 session 不属于此租户或不存在，禁止向其注入事件' } });
        return;
      }
      const event = await eventQueue.enqueue({ ...input, session_id: sessionId }, sessionId, input.auto_process !== false);
      sendJson(res, 201, { ...event, processed: eventQueue.hasProcessor() && input.auto_process !== false });
    },
    GET: async (_req, res, url) => {
      const sessionId = url.searchParams.get('session_id');
      const tenantId = url.searchParams.get('tenant_id');
      if (!sessionId || !tenantId) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      sendJson(res, 200, { events: eventQueue.list(sessionId, tenantId) });
    },
  },
  /** T2：重放 pending/failed 事件（T7 checkpoint 续跑基础） */
  '/api/events/drain': {
    POST: async (req, res) => {
      const body = await readBody(req) as { session_id?: string; tenant_id?: string };
      if (!body.session_id || !body.tenant_id) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      if (!getSession(body.session_id, body.tenant_id)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: '该 session 不属于此租户或不存在，禁止重放事件' } });
        return;
      }
      const drained = await eventQueue.drain(body.session_id, body.tenant_id);
      sendJson(res, 200, { drained });
    },
  },
  /** T2：主动找 fake 模拟（不常驻，显式调用触发） */
  '/api/trigger/outreach': {
    POST: async (req, res) => {
      const body = await readBody(req);
      if (!validateSimulateOutreach(body)) {
        sendJson(res, 400, { error: { code: 'E_SCHEMA_INVALID', message: ajv.errorsText(validateSimulateOutreach.errors) } });
        return;
      }
      const input = body as Static<typeof SimulateOutreachInput>;
      const { dataRoot } = getDb();
      ensureTenant(dataRoot, input.tenant_id);
      const sessionId = input.session_id ?? createSession(input.tenant_id).session_id;
      if (input.session_id && !getSession(sessionId, input.tenant_id)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: '该 session 不属于此租户或不存在，禁止触发线索' } });
        return;
      }
      const result = await simulateOutreach(sessionId, input.tenant_id, input.index ?? 0, input.auto_process !== false);
      sendJson(res, 201, { ...result, session_id: sessionId });
    },
  },
  /** T3：查询 session 最终产物（人工复核入口贴绝对路径） */
  '/api/artifacts': {
    GET: async (_req, res, url) => {
      const sessionId = url.searchParams.get('session_id');
      const tenantId = url.searchParams.get('tenant_id');
      if (!sessionId || !tenantId) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      // 强制校验 session 归属，防跨租户读产物
      const session = getSession(sessionId, tenantId);
      if (!session) { sendJson(res, 404, { error: { code: 'E_ARTIFACT_NOT_FOUND', message: '该 session 不属于此租户或不存在' } }); return; }
      const { getLastArtifacts } = await import('../agents/workflow.js');
      let result = getLastArtifacts(sessionId, tenantId);
      if (!result) {
        // 重启后内存 Map 为空：从持久化 reviews 恢复产物清单，不能因此把已有产物报成 404。
        const { listReviewRows } = await import('../agents/review.js');
        const rows = listReviewRows(sessionId, tenantId);
        if (rows.length) {
          const fs = await import('node:fs/promises');
          const files = await Promise.all(rows.map(async (r) => {
            try {
              const st = await fs.stat(r.artifact_path);
              return { path: r.artifact_path, type: r.item_key, bytes: st.size, missing: !st.isFile() };
            } catch {
              return { path: r.artifact_path, type: r.item_key, bytes: 0, missing: true };
            }
          }));
          result = {
            recovered_from_review_store: true,
            manifest: {
              session_id: sessionId, tenant_id: tenantId, task_index: rows.length, files,
            },
            reviews: rows.map((r) => ({
              item_key: r.item_key, review_path: r.review_path,
              artifact_path: r.artifact_path, status: r.status,
            })),
          };
        }
      }
      if (!result) { sendJson(res, 404, { error: { code: 'E_ARTIFACT_NOT_FOUND', message: '该 session 尚无部门链产物' } }); return; }
      // 持久化出站消息只记录当时的字节数；返回前按真实文件补 missing 标记，
      // 避免重启后把“文件仍在”误报成丢失或缺失字段。
      const manifest = result.manifest as { files?: Array<{ path: string; bytes?: number; missing?: boolean }> } | undefined;
      if (manifest?.files?.length) {
        const fsp = await import('node:fs/promises');
        manifest.files = await Promise.all(manifest.files.map(async (file) => {
          try {
            const st = await fsp.stat(file.path);
            return { ...file, bytes: st.size, missing: !st.isFile() };
          } catch {
            return { ...file, missing: true };
          }
        }));
      }
      sendJson(res, 200, { session_id: sessionId, tenant_id: tenantId, result });
    },
  },
  /** §10-2：查询业务 session 下各独立 agent session（强制租户归属） */
  '/api/agent-sessions': {
    GET: async (_req, res, url) => {
      const sessionId = url.searchParams.get('session_id');
      const tenantId = url.searchParams.get('tenant_id');
      if (!sessionId || !tenantId) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      if (!getSession(sessionId, tenantId)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: '该 session 不属于此租户或不存在' } });
        return;
      }
      const { listAgentSessions } = await import('../agents/agent-session.js');
      sendJson(res, 200, {
        business_session_id: sessionId,
        tenant_id: tenantId,
        agent_sessions: listAgentSessions(sessionId, tenantId),
      });
    },
  },
  /** §10-2：查询 agent 消息（入站/出站均持久化；可按 agent/direction 过滤） */
  '/api/agent-messages': {
    GET: async (_req, res, url) => {
      const sessionId = url.searchParams.get('session_id');
      const tenantId = url.searchParams.get('tenant_id');
      if (!sessionId || !tenantId) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      if (!getSession(sessionId, tenantId)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: '该 session 不属于此租户或不存在' } });
        return;
      }
      const direction = url.searchParams.get('direction');
      if (direction && direction !== 'in' && direction !== 'out') {
        sendJson(res, 400, { error: { code: 'E_AGENT_MESSAGE_FILTER_INVALID', message: 'direction 只能是 in/out' } });
        return;
      }
      const { listAgentMessages } = await import('../session/agent-bus.js');
      sendJson(res, 200, {
        business_session_id: sessionId,
        tenant_id: tenantId,
        messages: listAgentMessages(tenantId, sessionId, {
          agent: url.searchParams.get('agent') ?? undefined,
          direction: direction as 'in' | 'out' | undefined,
        }),
      });
    },
  },
  /** T7：显式从 checkpoint/失败事件恢复；不后台常驻、不自动扫描所有租户 */
  '/api/sessions/:id/resume': {
    POST: async (req, res, url) => {
      const sessionId = url.pathname.split('/')[3] ?? '';
      const body = await readBody(req) as { tenant_id?: string };
      const tenantId = body.tenant_id ?? url.searchParams.get('tenant_id') ?? '';
      if (!tenantId) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'tenant_id 必填' } });
        return;
      }
      if (!getSession(sessionId, tenantId)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: 'session 不属于此租户或不存在' } });
        return;
      }
      const drained = await eventQueue.drain(sessionId, tenantId);
      const { listCheckpoints } = await import('../session/checkpoint.js');
      // drain 会推进 session 状态；必须在恢复完成后重新读取，不能返回旧快照。
      const session = getSession(sessionId, tenantId);
      sendJson(res, 200, {
        session_id: sessionId, tenant_id: tenantId, resumed_events: drained,
        status: session?.status, checkpoint: session?.checkpoint ?? null,
        checkpoints: listCheckpoints(sessionId, tenantId),
      });
    },
  },
  /** T5：查询当前 session 的审核结论（强制租户归属；只含证据与哈希，不含敏感原文） */
  '/api/audit': {
    GET: async (_req, res, url) => {
      const sessionId = url.searchParams.get('session_id');
      const tenantId = url.searchParams.get('tenant_id');
      if (!sessionId || !tenantId) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      if (!getSession(sessionId, tenantId)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: '该 session 不属于此租户或不存在' } });
        return;
      }
      const { listAuditRecords } = await import('../agents/audit/approval-store.js');
      const records = await listAuditRecords(tenantId, sessionId);
      const latest = url.searchParams.get('latest') !== '0';
      const selected = latest ? records.slice(-1) : records;
      sendJson(res, 200, {
        session_id: sessionId,
        tenant_id: tenantId,
        records: selected.map((r) => ({ conclusion: r.conclusion, approval: r.approval })),
      });
    },
  },
  /** T5：直接发起一次审核（业务接口；内部仍走 audit_check 工具与统一 invoke） */
  '/api/audit/check': {
    POST: async (req, res) => {
      const body = await readBody(req) as {
        session_id?: string; tenant_id?: string; input?: unknown;
      };
      if (!body.session_id || !body.tenant_id) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      if (!getSession(body.session_id, body.tenant_id)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: '该 session 不属于此租户或不存在' } });
        return;
      }
      const { invokeByName } = await import('../tools/invoke.js');
      const result = await invokeByName('audit_check', body.input ?? {}, {
        sessionId: body.session_id,
        tenantId: body.tenant_id,
        tenantDir: path.join(getDb().dataRoot, 'tenants', body.tenant_id),
        shard: 'audit',
        trustedInternal: true,
        maxRetries: 0,
      });
      sendJson(res, result.ok ? 200 : 400, result);
    },
  },
  /** T7：查询待复核列表与绝对路径 */
  '/api/reviews': {
    GET: async (_req, res, url) => {
      const sessionId = url.searchParams.get('session_id');
      const tenantId = url.searchParams.get('tenant_id');
      if (!sessionId || !tenantId) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      if (!getSession(sessionId, tenantId)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: 'session 不属于此租户或不存在' } });
        return;
      }
      const { listReviewRows } = await import('../agents/review.js');
      const { listCheckpoints } = await import('../session/checkpoint.js');
      sendJson(res, 200, {
        reviews: listReviewRows(sessionId, tenantId),
        checkpoints: listCheckpoints(sessionId, tenantId),
      });
    },
  },
  /** T7：人工批准/打回；批准不等于发布 */
  '/api/reviews/decide': {
    POST: async (req, res) => {
      const body = await readBody(req) as {
        session_id?: string; tenant_id?: string; item_key?: string;
        decision?: 'approved' | 'rejected'; reason?: string;
      };
      if (!body.session_id || !body.tenant_id || !body.item_key || !body.decision) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id/tenant_id/item_key/decision 必填' } });
        return;
      }
      if (!getSession(body.session_id, body.tenant_id)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: 'session 不属于此租户或不存在' } });
        return;
      }
      if (body.decision !== 'approved' && body.decision !== 'rejected') {
        sendJson(res, 400, { error: { code: 'E_REVIEW_DECISION_INVALID', message: 'decision 只能是 approved/rejected' } });
        return;
      }
      const { decideReview } = await import('../agents/review.js');
      const record = await decideReview(
        body.session_id, body.tenant_id, body.item_key, body.decision, body.reason ?? '',
      );
      // 决策理由只以抽象类别+原文进入本租户记忆（已过敏感扫描），不存产物全文。
      // invoke 不抛异常：ok:false 必须显式暴露为 memory_warning，不能当作成功静默吞掉。
      let memoryWarning: string | null = null;
      try {
        const { invokeByName } = await import('../tools/invoke.js');
        const memoryResult = await invokeByName('memory_message', {
          type: 'memory.write.request',
          payload: {
            category: body.decision === 'approved' ? 'decision_reason' : 'review_method',
            key: `review-${body.item_key}`,
            value: JSON.stringify({
              decision: body.decision,
              reason: (body.reason ?? '人工复核通过').slice(0, 1000),
              content_sha256: record.content_sha256,
            }),
            source_session_id: body.session_id,
          },
        }, {
          sessionId: body.session_id, tenantId: body.tenant_id,
          tenantDir: path.join(getDb().dataRoot, 'tenants', body.tenant_id, 'memory'),
          shard: 'memory', trustedInternal: true, maxRetries: 0,
        });
        if (!memoryResult.ok) {
          memoryWarning = `${memoryResult.error.code}: ${memoryResult.error.message}`;
        }
      } catch (memoryError) {
        memoryWarning = memoryError instanceof Error ? memoryError.message : String(memoryError);
      }
      if (memoryWarning) {
        // 复核决定已生效，记忆失败不能伪装成决定失败；明确返回 memory_warning 供修复/补记。
        sendJson(res, 200, { review: record, memory_warning: memoryWarning, publish_allowed: false });
        return;
      }
      sendJson(res, 200, { review: record, publish_allowed: false, manual_delivery_only: true });
    },
  },
  /** T6：记忆读取（强制 session 归属 + tenant 过滤） */
  '/api/memory': {
    GET: async (_req, res, url) => {
      const sessionId = url.searchParams.get('session_id');
      const tenantId = url.searchParams.get('tenant_id');
      if (!sessionId || !tenantId) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      if (!getSession(sessionId, tenantId)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: 'session 不属于此租户或不存在' } });
        return;
      }
      const { ensureMemorySession } = await import('../agents/memory/agent.js');
      const { readMemory } = await import('../agents/memory/store.js');
      const memorySessionId = ensureMemorySession(tenantId);
      const key = url.searchParams.get('key') ?? undefined;
      const category = url.searchParams.get('category') as never ?? undefined;
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const memories = readMemory(tenantId, { key, category, limit });
      sendJson(res, 200, { memories, memory_session_id: memorySessionId });
    },
    POST: async (req, res) => {
      const body = await readBody(req) as { session_id?: string; tenant_id?: string; input?: unknown };
      if (!body.session_id || !body.tenant_id) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填' } });
        return;
      }
      if (!getSession(body.session_id, body.tenant_id)) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: 'session 不属于此租户或不存在' } });
        return;
      }
      const { invokeByName } = await import('../tools/invoke.js');
      const result = await invokeByName('memory_message', body.input ?? {}, {
        sessionId: body.session_id, tenantId: body.tenant_id,
        tenantDir: path.join(getDb().dataRoot, 'tenants', body.tenant_id, 'memory'),
        shard: 'memory', trustedInternal: true, maxRetries: 0,
      });
      sendJson(res, result.ok ? 200 : 400, result);
    },
  },
  /** T4：统一工具调用入口（所有基础工具走 invoke 执行器，含校验/trace/失败恢复） */
  '/api/tools/invoke': {
    POST: async (req, res) => {
      const body = await readBody(req) as {
        tool?: string; input?: unknown; session_id?: string; tenant_id?: string;
      };
      if (!body.tool || !body.session_id || !body.tenant_id) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'tool / session_id / tenant_id 必填' } });
        return;
      }
      // 仅显式列入 HTTP 目录的工具可由 owner 控制台调用；agent 身份必须走受控运行时/API。
      if (!HTTP_EXPOSED_TOOLS.has(body.tool)) {
        sendJson(res, 400, {
          error: {
            code: 'E_TOOL_NOT_EXPOSED',
            message: `工具 ${body.tool} 不对 HTTP 暴露；系统/审核/记忆工具只能通过各自内部接口调用`,
          },
        });
        return;
      }
      // tenant_id 先校验：owner 控制台 session 是按租户持久化的，伪租户不能建会话/写 settings。
      if (!TENANT_ID_PATTERN.test(body.tenant_id)) {
        sendJson(res, 400, { error: { code: 'E_TENANT_ID_INVALID', message: 'tenant_id 必填且只能含字母数字 _-' } });
        return;
      }
      /**
       * owner 控制台别名：前端沿用 `session_id: 'owner-console'`，入口把它换成该租户真实持久化 session。
       * 只有本机 owner 入口（回环地址或持有控制令牌）才能做这个映射；其他来源按原样严格校验归属，
       * 否则任意远端调用方都能借用 owner 会话写 trace/消息。
       */
      let sessionId = body.session_id;
      let ownerConsole = false;
      if (sessionId === OWNER_CONSOLE_SESSION_ALIAS) {
        if (!isLocalOwnerEntry(req)) {
          sendJson(res, 403, { error: { code: 'E_LOCAL_ONLY', message: 'owner 控制台会话只允许本机回环/控制令牌入口使用' } });
          return;
        }
        sessionId = ensureOwnerConsoleSession(body.tenant_id);
        ownerConsole = true;
      }
      // 强制校验 session 归属，防跨租户调用工具
      const session = getSession(sessionId, body.tenant_id);
      if (!session) {
        sendJson(res, 404, { error: { code: 'E_SESSION_NOT_FOUND', message: '该 session 不属于此租户或不存在' } });
        return;
      }
      const { dataRoot } = getDb();
      const { invokeByName } = await import('../tools/invoke.js');
      const result = await invokeByName(body.tool, body.input ?? {}, {
        sessionId,
        tenantId: body.tenant_id,
        tenantDir: path.join(dataRoot, 'tenants', body.tenant_id),
        actor: { type: 'owner', id: 'owner' },
        agentId: null,
        trustedInternal: false,
      });
      // 响应仍以工具结果为主体；额外回传真实 session_id，前端据此查 trace（不再猜 owner-console）。
      sendJson(res, result.ok ? 200 : 400, ownerConsole ? { ...result, session_id: sessionId } : result);
    },
  },
  '/api/traces': {
    GET: async (_req, res, url) => {
      const query = {
        session_id: url.searchParams.get('session_id') ?? undefined,
        tenant_id: url.searchParams.get('tenant_id') ?? undefined,
        limit: Number(url.searchParams.get('limit') ?? 100),
      };
      if (!validateTraceQuery(query)) {
        sendJson(res, 400, { error: { code: 'E_SCHEMA_INVALID', message: ajv.errorsText(validateTraceQuery.errors) } });
        return;
      }
      const sessionId = query.session_id;
      const tenantId = query.tenant_id;
      if (!sessionId || !tenantId) {
        sendJson(res, 400, { error: { code: 'E_MISSING_FILTER', message: 'session_id 与 tenant_id 必填（防跨租户泄漏）' } });
        return;
      }
      sendJson(res, 200, { traces: queryTraces(sessionId, tenantId, query.limit ?? 100) });
    },
  },
};

export async function handleRequest(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method ?? 'GET';

  // 本机后端只服务 Electron/file:// 与本地开发页；跨站 Origin 一律拒绝，
  // 避免任意网页通过 127.0.0.1 匿名驱动 owner 能力（写文件/CU/建 Agent）。
  // req.headers/socket 用可选访问：映射探针会注入不完整的假 req，不能因此变成 500。
  const origin = req.headers?.origin;
  if (origin && !isAllowedOrigin(origin)) {
    sendJson(res, 403, { error: { code: 'E_ORIGIN_FORBIDDEN', message: '仅允许本机应用/本地开发源访问后端' } });
    return;
  }

  // CORS 预检：必须在唯一入口内处理，不能再注册第二个 request 监听器
  // （双监听器会对同一 OPTIONS 写两次响应头 → ERR_HTTP_HEADERS_SENT 崩溃）
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      ...(origin ? { 'access-control-allow-origin': origin } : {}),
      // 设置页写接口要带本机一次性令牌头，并用 PUT/DELETE，预检必须放行。
      'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'access-control-allow-headers': `content-type,${LOCAL_TOKEN_HEADER}`,
    });
    res.end();
    return;
  }

  // 精确匹配优先；只有 /api/sessions/<uuid> 形态才回退到动态路由
  const isPlatform = pathname === '/api/platform' || pathname.startsWith('/api/platform/');
  // 设置页模型配置（/api/model/*）由专用子路由处理：写接口要求本机一次性令牌。
  const isModel = pathname === '/api/model' || pathname.startsWith('/api/model/');
  const isSessionDetail = /^\/api\/sessions\/[^/]+$/.test(pathname);
  const isSessionResume = /^\/api\/sessions\/[^/]+\/resume$/.test(pathname);
  const dynamicKey = isSessionResume ? '/api/sessions/:id/resume'
    : isSessionDetail ? '/api/sessions/:id' : '';
  const key = routes[pathname] ? pathname : dynamicKey;
  const handler = key ? routes[key]?.[method] : undefined;
  if (!handler && !isPlatform && !isModel) {
    sendJson(res, 404, { error: { code: 'E_ROUTE_NOT_FOUND', message: `${method} ${pathname} 不存在` } });
    return;
  }
  try {
    if (isPlatform) {
      const remote = req.socket?.remoteAddress ?? '';
      const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      const controlToken = process.env.OPC_CONTROL_TOKEN;
      const tokenOk = !controlToken || req.headers?.['x-opc-control-token'] === controlToken;
      if (!loopback && !tokenOk) {
        sendJson(res, 403, { error: { code: 'E_LOCAL_ONLY', message: '平台管理接口仅允许本机回环访问' } });
        return;
      }
      if (!tokenOk) {
        sendJson(res, 401, { error: { code: 'E_CONTROL_TOKEN_INVALID', message: '控制令牌无效' } });
        return;
      }
      const body = method === 'GET' || method === 'HEAD' ? {} : await readBody(req);
      const { handlePlatformRoute } = await import('./platform-routes.js');
      const handled = await handlePlatformRoute({
        req, res, url, segments: pathname.split('/').filter(Boolean).slice(1), body,
        actor: { type: 'owner', id: 'owner' },
      });
      if (handled) return;
    }
    if (isModel) {
      const body = method === 'GET' || method === 'HEAD' ? {} : await readBody(req);
      const { handleModelRoute } = await import('./model-routes.js');
      const handled = await handleModelRoute({ req, res, url, body });
      if (handled) return;
    }
    if (handler) await handler(req, res, url, ctx);
    else if (!res.headersSent) sendJson(res, 404, { error: { code: 'E_ROUTE_NOT_FOUND', message: `${method} ${pathname} 不存在` } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = /^(E_[A-Z0-9_]+)/.exec(message)?.[1] ?? 'E_INTERNAL';
    sendJson(res, httpStatusForCode(code), { error: { code, message } });
  }
}

/**
 * 归类错误码 → HTTP 状态：入口异常与工具失败（invoke 返回的 ok:false）共用同一张表，
 * 避免两处漂移（平台写接口此前只有 400/404，插件/技能状态冲突会被误报成 500）。
 */
export function httpStatusForCode(code: string): number {
  if (code === 'E_NOT_FOUND' || code.endsWith('_NOT_FOUND') || code === 'E_CROSS_TENANT') return 404;
  if (code === 'E_FORBIDDEN' || code === 'E_PERMISSION_DENIED' || code === 'E_APPROVAL_FORBIDDEN'
    || code === 'E_LOCAL_ONLY') return 403;
  if (code === 'E_EXISTS' || code === 'E_IDEMPOTENT_CONFLICT' || code === 'E_EXTENSION_IDEMPOTENT_CONFLICT'
    || code === 'E_APPROVAL_REQUIRED' || code === 'E_APPROVAL_DECIDED'
    || code === 'E_APPROVAL_EXECUTION_BUSY') return 409;
  if (code === 'E_RATE_LIMITED' || code === 'E_CONCURRENCY_LIMITED') return 429;
  if (code === 'E_BUDGET_EXHAUSTED') return 402;
  if (code.endsWith('_INVALID') || code === 'E_INVALID_INPUT' || code === 'E_SCHEMA_INVALID'
    || code === 'E_APPROVAL_HASH_MISMATCH' || code === 'E_APPROVAL_ACTION_MISMATCH'
    || code.startsWith('E_SENSITIVE_') || code.startsWith('E_AUDIT_')
    || code.startsWith('E_PATH_') || code.startsWith('E_TENANT_')
    || code.startsWith('E_REVIEW_') || code.startsWith('E_MEMORY_')
    || code.startsWith('E_CHECKPOINT_') || code.startsWith('E_PLAN_')
    || code.startsWith('E_TASKS_') || code.startsWith('E_TOOL_')
    || code.startsWith('E_EXTENSION_')
    || code === 'E_SESSION_NOT_EVENT_TARGET'
    || code === 'E_BODY_TOO_LARGE' || code === 'E_BAD_JSON') return 400;
  // 技能/插件状态类失败（未启用、未批准、未信任、未安装）是当前状态冲突，不是参数错误。
  if (code.startsWith('E_SKILL_') || code.startsWith('E_PLUGIN_')) return 409;
  return 500;
}

/**
 * 本机 owner 入口：回环连接，或持有 OPC_CONTROL_TOKEN。
 * 仅用于判定“能否把 owner-console 别名解析成真实会话”，不改变请求身份（身份恒为本机 owner）。
 */
function isLocalOwnerEntry(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress ?? '';
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (loopback) return true;
  const controlToken = process.env.OPC_CONTROL_TOKEN;
  return Boolean(controlToken) && req.headers['x-opc-control-token'] === controlToken;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > 1024 * 1024) throw new Error('E_BODY_TOO_LARGE');
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(raw);
  } catch {
    // 非法 JSON 是调用方错误，必须 400 而不是落到 500 E_INTERNAL。
    throw new Error('E_BAD_JSON: 请求体不是合法 JSON');
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** file://、Electron 自定义协议、本地开发服务器；其他 Origin 一律视为跨站。 */
function isAllowedOrigin(origin: string): boolean {
  if (origin === 'null' || origin === 'file://' || origin.startsWith('file://')) return true;
  if (origin.startsWith('app://')) return true;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}
