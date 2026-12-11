/**
 * pwsh 工具（工具清单 §4.6）——副作用类，retryable=false
 * 安全红线：execa args 数组 + shell:false（永不 shell:true）+ 命令白名单
 *          + 超时 killDescendants + 输出上限。
 *
 * 两条通道：
 * 1. 白名单命令通道（原状）：只允许版本/帮助形态，`node -e` / `pwsh -Command` 等任意执行入口一律拒绝；
 * 2. 项目脚本通道（Task 2）：调用方声明 project_script（脚本路径 + 参数白名单 + 期望命令形态），
 *    审批绑定该规范化动作的哈希，批准后只执行这一份 argv；没有声明的调用仍按通道 1 拒绝。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execa } from 'execa';
import type { ToolContext, ToolDefinition } from '@opc-agent/shared';
import { PwshInput, PwshOutput } from '@opc-agent/shared';
import {
  assertProjectActionApproved, normalizeProjectAction, projectActionArgv, resolveProjectAction,
  type ProjectScriptDeclaration,
} from './pwsh-project-action.js';

interface In {
  command: string;
  args: string[];
  project_script?: ProjectScriptDeclaration;
  timeoutMs?: number;
  maxOutputBytes?: number;
}
interface Out { stdout: string; stderr: string; exitCode: number; durationMs: number }

interface ExecLimits { timeoutMs: number; maxOutputBytes: number; start: number }

/** 命令白名单：仅允许固定命令名，不接受任意拼接（安全红线） */
const COMMAND_ALLOWLIST = new Set([
  'node', 'npm', 'npx', 'tsc', 'git',
  'powershell', 'pwsh', 'Get-ChildItem', 'Get-Content', 'Get-Location',
]);
/**
 * 参数级授权：仅有命令名白名单不够，node -e / pwsh -Command / npm exec
 * 都能把任意代码执行包装成“已允许命令”。本通道只开放不会执行调用方代码的
 * 版本/帮助形态；需要跑项目脚本时走 project_script 的规范化动作授权（见下），
 * 不能在这里放行任意参数。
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
  description: '白名单命令执行，args 数组不经 shell 解释，带超时与输出上限；项目脚本须先声明规范化动作并经审批',
  inputSchema: PwshInput,
  outputSchema: PwshOutput,
  errors: [
    { code: 'E_COMMAND_NOT_ALLOWED', meaning: '命令不在白名单' },
    { code: 'E_COMMAND_ARGS_NOT_ALLOWED', meaning: '参数形态未授权（禁止 -e/-Command/-File/exec 等任意执行入口）' },
    { code: 'E_PWSH_APPROVAL_REQUIRED', meaning: '执行项目脚本动作必须先经审批，且审批需批准且未终结' },
    { code: 'E_PWSH_ACTION_INVALID', meaning: '规范化动作声明非法（路径/扩展名/runner/参数形态/白名单）' },
    { code: 'E_PWSH_ARG_NOT_ALLOWED', meaning: '参数不在项目脚本动作声明的 args_allowlist 内' },
    { code: 'E_PWSH_ACTION_MISMATCH', meaning: '审批绑定的规范化动作与本次执行不一致（参数顺序/追加/换路径/跨动作兑换）' },
    { code: 'E_PWSH_SCRIPT_NOT_FOUND', meaning: '项目脚本不存在、不是普通文件或不在允许根内' },
    { code: 'E_TIMEOUT', meaning: '执行超时' },
    { code: 'E_OUTPUT_TOO_LARGE', meaning: '输出超过上限，显式失败且不返回被截断内容' },
    { code: 'E_COMMAND_NOT_FOUND', meaning: '命令无法启动：可执行文件不存在或不在 PATH 内' },
    { code: 'E_COMMAND_FAILED', meaning: '执行失败且拿不到退出码（非命令缺失）' },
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
  // 声明层纯校验：非法声明在审批判定之前就失败，不产生「批准后必然失败」的审批行。
  // 复用 normalizeProjectAction，规则只有这一处，不在此另写一套。
  preValidateInput: (input) => {
    if (input.project_script) normalizeProjectAction(input.project_script);
  },
  run: async (input, ctx) => {
    const limits: ExecLimits = {
      timeoutMs: input.timeoutMs ?? 30000,
      maxOutputBytes: input.maxOutputBytes ?? 1048576,
      start: performance.now(),
    };
    if (input.project_script) return runProjectAction(input, ctx, limits);

    const command = input.command;
    if (!COMMAND_ALLOWLIST.has(command)) {
      throw new Error(`E_COMMAND_NOT_ALLOWED: 命令 ${command} 不在白名单`);
    }
    authorizeArgs(command, input.args);
    return execute(command, input.args, limits);
  },
};

/**
 * 规范化动作执行通道：重新规范化 → 校验审批绑定 → 只执行该动作的 argv。
 * 参数顺序、追加参数、换脚本路径都会改变规范化哈希，从而 E_PWSH_ACTION_MISMATCH。
 */
