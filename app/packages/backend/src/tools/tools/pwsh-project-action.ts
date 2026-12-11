/**
 * pwsh 项目脚本的「规范化动作」与审批绑定（Task 2 · 可靠性第二批 B）。
 *
 * 为什么要这样：
 * - 参数白名单只认版本/帮助形态时，项目脚本等价默认拒绝（现状）；
 * - 直接放开 -File/脚本路径等于放开任意命令执行（红线）；
 * - 因此这里要求调用方**声明一个规范化动作**：脚本路径 + 参数白名单 + 期望命令形态。
 *   审批绑定该规范化动作的 sha256；批准后只执行这一份 argv。
 *
 * 绑定三件套：
 * 1. `normalizeProjectAction()` 把声明规范化（路径定格式、runner 定形态、参数逐个过白名单）并算哈希；
 * 2. 执行前校验审批行：action 必须是 pwsh、状态 approved 未终结、审批登记的 payload 规范化后与本次哈希一致；
 * 3. 实际 argv 只从规范化动作生成，不看调用方原始 command/args，参数顺序/追加/换路径都会改变哈希而被拒。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolContext } from '@opc-agent/shared';
import { getDb } from '../../data/db.js';
import { canonicalizeApprovalInput, approvalActionHash } from '../../approvals/approval-service.js';
import { guardPath } from './guard.js';

export type ProjectRunner = 'node' | 'pwsh';

/** 调用方声明的规范化动作（工具入参 project_script 的形状）。 */
export interface ProjectScriptDeclaration {
  path: string;
  runner?: ProjectRunner;
  args?: string[];
  args_allowlist: string[];
}

export interface NormalizedProjectAction {
  kind: 'project_script';
  runner: ProjectRunner;
  /** 规范化后的相对路径（posix 分隔符），扩展名已在白名单内 */
  script: string;
  args: string[];
  args_allowlist: string[];
  /** 期望命令形态：runner 固定前缀 + 脚本（占位 `<script>`）+ 参数 */
  command: string[];
  /** 规范化动作哈希：审批绑定的就是它 */
  hash: string;
}

const MAX_PATH = 512;
const MAX_ARG = 300;
const MAX_ARGS = 32;
const MAX_ALLOWLIST = 32;

/**
 * 扩展名 → runner：只有脚本类扩展名可进规范化动作，且必须与声明的 runner 一致。
 * 验收范围：`.mjs/.cjs/.js`（node 通道）由 smoke-pwsh-project 覆盖；
 * `.ps1`（`pwsh -NoProfile -NonInteractive -File`）**未在真机 pwsh 验收**，只能算声明面可用，
 * 不要对外表述为“已支持 .ps1”。
 * 未覆盖的原因是两件事叠加：本机没有 PowerShell 7（`pwsh` 不在 PATH），
 * 且 Windows PowerShell 5.1 的默认执行策略是 Restricted（`.ps1` 默认无法加载）。
 * 两者都要查：只装 pwsh 能解决前者，不解决后者。
 */
const RUNNERS: Record<string, ProjectRunner> = {
  '.mjs': 'node',
  '.cjs': 'node',
  '.js': 'node',
  '.ps1': 'pwsh',
};

/** runner 的固定前缀（期望命令形态）；脚本绝对路径插在其后。 */
const RUNNER_PREFIX: Record<ProjectRunner, string[]> = {
  node: [],
  pwsh: ['-NoProfile', '-NonInteractive', '-File'],
};

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

/** 参数白名单匹配：末尾 `*` 是前缀匹配，其余按字面（大小写敏感，参数会被如实传给进程）。 */
export function matchesAllowlist(arg: string, allowlist: readonly string[]): boolean {
  return allowlist.some((pattern) => (
    pattern.endsWith('*') ? arg.startsWith(pattern.slice(0, -1)) : arg === pattern
  ));
}

