/**
 * 模型配置状态组装（设置页只读入口）。
 *
 * 原则：
 * - 可用性判断不在这里重写一遍：直接调 `loadModelSelection`，fake/降级的理由与真实调用完全同源。
 * - 只暴露可展示的信息：端点主机名（不含路径/查询串/凭据），永不返回密钥。
 * - 最近调用时间与预算用量读现有表（traces / budget_usage），不新建账本。
 */
import type { ModelConfigStatus } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';
import { loadModelSelection } from './config.js';
import { getKeyStore, readModelConfig } from './config-store.js';

/**
 * 预算口径说明：
 * - 账本（budget_usage.cost）记的是 token 数，不是金额；
 * - 只有设置了单价 `pricePer1kTokensCny` 才会折算人民币，否则金额留空（绝不把 token 当钱展示）。
 */
const BUDGET_NOTE_NO_PRICE = '未设置单价（pricePer1kTokensCny），仅显示 token 用量；在模型配置里填单价即可折算人民币';
function budgetNoteWithPrice(price: number): string {
  return `已按单价 ${price} 元 / 1k tokens 折算：当日 tokens ÷ 1000 × 单价，四舍五入到分`;
}

export function readModelConfigStatus(env: NodeJS.ProcessEnv = process.env): ModelConfigStatus {
  const stored = readModelConfig();
  const persisted = stored.config;
  const keyStore = getKeyStore(env);
  const apiKey = keyStore.get();
  const baseUrl = env.OPC_MODEL_BASE_URL?.trim() || persisted?.baseUrl || '';
  const modelName = env.OPC_MODEL_NAME?.trim() || persisted?.model || '';
  // 单一事实来源：与真实调用同一套判断（含端点安全、外发确认、密钥存在性）。
  const selection = loadModelSelection(env);
  const realModel = selection.kind === 'openai-compatible' && selection.config !== null;
  const provider = persisted?.provider || (realModel ? 'openai-compatible' : null);
  const degradations = selection.degradations.length
    ? selection.degradations
    : realModel ? [] : ['fake-model：未启用真实模型，语义与风格判断未执行'];

  const usage = readUsageSummary();
  const price = persisted?.pricePer1kTokensCny ?? null;

  return {
    // 已配置 = 端点 + 模型名 + 密钥三者齐备；只有部分信息时由 degradeReason 说明缺什么。
    configured: Boolean(baseUrl && modelName && apiKey),
    provider,
    endpointHost: selection.config?.endpointHost ?? hostOf(baseUrl),
    // 完整 baseUrl 只来自持久化配置：那是用户自己在设置页填的，回填表单必须用它；
    // 环境变量来的端点不回传（避免把运维配置当作用户可编辑项展示）。
    baseUrl: persisted?.baseUrl ?? null,
    model: selection.config?.model ?? (modelName || null),
    realModel,
    // 显式声明：fake 永远不声称做过语义/风格判断。
    semanticJudgement: realModel,
    hasKey: apiKey !== null,
    egressAck: persisted?.egressAck ?? null,
    timeoutMs: persisted?.timeoutMs ?? null,
    maxOutputTokens: persisted?.maxOutputTokens ?? null,
    temperature: persisted?.temperature ?? null,
    degradeReason: realModel ? null : degradations.join(' | '),
    lastCallAt: usage.lastCallAt,
    budgetLimitCny: persisted?.budgetLimitCny ?? null,
    pricePer1kTokensCny: price,
    // 有单价才算钱（四舍五入到分）；没有单价就留空，不猜、不编。
    budgetUsedCny: price === null ? null : tokensToCny(usage.usedTokens, price),
    budgetUsedTokens: usage.usedTokens,
    budgetNote: price === null ? BUDGET_NOTE_NO_PRICE : budgetNoteWithPrice(price),
    keystoreKind: keyStore.kind,
    keystoreDegradeReason: keyStore.degradeReason,
    configFileError: stored.error,
  };
}

/** tokens × 单价 / 1000，四舍五入到分；负值/异常输入一律按 0 处理。 */
export function tokensToCny(tokens: number | null, pricePer1kTokensCny: number): number {
  const t = Number.isFinite(tokens ?? NaN) ? Math.max(0, Number(tokens)) : 0;
  const p = Number.isFinite(pricePer1kTokensCny) ? Math.max(0, pricePer1kTokensCny) : 0;
  return Math.round((t / 1000) * p * 100) / 100;
}

interface UsageSummary {
  usedTokens: number | null;
  lastCallAt: string | null;
}

/** 从现有 budget_usage / traces 聚合：当日 token 用量 + 最近一次真实模型调用时间。 */
function readUsageSummary(): UsageSummary {
  try {
    const sqlite = getDb().sqlite;
    const dayStart = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const usage = sqlite.prepare(
      "SELECT COALESCE(SUM(cost), 0) AS tokens FROM budget_usage WHERE kind = 'model_tokens' AND at >= ?",
    ).get(dayStart) as { tokens: number } | undefined;
    const lastBudget = sqlite.prepare(
      "SELECT MAX(at) AS at FROM budget_usage WHERE kind = 'model_tokens'",
    ).get() as { at: string | null } | undefined;
    const lastCall = sqlite.prepare(
      "SELECT MAX(at) AS at FROM traces WHERE tool = 'model_call'",
    ).get() as { at: string | null } | undefined;
    const candidates = [lastBudget?.at ?? null, lastCall?.at ?? null].filter((x): x is string => Boolean(x));
    return {
      usedTokens: Number(usage?.tokens ?? 0),
      lastCallAt: candidates.length ? candidates.sort().at(-1)! : null,
    };
  } catch {
    // 未初始化 DB 或表缺失时按“无数据”处理：状态查询本身不能因此 500。
    return { usedTokens: null, lastCallAt: null };
  }
}

/** 端点主机名（含端口），解析失败返回 null；绝不返回完整 URL。 */
function hostOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).host || null;
  } catch {
    return null;
  }
}