async function runProjectAction(input: In, ctx: ToolContext, limits: ExecLimits): Promise<Out> {
  const action = normalizeProjectAction(input.project_script);
  // 期望命令形态必须与规范化动作一致，且不得再夹带 raw 参数（参数只能来自 args_allowlist 校验过的数组）。
  if (input.command !== action.runner) {
    throw new Error(`E_PWSH_ACTION_INVALID: 项目脚本动作的 command 必须是 ${action.runner}，实际 ${input.command}`);
  }
  if (input.args.length !== 0) {
    throw new Error('E_PWSH_ACTION_INVALID: 项目脚本动作的参数只能写在 project_script.args，command 通道不得追加参数');
  }
  // 审批校验先于路径解析：未审批的调用连脚本文件都不该碰。
  assertProjectActionApproved(ctx, input, action);
  const resolved = await resolveProjectAction(action);
  const argv = projectActionArgv(action, resolved.absolute_script);
  return execute(argv[0]!, argv.slice(1), limits);
}

async function execute(command: string, args: string[], limits: ExecLimits): Promise<Out> {
  const { timeoutMs, maxOutputBytes, start } = limits;
  try {
    // shell:false 是 execa 默认，这里显式写出，防止未来误开 shell:true。
    // encoding:'buffer' 让 maxBuffer 按字节计数，与 maxOutputBytes 的语义一致。
    const result = await execa(command, args, {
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
      code?: string; timedOut?: boolean; isMaxBuffer?: boolean; exitCode?: number;
      stdout?: string | Uint8Array; stderr?: string | Uint8Array; message?: string;
    };
    if (e.timedOut) throw new Error('E_TIMEOUT: 命令执行超时');
    // execa 触发 maxBuffer 时进程已终止、可能带 exitCode=0，必须先于退出码分支判断，
    // 否则会被当成正常结果，把被截断的输出冒充成完整输出。
    if (e.isMaxBuffer) {
      throw new Error(`E_OUTPUT_TOO_LARGE: 输出超过上限 ${maxOutputBytes} 字节，已终止且不返回截断内容`);
    }
    // 命令根本没启动起来：必须先于退出码分支判断，否则「环境缺可执行文件」会被
    // 当成「脚本正常执行但退出码非 0」（缺陷 G）。
    if (commandNotStarted(e, command)) {
      throw new Error(`E_COMMAND_NOT_FOUND: 命令 ${command} 无法启动（可能未安装或不在 PATH）`);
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
}

/**
 * 「命令无法启动」判定（缺陷 G）。只保留两路，两路都不是「读 stderr 猜」：
 *   1. 真实 ENOENT（例：POSIX 上的缺失命令）；
 *   2. win32 上该命令无法在 PATH + PATHEXT 内解析（与语言环境无关；win32 缺失命令
 *      走的是 cmd.exe 兜底，不会给 ENOENT，实际靠这条）。
 * 不用 cmd/sh 的「命令不存在」文案匹配，因为它是纯误报来源：
 *   - 正报不了：zh-CN 代码页 936，cmd 报错是 GBK 字节，utf8 解码是乱码，文案匹配不到；
 *   - 会误报：脚本自己往 stderr 打「is not recognized / 不是内部或外部命令」时，
 *     会被当成命令未启动，把真实执行的退出码吞掉。
 * 判断只认「命令本身不存在」，真实执行后的非零退出不在此列。
 */
function commandNotStarted(e: { code?: string }, command: string): boolean {
  if (e.code === 'ENOENT') return true;
  return process.platform === 'win32' && !resolvesOnPath(command);
}

/**
 * 命令能否被解析。带分隔符/盘符的形态不像注释里以为的那样会走 ENOENT：
 * 实测 win32 上 `C:/nonexistent-dir/node.exe` 同样是 exitCode=1（libuv 把不存在的
 * 路径也交给 cmd.exe 兜底），所以这里按真实文件判断，不能直接返回「能解析」。
 */
function resolvesOnPath(command: string): boolean {
  if (!command) return true;
  if (command.includes('/') || command.includes('\\')) {
    try { return fs.statSync(command).isFile(); } catch { return false; }
  }
  const extensions = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const names = extensions.some((ext) => command.toLowerCase().endsWith(ext.toLowerCase()))
    ? [command]
    : extensions.map((ext) => command + ext);
  return (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) => {
      const base = dir.replace(/^"|"$/g, '');
      return names.some((name) => {
        try { return fs.statSync(path.join(base, name)).isFile(); } catch { return false; }
      });
    });
}

/** 解码命令输出；超限显式失败（绝不返回半截内容冒充完整输出） */
function decodeOutput(value: string | Uint8Array | undefined, maxBytes: number): string {
  const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value ?? []);
  if (buf.length > maxBytes) {
    throw new Error(`E_OUTPUT_TOO_LARGE: 输出 ${buf.length} 字节超过上限 ${maxBytes}，已拒绝返回截断内容`);
  }
  return buf.toString('utf8');
}
