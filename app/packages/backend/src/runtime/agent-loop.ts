/**
 * 通用 Agent 工具调用循环。
 * 每个模型回合、工具结果和等待状态持久化；恢复时复用已完成调用，避免重复副作用。
 *
 * 可靠性不变量（AC-5 / AC-6 / NFR-2）：
 * - 只有“明确的恢复事件”（等待结束、审批决定）才能唤醒 waiting / waiting_approval 的运行；
 *   调度器与重复 executeRun 不会悄悄再调模型。
 * - 恢复消息符合 OpenAI 协议：role:'tool' 只能回应本轮 assistant 真实声明的 tool_call.id，
 *   审批恢复使用 role:'user' 的系统说明，不再伪造 tool_call_id。
 * - 重复 tool_call.id 不因 UNIQUE 约束打崩整轮：已成功的调用回填已存结果，其余回填明确错误。
 * - 循环检测按“连续重复”计数并以工具消息回填，不把整轮打成 failed。
 * - 进程重启后 recoverRuns() 对未终态 run 做状态对账：可续跑的续跑一次，不可续跑的显式失败。
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ChatMessage, AgentModel, ChatToolDefinition } from './agent-model.js';
import { getDb, tx } from '../data/db.js';
import { newId, nowIso, emitPlatformEvent, recordAudit } from '../data/platform-repository.js';
import { HARD_LIMITS } from '@opc-agent/shared';
import { authenticateAgent } from '../tools/policy.js';
import { listGrantedTools, getTool } from '../tools/registry.js';
import { invokeByName } from '../tools/invoke.js';
import { createSession, getSession } from '../session/session.js';
import { approvalActionHash } from '../approvals/approval-service.js';

export interface StartRunInput {
  tenantId: string;
  agentId: string;
  input: unknown;
  sessionId?: string;
  idempotencyKey?: string;
  model?: AgentModel;
  maxTurns?: number;
  budget?: number;
}

export interface AgentRunState {
  run_id: string;
  status: string;
  turn: number;
  messages: ChatMessage[];
  pending_approvals?: string[];
  wait_ids?: string[];
  final_content?: string | null;
  error?: string | null;
}

/** executeRun 的恢复事件：message 是给模型看的恢复说明，approvalId/waitId 用于绑定审批与等待。 */
export interface ExecuteRunResume {
  message?: string;
  approvalId?: string;
  waitId?: string;
}

const activeRuns = new Set<string>();
let modelFactory: (() => AgentModel) | null = null;

/** 外部取消请求（Swarm 级联取消等）；回合边界检查后终止，不再执行任何工具副作用。 */
const cancelRequests = new Set<string>();

export function requestRunCancel(runId: string): void {
  if (!runId) return;
  cancelRequests.add(runId);
}

export function isRunCancelRequested(runId: string): boolean {
  return cancelRequests.has(runId);
}

