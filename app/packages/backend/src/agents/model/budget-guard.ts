/**
 * 模型预算硬阻断（owner 拍板 D2）。
 *
 * 语义：
 * - 同时配置了「预算上限（budgetLimitCny）」和「单价（pricePer1kTokensCny）」时，
 *   `当日已用人民币 >= 上限` 就拒绝**下一次模型调用**，抛 `E_BUDGET_EXHAUSTED`，并且**不发出任何远程请求**。
 * - 没设单价时不阻断（账本只有 token，没有金额就无法比较），只显示 token 用量。
 * - 拒绝时不静默降级成 fake：降级会让人以为还在跑，这里直接失败并说明怎么解除。
 * - 每次拒绝写一条审计记录（audit_log + platform_event），便于事后核对“为什么停”。
 *
 * 位置：唯一钩子在 HTTP 传输层（`agents/model/openai-compatible.ts` 与 `runtime/agent-model.ts`
 * 的 transport），所以内容生产、审核、连接测试、Agent 运行四条路径都被同一处拦住。
 */
import { getDb } from '../../data/db.js';
import { emitPlatformEvent, recordAudit } from '../../data/platform-repository.js';
import { readModelConfig } from './config-store.js';

export interface BudgetSnapshot {
  /** 用户声明的上限（元）；未设置为 null */
  limitCny: number | null;
  /** 单价（元 / 1k tokens）；未设置为 null */
  pricePer1kTokensCny: number | null;
  /** 当日 token 用量；读不到为 null */
  usedTokens: number | null;
  /** 当日已用人民币（有单价才算）；无单价或读不到为 null */
  usedCny: number | null;
  /** 是否已触发硬阻断 */
  blocked: boolean;
  /** 阻断时的可读说明（含已用/上限与解除方式） */
  reason: string | null;
}

/** tokens × 单价 / 1000，四舍五入到分；异常输入按 0 处理。 */
export function tokensToCny(tokens: number | null, pricePer1kTokensCny: number): number {
  const t = Number.isFinite(tokens ?? NaN) ? Math.max(0, Number(tokens)) : 0;
  const p = Number.isFinite(pricePer1kTokensCny) ? Math.max(0, pricePer1kTokensCny) : 0;
  return Math.round((t / 1000) * p * 100) / 100;
}

/** 当日的 token 用量（现有 budget_usage 账本，不新建表）；读不到返回 null。 */
function readTodayTokens(): number | null {
  try {
    const dayStart = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const row = getDb().sqlite.prepare(
      "SELECT COALESCE(SUM(cost), 0) AS tokens FROM budget_usage WHERE kind = 'model_tokens' AND at >= ?",
    ).get(dayStart) as { tokens: number } | undefined;
    return Number(row?.tokens ?? 0);
  } catch {
    // 未初始化 DB / 表缺失：预算不再阻断（账本不可用不该把模型整体打死），状态里 used=null。
    return null;
  }
}

export function readBudgetSnapshot(): BudgetSnapshot {
  try {
    return readBudgetSnapshotUnsafe();
  } catch {
    // 读配置/账本本身失败（如 DB 未初始化、关闭中）：预算不阻断（fail-open），
    // 但状态里会显示 null —— 预算不是安全边界，不能因为账本故障把模型整体打死。
    return { limitCny: null, pricePer1kTokensCny: null, usedTokens: null, usedCny: null, blocked: false, reason: null };
  }
}

function readBudgetSnapshotUnsafe(): BudgetSnapshot {
  const stored = readModelConfig();
  const limitCny = stored.config?.budgetLimitCny ?? null;
  const pricePer1kTokensCny = stored.config?.pricePer1kTokensCny ?? null;
  const usedTokens = readTodayTokens();
  const usedCny = pricePer1kTokensCny === null ? null : tokensToCny(usedTokens, pricePer1kTokensCny);

  // 只有「上限 + 单价 + 金额」三者齐备才谈得上阻断；缺任一项就不阻断。
  const blocked = limitCny !== null && usedCny !== null && usedCny >= limitCny;
  const reason = blocked
    ? `预算已用尽，模型调用被阻断：当日已用 ${usedCny.toFixed(2)} 元 / 上限 ${limitCny.toFixed(2)} 元`
      + `（单价 ${pricePer1kTokensCny} 元 / 1k tokens，当日 ${usedTokens ?? 0} tokens）。`
      + '解除方式：调高或清空预算上限，或清空单价（停止按人民币计量）。'
      + '测试连接为排障用途，不计入正常调用。'
    : null;
  return { limitCny, pricePer1kTokensCny, usedTokens, usedCny, blocked, reason };
}

