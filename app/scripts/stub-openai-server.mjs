/**
 * 本地桩 OpenAI 兼容端点（T9 验收 + Task 5 / TR-5.1 真实模型循环验收专用）。
 * 只监听 127.0.0.1，不是生产代码：只模拟“模型协议”，不模拟任何业务副作用。
 *
 * 两种用法（同一实例可混用）：
 *
 * 1) 旧行为（T9 / review / 打包复验用）：按 URL 前一段当“故障模式”，
 *    `POST /v1/chat/completions` 或 `POST /<mode>/chat/completions`，
 *    mode ∈ ok|reject|pass-no-evidence|bad-json|envelope-bad|error-500|rate-limit|unauthorized。
 *    未注册同名脚本时完全保持原有语义（含 metadata.purpose 方案/派活/产物/审核分流）。
 *
 * 2) 可编排脚本（Task 5 真实 tool_calls 验收用）：
 *    `stub.script('native_multistep', [step1, step2, step3], { usage, repeat, fallback, strict })`
 *    之后请求 `POST /native_multistep/chat/completions`（用 `stub.endpoint(name)` 取完整 URL）
 *    按顺序返回脚本预设的多步 tool_calls 或最终答复，并记录每个请求供断言。
 *
 * 步骤（step）可以是对象或 `(ctx) => step` 函数：
 *   - `{ tool_calls: [{ name, arguments, id? }], content? }` → assistant 发 native tool_calls
 *   - `{ content: '文本' }`                              → assistant 最终答复（无 tool_calls）
 *   - `{ raw: { status, body } }`                        → 原样返回该 HTTP 状态/响应体
 *   - `{ error: { status?, message } }`                   → 返回 OpenAI 风格错误体
 *   - 任意步骤附加 `delay_ms: N`                          → 延迟 N 毫秒再返回（验证模型层超时）
 * 脚本耗尽后：`repeat:true` 重复最后一步；否则返回 `fallback`（默认一条收尾答复）。
 *
 * 严格协议校验（脚本模式下默认开启，`strict:false` 关闭）：
 * 真端点遇到 role:'tool' 的 tool_call_id 不属于本轮 assistant 声明的 tool_calls、
 * 或 assistant 声明的 tool_calls 未被完整回填时会 400。桩同样校验并记入 `scenario.violations`，
 * 这样“协议不合规”不会伪装成模型行为失败。
 *
 * 传输层观测（§19.4-3 模型 abort / socket 泄漏）：
 *   - 每个 `record` 带 `received_at / response_sent / client_aborted / aborted_after_ms`：
 *     客户端在应答写出前关掉连接即记 `client_aborted=true`，用来证明超时真的中止了底层请求；
 *   - `stub.openConnections()` 返回当前未关闭的客户端连接数，`stub.totalConnections()` 返回累计连接数，
 *     用来证明请求结束后 dispatcher 确实被 close（连接数回到 0，不残留 socket）。
 */
import http from 'node:http';

const DEFAULT_USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

