/**
 * CU MCP stdio adapter（T4 · relay-cu 接入）
 * 通过 JSON-RPC 2.0 over stdio 与 relay 的 cu-server.exe 子进程通信。
 * 实现 CuAdapter 接口，替换 mock adapter；不改动 cu.ts 契约与上层。
 *
 * 协议（crates/mcp/src/lib.rs serve_stdio）：
 *   - 每行一个 JSON-RPC 请求/响应
 *   - notifications/* 无响应
 *   - tools/call 结果在 result.content[0].text（内含 JSON 字符串，需二次解析）
 *   - 工具错误以 error_text 形式放在 result.content，不是 jsonrpc error
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CuAdapter, CuRequest, CuResponse } from './cu-adapter.js';

/** 二进制存在则装载真实 MCP adapter，否则返回 null（调用方降级 mock） */
export function tryLoadMcpAdapter(): CuAdapter | null {
  const binary = defaultBinary();
  if (!fs.existsSync(binary)) return null;
  return new CuMcpAdapter(binary);
}

interface RpcResponse {
  jsonrpc: string;
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    tools?: Array<{ name: string; description?: string }>;
  };
  error?: { code: number; message: string };
}

/** 从 relay-cu 的 9 个工具 op 映射到 MCP 工具名（relay 无 window/clipboard，不在此表内） */
const OP_TO_TOOL: Record<string, string> = {
  observe: 'cu.observe',
  screenshot: 'cu.screenshot',
  click: 'cu.click',
  type: 'cu.type',
  key: 'cu.key',
  drag: 'cu.drag',
};

/** 默认二进制路径：app/relay-2.0/target/debug/cu-server.exe */
function defaultBinary(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const appRoot = path.resolve(here, '..', '..', '..', '..', '..');
  const exe = process.platform === 'win32' ? 'cu-server.exe' : 'cu-server';
  const candidates = [
    process.env.OPC_CU_BINARY,
    // 交付布局：opc-agent/bin/cu-server.exe（后端可执行文件同级）
    path.resolve(process.execPath, '..', 'bin', exe),
    path.join(appRoot, 'bin', exe),
    // 开发布局：<repo>/relay-2.0/target/debug/cu-server.exe
    path.join(appRoot, '..', 'relay-2.0', 'target', 'debug', exe),
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => fs.existsSync(p)) ?? candidates.at(-1)!;
}

export class CuMcpAdapter implements CuAdapter {
  readonly name = 'relay-mcp';
  private child: ChildProcess | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: RpcResponse) => void; reject: (e: Error) => void }>();
  private stopped = false;
  private initPromise: Promise<void> | null = null;
  private readonly binary: string;

  constructor(binary = defaultBinary()) {
    this.binary = binary;
  }

  /** 懒启动：首次 execute 时 spawn 子进程并完成 MCP initialize 握手 */
  private async ensureStarted(): Promise<void> {
    if (this.stopped) throw new Error('E_STOPPED: CU 已急停');
    if (this.child && this.initPromise) return this.initPromise;

    this.initPromise = this.start();
    return this.initPromise;
  }

  private async start(): Promise<void> {
    this.child = spawn(this.binary, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (!this.child.stdout || !this.child.stdin) throw new Error('E_CU_SPAWN: cu-server stdio 不可用');

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.child.on('error', (err) => {
      for (const { reject } of this.pending.values()) reject(new Error(`E_CU_SPAWN: ${err.message}`));
      this.pending.clear();
    });
    this.child.on('exit', () => {
      for (const { reject } of this.pending.values()) reject(new Error('E_CU_EXIT: cu-server 进程退出'));
      this.pending.clear();
      this.child = null;
      this.initPromise = null;
    });

    // MCP initialize 握手（notifications/initialized 无响应，不需要等）
    const init = await this.request('initialize', {});
    if (init.error) throw new Error(`E_CU_INIT: ${init.error.message}`);
    await this.request('tools/list', {});
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let response: RpcResponse;
      try { response = JSON.parse(line) as RpcResponse; } catch { continue; }
      const waiter = this.pending.get(response.id);
      if (waiter) {
        this.pending.delete(response.id);
        waiter.resolve(response);
      }
    }
  }

  private request(method: string, params: unknown, timeoutMs = 10000): Promise<RpcResponse> {
    return new Promise((resolve, reject) => {
      if (!this.child?.stdin) { reject(new Error('E_CU_NOT_STARTED')); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`E_CU_TIMEOUT: ${method} 超时 ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async execute(req: CuRequest): Promise<CuResponse> {
    await this.ensureStarted();
    const tool = OP_TO_TOOL[req.op];
    if (!tool) throw new Error(`E_CU_OP_UNSUPPORTED: relay-cu 未提供 op=${req.op} 对应的 MCP 工具`);

    const args = this.buildArgs(req);
    const response = await this.request('tools/call', { name: tool, arguments: args });
    if (response.error) throw new Error(`E_CU_RPC: ${response.error.message}`);

    const content = response.result?.content?.[0];
    if (!content?.text) throw new Error('E_CU_EMPTY_RESULT: cu-server 返回空内容');
    if (response.result?.isError) {
      // relay CU 的错误文本以 STALE_REF 开头；单独归类，便于调用方区分“快照过期”与一般失败。
      if (/^\s*STALE_REF/.test(content.text)) throw new Error(`E_CU_STALE_REF: ${content.text}`);
      throw new Error(`E_CU_TOOL: ${content.text}`);
    }

    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(content.text) as Record<string, unknown>; }
    catch { parsed = { raw: content.text }; }

    // relay Observation 没有独立 window 字段：从 elements 里取 role=window 且 focused 的标题
    const elements = Array.isArray(parsed.elements) ? parsed.elements as Array<Record<string, unknown>> : [];
    const focusedWindow = elements.find((e) => e.role === 'window' && e.focused);
    const anyWindow = elements.find((e) => e.role === 'window');
    const windowTitle = focusedWindow?.name ?? anyWindow?.name;

    return {
      result: parsed,
      window: typeof windowTitle === 'string' ? windowTitle : undefined,
      imagePath: typeof parsed.imagePath === 'string' ? parsed.imagePath : undefined,
    };
  }

  /** 把我们的 CuRequest 映射成 relay-cu 的 MCP 参数 */
  private buildArgs(req: CuRequest): Record<string, unknown> {
    const args = req.args ?? {};
    switch (req.op) {
      case 'click':
      case 'drag':
        if (req.target) {
          // target 支持 ref（@s{n}:{index}）或坐标对象/字符串
          const t = this.parseTarget(req.target);
          if (req.op === 'drag') {
            const to = args.to ? this.parseTarget(String(args.to)) : t;
            return { from: t, to };
          }
          return { target: t, ...(args.button ? { button: args.button } : {}) };
        }
        return args;
      case 'type':
        return { text: req.target ?? args.text ?? '' };
      case 'key':
        return { keys: req.target ?? args.keys ?? '' };
      default:
        return args;
    }
  }

  private parseTarget(target: string): Record<string, string | number> {
    // 元素 ref 直接传；"x,y" 坐标字符串拆成 {x,y}
    if (target.startsWith('@s')) return { ref: target };
    const [x, y] = target.split(',').map(Number);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
    return { ref: target };
  }

  stop(): void {
    this.stopped = true;
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
    this.initPromise = null;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  reset(): void {
    this.stopped = false;
  }
}