export function setAgentModelFactory(factory: (() => AgentModel) | null): void {
  modelFactory = factory;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCode(message: string): string {
  return /^([A-Z][A-Z0-9_]+)/.exec(message)?.[1] ?? 'E_UNKNOWN';
}

export async function startAgentRun(input: StartRunInput): Promise<Record<string, unknown>> {
  authenticateAgent(input.tenantId, input.agentId);
  const db = getDb().sqlite;
  if (input.idempotencyKey) {
    const existing = db.prepare(`
      SELECT * FROM agent_runs WHERE tenant_id=? AND agent_id=? AND idempotency_key=?
    `).get(input.tenantId, input.agentId, input.idempotencyKey) as Record<string, unknown> | undefined;
    if (existing) return publicRun(existing, true);
  }
  let sessionId = input.sessionId;
  if (sessionId) {
    const session = getSession(sessionId, input.tenantId);
    if (!session) throw new Error('E_SESSION_NOT_FOUND');
  } else sessionId = createSession(input.tenantId).session_id;
  const id = newId('run');
  const at = nowIso();
  const userContent = typeof input.input === 'string' ? input.input : JSON.stringify(input.input ?? {});
  const state: AgentRunState = { run_id: id, status: 'queued', turn: 0, messages: [{ role: 'user', content: userContent }] };
  const maxTurns = Math.min(Math.max(input.maxTurns ?? HARD_LIMITS.maxToolTurnsPerRun, 1), HARD_LIMITS.maxToolTurnsPerRun);
  const budget = input.budget ?? 100_000;
  db.prepare(`
    INSERT INTO agent_runs (id,tenant_id,agent_id,session_id,status,input,state,turn,max_turns,budget,idempotency_key,created_at,updated_at)
    VALUES (?, ?, ?, ?, 'queued', ?, ?, 0, ?, ?, ?, ?, ?)
  `).run(id, input.tenantId, input.agentId, sessionId, JSON.stringify(input.input ?? {}), JSON.stringify(state), maxTurns, budget, input.idempotencyKey ?? null, at, at);
  emitPlatformEvent(input.tenantId, 'agent.run.queued', { run_id: id, agent_id: input.agentId, session_id: sessionId });
  void executeRun(id, input.model).catch((err) => {
    console.error('[agent-run] unhandled', errorMessage(err));
  });
  return publicRun(db.prepare('SELECT * FROM agent_runs WHERE id=?').get(id) as Record<string, unknown>, false);
}

/** executeRun 恢复时携带的审批上下文（决定绑定与阻止语义）。 */
interface ResumeApproval {
  id: string;
  status: string;
  action: string;
  actionHash: string;
  executionStatus: string;
  executionResult: unknown;
}

function loadResumeApproval(approvalId?: string): ResumeApproval | null {
  if (!approvalId) return null;
  const row = getDb().sqlite.prepare(`
    SELECT id,status,action,action_hash,execution_status,execution_result FROM approvals WHERE id=?
  `).get(approvalId) as Record<string, unknown> | undefined;
  if (!row) return null;
  let executionResult: unknown = null;
  if (row.execution_result !== null && row.execution_result !== undefined) {
    try { executionResult = JSON.parse(String(row.execution_result)); }
    catch { executionResult = row.execution_result; }
  }
  return {
    id: String(row.id),
    status: String(row.status),
    action: String(row.action),
    actionHash: String(row.action_hash),
    executionStatus: String(row.execution_status),
    executionResult,
  };
}

function safeApprovalHash(action: string, input: unknown): string | null {
  try { return approvalActionHash(action, input); } catch { return null; }
}

export async function executeRun(
  runId: string,
  injectedModel?: AgentModel,
  resume?: ExecuteRunResume,
): Promise<AgentRunState> {
  if (activeRuns.has(runId)) throw new Error('E_RUN_ALREADY_ACTIVE: 该 Agent 运行正在执行');
  activeRuns.add(runId);
  const db = getDb().sqlite;
  let row: Record<string, unknown> | undefined;
  try {
    row = db.prepare('SELECT * FROM agent_runs WHERE id=?').get(runId) as Record<string, unknown> | undefined;
    if (!row) throw new Error('E_RUN_NOT_FOUND');
    const rowStatus = String(row.status);
    if (['completed', 'failed', 'canceled'].includes(rowStatus)) {
      cancelRequests.delete(runId);
      // 早退：state 里存的是上次落库时的状态文本，可能已被其他路径改写成 DB 的终态
      // （例如 swarm_cancel 直接把 run 置 canceled，而 state 仍写着 waiting_approval）。
      // 以 DB 的 status 为准，避免调用方拿到与库里不一致的状态。
      const terminal = parseState(row);
      terminal.status = rowStatus;
      return terminal;
    }
    if ((rowStatus === 'waiting' || rowStatus === 'waiting_approval') && !resume) {
      // 挂起的运行只能由明确的恢复事件续跑：调度器/重复 executeRun 不得再调模型。
      return parseState(row);
    }
    const tenantId = String(row.tenant_id); const agentId = String(row.agent_id); const sessionId = String(row.session_id);
    authenticateAgent(tenantId, agentId, sessionId);
    const model = injectedModel ?? modelFactory?.();
    if (!model) throw new Error('E_MODEL_NOT_CONFIGURED: 通用 Agent 循环需要真实工具调用模型；fake 不冒充自主决策');
    const state = parseState(row);
    // 恢复前修协议：旧版审批恢复写入的 role:'tool' + approval_* 假 tool_call_id、
    // 以及崩溃时缺失的工具响应都会让严格 OpenAI 端点 400。
    const repaired = repairToolProtocol(runId, state.messages);
    if (repaired > 0) console.warn(`[agent-run] repaired ${repaired} protocol message(s) for ${runId}`);
    state.status = 'running'; state.error = null;
    if (resume?.message) state.messages.push({ role: 'user', content: resume.message });
    const approval = loadResumeApproval(resume?.approvalId);
    if (approval) {
      // 审批恢复用 user 角色的系统说明：role:'tool' 必须回应真实 tool_call.id，不能伪造。
      const note = approval.status === 'approved'
        ? `【系统说明】本轮已获得老板批准：审批 ${approval.id}（动作 ${approval.action}）。`
          + '再次调用该工具时会自动携带该审批凭证，成功执行一次后即失效；不要假设动作已经执行。'
        : `【系统说明】审批 ${approval.id}（动作 ${approval.action}）当前状态为 ${approval.status}，该动作不可执行；`
          + '不要重复调用被拒动作，请选择其他合法路径或向老板说明。';
      state.messages.push({ role: 'user', content: note });
    }
    const pendingApproval = state.pending_approvals?.at(-1);
    const bindApprovalId = approval
      && approval.status === 'approved'
      && approval.executionStatus !== 'completed'
      && approval.executionStatus !== 'failed'
      && (!pendingApproval || pendingApproval === approval.id)
      ? approval.id : null;
    saveState(row, state, 'running');
    const startedAt = Date.now();
    // 连续重复计数：同一工具+参数连续第 4 次才拦，用工具消息回填后继续；
    // 不相邻的重复（整轮累计）不应误杀正常的多步链。
    let lastRepeatKey = '';
    let repeatStreak = 0;

    while (state.turn < Number(row.max_turns) && Date.now() - startedAt < HARD_LIMITS.maxRunDurationMs) {
      const fresh = db.prepare('SELECT status,used_budget,budget FROM agent_runs WHERE id=?').get(runId) as { status: string; used_budget: number; budget: number };
      if (fresh.status === 'canceling' || fresh.status === 'canceled' || cancelRequests.has(runId)) {
        return cancelRun(row, state, runId, tenantId, agentId);
      }
      if (fresh.used_budget >= fresh.budget) throw new Error('E_BUDGET_EXHAUSTED: Agent 单次运行预算已用尽');
      const tools = listGrantedTools(tenantId, agentId).map(toChatTool);
      const response = await model.complete(state.messages, tools);
      // 模型回合是最长阻塞点：返回后先确认取消标记（内存请求或持久化状态），
      // 已取消的运行不再推进轮次、不再执行任何工具副作用。
      if (cancelRequests.has(runId) || isRunRowCanceled(db, runId)) {
        return cancelRun(row, state, runId, tenantId, agentId);
      }
      state.turn += 1;
      state.messages.push(response.message);
      if (response.usage) recordUsage(tenantId, agentId, runId, sessionId, response.usage);
      if (!response.message.tool_calls?.length) {
        state.status = 'completed'; state.final_content = response.message.content;
        saveState(row, state, 'completed', response.message.content ?? null);
        emitPlatformEvent(tenantId, 'agent.run.completed', { run_id: runId, agent_id: agentId });
        return state;
      }
      for (const call of response.message.tool_calls) {
        if (cancelRequests.has(runId)) {
          return cancelRun(row, state, runId, tenantId, agentId);
        }
        const name = call.function?.name ?? '';
        let args: unknown;
        try { args = JSON.parse(call.function?.arguments || '{}'); }
        catch { args = null; }
        const argsHash = hash(JSON.stringify(args));
        const repeatKey = `${name}:${argsHash}`;
        if (repeatKey === lastRepeatKey) repeatStreak += 1;
        else { lastRepeatKey = repeatKey; repeatStreak = 1; }
        if (repeatStreak > 3) {
          state.messages.push(toolMessage(call.id, {
            ok: false,
            error: { code: 'E_TOOL_LOOP_DETECTED', message: '相同工具与参数连续重复超过 3 次，本次调用未执行' },
          }));
          saveState(row, state, 'running');
          continue;
        }
        if (args === null) {
          state.messages.push(toolMessage(call.id, { ok: false, error: { code: 'E_TOOL_CALL_JSON_INVALID', message: 'arguments 不是合法 JSON' } }));
          saveState(row, state, 'running');
          continue;
        }
        const tool = getTool(name);
        if (!tool) {
          state.messages.push(toolMessage(call.id, { ok: false, error: { code: 'E_TOOL_MISSING', message: `工具 ${name} 未注册` } }));
          saveState(row, state, 'running');
          continue;
        }
        if (approval) {
          const sameAction = approval.action === name && approval.actionHash === safeApprovalHash(name, args);
          if (sameAction && approval.status !== 'approved') {
            // 被拒绝/过期的动作不得在恢复回合里再次执行。
            state.messages.push(toolMessage(call.id, {
              ok: false,
              error: {
                code: approval.status === 'expired' ? 'E_APPROVAL_EXPIRED' : 'E_APPROVAL_REJECTED',
                message: `审批 ${approval.id} 状态为 ${approval.status}，该动作不得再次执行`,
                approval_id: approval.id,
              },
            }));
            saveState(row, state, 'running');
            continue;
          }
          if (sameAction && approval.executionStatus === 'completed') {
            state.messages.push(toolMessage(call.id, {
              ok: true, output: approval.executionResult, duplicate: true,
              note: `审批 ${approval.id} 的动作此前已执行完成，返回原结果，未重复执行`,
            }));
            saveState(row, state, 'running');
            continue;
          }
        }
        const callId = newId('call');
        // 重复 tool_call.id 不是致命错误：UNIQUE(run_id, idempotency_key) 冲突时按已存状态回填。
        const inserted = db.prepare(`
          INSERT OR IGNORE INTO agent_run_calls (id,tenant_id,run_id,turn,tool_name,args_hash,idempotency_key,status,started_at)
          VALUES (?,?,?,?,?,?,?,'running',?)
        `).run(callId, tenantId, runId, state.turn, name, argsHash, call.id, nowIso());
        if (inserted.changes === 0) {
          const existing = db.prepare(`
            SELECT status,result,error,attempts FROM agent_run_calls WHERE run_id=? AND idempotency_key=?
          `).get(runId, call.id) as { status: string; result: string | null; error: string | null; attempts: number } | undefined;
          if (existing?.status === 'succeeded') {
            state.messages.push(storedToolMessage(call.id, existing));
            saveState(row, state, 'running');
            continue;
          }
          if (existing?.status === 'waiting_approval') {
            state.status = 'waiting_approval';
            state.messages.push(toolMessage(call.id, {
              ok: false,
              error: {
                code: 'E_APPROVAL_REQUIRED',
                message: `工具调用 ${call.id} 仍在等待审批，本次未重复执行`,
                approval_id: state.pending_approvals?.at(-1) ?? null,
              },
            }));
            saveState(row, state, 'waiting_approval');
            return state;
          }
          state.messages.push(toolMessage(call.id, {
            ok: false,
            error: {
              code: 'E_TOOL_CALL_DUPLICATED',
              message: `工具调用 id ${call.id} 已存在（状态 ${existing?.status ?? 'unknown'}），本次不再重复执行`,
              previous_error: existing?.error ?? null,
            },
          }));
          saveState(row, state, 'running');
          continue;
        }
        // 审批凭证只绑定“同一个已批准动作”：别的工具调用不能被这份审批波及。
        const callApprovalId = bindApprovalId
          && approval
          && approval.action === name
          && approval.actionHash === safeApprovalHash(name, args)
          ? bindApprovalId : null;
        const result = await invokeByName(name, args, {
          sessionId, tenantId, tenantDir: path.join(getDb().dataRoot, 'tenants', tenantId),
          actor: { type: 'agent', id: agentId, agent_id: agentId, session_id: sessionId },
          agentId, runId, trustedInternal: false, maxRetries: 0,
          approvalId: callApprovalId,
        });
        db.prepare(`
          UPDATE agent_run_calls SET status=?,result=?,error=?,attempts=?,finished_at=? WHERE id=?
        `).run(result.ok ? 'succeeded' : result.error.code === 'E_APPROVAL_REQUIRED' ? 'waiting_approval' : 'failed',
          result.ok ? JSON.stringify(result.output).slice(0, 200_000) : null,
          result.ok ? null : `${result.error.code}: ${result.error.message}`, result.attempts, nowIso(), callId);
        if (!result.ok && result.error.code === 'E_APPROVAL_REQUIRED') {
          const approvalId = extractApprovalId(result.error.message);
          state.status = 'waiting_approval';
          state.pending_approvals = [...(state.pending_approvals ?? []), ...(approvalId ? [approvalId] : [])];
          state.messages.push(toolMessage(call.id, result));
          saveState(row, state, 'waiting_approval');
          return state;
        }
        const waitingOutput = result.ok && result.output && typeof result.output === 'object'
          ? (result.output as { status?: string; wait_id?: string; resume_token?: string }) : null;
        if (result.ok && waitingOutput?.status === 'waiting') {
          state.status = 'waiting';
          state.wait_ids = [...(state.wait_ids ?? []), ...(waitingOutput.wait_id ? [waitingOutput.wait_id] : [])];
          state.messages.push(toolMessage(call.id, result));
          saveState(row, state, 'waiting');
          return state;
        }
        state.messages.push(toolMessage(call.id, result));
        saveState(row, state, 'running');
      }
      saveState(row, state, 'running');
    }
    throw new Error('E_RUN_LIMIT: 达到最大工具轮次或运行时长');
  } catch (err) {
    const message = errorMessage(err);
    if (!row) throw err;
    // 失败终态必须基于“当前持久化进度”写回；用入口 row 快照会把 turn/messages
    // 回退到起始值，导致已完成的工具调用/轮次在 state 中丢失。
    const fresh = db.prepare('SELECT state,status,turn FROM agent_runs WHERE id=?')
      .get(runId) as { state: string; status: string; turn: number } | undefined;
    const current = fresh?.state
      ? parseState({ id: runId, state: fresh.state, status: fresh.status, turn: fresh.turn })
      : parseState(row);
    // 取消与失败可能竞争：模型调用被取消后连接中断会抛错，不能把已 canceled 的
    // run 改写成 failed；已 completed/failed 的终态也不再覆盖。
    const canceled = fresh?.status === 'canceled' || fresh?.status === 'canceling' || cancelRequests.has(runId);
    if (canceled) {
      current.status = 'canceled'; current.error = null;
      saveState(row, current, 'canceled');
      return current;
    }
    if (fresh?.status === 'completed' || fresh?.status === 'failed') return current;
    current.status = 'failed'; current.error = message;
    saveState(row, current, 'failed', null, message);
    emitPlatformEvent(String(row.tenant_id), 'agent.run.failed', { run_id: runId, error: message.split(':')[0] });
    return current;
  } finally {
    activeRuns.delete(runId);
    cancelRequests.delete(runId);
  }
}

/**
 * 修复历史消息的 OpenAI 协议一致性：
 * - 删除不属于任何 assistant tool_calls 的 role:'tool'（旧版 approval_* 假 tool_call_id、孤立回填）；
 * - 为已声明但未回填的 tool_call 补一条工具消息（优先用持久化调用结果，否则明确中断错误）。
 */
function repairToolProtocol(runId: string, messages: ChatMessage[]): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  const db = getDb().sqlite;
  const out: ChatMessage[] = [];
  let repaired = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') { repaired += 1; continue; }
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      out.push(msg);
      const declared = new Set<string>();
      for (const call of msg.tool_calls) if (call?.id) declared.add(call.id);
      const answered = new Set<string>();
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === 'tool') {
        const toolMsg = messages[j];
        if (toolMsg.tool_call_id && declared.has(toolMsg.tool_call_id) && !answered.has(toolMsg.tool_call_id)) {
          out.push(toolMsg);
          answered.add(toolMsg.tool_call_id);
        } else repaired += 1;
        j += 1;
      }
      for (const call of msg.tool_calls) {
        if (!call?.id || answered.has(call.id)) continue;
        const stored = db.prepare(`
          SELECT status,result,attempts FROM agent_run_calls WHERE run_id=? AND idempotency_key=?
        `).get(runId, call.id) as { status: string; result: string | null; attempts: number } | undefined;
        if (stored?.status === 'succeeded' && stored.result) {
          out.push(storedToolMessage(call.id, stored));
        } else {
          out.push(toolMessage(call.id, {
            ok: false,
            error: { code: 'E_TOOL_CALL_INTERRUPTED', message: '进程中断前该工具调用未完成，没有可信结果；请判断是否需要重新调用' },
          }));
        }
        repaired += 1;
      }
      i = j - 1;
      continue;
    }
    if (msg.role === 'tool') { repaired += 1; continue; }
    out.push(msg);
  }
  if (repaired > 0) messages.splice(0, messages.length, ...out);
  return repaired;
}

