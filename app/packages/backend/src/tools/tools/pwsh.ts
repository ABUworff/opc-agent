/**
 * pwsh 工具（工具清单 §4.6）——副作用类，retryable=false
 * 安全红线：execa args 数组 + shell:false（永不 shell:true）+ 命令白名单
 *          + 超时 killDescendants + 输出上限。
 */
import { execa } from 'execa';
import type { ToolDefinition } from '@opc-agent/shared';
import { PwshInput, PwshOutput } from '@opc-agent/shared';

interface In { command: string; args: string[]; timeoutMs?: number; maxOutputBytes?: number }
interface Out { stdout: string; stderr: string; exitCode: number; durationMs: number }

/** 命令白名单：仅允许固定命令名，不接受任意拼接（安全红线） */
const COMMAND_ALLOWLIST = new Set([
  'node', 'npm', 'npx', 'tsc', 'git',
  'powershell', 'pwsh', 'Get-ChildItem', 'Get-Content', 'Get-Location',
]);
/**
 * 参数级授权：仅有命令名白名单不够，node -e / pwsh -Command / npm exec
 * 都能把任意代码执行包装成“已允许命令”。当前只开放不会执行调用方代码的
 * 版本/帮助形态；需要跑项目脚本时另加显式脚本路径授权，不能在这里放行任意参数。
 */
const ALLOWED_ARGS: Record<string, ReadonlyArray<ReadonlyArray<string>>> = {
  node: [['--version'], ['-v'], ['--help'], ['-h']],
  npm: [['--version'], ['-v'], ['--help'], ['-h']],
  npx: [['--version'], ['-v'], ['--help'], ['-h']],
  tsc: [['--version'], ['-v'], ['--help'], ['-h']],
  git: [['--version'], ['--help'], ['-h']],
  powershell: [['-NoProfile', '-Command', 'Get-Location']],
  pwsh: [['-NoProfile', '-Command', 'Get-Location']],
  'Get-Location': [[]],
};

function authorizeArgs(command: string, args: string[]): void {
  if (args.some((a) => a.includes('\0'))) {
    throw new Error('E_COMMAND_NOT_ALLOWED: 参数包含 NUL');
  }
  const allowed = ALLOWED_ARGS[command];
  if (!allowed || !allowed.some((pattern) =>
    pattern.length === args.length && pattern.every((v, i) => v.toLowerCase() === args[i]!.toLowerCase())
  )) {
    throw new Error(`E_COMMAND_ARGS_NOT_ALLOWED: ${command} 不允许该参数形态；禁止 -e/-Command/-File/exec 等任意执行入口`);
  }
}

export const tool: ToolDefinition<In, Out> = {
  name: 'pwsh',
  shard: 'tools',
  tier: 'specific',
  description: '白名单命令执行，args 数组不经 shell 解释，带超时与输出上限',
  inputSchema: PwshInput,
  outputSchema: PwshOutput,
  errors: [
    { code: 'E_COMMAND_NOT_ALLOWED', meaning: '命令不在白名单' },
    { code: 'E_COMMAND_ARGS_NOT_ALLOWED', meaning: '参数形态未授权（禁止 -e/-Command/-File/exec 等任意执行入口）' },
    { code: 'E_TIMEOUT', meaning: '执行超时' },
    { code: 'E_OUTPUT_TOO_LARGE', meaning: '输出超过上限，显式失败且不返回被截断内容' },
    { code: 'E_COMMAND_FAILED', meaning: '命令无法启动或执行失败（没有退出码）' },
  ],
  retryable: false,
  family: 'command',
  risk: 'high',
  sideEffects: 'execution',
  idempotent: false,
  approval: 'policy',
  rateLimit: { per_minute: 60, concurrency: 2 },
  timeoutMs: 60_000,
  exposures: ['agent', 'http', 'internal'],
  permissions: ['command.exec'],
  limits: { max_output_bytes: 1024 * 1024, max_timeout_ms: 120_000 },
  run: async (input) => {
    const command = input.command;
    if (!COMMAND_ALLOWLIST.has(command)) {
      throw new Error(`E_COMMAND_NOT_ALLOWED: 命令 ${command} 不在白名单`);
    }
    authorizeArgs(command, input.args);
    const timeoutMs = input.timeoutMs ?? 30000;
    const maxOutputBytes = input.maxOutputBytes ?? 1048576;
    const start = performance.now();

    try {
      // shell:false 是 execa 默认，这里显式写出，防止未来误开 shell:true。
      // encoding:'buffer' 让 maxBuffer 按字节计数，与 maxOutputBytes 的语义一致。
      const result = await execa(command, input.args, {
        shell: false,
        timeout: timeoutMs,
        killDescendants: true,
        maxBuffer: maxOutputBytes,
        encoding: 'buffer',
        windowsHide: true,
      });
      return {
        stdout: decodeOutput(result.stdout, maxOutputBytes),
        stderr: decodeOutput(result.stderr, maxOutputBytes),
        exitCode: result.exitCode ?? 0,
        durationMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      const e = err as {
        timedOut?: boolean; isMaxBuffer?: boolean; exitCode?: number;
        stdout?: string | Uint8Array; stderr?: string | Uint8Array; message?: string;
      };
      if (e.timedOut) throw new Error('E_TIMEOUT: 命令执行超时');
      // execa 触发 maxBuffer 时进程已终止、可能带 exitCode=0，必须先于退出码分支判断，
      // 否则会被当成正常结果，把被截断的输出冒充成完整输出。
      if (e.isMaxBuffer) {
        throw new Error(`E_OUTPUT_TOO_LARGE: 输出超过上限 ${maxOutputBytes} 字节，已终止且不返回截断内容`);
      }
      if (typeof e.exitCode === 'number') {
        // 非零退出是正常执行结果，返回结构化输出而非抛异常
        return {
          stdout: decodeOutput(e.stdout, maxOutputBytes),
          stderr: decodeOutput(e.stderr, maxOutputBytes),
          exitCode: e.exitCode,
          durationMs: Math.round(performance.now() - start),
        };
      }
      throw new Error(`E_COMMAND_FAILED: ${e.message ?? '执行失败'}`);
    }
  },
};

/** 解码命令输出；超限显式失败（绝不返回半截内容冒充完整输出） */
function decodeOutput(value: string | Uint8Array | undefined, maxBytes: number): string {
  const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value ?? []);
  if (buf.length > maxBytes) {
    throw new Error(`E_OUTPUT_TOO_LARGE: 输出 ${buf.length} 字节超过上限 ${maxBytes}，已拒绝返回截断内容`);
  }
  return buf.toString('utf8');
}