function normalizeScriptPath(raw: string, runner: ProjectRunner | undefined): { script: string; runner: ProjectRunner } {
  if (typeof raw !== 'string' || !raw) fail('E_PWSH_ACTION_INVALID', '项目脚本路径必填');
  if (raw.length > MAX_PATH) fail('E_PWSH_ACTION_INVALID', `项目脚本路径超过 ${MAX_PATH} 字`);
  if (raw.includes('\0')) fail('E_PWSH_ACTION_INVALID', '项目脚本路径包含 NUL');
  if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//')) {
    fail('E_PWSH_ACTION_INVALID', '项目脚本必须使用相对路径（禁止绝对路径/盘符/UNC）');
  }
  const script = path.posix.normalize(raw.replace(/\\/g, '/')).replace(/^\.\//, '');
  if (!script || script === '.' || script === '..' || script.startsWith('../') || script.includes('/../')) {
    fail('E_PWSH_ACTION_INVALID', '项目脚本路径不能越过允许根');
  }
  const inferred = RUNNERS[path.posix.extname(script).toLowerCase()];
  if (!inferred) {
    fail('E_PWSH_ACTION_INVALID', `项目脚本扩展名必须是 ${Object.keys(RUNNERS).join('/')}`);
  }
  if (runner && runner !== inferred) {
    fail('E_PWSH_ACTION_INVALID', `声明的 runner=${runner} 与扩展名要求的 ${inferred} 不一致`);
  }
  return { script, runner: inferred };
}

function normalizeArgs(raw: unknown, allowlist: readonly string[]): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail('E_PWSH_ACTION_INVALID', 'args 必须是字符串数组');
  if (raw.length > MAX_ARGS) fail('E_PWSH_ACTION_INVALID', `args 最多 ${MAX_ARGS} 个`);
  return raw.map((arg) => {
    if (typeof arg !== 'string' || !arg) fail('E_PWSH_ACTION_INVALID', 'args 的每一项必须是非空字符串');
    if (arg.length > MAX_ARG) fail('E_PWSH_ACTION_INVALID', `单个参数超过 ${MAX_ARG} 字`);
    if (arg.includes('\0') || arg.includes('\n') || arg.includes('\r')) {
      fail('E_PWSH_ACTION_INVALID', '参数不能包含 NUL 或换行');
    }
    if (!matchesAllowlist(arg, allowlist)) {
      fail('E_PWSH_ARG_NOT_ALLOWED', `参数 ${arg} 不在声明的 args_allowlist 内`);
    }
    return arg;
  });
}

function normalizeAllowlist(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail('E_PWSH_ACTION_INVALID', 'args_allowlist 必须是非空数组：项目脚本动作必须声明参数白名单');
  }
  if (raw.length > MAX_ALLOWLIST) fail('E_PWSH_ACTION_INVALID', `args_allowlist 最多 ${MAX_ALLOWLIST} 项`);
  return raw.map((pattern) => {
    if (typeof pattern !== 'string' || !pattern) fail('E_PWSH_ACTION_INVALID', 'args_allowlist 的每一项必须是非空字符串');
    if (pattern.length > MAX_ARG) fail('E_PWSH_ACTION_INVALID', `白名单项超过 ${MAX_ARG} 字`);
    if (pattern.includes('\0')) fail('E_PWSH_ACTION_INVALID', 'args_allowlist 不能包含 NUL');
    if (pattern === '*') {
      fail('E_PWSH_ACTION_INVALID', 'args_allowlist 不允许裸 * 通配：参数必须逐项约束');
    }
    return pattern;
  });
}

/** 规范化动作哈希：只绑定动作本身（runner/脚本/参数/白名单），与审批 id、时间无关。 */
export function projectActionHash(action: Omit<NormalizedProjectAction, 'hash' | 'command'>): string {
  return createHash('sha256')
    .update(canonicalizeApprovalInput({
      kind: action.kind,
      runner: action.runner,
      script: action.script,
      args: action.args,
      args_allowlist: action.args_allowlist,
    }), 'utf8')
    .digest('hex');
}

/** 把调用方声明规范化成唯一动作；任何不一致都在这里显式失败。 */
export function normalizeProjectAction(declaration: unknown): NormalizedProjectAction {
  if (!declaration || typeof declaration !== 'object') {
    fail('E_PWSH_ACTION_INVALID', 'project_script 必须是对象');
  }
  const decl = declaration as ProjectScriptDeclaration;
  const allowlist = normalizeAllowlist(decl.args_allowlist);
  const { script, runner } = normalizeScriptPath(decl.path, decl.runner);
  const args = normalizeArgs(decl.args, allowlist);
  const action = {
    kind: 'project_script' as const,
    runner,
    script,
    args,
    args_allowlist: allowlist,
    command: [...RUNNER_PREFIX[runner], '<script>', ...args],
  };
  return { ...action, hash: projectActionHash(action) };
}