export interface BudgetBlockContext {
  /** 端点主机（只主机名，不含路径/查询串），用于审计定位 */
  endpointHost?: string | null;
  /** 调用来源说明，便于审计区分内容生产/审核/连接测试/Agent 运行 */
  purpose?: string;
  /**
   * 是否允许绕过预算阻断（**唯一合法来源是连接测试**）。
   * 只有 `purpose === 'connection_test'` 且 `skipBudgetGuard === true` 同时成立才放行；
   * 其它 purpose 传了也会被忽略（fail-closed），并由审计记录每次放行。
   */
  skipBudgetGuard?: boolean;
  /** 绕过时的探测上限（审计用，便于事后核对口子有多窄）；解析不到可为 null */
  probe?: { maxOutputTokens?: number | null; timeoutMs?: number | null };
}

/**
 * 断言预算允许本次调用；触发阻断时写审计并抛 `E_BUDGET_EXHAUSTED`。
 * 必须在真正发请求之前调用（transport 内部就是最后一道门）。
 */
export function assertModelBudgetAllows(context: BudgetBlockContext = {}): void {
  const snapshot = readBudgetSnapshot();
  if (!snapshot.blocked) return;
  const message = snapshot.reason ?? '预算已用尽，模型调用被阻断';
  // 窄口子：只有连接测试能带 skipBudgetGuard，它的 purpose 也必须是 connection_test。
  // 两个条件缺一就照常拒绝 —— 这样内容生产/审核/Agent 运行没法靠传一个布尔值绕过。
  if (context.skipBudgetGuard === true && context.purpose === 'connection_test') {
    recordBypassedProbe(message, snapshot, context);
    return;
  }
  recordBlockedCall(message, snapshot, context);
  throw new Error(`E_BUDGET_EXHAUSTED: ${message}`);
}

/** 阻断期的连接测试放行：留一条可核对的审计（谁在什么时候用排障口子做了什么）。 */
function recordBypassedProbe(message: string, snapshot: BudgetSnapshot, context: BudgetBlockContext): void {
  const detail = {
    used_cny: snapshot.usedCny,
    limit_cny: snapshot.limitCny,
    price_per_1k_tokens_cny: snapshot.pricePer1kTokensCny,
    used_tokens: snapshot.usedTokens,
    endpoint_host: context.endpointHost ?? null,
    purpose: 'connection_test',
    probe_max_output_tokens: context.probe?.maxOutputTokens ?? null,
    probe_timeout_ms: context.probe?.timeoutMs ?? null,
    note: '预算阻断期只允许固定短文本探测；不计入正常调用',
  };
  const summary = `预算已用尽，按排障口子放行连接测试：${message}`;
  try {
    recordAudit({
      tenantId: 'system',
      actor: { type: 'system', id: 'model-budget-guard' },
      action: 'model.call.blocked_bypass',
      entityType: 'model_budget',
      summary: summary.slice(0, 1000),
      detail,
      risk: 'low',
    });
  } catch { /* 审计失败不改变放行事实（放行本身已经是最小口子） */ }
  try {
    emitPlatformEvent('system', 'model.call.blocked_bypass', detail);
  } catch { /* 同上 */ }
}

/** 审计：一条 audit_log（谁、何时、为什么停）+ 一条平台事件（前端/看板可订阅）。 */
function recordBlockedCall(message: string, snapshot: BudgetSnapshot, context: BudgetBlockContext): void {
  const detail = {
    used_cny: snapshot.usedCny,
    limit_cny: snapshot.limitCny,
    price_per_1k_tokens_cny: snapshot.pricePer1kTokensCny,
    used_tokens: snapshot.usedTokens,
    endpoint_host: context.endpointHost ?? null,
    purpose: context.purpose ?? 'model_call',
  };
  // 同步写：调用方（以及 smoke）在拿到 E_BUDGET_EXHAUSTED 时审计行必须已经在库里。
  try {
    recordAudit({
      tenantId: 'system',
      actor: { type: 'system', id: 'model-budget-guard' },
      action: 'model.call.blocked',
      entityType: 'model_budget',
      summary: message.slice(0, 1000),
      detail,
      risk: 'medium',
    });
  } catch {
    // 审计失败不改变“已拒绝”这个事实，也不得让阻断变成“放行”。
  }
  try {
    emitPlatformEvent('system', 'model.call.blocked', detail);
  } catch {
    // 同上：事件广播失败不影响阻断结论。
  }
}