/** 取消运行：持久化终态并广播事件，供 wait_for_agent / SSE / 恢复器观察。 */
function cancelRun(
  row: Record<string, unknown>,
  state: AgentRunState,
  runId: string,
  tenantId: string,
  agentId: string,
): AgentRunState {
  state.status = 'canceled';
  saveState(row, state, 'canceled');
  emitPlatformEvent(tenantId, 'agent.run.canceled', { run_id: runId, agent_id: agentId });
  return state;
}

/** 持久化取消状态（进程重启或外部直接改库后仍生效）。 */
function isRunRowCanceled(db: ReturnType<typeof getDb>['sqlite'], runId: string): boolean {
  const row = db.prepare('SELECT status FROM agent_runs WHERE id=?').get(runId) as { status: string } | undefined;
  return row?.status === 'canceled' || row?.status === 'canceling';
}

function toChatTool(tool: ReturnType<typeof getTool>): ChatToolDefinition {
  return {
    type: 'function',
    function: { name: tool!.name, description: tool!.description, parameters: tool!.inputSchema },
  };
}

function toolMessage(callId: string, content: unknown): ChatMessage {
  return { role: 'tool', tool_call_id: callId, content: JSON.stringify(content).slice(0, 100_000) };
}

/** 复用已持久化的工具结果：与 invoke 结果同一个信封（ok/output/attempts），标记 duplicate。 */
function storedToolMessage(callId: string, stored: { result: string | null; attempts?: number }): ChatMessage {
  let output: unknown;
  try { output = JSON.parse(String(stored.result ?? 'null')); }
  catch { output = stored.result; }
  return toolMessage(callId, { ok: true, output, attempts: Number(stored.attempts ?? 1), duplicate: true });
}

