/**
 * cu 工具（工具清单 §4.7）——副作用类，retryable=false
 * 权限四级（disabled/readonly/manual/auto）+ 急停 + 前台窗口围栏。
 * 执行器可插拔（见 cu-adapter.ts）：默认 mock；启动时若 relay-cu 二进制可用则接真实 MCP stdio。
 * relay-cu 没有 window/clipboard 能力，这两个 op 在任何 adapter 上都显式失败。
 */
import type { ToolDefinition } from '@opc-agent/shared';
import { CuInput, CuOutput } from '@opc-agent/shared';
import { assertCuOpSupported, getCuAdapter, type CuAdapterKind, type CuPermission, type CuOp } from './cu-adapter.js';
import { getSessionPermission, isStopped } from './cu-policy.js';

interface In {
  op: CuOp;
  target?: string;
  args?: Record<string, unknown>;
  expectedWindow?: string;
  /** 覆盖本次权限级别；默认 manual（副作用需批准） */
  permission?: CuPermission;
}
interface Out {
  op: string;
  result: unknown;
  window?: string;
  imagePath?: string;
  permission: string;
  /** 产生本次结果的执行器：mock 表示演习，绝不代表真机操作成功。 */
  adapter: CuAdapterKind;
  /** mock 下为 true：结果是演习数据，不是真机状态。 */
  dry_run?: boolean;
}

/**
 * 只读 op 集合：readonly 权限下仅允许这些。
 * screenshot 不在其中——截整屏会把桌面/其他窗口内容整个暴露出去，属于敏感操作，
 * 必须与 click/type 走同一套审批门（越权截屏的代价不可逆，事后无法收回）。
 */
const READONLY_OPS = new Set<CuOp>(['observe']);
const VALID_PERMISSIONS = new Set<CuPermission>(['disabled', 'readonly', 'manual', 'auto']);

/** 本次会话默认权限（manual）；生产可从环境变量/策略覆盖 */
let sessionPermission: CuPermission = 'manual';

export function setCuSessionPermission(p: CuPermission): void {
  if (!VALID_PERMISSIONS.has(p)) throw new Error(`E_PERMISSION_DENIED: 非法权限级别 ${p}`);
  sessionPermission = p;
}
export function getCuSessionPermission(): CuPermission {
  return sessionPermission;
}

