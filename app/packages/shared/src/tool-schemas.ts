/**
 * T4 基础工具契约（draft-07）——工具清单 v1.0 §4
 * 6 个基础工具：read / write / glob / grep / pwsh / cu
 * 用 TypeBox 生成原生 JSON Schema draft-07，与 contracts.ts 惯例一致。
 * 所有 schema 显式 $schema + additionalProperties:false（工具规范 §3 强制）。
 */
import { Type } from '@sinclair/typebox';
import { DRAFT_07 } from './contracts.js';

const meta = { $schema: DRAFT_07, additionalProperties: false } as const;
const withId = (id: string) => ({ ...meta, $id: `https://opc.local/schema/${id}.json` });

/* ---------- read ---------- */
export const ReadInput = Type.Object(
  {
    path: Type.String({ minLength: 1, description: '绝对路径，必须在允许目录内' }),
    offset: Type.Optional(Type.Integer({ minimum: 0, description: '起始行 0-based' })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: '最大行数' })),
  },
  withId('tool-read-input')
);
export const ReadOutput = Type.Object(
  {
    content: Type.String(),
    totalLines: Type.Integer({ minimum: 0 }),
    truncated: Type.Boolean(),
  },
  withId('tool-read-output')
);

/* ---------- write ---------- */
export const WriteInput = Type.Object(
  {
    path: Type.String({ minLength: 1, description: '绝对路径，必须在允许写入目录内' }),
    content: Type.String(),
    mode: Type.Optional(Type.Union([
      Type.Literal('create'), Type.Literal('overwrite'), Type.Literal('append'),
    ], { default: 'create' })),
  },
  withId('tool-write-input')
);
export const WriteOutput = Type.Object(
  {
    path: Type.String(),
    bytes: Type.Integer({ minimum: 0 }),
    created: Type.Boolean(),
    idempotent: Type.Optional(Type.Boolean({ description: '是否命中幂等判重' })),
  },
  withId('tool-write-output')
);

/* ---------- edit ---------- */
export const EditInput = Type.Object(
  {
    path: Type.String({ minLength: 1, description: '绝对路径，必须在当前租户允许写入目录内' }),
    old_string: Type.String({ minLength: 1, description: '待精确匹配的非空原文' }),
    new_string: Type.String({ description: '替换后的文本，允许为空字符串（删除）' }),
    replace_all: Type.Optional(Type.Boolean({
      default: false,
      description: 'false（默认）时 old_string 必须唯一；true 时替换全部匹配',
    })),
    expected_occurrences: Type.Optional(Type.Integer({
      minimum: 1,
      maximum: 100,
      description: '非 replace_all 时期望为 1；replace_all 省略本字段表示替换全部，提供时实际次数必须严格相等',
    })),
  },
  withId('tool-edit-input')
);
const EditDiffSummary = Type.Object({
  lines_added: Type.Integer({ minimum: 0, description: '受影响的新增行数，不含正文' }),
  lines_removed: Type.Integer({ minimum: 0, description: '受影响的删除行数，不含正文' }),
}, { ...meta });
export const EditOutput = Type.Object(
  {
    path: Type.String(),
    replaced: Type.Integer({ minimum: 0, description: '本次实际替换次数；幂等重放为 0' }),
    bytes_before: Type.Integer({ minimum: 0 }),
    bytes_after: Type.Integer({ minimum: 0 }),
    diff_summary: EditDiffSummary,
    idempotent: Type.Optional(Type.Boolean({ description: '是否命中已应用结果的幂等重放' })),
  },
  withId('tool-edit-output')
);

/* ---------- glob ---------- */
export const GlobInput = Type.Object(
  {
    pattern: Type.String({ minLength: 1, description: 'glob 模式，如 **/*.md' }),
    root: Type.String({ minLength: 1, description: '搜索根目录，必须在允许目录内' }),
    maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 100 })),
  },
  withId('tool-glob-input')
);
export const GlobOutput = Type.Object(
  {
    files: Type.Array(Type.String()),
    truncated: Type.Boolean(),
  },
  withId('tool-glob-output')
);

