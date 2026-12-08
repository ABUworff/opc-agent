/**
 * 后端 exe 入口（T1：dev 用 tsx，T7 编译打包成独立 exe）
 * 职责：初始化 DB → 加载工具 → 启动 HTTP server → 监听关闭信号
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb, closeDb } from './data/db.js';
import { loadTools, toolNames } from './tools/registry.js';
import { handleRequest } from './api/routes.js';

const VERSION = '0.2.0';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const DATA_ROOT = process.env.OPC_DATA_DIR
  ? path.resolve(process.env.OPC_DATA_DIR)
  : path.join(APP_ROOT, 'data');
const PORT = Number(process.env.OPC_PORT ?? 4317);
const HOST = process.env.OPC_HOST ?? '127.0.0.1';

async function main(): Promise<void> {
  initDb(DATA_ROOT);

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

  server.listen(PORT, HOST, () => {
    console.log(`[backend] opc-agent v${VERSION} listening on http://${HOST}:${PORT}`);
    console.log(`[backend] dataRoot=${DATA_ROOT}`);
    console.log(`[backend] tools=${toolNames().join(', ')}`);
  });

  const shutdown = () => {
    server.close(() => {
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