export const tool: ToolDefinition<In, Out> = {
  name: 'cu',
  shard: 'tools',
  tier: 'specific',
  description: 'computer-use：观察/点击/输入/截图等桌面操作，权限四级 + 急停 + 窗口围栏',
  inputSchema: CuInput,
  outputSchema: CuOutput,
  errors: [
    { code: 'E_WINDOW_MISMATCH', meaning: '前台窗口与围栏不符' },
    { code: 'E_STOPPED', meaning: 'CU 已急停' },
    { code: 'E_PERMISSION_DENIED', meaning: '权限不足或权限级别非法' },
    { code: 'E_CU_OP_UNSUPPORTED', meaning: 'relay-cu 未提供该操作（window/clipboard 等），显式失败' },
    { code: 'E_CU_UNAVAILABLE', meaning: '没有真实 CU 执行器（mock 下写类操作）——不执行、不假成功、不返回假截图' },
    { code: 'E_CU_SPAWN', meaning: 'cu-server 无法启动或 stdio 不可用' },
    { code: 'E_CU_INIT', meaning: 'MCP initialize/tools-list 握手失败' },
    { code: 'E_CU_EXIT', meaning: 'cu-server 进程意外退出' },
    { code: 'E_CU_NOT_STARTED', meaning: 'cu-server 子进程尚未就绪' },
    { code: 'E_CU_TIMEOUT', meaning: 'CU 操作超时' },
    { code: 'E_CU_RPC', meaning: 'CU JSON-RPC 返回错误' },
    { code: 'E_CU_EMPTY_RESULT', meaning: 'cu-server 返回空内容' },
    { code: 'E_CU_TOOL', meaning: 'CU 工具执行失败' },
    { code: 'E_CU_STALE_REF', meaning: '元素 ref 属于过期快照（StaleRef）' },
  ],
  retryable: false,
  risk: 'high', sideEffects: 'execution', idempotent: false, approval: 'policy',
  exposures: ['agent', 'http', 'internal'], timeoutMs: 90_000,
  // 截图与 click/type 同级：进入审批门。批准后由统一执行器的审批认领保证「只执行一次」，
  // 重复重放被拒（completed/failed 的审批不再可执行）。
  needsApproval: (input) => !READONLY_OPS.has(input.op),
  run: async (input, ctx) => {
    const adapter = getCuAdapter();
    // 请求不能自行提升权限：只允许在已授予级别内进一步收紧。
    // trustedInternal 只表示内部固定工作流，不授权跳过持久化 CU 权限。
    const granted = getSessionPermission(ctx.tenantId, ctx.sessionId, ctx.agentId ?? '');
    const requested = input.permission ?? granted;
    const rank: Record<CuPermission, number> = { disabled: 0, readonly: 1, manual: 2, auto: 3 };
    const permission = rank[requested] > rank[granted] ? granted : requested;

    // 1. 急停优先（适配器进程状态 + 数据库持久化全局/会话急停）
    //    急停先于权限与执行，也先于任何桌面状态读取：停就是停，包括截图。
    if (adapter.isStopped() || isStopped(ctx.tenantId, ctx.sessionId)) throw new Error('E_STOPPED: CU 已急停，需显式恢复');
    // 2. 能力校验：relay-cu 没有 window/clipboard，必须显式失败，不能落回 observe 冒充成功
    assertCuOpSupported(input.op);
    // 3. 权限四级。screenshot 按敏感 op 处理，readonly 下与 click/type 一样直接拒绝：
    //    截整屏会把桌面内容整体外泄，光靠「只读」标签不能作为免审批理由。
    if (permission === 'disabled') throw new Error('E_PERMISSION_DENIED: CU 已禁用');
    if (permission === 'readonly' && !READONLY_OPS.has(input.op)) {
      throw new Error(`E_PERMISSION_DENIED: readonly 权限不允许 op=${input.op}`);
    }

    // 4. 执行：非只读 op（含 screenshot）在 manual 下需要批准（审批门在 invoke 层）；
    //    auto 下不需批准但仍受急停/权限/adapter 约束。
    //    窗口围栏不再预先 observe——那会推进快照、让 op 的旧 ref 全部 StaleRef。
    //    改为执行后用结果里的窗口校验（relay Observation 的 elements[role=window]）。
    const response = await adapter.execute({
      op: input.op,
      target: input.target,
      args: { ...(input.args ?? {}) },
      expectedWindow: input.expectedWindow,
      permission,
    });

    if (input.expectedWindow && response.window && response.window !== input.expectedWindow) {
      throw new Error(`E_WINDOW_MISMATCH: 前台窗口 ${response.window} ≠ 围栏 ${input.expectedWindow}`);
    }

    // 执行器来源必须随结果一起返回：mock 的结果只能被当作演习，不能被上层当成真机成功。
    const kind: CuAdapterKind = response.adapter ?? (adapter.name === 'mock' ? 'mock' : 'relay-mcp');
    const dryRun = response.dryRun === true || kind === 'mock';
    if (kind === 'mock' && !READONLY_OPS.has(input.op)) {
      // 兜底：任何 adapter 自称 mock 却对非只读 op（含 screenshot）返回了结果，
      // 都按不可用处理——绝不返回假截图、假成功。
      throw new Error(`E_CU_UNAVAILABLE: op=${input.op} 在 mock adapter 下不允许返回成功结果`);
    }
    return {
      op: input.op,
      result: response.result,
      window: response.window,
      imagePath: response.imagePath,
      permission,
      adapter: kind,
      ...(dryRun ? { dry_run: true } : {}),
    };
  },
};
