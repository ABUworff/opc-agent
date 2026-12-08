/**
 * 本地桩 OpenAI 兼容端点（T9 验收专用）。
 * 只监听 127.0.0.1，行为由路径决定，便于验证真实 HTTP 调用与各类失败降级。
 * 不是生产代码：只用于演习与回归。
 */
import http from 'node:http';

export function startStubServer({ port = 0, apiKey = 'test-key' } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      const record = {
        url: req.url, method: req.method,
        authorization: req.headers.authorization ?? null,
        content_type: req.headers['content-type'] ?? null,
        body, raw_bytes: Buffer.byteLength(raw),
      };
      requests.push(record);

      // 模式取 /chat/completions 前一段（兼容 /v1/chat/completions 与 /reject/chat/completions）。
      const segments = String(req.url ?? '/').split('/').filter(Boolean);
      const isChat = segments.length >= 2
        && segments.at(-2) === 'chat' && segments.at(-1) === 'completions';
      const mode = isChat ? (segments.length >= 3 ? segments.at(-3) : 'ok') : (segments[0] ?? 'ok');
      const send = (status, payload) => {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      };
      const completion = (content, usage = { prompt_tokens: 11, completion_tokens: 22 }) => ({
        id: 'stub-1', object: 'chat.completion', model: body?.model ?? 'stub-model',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage,
      });
      const purpose = String(body?.metadata?.purpose ?? '');
      const contentOf = () => String(body?.messages?.[1]?.content ?? '');
      // 非审核请求统一返回合法内容；审核请求由 mode 决定，避免“模型行为”串到方案/派活/产物。
      const normalCompletion = () => {
        if (purpose === 'plan' || contentOf().includes('营销方案 JSON')) {
          return completion(JSON.stringify({
            client_name: '桩客户', channel: '桩渠道', intent: '桩需求',
            approach: ['切入点 A', '切入点 B', '切入点 C'],
            deliverables: ['content'],
          }));
        }
        if (purpose === 'dispatch' || contentOf().includes('可执行任务数组')) {
          return completion(JSON.stringify({
            tasks: [{ task_index: 1, type: 'write_content', title: '桩任务', spec: '桩任务说明', layout: { items_per_file: 1, format: 'md' } }],
          }));
        }
        if (purpose === 'artifact' || contentOf().includes('Markdown 内容')) {
          return completion(JSON.stringify({
            content: '# 桩产物\n\n- 素材来源：本会话来客需求与营销方案\n\n本产物尚未经过人工复核，请勿直接对外发布。',
          }));
        }
        return completion(JSON.stringify({
          status: 'pass',
          findings: [{
            rule_id: 'MODEL.SEMANTIC_OK', category: 'model_semantic',
            message: '风格与样例一致，未发现承诺词', severity: 'warning', passed: true,
          }],
          degradations: [],
        }));
      };

      if (record.authorization !== `Bearer ${apiKey}`) {
        send(401, { error: { message: 'invalid api key', type: 'invalid_request_error' } });
        return;
      }

      // 只有“审核”请求才走故障模式；方案/派活/产物始终返回合法内容，
      // 这样故障注入不会污染部门链前段，能真正验证审核层的降级。
      const isAudit = purpose === 'audit' || contentOf().includes('语义与风格审核');
      if (!isAudit || mode === 'ok') {
        send(200, normalCompletion());
        return;
      }
      switch (mode) {
        case 'reject':
          send(200, completion(JSON.stringify({
            status: 'fail',
            findings: [{
              rule_id: 'MODEL.STYLE_MISMATCH', category: 'model_semantic',
              message: '语气与客户历史样例不一致：过度推销', severity: 'blocker', passed: false,
            }],
            degradations: [],
          })));
          break;
        case 'pass-no-evidence':
          send(200, completion(JSON.stringify({ status: 'pass', findings: [], degradations: [] })));
          break;
        case 'bad-json':
          send(200, completion('这不是 JSON { 无法解析'));
          break;
        case 'envelope-bad':
          send(200, { id: 'x', choices: [] });
          break;
        case 'error-500':
          send(500, { error: { message: 'upstream boom' } });
          break;
        case 'rate-limit':
          send(429, { error: { message: 'slow down' } });
          break;
        case 'unauthorized':
          send(401, { error: { message: 'invalid api key' } });
          break;
        default:
          send(404, { error: { message: 'unknown mode' } });
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: address.port,
        base_url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise((r) => server.close(r)),
        reset: () => { requests.length = 0; },
      });
    });
  });
}