/* ---------- grep ---------- */
export const GrepInput = Type.Object(
  {
    pattern: Type.String({ minLength: 1, description: '正则表达式' }),
    root: Type.String({ minLength: 1, description: '搜索根目录' }),
    glob: Type.Optional(Type.String({ description: '限定文件类型，如 *.ts' })),
    maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 100 })),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 30000, default: 5000 })),
  },
  withId('tool-grep-input')
);
export const GrepMatch = Type.Object({
  file: Type.String(),
  line: Type.Integer({ minimum: 1 }),
  text: Type.String(),
}, { ...meta });
export const GrepOutput = Type.Object(
  {
    matches: Type.Array(GrepMatch),
    truncated: Type.Boolean(),
  },
  withId('tool-grep-output')
);

/* ---------- pwsh ---------- */
export const PwshProjectScript = Type.Object(
  {
    path: Type.String({
      minLength: 1,
      maxLength: 512,
      description: '项目脚本相对路径（相对数据根 dataRoot，禁止绝对路径/盘符/.. 逃逸），扩展名限 .mjs/.cjs/.js/.ps1（其中 .ps1 通道尚未在真机 pwsh 验收，仅有 node 通道 smoke）',
    }),
    runner: Type.Optional(Type.Union([Type.Literal('node'), Type.Literal('pwsh')], {
      description: '期望命令形态的 runner；缺省按扩展名推导，显式声明时不得与扩展名冲突',
    })),
    args: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), {
      maxItems: 32,
      description: '精确参数数组（顺序即执行顺序）；每一项必须命中 args_allowlist',
    })),
    args_allowlist: Type.Array(Type.String({ minLength: 1, maxLength: 300 }), {
      minItems: 1,
      maxItems: 32,
      description: '参数白名单：字面值精确匹配，末尾 * 为前缀匹配，禁止裸 *',
    }),
  },
  { ...meta }
);
export const PwshInput = Type.Object(
  {
    command: Type.String({ minLength: 1, description: '固定命令名，必须在白名单内' }),
    args: Type.Array(Type.String(), { description: '参数数组，不经 shell 解释' }),
    project_script: Type.Optional(PwshProjectScript),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 120000, default: 30000 })),
    maxOutputBytes: Type.Optional(Type.Integer({ minimum: 1, default: 1048576 })),
  },
  withId('tool-pwsh-input')
);
export const PwshOutput = Type.Object(
  {
    stdout: Type.String(),
    stderr: Type.String(),
    exitCode: Type.Integer(),
    durationMs: Type.Integer({ minimum: 0 }),
  },
  withId('tool-pwsh-output')
);

/* ---------- cu（computer-use）---------- */
export const CuInput = Type.Object(
  {
    op: Type.Union([
      Type.Literal('observe'), Type.Literal('click'), Type.Literal('type'),
      Type.Literal('key'), Type.Literal('screenshot'), Type.Literal('window'),
      Type.Literal('clipboard'), Type.Literal('drag'),
    ]),
    target: Type.Optional(Type.String({ description: '控件名（细致）或坐标（通用）' })),
    args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    expectedWindow: Type.Optional(Type.String({ description: '前台窗口围栏' })),
    permission: Type.Optional(Type.Union([
      Type.Literal('disabled'), Type.Literal('readonly'), Type.Literal('manual'), Type.Literal('auto'),
    ], { description: '只能在已授予级别内收紧，不能自行提升' })),
  },
  withId('tool-cu-input')
);
export const CuOutput = Type.Object(
  {
    op: Type.String(),
    result: Type.Unknown(),
    window: Type.Optional(Type.String()),
    imagePath: Type.Optional(Type.String()),
    permission: Type.String({ description: '实际执行所用权限级别' }),
    /** 产生结果的执行器：mock = 演习（非真机），relay-mcp = 真实 CU MCP。 */
    adapter: Type.Optional(Type.Union([Type.Literal('mock'), Type.Literal('relay-mcp')], {
      description: '执行器来源；mock 结果只代表链路跑通，不是真机操作成功。旧调用方可不读该字段',
    })),
    /** true = 演习结果（mock adapter），不得当作真实桌面状态或操作成功。 */
    dry_run: Type.Optional(Type.Boolean({ description: 'mock 演习标记：结果非真机状态' })),
  },
  withId('tool-cu-output')
);

/** 6 个基础工具名（供注册表/测试引用） */
export const BASE_TOOL_NAMES = ['read', 'write', 'glob', 'grep', 'pwsh', 'cu'] as const;
export type BaseToolName = typeof BASE_TOOL_NAMES[number];
