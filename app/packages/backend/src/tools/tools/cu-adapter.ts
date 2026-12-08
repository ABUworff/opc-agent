/**
 * computer-use 可插拔 adapter（T4）
 * 真实执行器（自研 Rust CU / Asctrl）通过 setCuAdapter 注入；未注入时用 mock adapter 跑回归。
 * 这样 CU 的选型不影响上层工具与契约，符合"加工具只加文件、不改其他代码"的分片铁律。
 */

export type CuPermission = 'disabled' | 'readonly' | 'manual' | 'auto';
export type CuOp = 'observe' | 'click' | 'type' | 'key' | 'screenshot' | 'window' | 'clipboard' | 'drag';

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

/** 默认 mock adapter：真实走一遍调用链，但不操作真实桌面（演习语义：流程真、数据假） */
export const mockAdapter: CuAdapter = {
  name: 'mock',
  async execute(req) {
    if (stopped) throw new Error('E_STOPPED: CU 已急停');
    switch (req.op) {
      case 'observe':
        return { result: { windows: [{ title: req.expectedWindow ?? 'MockWindow', focused: true }] }, window: req.expectedWindow ?? 'MockWindow' };
      case 'screenshot':
        return { result: { width: 1920, height: 1080 }, imagePath: '/mock/screenshot.png', window: req.expectedWindow ?? 'MockWindow' };
      case 'window':
        return { result: { title: req.expectedWindow ?? 'MockWindow' }, window: req.expectedWindow ?? 'MockWindow' };
      case 'click':
      case 'type':
      case 'key':
      case 'clipboard':
      case 'drag':
        return { result: { applied: true, target: req.target ?? null }, window: req.expectedWindow ?? 'MockWindow' };
      default:
        return { result: {} };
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
