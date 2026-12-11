/**
 * 设置页模型配置契约（draft-07 / TypeBox，与 contracts.ts 同风格）。
 *
 * 边界：
 * - 响应里永不出现密钥：ModelConfigStatus 只有可用性、端点主机名（不含路径/查询/凭据）与预算数字。
 * - 请求里 apiKey 是可选项：设置页掩码提交时为空字符串，表示“不改动已保存的密钥”。
 * - 所有 schema 显式 $schema + additionalProperties:false，错误码集中声明，前端可据此分支。
 */
import { Type, type Static } from '@sinclair/typebox';
import { DRAFT_07 } from './contracts.js';

const meta = { $schema: DRAFT_07, additionalProperties: false } as const;

/** 模型配置/测试接口会返回的业务错误码（前端按此出中文文案）。 */
export const MODEL_CONFIG_ERROR_CODES = [
  /** 配置项不全（缺 provider/baseUrl/model 等），无法判断可用性 */
  'E_MODEL_CONFIG_INCOMPLETE',
  /** 入参结构/取值非法 */
  'E_MODEL_CONFIG_INVALID',
  /** 磁盘上的 model-config.json 损坏，已按 fail-closed 忽略 */
  'E_MODEL_CONFIG_CORRUPT',
  /** 当前密钥存储只读（环境变量存储），不能从设置页写入/清除 */
  'E_MODEL_KEYSTORE_READONLY',
  /** 端点未通过安全校验（元数据主机/私网/明文 HTTP/内嵌凭据等） */
  'E_MODEL_ENDPOINT_UNSAFE',
  /** 未确认内容外发，零远程请求 */
  'E_MODEL_EGRESS_NOT_ACKED',
  /** 尚未保存 API Key，无法测试 */
  'E_MODEL_TEST_KEY_MISSING',
  /** 测试请求超时 */
  'E_MODEL_TEST_TIMEOUT',
  /** 端点拒绝鉴权（401/403） */
  'E_MODEL_TEST_UNAUTHORIZED',
  /** 端点限流（429） */
  'E_MODEL_TEST_RATE_LIMITED',
  /** 端点返回其它非 2xx */
  'E_MODEL_TEST_HTTP_ERROR',
  /** 网络不可达/DNS/连接被拒 */
  'E_MODEL_TEST_NETWORK',
  /** 预算已用尽，模型调用被阻断（未发出任何远程请求） */
  'E_BUDGET_EXHAUSTED',
] as const;

export type ModelConfigErrorCode = (typeof MODEL_CONFIG_ERROR_CODES)[number];

/** 错误码的 schema 形态：联合字面量，用于 ModelTestResult.errorCode。 */
export const ModelConfigErrorCode = Type.Union(
  MODEL_CONFIG_ERROR_CODES.map((code) => Type.Literal(code))
);

/** 本机写接口鉴权失败码（与上面分开：它们出现在 HTTP 错误体里）。 */
export const LOCAL_TOKEN_ERROR_CODES = [
  'E_LOCAL_TOKEN_REQUIRED',
  'E_LOCAL_TOKEN_INVALID',
] as const;

export type LocalTokenErrorCode = (typeof LOCAL_TOKEN_ERROR_CODES)[number];

/* ---------- 状态查询 ---------- */

export const ModelConfigStatus = Type.Object(
  {
    /** 非密钥配置是否齐全（provider 未填不影响；baseUrl/model/key 三者齐才算已配置） */
    configured: Type.Boolean(),
    /** 供应商标识，仅用于展示 */
    provider: Type.Union([Type.String(), Type.Null()]),
    /** 只含主机名（可带端口），不含路径/查询串/凭据 */
    endpointHost: Type.Union([Type.String(), Type.Null()]),
    /**
     * 已保存的完整端点地址（仅来自 model-config.json 的持久化配置，不含环境变量、不含凭据）：
     * 设置页需要它回填 Base URL 输入框，避免用户每次重填。
     */
    baseUrl: Type.Union([Type.String(), Type.Null()]),
    model: Type.Union([Type.String(), Type.Null()]),
    /** 当前是否真的会调用远程模型 */
    realModel: Type.Boolean(),
    /** 显式语义判断能力；fake 或降级时恒为 false */
    semanticJudgement: Type.Boolean(),
    /** 是否已保存密钥（只回布尔，永不回密钥本身） */
    hasKey: Type.Boolean(),
    /** 已保存的“允许内容外发”确认；未持久化时为 null */
    egressAck: Type.Union([Type.Boolean(), Type.Null()]),
    /** 已保存的模型参数，供设置页回填（避免保存时把高级参数重置成默认值） */
    timeoutMs: Type.Union([Type.Integer({ minimum: 1000, maximum: 300000 }), Type.Null()]),
    maxOutputTokens: Type.Union([Type.Integer({ minimum: 128, maximum: 16000 }), Type.Null()]),
    temperature: Type.Union([Type.Number({ minimum: 0, maximum: 2 }), Type.Null()]),
    /** fake 时的明确降级原因；真实可用时为 null */
    degradeReason: Type.Union([Type.String(), Type.Null()]),
    /** 最近一次真实模型/用量记录时间（ISO） */
    lastCallAt: Type.Union([Type.String(), Type.Null()]),
    /** 设置页声明的预算上限（人民币元）；未设置为 null */
    budgetLimitCny: Type.Union([Type.Number(), Type.Null()]),
    /** 单价（人民币元 / 1k tokens）；未设置为 null，此时 budgetUsedCny 也为 null */
    pricePer1kTokensCny: Type.Union([Type.Number(), Type.Null()]),
    /** 已用预算（人民币元）= 当日 tokens / 1000 × 单价，四舍五入到分；无单价时为 null */
    budgetUsedCny: Type.Union([Type.Number(), Type.Null()]),
    /** 当日 token 用量（现有 budget_usage.cost 的真实含义） */
    budgetUsedTokens: Type.Union([Type.Number(), Type.Null()]),
    /** 预算口径说明：为什么 CNY 列为空 / 为什么被阻断 */
    budgetNote: Type.Union([Type.String(), Type.Null()]),
    /** 预算硬阻断：达到或超过上限时模型调用会被直接拒绝（E_BUDGET_EXHAUSTED） */
    budgetBlocked: Type.Boolean(),
    /** 当前密钥存储种类（dpapi 不可用时如实回落为 memory） */
    keystoreKind: Type.Union([Type.Literal('env'), Type.Literal('memory'), Type.Literal('dpapi'), Type.Null()]),
    /** 密钥存储降级原因：dpapi_unavailable / dpapi_decrypt_failed / dpapi_corrupt / dpapi_persist_failed */
    keystoreDegradeReason: Type.Union([Type.String(), Type.Null()]),
    /** model-config.json 损坏等持久化层问题；正常为 null */
    configFileError: Type.Union([Type.String(), Type.Null()]),
  },
  { ...meta, $id: 'https://opc.local/schema/model-config-status.json' }
);
export type ModelConfigStatus = Static<typeof ModelConfigStatus>;