function recordUsage(tenantId: string, agentId: string, runId: string, sessionId: string, usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }): void {
  // 一期以 token 数作为 credit；不伪造金额。设置页可后续配置倍率。
  const cost = usage.total_tokens;
  tx(() => {
    getDb().sqlite.prepare(`
      INSERT INTO budget_usage (tenant_id,agent_id,run_id,session_id,kind,units,cost,detail,at)
      VALUES (?,?,?,?,'model_tokens',?,?,?,?)
    `).run(tenantId, agentId, runId, sessionId, usage.total_tokens, cost, JSON.stringify(usage), nowIso());
    getDb().sqlite.prepare('UPDATE agent_runs SET used_budget=used_budget+?, updated_at=? WHERE id=?').run(cost, nowIso(), runId);
  });
}

function saveState(row: Record<string, unknown>, state: AgentRunState, status: string, result?: string | null, error?: string | null): void {
  getDb().sqlite.prepare(`
    UPDATE agent_runs SET status=?,state=?,turn=?,updated_at=?,started_at=COALESCE(started_at,?),
      finished_at=CASE WHEN ? IN ('completed','failed','canceled') THEN ? ELSE finished_at END,
      result=COALESCE(?,result), error=? WHERE id=?
  `).run(status, JSON.stringify(state), state.turn, nowIso(), nowIso(), status, nowIso(),
    result === undefined ? null : result, error === undefined ? null : error, row.id);
}

