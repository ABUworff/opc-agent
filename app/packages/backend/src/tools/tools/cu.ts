/**
 * cu 工具（工具清单 §4.7）——副作用类，retryable=false
 * 权限四级（disabled/readonly/manual/auto）+ 急停 + 前台窗口围栏。
 * 真实执行器可插拔（见 cu-adapter.ts）；默认 mock，等 Rust CU 仓库评估后替换。
 */
import type { ToolDefinition } from '@opc-agent/shared';
import { CuInput, CuOutput } from '@opc-agent/shared';
import { getCuAdapter, type CuPermission, type CuOp } from './cu-adapter.js';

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
}

/** 只读 op 集合：readonly 权限下仅允许这些 */
const READONLY_OPS = new Set<CuOp>(['observe', 'screenshot', 'window']);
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
    { code: 'E_PERMISSION_DENIED', meaning: '权限不足' },
  ],
  retryable: false,
  run: async (input) => {
    const adapter = getCuAdapter();
    const permission = input.permission ?? sessionPermission;

    // 1. 急停优先
    if (adapter.isStopped()) throw new Error('E_STOPPED: CU 已急停，需显式恢复');
    // 2. 权限四级
    if (permission === 'disabled') throw new Error('E_PERMISSION_DENIED: CU 已禁用');
    if (permission === 'readonly' && !READONLY_OPS.has(input.op)) {
      throw new Error(`E_PERMISSION_DENIED: readonly 权限不允许 op=${input.op}`);
    }

    // 3. 执行：写类 op（manual/auto）需要批准；这里由 adapter 层落实审批语义。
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

    return {
      op: input.op,
      result: response.result,
      window: response.window,
      imagePath: response.imagePath,
      permission,
    };
  },
};