/* ---------- 保存配置 ---------- */

export const ModelConfigInput = Type.Object(
  {
    provider: Type.String({ minLength: 1, maxLength: 64 }),
    baseUrl: Type.String({ minLength: 1, maxLength: 2048 }),
    model: Type.String({ minLength: 1, maxLength: 200 }),
    /** 掩码提交时为空字符串：表示不改动已保存的密钥（清空请调 DELETE /api/model/key） */
    apiKey: Type.Optional(Type.String({ maxLength: 4096 })),
    /** 是否确认允许把内容外发到远程端点；保存不等于确认 */
    egressAck: Type.Boolean(),
    timeoutMs: Type.Integer({ minimum: 1000, maximum: 300000 }),
    maxOutputTokens: Type.Integer({ minimum: 128, maximum: 16000 }),
    temperature: Type.Number({ minimum: 0, maximum: 2 }),
    /** 预算上限（人民币元）；null 表示暂不限制 */
    budgetLimitCny: Type.Union([Type.Number({ minimum: 0, maximum: 100000000 }), Type.Null()]),
    /**
     * 单价（人民币元 / 1k tokens）；可选，默认空表示“不折算金额”。
     * 设置后 budgetUsedCny = 当日 tokens / 1000 × 单价（四舍五入到分）。
     */
    pricePer1kTokensCny: Type.Optional(Type.Union([
      Type.Number({ minimum: 0, maximum: 1000 }),
      Type.Null(),
    ])),
  },
  { ...meta, $id: 'https://opc.local/schema/model-config-input.json' }
);
export type ModelConfigInput = Static<typeof ModelConfigInput>;

export const ModelConfigSaveOutput = Type.Object(
  {
    status: ModelConfigStatus,
    /** 生效方式：非密钥配置落盘后进程内立即重算模型选择 */
    apply: Type.Union([Type.Literal('immediate'), Type.Literal('restart')]),
    /** 本次是否写入了密钥（掩码提交/环境变量存储时为 false） */
    keyStored: Type.Boolean(),
    /** 明确告知用户“为什么现在可能还是 fake / 重启后会怎样” */
    warnings: Type.Array(Type.String({ maxLength: 500 })),
  },
  { ...meta, $id: 'https://opc.local/schema/model-config-save.json' }
);
export type ModelConfigSaveOutput = Static<typeof ModelConfigSaveOutput>;

export const ModelKeyClearOutput = Type.Object(
  {
    cleared: Type.Boolean(),
    status: ModelConfigStatus,
  },
  { ...meta, $id: 'https://opc.local/schema/model-key-clear.json' }
);
export type ModelKeyClearOutput = Static<typeof ModelKeyClearOutput>;

/* ---------- 测试连接 ---------- */

export const ModelTestInput = Type.Object(
  {
    /** 测试前的临时覆盖：不落盘，仅用于“先测再存” */
    baseUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
    model: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 120000 })),
    /** 本次测试的外发确认（未保存配置时用） */
    egressAck: Type.Optional(Type.Boolean()),
  },
  { ...meta, $id: 'https://opc.local/schema/model-test-input.json' }
);
export type ModelTestInput = Static<typeof ModelTestInput>;

export const ModelTestResult = Type.Object(
  {
    ok: Type.Boolean(),
    latencyMs: Type.Integer({ minimum: 0 }),
    errorCode: Type.Union([ModelConfigErrorCode, Type.Null()]),
    /** 脱敏后的可读错误；绝不包含密钥 */
    errorMessage: Type.Union([Type.String({ maxLength: 1000 }), Type.Null()]),
    /** 端点返回的 HTTP 状态；未发出请求时为 null */
    httpStatus: Type.Union([Type.Integer({ minimum: 0, maximum: 599 }), Type.Null()]),
  },
  { ...meta, $id: 'https://opc.local/schema/model-test-result.json' }
);
export type ModelTestResult = Static<typeof ModelTestResult>;