function parseState(row: Record<string, unknown>): AgentRunState {
  return parseStateText(row.state, String(row.id ?? ''), String(row.status ?? 'queued'), row.turn);
}

function parseStateText(raw: unknown, runId: string, status: string, turn?: unknown): AgentRunState {
  try {
    const parsed = JSON.parse(String(raw)) as AgentRunState;
    if (!parsed || typeof parsed !== 'object') throw new Error('E_RUN_STATE_INVALID');
    if (!Array.isArray(parsed.messages)) parsed.messages = [];
    return parsed;
  } catch {
    return { run_id: runId, status, turn: Number(turn ?? 0), messages: [] };
  }
}

function publicRun(row: Record<string, unknown>, duplicate: boolean): Record<string, unknown> {
  return {
    run_id: row.id, agent_id: row.agent_id, session_id: row.session_id,
    status: row.status, turn: row.turn, max_turns: row.max_turns,
    used_budget: row.used_budget, budget: row.budget, duplicate,
    error: row.error ?? null, result: row.result ?? null,
  };
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function extractApprovalId(message: string): string | null {
  return /审批 ([a-zA-Z0-9_-]+) 待决定/.exec(message)?.[1] ?? null;
}

/* ------------------------------------------------------------------ *
 * 崩溃恢复 / 续跑对账（AC-5 / AC-6 / TR-5.2 / TR-7.1）
 * ------------------------------------------------------------------ */

export interface RunRecoveryEntry {
  run_id: string;
  tenant_id: string;
  previous_status: string;
  action: 'canceled' | 'failed' | 'resumed_wait' | 'resumed_approval' | 'kept' | 'skipped' | 'error';
  code?: string;
  message?: string;
}

export interface RunRecoveryResult {
  /** 扫描到的未终态 run 数。 */
  scanned: number;
  /** 仍在当前进程 activeRuns 中而被跳过的 run 数。 */
  skipped_active: number;
  canceled: number;
  failed: number;
  /** 成功触发续跑（等待或审批）的 run 数。 */
  resumed: number;
  /** 仍需保持等待（等待进行中 / 审批 pending / 等待尚未投递）的 run 数。 */
  waiting: number;
  errors: number;
  runs: RunRecoveryEntry[];
}

/** 未终态 run 的状态；queued 表示进程在“已入库、尚未开始执行”时崩溃，同样无法续跑。 */
const RECOVERABLE_RUN_STATUSES = ['queued', 'running', 'waiting', 'waiting_approval', 'canceling'];

interface RunRow {
  id: string;
  tenant_id: string;
  status: string;
}

/** 同一进程内正在恢复的 run，避免并发扫描重复触发续跑。 */
const recoveringRuns = new Set<string>();

function forceRunTerminal(run: RunRow, status: 'failed' | 'canceled', error: string | null): boolean {
  const db = getDb().sqlite;
  const row = db.prepare('SELECT state,status,turn FROM agent_runs WHERE id=?').get(run.id) as
    { state: unknown; status: string; turn: unknown } | undefined;
  if (!row) return false;
  if (row.status !== run.status) return false; // 状态已被其他路径改变，交给下一次扫描。
  const state = parseStateText(row.state, run.id, run.status, row.turn);
  state.status = status;
  state.error = error;
  const at = nowIso();
  const update = db.prepare(`
    UPDATE agent_runs SET status=?, state=?, error=?, finished_at=?, updated_at=?
    WHERE id=? AND status=?
  `).run(status, JSON.stringify(state), error, at, at, run.id, run.status);
  return update.changes === 1;
}

function recordRunRecovery(input: {
  run: RunRow;
  action: string;
  summary: string;
  code?: string;
  detail?: Record<string, unknown>;
  risk?: 'low' | 'medium' | 'high';
  event: string;
  eventPayload?: Record<string, unknown>;
}): void {
  try {
    recordAudit({
      tenantId: input.run.tenant_id,
      actor: { type: 'system', id: 'run-recovery' },
      action: input.action,
      entityType: 'agent_run',
      entityId: input.run.id,
      summary: input.summary,
      detail: { from_status: input.run.status, code: input.code ?? null, ...(input.detail ?? {}) },
      risk: input.risk ?? 'medium',
    });
    emitPlatformEvent(input.run.tenant_id, input.event, {
      run_id: input.run.id, from_status: input.run.status, recovered: true, ...(input.eventPayload ?? {}),
    });
  } catch (err) {
    console.error('[run-recovery/audit]', errorMessage(err));
  }
}

/** 标记不可续跑的运行失败（进程崩溃 / 缺少等待或审批），并留下可查错误码。 */
function failInterruptedRun(run: RunRow, code: string, message: string): RunRecoveryEntry {
  const changed = forceRunTerminal(run, 'failed', message);
  if (!changed) {
    return {
      run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
      action: 'skipped', code, message: '状态已被其他路径改变，本次未写入',
    };
  }
  recordRunRecovery({
    run: run,
    action: 'agent.run.interrupted',
    summary: `进程重启后无法续跑的运行被标记失败（${code}）`,
    code,
    detail: { error: message },
    risk: 'medium',
    event: 'agent.run.failed',
    eventPayload: { error: code },
  });
  return { run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status, action: 'failed', code, message };
}

/** 归档语义的续跑失败：Agent 已被回收，不是运行数据损坏。 */
const AGENT_ARCHIVED_MESSAGE =
  'E_RUN_AGENT_ARCHIVED: 所属 Agent 已随 Swarm 归档，该运行无法续跑；如需继续请重新派生成员';

/**
 * 续跑失败时区分「运行本身坏了」与「所属 Agent 被回收了」。
 * `authenticateAgent` 的 `E_AGENT_NOT_FOUND` 只说明 Agent 不可用（常态是归档），原样抛给运维
 * 会被误判成数据损坏；这里换算成专门错误码，并把结论同步写回 run.error，让库与恢复结论一致。
 * 注意：不放宽 `authenticateAgent` 的 `archived_at IS NULL`（那是权限边界），只做语义区分。
 */
function reclassifyResumeFailure(run: RunRow, failure: unknown): { code: string; message: string } {
  const raw = String(failure ?? 'E_RUN_RESUME_FAILED');
  const code = errorCode(raw);
  if (code !== 'E_AGENT_NOT_FOUND') return { code, message: raw };
  const db = getDb().sqlite;
  const current = db.prepare('SELECT state,turn FROM agent_runs WHERE id=?').get(run.id) as
    { state: unknown; turn: unknown } | undefined;
  if (current) {
    const state = parseStateText(current.state, run.id, 'failed', current.turn);
    state.status = 'failed';
    state.error = AGENT_ARCHIVED_MESSAGE;
    db.prepare(`
      UPDATE agent_runs SET error=?, state=?, updated_at=? WHERE id=? AND status='failed'
    `).run(AGENT_ARCHIVED_MESSAGE, JSON.stringify(state), nowIso(), run.id);
  }
  return { code: 'E_RUN_AGENT_ARCHIVED', message: AGENT_ARCHIVED_MESSAGE };
}

interface WaitRowLite {
  id: string;
  status: string;
  attempts: number;
  resume_token: string;
  result: string | null;
}

function parseJsonLoose(raw: unknown, fallback: unknown): unknown {
  if (raw === null || raw === undefined) return fallback;
  try { return JSON.parse(String(raw)); } catch { return fallback; }
}

/**
 * waiting 运行的恢复：
 * - 同名 run 仍有 waiting 记录 → 保持（等待尚未结束）；
 * - 已终结且已成功投递（attempts>=1）的等待 → 按最近一条续跑一次；
 * - 已终结但未投递（attempts=0）→ 保持，交由 wait-service 重投后再续跑；
 * - 完全没有等待记录 → failed E_RUN_WAIT_MISSING（不伪造完成）。
 */
async function recoverWaitingRun(run: RunRow): Promise<RunRecoveryEntry> {
  const db = getDb().sqlite;
  const waits = db.prepare(`
    SELECT id,status,attempts,resume_token,result FROM waits
    WHERE run_id=? AND tenant_id=? ORDER BY created_at ASC, rowid ASC
  `).all(run.id, run.tenant_id) as WaitRowLite[];

  if (waits.some((wait) => wait.status === 'waiting')) {
    return {
      run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
      action: 'kept', code: 'E_WAIT_STILL_WAITING', message: '仍有未结束的等待，保持 waiting',
    };
  }
  const delivered = waits.filter((wait) => Number(wait.attempts) >= 1);
  if (delivered.length === 0) {
    if (waits.length === 0) {
      return failInterruptedRun(
        run, 'E_RUN_WAIT_MISSING',
        'E_RUN_WAIT_MISSING: 运行处于 waiting 但没有任何等待记录，无法续跑；请重新发起运行',
      );
    }
    return {
      run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
      action: 'kept', code: 'E_WAIT_PENDING_DELIVERY',
      message: '等待已终结但尚未成功投递，待 wait-service 重投后再续跑',
    };
  }
  const wait = delivered[delivered.length - 1];
  const outcome = {
    wait_id: wait.id,
    status: wait.status,
    result: parseJsonLoose(wait.result, null),
    resume_token: wait.resume_token,
  };
  const state = await resumeRunFromWait(wait.id, outcome);
  if (!state) {
    return {
      run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
      action: 'error', code: 'E_RUN_NOT_FOUND', message: `等待 ${wait.id} 未绑定可续跑的运行`,
    };
  }
  if (state.status === 'failed') {
    // 续跑不可用（例如没有配置模型）：不谎报成功，交回明确错误码。
    const failure = reclassifyResumeFailure(run, state.error);
    return {
      run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
      action: 'failed', code: failure.code,
      message: `按等待 ${wait.id} 续跑失败：${failure.message}`,
    };
  }
  recordRunRecovery({
    run,
    action: 'agent.run.recovered_resume',
    summary: `按等待 ${wait.id}（${wait.status}）续跑`,
    code: wait.status,
    detail: { wait_id: wait.id, next_status: state.status },
    risk: 'low',
    event: 'agent.run.resumed',
    eventPayload: { wait_id: wait.id, status: state.status, source: 'wait' },
  });
  return {
    run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
    action: 'resumed_wait', code: wait.status,
    message: `按等待 ${wait.id}（${wait.status}）续跑，运行现在为 ${state.status}`,
  };
}

/**
 * waiting_approval 运行的恢复：
 * - 没有审批 → failed E_RUN_APPROVAL_MISSING；
 * - pending 且未过期 → 保持；
 * - approved → 续跑（审批凭证用于本轮工具调用，完成一次后失效）；
 * - rejected / expired → 以拒绝语义续跑并说明原因。
 */
async function recoverWaitingApprovalRun(run: RunRow): Promise<RunRecoveryEntry> {
  const db = getDb().sqlite;
  const approval = db.prepare(`
    SELECT id,status,execution_status,decision_reason,expires_at FROM approvals
    WHERE run_id=? AND tenant_id=? ORDER BY requested_at DESC, rowid DESC LIMIT 1
  `).get(run.id, run.tenant_id) as
    { id: string; status: string; execution_status: string; decision_reason: string | null; expires_at: string | null } | undefined;
  if (!approval) {
    return failInterruptedRun(
      run, 'E_RUN_APPROVAL_MISSING',
      'E_RUN_APPROVAL_MISSING: 运行处于 waiting_approval 但没有任何审批记录，无法续跑；请重新发起运行',
    );
  }
  const expired = approval.status === 'pending'
    && Boolean(approval.expires_at) && Date.parse(String(approval.expires_at)) <= Date.now();
  const effective = expired ? 'expired' : approval.status;
  if (effective === 'pending') {
    return {
      run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
      action: 'kept', code: 'E_APPROVAL_PENDING',
      message: `审批 ${approval.id} 仍待决定，保持 waiting_approval`,
    };
  }
  const decision: 'approved' | 'rejected' = effective === 'approved' ? 'approved' : 'rejected';
  const reason = effective === 'approved'
    ? (approval.execution_status === 'completed' ? '该动作此前已执行完成' : '')
    : (expired
      ? `审批 ${approval.id} 已过期，未获批准`
      : (approval.decision_reason ?? '老板拒绝，未说明原因'));
  const state = await resumeRunAfterApproval(approval.id, decision, reason);
  if (!state) {
    return {
      run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
      action: 'error', code: 'E_RUN_NOT_FOUND', message: `审批 ${approval.id} 未绑定可续跑的运行`,
    };
  }
  if (state.status === 'failed') {
    const failure = reclassifyResumeFailure(run, state.error);
    return {
      run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
      action: 'failed', code: failure.code,
      message: `按审批 ${approval.id}（${effective}）续跑失败：${failure.message}`,
    };
  }
  return {
    run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
    action: 'resumed_approval',
    code: effective === 'approved' ? 'E_APPROVAL_APPROVED' : effective === 'expired' ? 'E_APPROVAL_EXPIRED' : 'E_APPROVAL_REJECTED',
    message: `审批 ${approval.id} 状态 ${effective}，运行现在为 ${state.status}`,
  };
}

/**
 * 启动/周期恢复入口：扫描未终态 run 并对账状态。幂等：
 * 重复调用、重复恢复不会重复执行副作用；仍在 activeRuns 中的 run 一律跳过。
 */
export async function recoverRuns(): Promise<RunRecoveryResult> {
  const result: RunRecoveryResult = {
    scanned: 0, skipped_active: 0, canceled: 0, failed: 0, resumed: 0, waiting: 0, errors: 0, runs: [],
  };
  const db = getDb().sqlite;
  const placeholders = RECOVERABLE_RUN_STATUSES.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT id, tenant_id, status FROM agent_runs
    WHERE status IN (${placeholders})
    ORDER BY updated_at ASC, rowid ASC LIMIT 500
  `).all(...RECOVERABLE_RUN_STATUSES) as RunRow[];

  for (const run of rows) {
    result.scanned += 1;
    if (activeRuns.has(run.id) || recoveringRuns.has(run.id)) {
      result.skipped_active += 1;
      result.runs.push({
        run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
        action: 'skipped', code: 'E_RUN_ALREADY_ACTIVE', message: '运行正在当前进程执行，跳过恢复',
      });
      continue;
    }
    recoveringRuns.add(run.id);
    let entry: RunRecoveryEntry;
    try {
      if (run.status === 'canceling') {
        const changed = forceRunTerminal(run, 'canceled', null);
        cancelRequests.delete(run.id);
        if (changed) {
          recordRunRecovery({
            run,
            action: 'agent.run.recovered_cancel',
            summary: '进程重启后完成已请求的取消',
            code: 'E_RUN_CANCELED',
            risk: 'low',
            event: 'agent.run.canceled',
          });
        }
        entry = {
          run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
          action: 'canceled', code: 'E_RUN_CANCELED',
          message: changed ? 'canceling → canceled' : '状态已被其他路径改变，本次未写入',
        };
      } else if (run.status === 'running' || run.status === 'queued') {
        entry = failInterruptedRun(
          run, 'E_RUN_INTERRUPTED',
          run.status === 'running'
            ? 'E_RUN_INTERRUPTED: 进程重启前该运行仍在执行，无法从模型调用中间态续跑；已标记失败，请重新发起运行'
            : 'E_RUN_INTERRUPTED: 进程重启前该运行尚未开始执行；已标记失败，请重新发起运行',
        );
      } else if (run.status === 'waiting') {
        entry = await recoverWaitingRun(run);
      } else {
        entry = await recoverWaitingApprovalRun(run);
      }
    } catch (err) {
      const message = errorMessage(err);
      const code = errorCode(message);
      if (code === 'E_RUN_ALREADY_ACTIVE') {
        // 另一个执行者已经接手：不算失败，交给下一轮扫描。
        entry = {
          run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
          action: 'kept', code, message: '运行已被其他执行者接手，本轮跳过',
        };
      } else {
        result.errors += 1;
        entry = {
          run_id: run.id, tenant_id: run.tenant_id, previous_status: run.status,
          action: 'error', code, message,
        };
        console.error('[run-recovery]', run.id, message);
      }
    } finally {
      recoveringRuns.delete(run.id);
    }
    if (entry.action === 'canceled') result.canceled += 1;
    else if (entry.action === 'failed') result.failed += 1;
    else if (entry.action === 'resumed_wait' || entry.action === 'resumed_approval') result.resumed += 1;
    else if (entry.action === 'kept') result.waiting += 1;
    result.runs.push(entry);
  }
  return result;
}

let recoveryTimer: NodeJS.Timeout | null = null;
let recoveryTick: Promise<unknown> | null = null;

export function stopRunRecoveryScheduler(): void {
  if (recoveryTimer) clearInterval(recoveryTimer);
  recoveryTimer = null;
}

/**
 * 周期恢复调度器：兜住审批决定后 fire-and-forget 续跑丢失的情况。
 * 返回 stop()。间隔默认 30s（最小 100ms，便于确定性测试）。
 */
export function startRunRecoveryScheduler(intervalMs = 30_000): () => void {
  stopRunRecoveryScheduler();
  const interval = Number.isFinite(intervalMs) ? Math.max(100, Math.trunc(intervalMs)) : 30_000;
  recoveryTimer = setInterval(() => {
    if (recoveryTick) return; // 防重入：上一轮未结束时不再叠加。
    recoveryTick = (async () => {
      try {
        // 先让 wait-service 重投“已终结但未成功投递”的等待；本模块只做 run 状态对账。
        const { recoverWaits } = await import('./wait-service.js');
        await recoverWaits();
      } catch (err) {
        console.error('[run-recovery/wait]', errorMessage(err));
      }
      const summary = await recoverRuns();
      if (summary.canceled + summary.failed + summary.resumed + summary.errors > 0) {
        console.log(`[run-recovery] scanned=${summary.scanned} canceled=${summary.canceled}`
          + ` failed=${summary.failed} resumed=${summary.resumed} waiting=${summary.waiting} errors=${summary.errors}`);
      }
      return summary;
    })().catch((err) => {
      console.error('[run-recovery]', errorMessage(err));
      return null;
    }).finally(() => { recoveryTick = null; });
  }, interval);
  recoveryTimer.unref?.();
  return () => stopRunRecoveryScheduler();
}

export async function resumeRunFromWait(waitId: string, outcome: Record<string, unknown>): Promise<AgentRunState | null> {
  const wait = getDb().sqlite.prepare('SELECT * FROM waits WHERE id=?').get(waitId) as Record<string, unknown> | undefined;
  if (!wait?.run_id) return null;
  return executeRun(String(wait.run_id), undefined, {
    waitId,
    message: `等待 ${waitId} 已结束：${JSON.stringify(outcome).slice(0, 20_000)}。请根据结果继续，不要重复创建同一等待。`,
  });
}

export async function resumeRunAfterApproval(
  approvalId: string,
  decision: 'approved' | 'rejected',
  reason: string,
): Promise<AgentRunState | null> {
  const approval = getDb().sqlite.prepare('SELECT * FROM approvals WHERE id=?').get(approvalId) as Record<string, unknown> | undefined;
  if (!approval?.run_id) return null;
  const actual = approval.status === 'expired' ? 'expired' : decision;
  const executionNote = approval.execution_status === 'completed'
    ? `该动作已执行完成，结果：${String(approval.execution_result ?? '').slice(0, 4000)}。不要重复执行同一动作。`
    : '再次调用该工具时会自动携带审批凭证；不要假设动作已经执行。';
  const message = actual === 'approved'
    ? `审批 ${approvalId} 已批准（动作 ${String(approval.action ?? '')}）。${executionNote}`
    : actual === 'expired'
      ? `审批 ${approvalId} 已过期，未获批准，动作没有执行。${reason ? `说明：${reason}。` : ''}请选择其他合法路径或向老板说明；不要重复调用该动作。`
      : `审批 ${approvalId} 已被拒绝（原因：${reason || String(approval.decision_reason ?? '未说明')}），动作没有执行。请选择其他合法路径或向老板说明；不要重复调用该动作。`;
  const state = await executeRun(String(approval.run_id), undefined, { message, approvalId });
  recordAudit({
    tenantId: String(approval.tenant_id), actor: { type: 'system', id: 'approval-resumer' },
    action: 'agent.run.resume', entityType: 'agent_run', entityId: String(approval.run_id),
    summary: `审批 ${actual === 'approved' ? '批准' : actual === 'expired' ? '过期' : '拒绝'}后恢复`,
    detail: { approval_id: approvalId, decision: actual, next_status: state?.status ?? null },
    risk: 'medium',
  });
  return state;
}