/** 把规范化动作落成真实 argv：脚本绝对路径只能来自这里，调用方无法插入别的可执行文件。 */
export function projectActionArgv(action: NormalizedProjectAction, absoluteScript: string): string[] {
  return [action.runner, ...RUNNER_PREFIX[action.runner], absoluteScript, ...action.args];
}

export interface ResolvedProjectAction extends NormalizedProjectAction {
  absolute_script: string;
}

/**
 * 解析脚本真实路径：与 read/write 同一套守卫（相对 dataRoot、禁 ..、防符号链接逃逸），
 * 并要求目标确实是已存在的普通文件。路径被换掉时规范化哈希已经不同，这里再兜一层。
 */
export async function resolveProjectAction(action: NormalizedProjectAction): Promise<ResolvedProjectAction> {
  const root = getDb().dataRoot;
  let absolute: string;
  try {
    absolute = await guardPath(path.join(root, action.script), root);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    fail('E_PWSH_SCRIPT_NOT_FOUND', `项目脚本不在允许根内：${raw.split(':')[0]}`);
  }
  let stat;
  try {
    stat = await fs.stat(absolute);
  } catch {
    fail('E_PWSH_SCRIPT_NOT_FOUND', `项目脚本不存在：${action.script}`);
  }
  if (!stat.isFile()) fail('E_PWSH_SCRIPT_NOT_FOUND', `项目脚本不是普通文件：${action.script}`);
  return { ...action, absolute_script: absolute };
}

interface ApprovalRow {
  action: string;
  action_hash: string;
  payload: string;
  status: string;
  execution_status: string;
}

/**
 * 审批绑定校验（纵深防御：策略层已校验整段输入的哈希，这里再校验“规范化动作”本身）。
 * 没有审批、审批不属于该动作、审批登记的 payload 规范化后与本次不一致，全部拒绝。
 */
export function assertProjectActionApproved(
  ctx: Pick<ToolContext, 'tenantId' | 'approvalId'>,
  input: unknown,
  action: NormalizedProjectAction,
): void {
  const approvalId = ctx.approvalId;
  if (!approvalId) {
    fail('E_PWSH_APPROVAL_REQUIRED', '执行项目脚本必须先经审批：本次调用没有绑定任何审批');
  }
  const row = getDb().sqlite.prepare(`
    SELECT action, action_hash, payload, status, execution_status FROM approvals
    WHERE id = ? AND tenant_id = ?
  `).get(approvalId, ctx.tenantId) as ApprovalRow | undefined;
  if (!row) {
    fail('E_PWSH_APPROVAL_REQUIRED', `审批 ${approvalId} 不存在或不属于当前租户`);
  }
  if (row.action !== 'pwsh') {
    fail('E_PWSH_ACTION_MISMATCH', `审批 ${approvalId} 绑定的动作是 ${row.action}，不是 pwsh`);
  }
  if (row.status !== 'approved' || row.execution_status === 'completed' || row.execution_status === 'failed') {
    fail('E_PWSH_APPROVAL_REQUIRED', `审批 ${approvalId} 未批准或已终结（status=${row.status}, execution=${row.execution_status}）`);
  }
  if (row.action_hash !== approvalActionHash('pwsh', input)) {
    fail('E_PWSH_ACTION_MISMATCH', '审批绑定的输入哈希与本次调用不一致');
  }
  let approvedAction: NormalizedProjectAction;
  try {
    const payload = JSON.parse(row.payload) as { project_script?: unknown };
    approvedAction = normalizeProjectAction(payload?.project_script);
  } catch (err) {
    const code = err instanceof Error ? err.message.split(':')[0] : 'E_PWSH_ACTION_MISMATCH';
    fail('E_PWSH_ACTION_MISMATCH', `审批登记的规范化动作无法复算（${code}）`);
  }
  if (approvedAction.hash !== action.hash) {
    fail('E_PWSH_ACTION_MISMATCH', `审批绑定的规范化动作哈希 ${approvedAction.hash.slice(0, 12)} 与本次 ${action.hash.slice(0, 12)} 不一致`);
  }
}
