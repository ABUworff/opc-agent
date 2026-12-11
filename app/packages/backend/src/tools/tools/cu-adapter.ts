/**
 * computer-use 可插拔 adapter（T4）
 * 真实执行器（自研 Rust CU / Asctrl）通过 setCuAdapter 注入；未注入时用 mock adapter 跑回归。
 * 这样 CU 的选型不影响上层工具与契约，符合"加工具只加文件、不改其他代码"的分片铁律。
 *
 * mock 语义（重要）：mock 只允许「观察」跑通调用链且必须自带 `adapter:'mock'` + `dry_run:true`；
 * click/type/key/drag/screenshot 这些会真正改变桌面状态的操作在 mock 下**显式失败** E_CU_UNAVAILABLE，
 * 不返回假坐标、假成功、假截图路径（历史缺陷：假成功会被上层当成真机结果汇报）。
 */

export type CuPermission = 'disabled' | 'readonly' | 'manual' | 'auto';
export type CuOp = 'observe' | 'click' | 'type' | 'key' | 'screenshot' | 'window' | 'clipboard' | 'drag';

/** 执行器种类：只有这两种真实存在；mock 永远不代表真机。 */
export type CuAdapterKind = 'mock' | 'relay-mcp';

export interface CuRequest {
  op: CuOp;
  target?: string;
  args?: Record<string, unknown>;
  expectedWindow?: string;
  permission: CuPermission;
}

export interface CuResponse {
  result: unknown;
  window?: string;
  imagePath?: string;
  /** 本次结果由哪个执行器产生；旧 adapter 未提供时由 cu.ts 按 adapter.name 归一。 */
  adapter?: CuAdapterKind;
  /** true = 演习结果（mock），不是真机状态，调用方不得当作真实操作结论。 */
  dryRun?: boolean;
}

export interface CuAdapter {
  name: string;
  execute(req: CuRequest): Promise<CuResponse>;
  stop(): void;
  isStopped(): boolean;
  reset(): void;
}

/** 急停状态：全局，所有 adapter 共享停止语义 */
let stopped = false;

/**
 * relay-cu 实际提供的 9 个 MCP 工具里没有窗口查询与剪贴板读写；
 * 这两个 op 在所有 adapter 上都必须显式失败，不允许伪装成 observe。
 */
const UNSUPPORTED_OPS = new Map<CuOp, string>([
  ['window', 'relay-cu 无独立窗口查询工具；窗口信息取 observe 返回的元素树中 role=window 的元素'],
  ['clipboard', 'relay-cu 无剪贴板读写工具；请用 click/type/key 直接操作，或由人工处理'],
]);

function unsupportedOpError(op: CuOp, detail: string): Error {
  return new Error(`E_CU_OP_UNSUPPORTED: op=${op} 不受支持：${detail}`);
}

/** 在交给任何 adapter 之前先做能力校验，保证 mock/relay 两条路径语义一致 */
export function assertCuOpSupported(op: CuOp): void {
  const detail = UNSUPPORTED_OPS.get(op);
  if (detail) throw unsupportedOpError(op, detail);
}

/** mock 下的写类操作统一错误码：执行器不可用，绝不假成功。 */
export const CU_UNAVAILABLE = 'E_CU_UNAVAILABLE';

function unavailableError(op: CuOp): Error {
  return new Error(
    `${CU_UNAVAILABLE}: op=${op} 需要真实 CU 执行器；当前为 mock adapter，`
    + '不执行桌面操作、不返回假截图或假成功（请接入 relay-cu 或检查 OPC_CU_BINARY）',
  );
}

/** 会改变桌面/文档状态的操作集合：mock 下必须显式失败。 */
const MUTATING_OPS: ReadonlySet<CuOp> = new Set<CuOp>(['click', 'type', 'key', 'drag', 'screenshot']);

/** 默认 mock adapter：只保留「观察」这一条只读链路可跑通，且明确标记 dry_run。 */
export const mockAdapter: CuAdapter = {
  name: 'mock',
  async execute(req) {
    if (stopped) throw new Error('E_STOPPED: CU 已急停');
    assertCuOpSupported(req.op);
    if (MUTATING_OPS.has(req.op)) throw unavailableError(req.op);
    switch (req.op) {
      case 'observe':
        return {
          // 演习语义：结构真实（调用链、窗口围栏、权限校验都真跑），数据假且标注清楚。
          result: {
            windows: [{ title: req.expectedWindow ?? 'mock-window', focused: true }],
            dry_run: true,
            note: 'mock adapter：非真机观察结果，仅供链路回归',
          },
          window: req.expectedWindow ?? 'mock-window',
          adapter: 'mock',
          dryRun: true,
        };
      default:
        throw unavailableError(req.op);
    }
  },
  stop() { stopped = true; },
  isStopped() { return stopped; },
  reset() { stopped = false; },
};

let activeAdapter: CuAdapter = mockAdapter;

export function setCuAdapter(adapter: CuAdapter): void {
  activeAdapter = adapter;
}
export function getCuAdapter(): CuAdapter {
  return activeAdapter;
}
export function resetCuAdapter(): void {
  activeAdapter = mockAdapter;
  mockAdapter.reset();
}
