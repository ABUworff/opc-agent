/**
 * T2 CLI 注入入口：一条命令注入假来客/主动找事件
 *
 * 用法（需后端已启动）：
 *   node scripts/inject.mjs inbound  --tenant demo-co
 *   node scripts/inject.mjs outreach --tenant demo-co --index 1
 *   node scripts/inject.mjs inbound  --tenant demo-co --session <session_id>
 *   node scripts/inject.mjs event    --tenant demo-co --kind marketing.started --actor system --payload '{"x":1}'
 */
import assert from 'node:assert/strict';

const BASE = process.env.OPC_URL ?? 'http://127.0.0.1:4317';

function parseArgs(argv) {
  const out = { mode: argv[0] ?? 'inbound' };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a?.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { out[key] = next; i++; }
      else out[key] = 'true';
    }
  }
  return out;
}

async function post(pathname, body) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${data.error?.code ?? 'HTTP_' + res.status}: ${data.error?.message ?? JSON.stringify(data)}`);
  return data;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const tenantId = args.tenant ?? 'demo-co';

  let result;
  switch (args.mode) {
    case 'inbound': {
      // 被动来客：用后端事件注入 API，payload 结构与真实一致
      result = await post('/api/events', {
        tenant_id: tenantId,
        ...(args.session ? { session_id: args.session } : {}),
        kind: 'lead.inbound',
        actor: 'customer',
        payload: {
          name: args.name ?? '李老板',
          channel: args.channel ?? '小红书',
          intent: args.intent ?? '想做一人公司内容自动化',
          source: 'inbound',
        },
      });
      break;
    }
    case 'outreach': {
      result = await post('/api/trigger/outreach', {
        tenant_id: tenantId,
        ...(args.session ? { session_id: args.session } : {}),
        index: Number(args.index ?? 0),
      });
      break;
    }
    case 'event': {
      assert.ok(args.kind, 'event 模式需要 --kind');
      assert.ok(args.actor, 'event 模式需要 --actor');
      result = await post('/api/events', {
        tenant_id: tenantId,
        ...(args.session ? { session_id: args.session } : {}),
        kind: args.kind,
        actor: args.actor,
        payload: args.payload ? JSON.parse(args.payload) : {},
      });
      break;
    }
    default:
      throw new Error(`未知模式 ${args.mode}（可选 inbound / outreach / event）`);
  }

  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error('[inject] 失败:', err.message);
  process.exit(1);
});