export function startStubServer({ port = 0, apiKey = 'test-key' } = {}) {
  const requests = [];
  /** name → 脚本场景状态 */
  const scenarios = new Map();
  /** 连接计数：用于证明客户端 dispatcher 在请求结束后确实关闭（不残留 socket）。 */
  let openConnections = 0;
  let totalConnections = 0;

  /** 注册（或重置）一个可编排脚本场景。 */
  function script(name, steps, options = {}) {
    const list = Array.isArray(steps) ? steps.slice() : [steps];
    if (!list.length) throw new Error(`E_STUB_SCRIPT_EMPTY: 场景 ${name} 没有任何步骤`);
    const scenario = {
      name,
      steps: list,
      repeat: options.repeat === true,
      fallback: options.fallback ?? { content: `[stub:${name}] 脚本已耗尽，无更多指令` },
      usage: options.usage ?? DEFAULT_USAGE,
      strict: options.strict !== false,
      turns: 0,
      requests: [],
      violations: [],
      issued_call_ids: [],
    };
    scenarios.set(name, scenario);
    return scenario;
  }

  function scenarioOf(name) {
    return scenarios.get(name) ?? null;
  }

  function requestsFor(name) {
    return scenarios.get(name)?.requests ?? [];
  }

  function endpoint(name) {
    return `http://127.0.0.1:${server.address().port}/${name}/chat/completions`;
  }

  /* ---------------- 严格 OpenAI 消息协议校验 ---------------- */

  /** 返回问题列表；空数组表示请求符合严格端点要求。 */
  function validateChatProtocol(messages) {
    const problems = [];
    if (!Array.isArray(messages)) return ['messages 不是数组'];
    /** 最近一条 assistant 声明的 tool_calls：id → 是否已回填 */
    let pending = null;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') { problems.push(`#${i} 消息不是对象`); continue; }
      if (!['system', 'user', 'assistant', 'tool'].includes(msg.role)) {
        problems.push(`#${i} 非法 role ${String(msg.role)}`);
        continue;
      }
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        if (pending && [...pending.entries()].some(([, answered]) => !answered)) {
          const missingIds = [...pending.entries()].filter(([, answered]) => !answered).map(([id]) => id);
          problems.push(`#${i} 上一条 assistant 的 tool_calls 未被完整回填：${missingIds.join(',')}`);
        }
        pending = new Map();
        for (const call of msg.tool_calls) {
          if (!call || typeof call.id !== 'string' || !call.id) { problems.push(`#${i} tool_call 缺少 id`); continue; }
          if (call.type !== 'function') problems.push(`#${i} tool_call ${call.id} 的 type 必须是 function`);
          if (!call.function || typeof call.function.name !== 'string' || !call.function.name) {
            problems.push(`#${i} tool_call ${call.id} 缺少 function.name`);
          }
          if (typeof call.function?.arguments !== 'string') {
            problems.push(`#${i} tool_call ${call.id} 的 function.arguments 必须是字符串`);
          }
          pending.set(call.id, false);
        }
        continue;
      }
      if (msg.role === 'tool') {
        if (!msg.tool_call_id) { problems.push(`#${i} role:'tool' 缺少 tool_call_id`); continue; }
        if (typeof msg.content !== 'string') problems.push(`#${i} role:'tool' 的 content 必须是字符串`);
        if (!pending || !pending.has(msg.tool_call_id)) {
          problems.push(`#${i} role:'tool' 的 tool_call_id ${msg.tool_call_id} 不是本轮 assistant 真实声明的 id`);
          continue;
        }
        if (pending.get(msg.tool_call_id)) {
          problems.push(`#${i} tool_call ${msg.tool_call_id} 被重复回填`);
        }
        pending.set(msg.tool_call_id, true);
      }
    }
    if (pending && pending.size) {
      for (const [id, answered] of pending) {
        if (!answered) problems.push(`tool_calls ${id} 未被工具消息回填`);
      }
    }
    return problems;
  }

  /** 校验 body.tools 结构（真端点对 tool 声明同样严格）。 */
  function validateTools(tools) {
    const problems = [];
    if (tools === undefined || tools === null) return problems;
    if (!Array.isArray(tools)) return ['tools 不是数组'];
    for (const tool of tools) {
      if (!tool || tool.type !== 'function') problems.push('tools[] 的 type 必须是 function');
      if (!tool?.function || typeof tool.function.name !== 'string' || !tool.function.name) {
        problems.push('tools[].function.name 缺失');
      }
      if (!tool?.function?.parameters || typeof tool.function.parameters !== 'object') {
        problems.push(`tools[] ${String(tool?.function?.name)} 缺少 parameters`);
      }
    }
    return problems;
  }

  /* ---------------- 脚本场景执行 ---------------- */

  function normalizeStep(rawStep, turn, name) {
    if (!rawStep || typeof rawStep !== 'object') {
      throw new Error(`E_STUB_STEP_INVALID: 场景 ${name} 第 ${turn} 步不是对象`);
    }
    if (rawStep.raw) return { kind: 'raw', raw: rawStep.raw };
    if (rawStep.error) return { kind: 'error', error: rawStep.error };
    const calls = Array.isArray(rawStep.tool_calls) ? rawStep.tool_calls : null;
    if (calls && calls.length) {
      return {
        kind: 'tool_calls',
        content: rawStep.content ?? null,
        tool_calls: calls.map((call, index) => {
          if (!call || typeof call.name !== 'string' || !call.name) {
            throw new Error(`E_STUB_STEP_INVALID: 场景 ${name} 第 ${turn} 步 tool_calls[${index}].name 缺失`);
          }
          const args = call.arguments;
          return {
            id: typeof call.id === 'string' && call.id ? call.id : `call_${name}_t${turn}_${index}`,
            type: 'function',
            function: {
              name: call.name,
              arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
            },
          };
        }),
      };
    }
    return { kind: 'content', content: typeof rawStep.content === 'string' ? rawStep.content : '' };
  }

  function serveScenario(scenario, body, send) {
    scenario.turns += 1;
    const turn = scenario.turns;
    const messages = body?.messages;
    if (scenario.strict) {
      const problems = [...validateChatProtocol(messages), ...validateTools(body?.tools)];
      if (problems.length) {
        scenario.violations.push({ turn, problems });
        send(400, {
          error: {
            message: `invalid request: ${problems.join('; ')}`,
            type: 'invalid_request_error',
            code: 'E_STUB_PROTOCOL_VIOLATION',
          },
        });
        return;
      }
    }
    const index = turn - 1;
    const picked = index < scenario.steps.length
      ? scenario.steps[index]
      : scenario.repeat
        ? scenario.steps[scenario.steps.length - 1]
        : scenario.fallback;
    const ctx = { turn, body, messages, scenario, request: scenario.requests.at(-1) };
    let materialized;
    let step;
    try {
      materialized = typeof picked === 'function' ? picked(ctx) : picked;
      step = normalizeStep(materialized, turn, scenario.name);
    } catch (err) {
      send(500, { error: { message: String(err?.message ?? err), type: 'stub_script_error' } });
      return;
    }
    // `delay_ms`：模拟“端点迟迟不回”，用于验证模型层超时按契约停止。
    const delayMs = Number(materialized?.delay_ms ?? 0);
    const emit = () => {
      try {
        deliver();
      } catch { /* 客户端可能已因超时断开：写失败不影响桩与被测逻辑 */ }
    };
    if (Number.isFinite(delayMs) && delayMs > 0) setTimeout(emit, delayMs);
    else emit();

    function deliver() {
      if (step.kind === 'raw') {
        send(Number(step.raw?.status ?? 200), step.raw?.body ?? {});
        return;
      }
      if (step.kind === 'error') {
        send(Number(step.error?.status ?? 500), {
          error: { message: String(step.error?.message ?? 'stub error'), type: 'invalid_request_error' },
        });
        return;
      }
      const message = step.kind === 'tool_calls'
        ? { role: 'assistant', content: step.content, tool_calls: step.tool_calls }
        : { role: 'assistant', content: step.content };
      if (step.kind === 'tool_calls') {
        for (const call of step.tool_calls) scenario.issued_call_ids.push(call.id);
      }
      const payload = {
        id: `stub-${scenario.name}-${turn}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body?.model ?? 'stub-model',
        choices: [{
          index: 0,
          message,
          finish_reason: step.kind === 'tool_calls' ? 'tool_calls' : 'stop',
        }],
        usage: scenario.usage,
      };
      if (scenario.requests.length) {
        scenario.requests[scenario.requests.length - 1].response = {
          turn,
          kind: step.kind,
          delayed_ms: delayMs,
          tool_call_ids: step.kind === 'tool_calls' ? step.tool_calls.map((c) => c.id) : [],
          content: step.kind === 'content' ? step.content : null,
          usage: scenario.usage,
        };
      }
      send(200, payload);
    }
  }

  /* ---------------- 旧版故障模式行为（保持不变） ---------------- */

  function serveLegacy(body, mode, send, purpose) {
    const completion = (content, usage = { prompt_tokens: 11, completion_tokens: 22 }) => ({
      id: 'stub-1', object: 'chat.completion', model: body?.model ?? 'stub-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage,
    });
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
  }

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
        // 密钥只能出现在 Authorization 头：任何请求体里出现都算泄漏。
        // 过短的密钥（测试用 'k' 之类）无法与普通文本区分，跳过该启发式避免误判。
        api_key_in_body: apiKey.length >= 8 && raw.includes(apiKey),
        // 断连观测：客户端在应答写出之前关掉连接 = 底层请求真的被中止（不是上层假装超时）。
        received_at: Date.now(),
        response_sent: false,
        response_status: null,
        client_aborted: false,
        aborted_after_ms: null,
        delivered_after_abort: false,
      };
      res.on('close', () => {
        if (!record.response_sent && !record.client_aborted) {
          record.client_aborted = true;
          record.aborted_after_ms = Date.now() - record.received_at;
        }
      });
      requests.push(record);

      // 模式取 /chat/completions 前一段（兼容 /v1/chat/completions 与 /reject/chat/completions）。
      const segments = String(req.url ?? '/').split('/').filter(Boolean);
      const isChat = segments.length >= 2
        && segments.at(-2) === 'chat' && segments.at(-1) === 'completions';
      const mode = isChat ? (segments.length >= 3 ? segments.at(-3) : 'ok') : (segments[0] ?? 'ok');
      const send = (status, payload) => {
        // 客户端已经断连（超时 abort / 取消）：不要再假装写成功，记录为“中止后未投递”。
        if (record.client_aborted) { record.delivered_after_abort = true; return; }
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
        record.response_sent = true;
        record.response_status = status;
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      };
      const purpose = String(body?.metadata?.purpose ?? '');

      if (record.api_key_in_body) {
        send(400, { error: { message: 'api key 不得出现在请求体', type: 'invalid_request_error' } });
        return;
      }
      if (record.authorization !== `Bearer ${apiKey}`) {
        send(401, { error: { message: 'invalid api key', type: 'invalid_request_error' } });
        return;
      }
      if (!isChat) {
        send(404, { error: { message: 'unknown path' } });
        return;
      }
      if (record.method !== 'POST') {
        send(405, { error: { message: 'method not allowed' } });
        return;
      }
      const scenario = scenarios.get(mode);
      if (scenario) {
        scenario.requests.push(record);
        record.scenario = scenario.name;
        serveScenario(scenario, body, send);
        return;
      }
      serveLegacy(body, mode, send, purpose);
    });
  });

  return new Promise((resolve) => {
    server.on('connection', (socket) => {
      totalConnections += 1;
      openConnections += 1;
      socket.on('close', () => { openConnections -= 1; });
    });
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: address.port,
        base_url: `http://127.0.0.1:${address.port}`,
        requests,
        script,
        scenario: scenarioOf,
        requestsFor,
        endpoint,
        /** 当前仍未关闭的客户端连接数：请求结束（含 abort）后必须回到 0，否则就是 socket 泄漏。 */
        openConnections: () => openConnections,
        totalConnections: () => totalConnections,
        close: () => new Promise((r) => {
          let settled = false;
          const finish = () => { if (!settled) { settled = true; r(); } };
          server.close(finish);
          // keep-alive 空闲连接不得挂住退出（Node 18+）。
          try { server.closeIdleConnections?.(); } catch { /* ignore */ }
          const timer = setTimeout(() => {
            try { server.closeAllConnections?.(); } catch { /* ignore */ }
            finish();
          }, 500);
          timer.unref?.();
        }),
        reset: () => {
          requests.length = 0;
          for (const scenario of scenarios.values()) {
            scenario.requests.length = 0;
            scenario.violations.length = 0;
            scenario.turns = 0;
            scenario.issued_call_ids.length = 0;
          }
        },
      });
    });
  });
}
