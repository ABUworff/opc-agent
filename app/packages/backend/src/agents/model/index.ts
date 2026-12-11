/**
 * 模型单例选择器：按环境变量 + 设置页保存的非密钥配置决定使用真实模型还是 fake，
 * 并把“为什么降级”公开给调用方。
 * 部门链与审核引擎都只依赖 ModelAdapter 接口，不直接读环境变量。
 */
import crypto from 'node:crypto';
import type { ModelAdapter } from '../fake-model.js';
import { FakeModel } from '../fake-model.js';
import { loadModelSelection, type ModelSelection } from './config.js';
import { getKeyStore, readModelConfig } from './config-store.js';
import { OpenAiCompatibleModel } from './openai-compatible.js';

export interface ActiveModel {
  adapter: ModelAdapter;
  /** 用于审核结论/事件/trace 的可审计标识 */
  identity: string;
  /** 是否具备真实语义/风格判断能力 */
  semantic: boolean;
  /** fake 或降级原因；真实模型可用时为空数组 */
  degradations: string[];
  /** 真实模型端点的来源哈希信息（不含密钥与完整 URL） */
  remote: { model: string; endpoint_host: string } | null;
}

let cached: { key: string; value: ActiveModel } | null = null;

export function activeModel(env: NodeJS.ProcessEnv = process.env): ActiveModel {
  // 用配置指纹做缓存键：环境变量、持久化配置或密钥变化后都必须重新决策。
  const stored = readModelConfig();
  const key = [
    env.OPC_MODEL_BASE_URL, env.OPC_MODEL_API_KEY, env.OPC_MODEL_NAME,
    env.OPC_MODEL_CONTENT_EGRESS_ACK, env.OPC_MODEL_ALLOW_INSECURE_HTTP,
    env.OPC_MODEL_ALLOW_PRIVATE_NETWORK, env.OPC_MODEL_TIMEOUT_MS,
    env.OPC_MODEL_MAX_OUTPUT_TOKENS, env.OPC_MODEL_TEMPERATURE,
    env.OPC_MODEL_JSON_MODE, env.OPC_MODEL_MAX_RETRIES, env.OPC_MODEL_KEYSTORE,
    // 持久化配置（含 updatedAt）与密钥指纹：改配置/换密钥后旧的 adapter 不能继续用。
    JSON.stringify(stored.config), stored.error ?? '',
    keyFingerprint(getKeyStore(env).get()),
  ].join('\u0000');
  if (cached?.key === key) return cached.value;

  const selection: ModelSelection = loadModelSelection(env);
  let value: ActiveModel;
  if (selection.kind === 'openai-compatible' && selection.config) {
    const adapter = new OpenAiCompatibleModel(selection.config);
    value = {
      adapter,
      identity: adapter.identity,
      semantic: true,
      degradations: [],
      remote: { model: selection.config.model, endpoint_host: selection.config.endpointHost },
    };
  } else {
    value = {
      adapter: new FakeModel(),
      identity: 'fake-model-v1',
      semantic: false,
      degradations: selection.degradations.length
        ? selection.degradations
        : ['fake-model：未启用真实模型，语义与风格判断未执行'],
      remote: null,
    };
  }
  cached = { key, value };
  return value;
}

/** 测试/CLI 重置缓存用；生产路径不需要。 */
export function resetActiveModelCache(): void {
  cached = null;
}

/**
 * 密钥指纹：只用于缓存键比对，避免把明文密钥复制进同一进程的多个字符串里。
 * 不写盘、不进 trace/日志。
 */
function keyFingerprint(key: string | null): string {
  if (!key) return '';
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}
