/**
 * 后端 exe 入口（T1：dev 用 tsx，T7 编译打包成独立 exe）
 * 职责：初始化 DB → 加载工具 → 启动 HTTP server → 监听关闭信号
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb, closeDb } from './data/db.js';
import { loadTools, toolNames } from './tools/registry.js';
import { handleRequest } from './api/routes.js';
// 版本号单一事实源：app/package.json（打包时由 build-backend-exe 注入，开发态读文件一次）。
import { VERSION, VERSION_SOURCE } from './version.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const IS_PACKAGED = Boolean((process as unknown as { pkg?: unknown }).pkg);
const PORTABLE = process.env.OPC_PORTABLE === '1';
// 与 frontend/main/data-root.ts 口径一致：
// 显式 OPC_DATA_DIR > portable(exe 旁 data) > 安装版 %LOCALAPPDATA%/opc-agent/data > 源码 app/data。
// 安装版绝不能落到相对 cwd 的 C:\data 或只读的 Program Files。
const INSTALLED_DATA_ROOT = path.join(
  process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
  'opc-agent', 'data',
);
const DATA_ROOT = process.env.OPC_DATA_DIR
  ? path.resolve(process.env.OPC_DATA_DIR)
  : IS_PACKAGED
    ? (PORTABLE ? path.join(path.dirname(process.execPath), 'data') : INSTALLED_DATA_ROOT)
    : path.join(APP_ROOT, 'data');
const PORT = Number(process.env.OPC_PORT ?? 4317);
const HOST = process.env.OPC_HOST ?? '127.0.0.1';

async function main(): Promise<void> {
  initDb(DATA_ROOT);

  // 设置页写接口的本机一次性令牌：启动时生成，落 <dataRoot>/local-token 给 Electron 主进程读，
  // 进程重启即失效。日志只打路径，绝不打令牌本身。
  const { ensureLocalToken, LOCAL_TOKEN_HEADER: tokenHeader } = await import('./api/local-token.js');
  const localToken = ensureLocalToken(DATA_ROOT);
  console.log(`[backend] local-token file=${localToken.file} (写接口需要 ${tokenHeader} 头，重启即失效)`);

  // registry 扫描 src/tools 下的分片目录（dev 用 .ts，build 用 .js）
  const toolsDir = path.join(__dirname, 'tools');
  await loadTools(toolsDir);

  // T4：CU adapter — relay-cu 二进制存在则接真实 MCP stdio，否则降级 mock（安全降级）
  const { tryLoadMcpAdapter } = await import('./tools/tools/cu-mcp-adapter.js');
  const { setCuAdapter } = await import('./tools/tools/cu-adapter.js');
  const cuAdapter = tryLoadMcpAdapter();
  if (cuAdapter) {
    setCuAdapter(cuAdapter);
    console.log('[backend] CU adapter = relay-mcp (stdio)');
  } else {
    console.log('[backend] CU adapter = mock (relay-cu 二进制未编译，降级)');
  }

  // 模型选择：真实 OpenAI 兼容端点可用则启用；否则显式降级为 fake（不静默）。
  // 顺序按 owner 要求：先把密钥读出来（DPAPI 解密一次），再用它构造模型；解密失败只降级不崩。
  const keyStore = (await import('./agents/model/config-store.js')).getKeyStore();
  const hasKey = keyStore.get() !== null;
  console.log(`[backend] keystore = ${keyStore.kind}${hasKey ? '' : ' (未配置密钥)'}`
    + `${keyStore.degradeReason ? ` (降级: ${keyStore.degradeReason})` : ''}`);
  const { activeModel } = await import('./agents/model/index.js');
  const active = activeModel();
  if (active.semantic) {
    console.log(`[backend] model = ${active.identity} (真实语义/风格判断已启用)`);
  } else {
    console.log(`[backend] model = ${active.identity} (降级: ${active.degradations.join(' | ')})`);
  }

  // T3：注册部门链处理器到 T2 事件队列（分片入口，不改队列代码）
  const { registerWorkflow } = await import('./agents/workflow.js');
  registerWorkflow();

  // 通用 Agent 运行时：真实 OpenAI 兼容工具调用模型；未配置时显式不可用，不用 fake 冒充。
  const { loadModelSelection } = await import('./agents/model/config.js');
  const selection = loadModelSelection();
  if (selection.kind === 'openai-compatible' && selection.config) {
    const { OpenAiAgentModel, JsonFallbackAgentModel } = await import('./runtime/agent-model.js');
    const { setAgentModelFactory } = await import('./runtime/agent-loop.js');
    const nativeModel = new OpenAiAgentModel(selection.config);
    setAgentModelFactory(() => process.env.OPC_TOOL_CALLING_JSON_FALLBACK === '1'
      ? new JsonFallbackAgentModel(nativeModel) : nativeModel);
  }

  const { onWaitResolved, recoverWaits } = await import('./runtime/wait-service.js');
  const { resumeRunFromWait } = await import('./runtime/agent-loop.js');
  onWaitResolved(async (waitId, outcome) => {
    await resumeRunFromWait(waitId, outcome as unknown as Record<string, unknown>);
  });
  await recoverWaits().catch((err) => console.error('[wait-recover]', err instanceof Error ? err.message : String(err)));
  // AC-8/TR-7.1：平台事件 → 持久化等待桥接；replay 补唤醒重启前错过的终态事件。
  const { startWaitEventBridge } = await import('./runtime/wait-bridge.js');
  const stopWaitEventBridge = startWaitEventBridge({ replay: true });
  // AC-5/6：对账崩溃遗留的 run，并周期兜住 fire-and-forget 丢失的审批/等待续跑。
  const { recoverRuns, startRunRecoveryScheduler } = await import('./runtime/agent-loop.js');
  const runRecovery = await recoverRuns().catch((err) => {
    console.error('[run-recover]', err instanceof Error ? err.message : String(err));
    return null;
  });
  if (runRecovery && runRecovery.scanned > 0) {
    console.log(`[run-recover] scanned=${runRecovery.scanned} canceled=${runRecovery.canceled}`
      + ` failed=${runRecovery.failed} resumed=${runRecovery.resumed}`
      + ` waiting=${runRecovery.waiting} errors=${runRecovery.errors}`);
  }
  const stopRunRecovery = startRunRecoveryScheduler(30_000);
  const { recoverSwarms } = await import('./swarm/service.js');
  const swarmRecovery = recoverSwarms();
  if (swarmRecovery.scanned > 0) {
    console.log(`[swarm-recover] scanned=${swarmRecovery.scanned} changed=${swarmRecovery.changed}`);
  }
  const { startHeartbeatScheduler, recoverHeartbeats } = await import('./runtime/heartbeat-service.js');
  const { startAgentRun } = await import('./runtime/agent-loop.js');
  await recoverHeartbeats().catch((err) => console.error('[heartbeat-recover]', err instanceof Error ? err.message : String(err)));
  startHeartbeatScheduler({
    trigger: async ({ heartbeat }) => {
      await startAgentRun({
        tenantId: heartbeat.tenant_id, agentId: heartbeat.agent_id,
        input: { kind: 'heartbeat', heartbeat_id: heartbeat.id, action: heartbeat.action },
        idempotencyKey: `heartbeat:${heartbeat.id}:${heartbeat.runs + 1}`,
      });
    },
  });

  // 启动即写一条系统 trace，证明 trace 链路可用
  const { writeTrace } = await import('./trace/tracer.js');
  writeTrace({
    session_id: 'bootstrap',
    tenant_id: 'system',
    shard: 'system',
    tool: 'backend_boot',
    tier: 'system',
    input: { port: PORT, dataRoot: DATA_ROOT },
    output: { tools: toolNames() },
    latency_ms: 0,
    ok: true,
  });

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, { version: VERSION });
  });
  // 长审核/工具调用后，undici 可能复用空闲连接；默认 5s keepAlive 关闭会偶发 ECONNRESET。
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.listen(PORT, HOST, () => {
    console.log(`[backend] opc-agent v${VERSION} listening on http://${HOST}:${PORT} (version source=${VERSION_SOURCE})`);
    console.log(`[backend] dataRoot=${DATA_ROOT}`);
    console.log(`[backend] tools=${toolNames().join(', ')}`);
  });

  const shutdown = () => {
    server.close(() => {
      stopWaitEventBridge();
      stopRunRecovery();
      closeDb();
      console.log('[backend] shutdown clean');
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[backend] fatal:', err);
  process.exit(1);
});
