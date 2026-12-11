/**
 * demo 数据灌入：对**运行中的真实后端**造一套可复现、可清理的演示数据。
 *
 * 用法（后端已在运行，默认 4317）：
 *   node scripts/seed-demo.mjs --base-url http://127.0.0.1:4317 --tenant demo-co
 *   node scripts/seed-demo.mjs --tenant demo-co --reset      # 先清本租户数据再灌
 *
 * 设计约束（与方案 v2.1 一致）：
 * - 只有两条写入路径：真实业务接口（/api/events、/api/reviews/decide、/api/memory、
 *   /api/platform/*、/api/tools/invoke 的 owner 白名单）。不直接往 SQLite 写演示数据，
 *   因此 trace、事件、审计、checkpoint 都是后端自己跑出来的。
 * - 默认幂等：每次先查后建。业务链的 session_id 由后端随机生成，故把已灌的
 *   session/goal/group id 记在演示群自己的 rules.demo_seed 里（群规则是真实业务字段，
 *   前端只渲染 rules.description，不会露出内部清单）。重跑只补缺，不重复建链。
 * - `--reset` 是本脚本唯一碰存储的地方：只按 tenant_id 删除**本租户**行，并删除该租户的
 *   文件目录与 trace 文件；不碰其他租户、不碰表结构。它需要能读到后端 dataRoot
 *   （`GET /api/health` 会返回），因此只适用于同机后端。
 * - 演示数据里不出现真实手机号/邮箱/姓名：客户只用「王先生/李女士」，agent 用岗位名。
 *   联系方式一律不写（后端敏感扫描会把「电话：xxx」这类带标签的字段判为隐私命中）。
 *
 * 自检不通过（任一条）即非零退出，不静默成功。
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

/* ------------------------------- 演示数据定义 ------------------------------- */

const DEFAULT_TENANT = 'demo-co';
const GROUP_NAME = '内容交付部';
const GROUP_DESCRIPTION = '内容代运营交付群：策划、设计、客户对接与老板的日常协作';

/** 3 个群成员（岗位名，不用真人姓名）。 */
const AGENTS = [
  { name: '内容策划岗', role: '内容策划', autonomy: 'normal' },
  { name: '视觉设计岗', role: '视觉设计', autonomy: 'normal' },
  { name: '客户对接岗', role: '客户对接', autonomy: 'low' },
];

/**
 * 两条业务链：一条停在待复核（pending），一条当场批准（approved），便于截两张不同状态的图。
 * intent 是真实客户简报口径（卖点/红线），方案与产物由部门链按简报生成。
 */
const CHAINS = [
  {
    key: 'pending',
    client: '王先生（暖行保温杯）',
    channel: '小红书',
    source: 'inbound',
    intent: '暖行 316 保温杯详情页卖点文案：写 4 条卖点（12 小时保温、一键开盖单手喝水、'
      + '480ml 装得进通勤包、杯盖可拆洗）+ 60 字短文案；先讲通勤场景再讲参数，不要绝对化用语',
    decision: null,
  },
  {
    key: 'approved',
    client: '李女士（爪爪宠物）',
    channel: '抖音',
    source: 'referral',
    intent: '爪爪冻干鸡胸零食短视频口播稿：3 条卖点（单一鸡胸肉、冻干锁鲜、无诱食剂）'
      + '+ 45 字开场钩子；口语化，不出现疗效或减肥承诺',
    decision: {
      decision: 'approved',
      reason: '开场钩子口语化，3 条卖点都能在包装上核对，没有绝对化用语，可按流程手动发布',
    },
  },
];

const GOAL = {
  title: '2026 Q1 内容代运营交付目标',
  description: '每月 8 条成品通过人工复核后交付客户；详情页与短视频各占一半。',
  acceptance: '每月至少 8 条成品状态为 approved，且每条都有对应的待复核记录与校验结论',
  status: 'active',
};

/** 3 个任务：1 done / 1 doing / 1 todo，走 /api/platform/tasks 与统一 invoke。 */
const TASKS = [
  {
    key: 'copy',
    title: '暖行保温杯详情页卖点文案 v1',
    description: '按客户简报写 4 条卖点 + 60 字短文案；首屏先讲通勤场景，参数放第二屏。',
    acceptance: '4 条卖点各有可核对参数；短文案不超过 60 字；无绝对化用语',
    priority: 'high',
    assignee: '内容策划岗',
    target: { status: 'done', result: '第一版已出：4 条卖点 + 60 字短文案，已进待复核队列' },
  },
  {
    key: 'video',
    title: '爪爪冻干零食短视频口播稿',
    description: '45 字开场钩子 + 3 条卖点口播；口语化，避免疗效承诺。',
    acceptance: '开场不超过 45 字；3 条卖点齐全；无疗效/减肥承诺',
    priority: 'normal',
    assignee: '内容策划岗',
    target: { status: 'doing', note: '已出两版开场钩子，等客户选一个再扩写' },
  },
  {
    key: 'report',
    title: '内容交付部周报模板整理',
    description: '把本周两条线的进度、复核结论、风险整理成固定周报模板。',
    acceptance: '模板含进度/复核/风险三段，可直接复用下周',
    priority: 'low',
    assignee: '客户对接岗',
    target: { status: 'todo' },
  },
];

/** 4 条记忆：客户偏好、客户要求、复核方法、经验教训（都在现有类别白名单内）。 */
const MEMORIES = [
  {
    category: 'client_preference',
    key: 'client-nuanxing-cup.tone',
    value: '王先生（暖行保温杯）偏好通勤场景表达：先讲「带得走、不撒漏」，再讲 316 内胆与保温时长；'
      + '不接受夸张形容，短句优先。',
  },
  {
    category: 'client_requirement',
    key: 'client-zhua-pet.brief',
    value: '爪爪宠物零食要求所有内容前置「单一鸡胸肉 + 无诱食剂」，不得出现疗效或减肥承诺；'
      + '短视频开场控制在 45 字以内。',
  },
  {
    category: 'review_method',
    key: 'review.checklist.detail-page',
    value: '详情页卖点复核清单：① 每条卖点有可核对参数 ② 不出现绝对化用语 ③ 短文案不超过 60 字 '
      + '④ 首屏先场景后参数。',
  },
  {
    category: 'agent_lesson',
    key: 'lesson.dispatch.one-file-one-task',
    value: '派活一次只派一份成品文件，复核记录才能与派活单一一对应；拆得过细会拉长人工复核队列。',
  },
];

/**
 * 12 条群聊消息（8–12 条区间内）：5 条老板提问、7 条员工回复，
 * 每位员工至少 2 条，`reply` 指向被回复的那条，形成真实的「员工 ↔ 老板」往返。
 * 老板消息走 HTTP `/api/platform/messages`；员工消息必须有 Agent 身份，走统一执行器的
 * `group_send`（HTTP 入口恒为 owner，没有 Agent 身份入口），见 openAgentChannel。
 */
const GROUP_MESSAGES = [
  {
    from: 'owner',
    body: '今天两条线：暖行保温杯详情页、爪爪冻干口播稿。策划先按客户简报拆卖点，设计同步准备首屏。',
  },
  {
    from: '内容策划岗',
    reply: 0,
    body: '收到。暖行按简报四条卖点走：12 小时保温、一键开盖单手喝、480ml 进通勤包、杯盖可拆洗；首屏先场景后参数。',
  },
  {
    from: 'owner',
    reply: 1,
    body: '暖行这条别写「最好」「第一」这类词，价格先不提。',
  },
  {
    from: '内容策划岗',
    reply: 2,
    body: '明白，绝对化用语全部避开，价格留占位。第一版已经进待复核队列，等你看首屏。',
  },
  {
    from: '视觉设计岗',
    reply: 3,
    body: '详情页我出两版首屏：一版通勤场景横图、一版单手开盖特写；参数区放第二屏，文案定稿就套。',
  },
  {
    from: 'owner',
    reply: 4,
    body: '先做通勤场景那版，别一次铺太多。爪爪的开场钩子先出三个我挑。',
  },
  {
    from: '内容策划岗',
    reply: 5,
    body: '三个开场钩子已出，都在 45 字内；第二个最口语，等你点一个我再扩写三条卖点。',
  },
  {
    from: '客户对接岗',
    reply: 6,
    body: '客户那边活动机制今天下班前给，详情页价格部分我先按「待定」占位，不写具体数字。',
  },
  {
    from: 'owner',
    reply: 7,
    body: '行。爪爪第三条卖点「无诱食剂」要和包装一致，别自造参数。',
  },
  {
    from: '视觉设计岗',
    reply: 8,
    body: '包装核对过了：配料表只有鸡胸肉，没有诱食剂，这条卖点可以照写。',
  },
  {
    from: '客户对接岗',
    reply: 8,
    body: '周报模板我按「进度 / 复核 / 风险」三段整理好了，明天开始按这个报；活动机制客户还没回，明天上午追一次。',
  },
  {
    from: 'owner',
    reply: 10,
    body: '这周就按这个节奏：两条成品走到 approved，第三条留在 doing 跟进。',
  },
];

/** 员工发言需要的工具授权（owner 经 PUT /api/platform/agents/grants 真实授予）。 */
const AGENT_GRANT_TOOLS = ['group_send', 'group_read'];

/** 1 条待审批：插件安装（真实 approval 行，状态 pending）。 */
const PLUGIN = {
  name: '小红书发布助手',
  version: '1.2.0',
  source: 'local:./plugins/xhs-publisher',
  tools: ['plugin_list', 'skill_list'],
  manifest: {
    description: '只读汇总小红书发布状态，不自动发布',
    entry: 'index.js',
    capabilities: ['publish'],
  },
};

const MANIFEST_KEY = 'demo_seed';

/* --------------------------------- 参数与工具 -------------------------------- */

function parseArgs(argv) {
  const out = {
    baseUrl: process.env.OPC_URL ?? 'http://127.0.0.1:4317',
    tenant: DEFAULT_TENANT,
    reset: false,
    forceReset: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base-url') out.baseUrl = argv[++i];
    else if (a === '--tenant') out.tenant = argv[++i];
    else if (a === '--reset') out.reset = true;
    else if (a === '--force-reset') out.forceReset = true;
    else if (a === '--help' || a === '-h') { out.help = true; }
    else throw new Error(`未知参数 ${a}`);
  }
  out.baseUrl = String(out.baseUrl).replace(/\/+$/, '');
  // --tenant auto：用固定默认租户，保证「auto」也幂等（不会每跑一次换一个租户）
  if (!out.tenant || out.tenant === 'auto') out.tenant = DEFAULT_TENANT;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(out.tenant)) throw new Error(`E_TENANT_ID_INVALID: 非法 tenant ${out.tenant}`);
  return out;
}

const USAGE = `用法：node scripts/seed-demo.mjs --base-url http://127.0.0.1:4317 --tenant <id|auto> [--reset]

  --base-url  运行中的后端地址（默认 $OPC_URL 或 http://127.0.0.1:4317）
  --tenant    目标租户；auto 等同 ${DEFAULT_TENANT}
  --reset     先清掉该租户的数据再灌（只删该 tenant_id，其他租户不受影响）
  --force-reset  允许 reset 非 demo-* 命名的租户`;

function createClient(baseUrl, tenantId) {
  async function request(method, pathname, body) {
    const init = { method, headers: { 'content-type': 'application/json' } };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await fetch(`${baseUrl}${pathname}`, init);
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    if (!res.ok) {
      const code = parsed?.error?.code ?? parsed?.error?.code ?? `HTTP_${res.status}`;
      const message = parsed?.error?.message ?? (typeof parsed === 'string' ? parsed : JSON.stringify(parsed));
      throw new Error(`${code}: ${message} (${method} ${pathname})`);
    }
    return parsed;
  }
  const withTenant = (extra = {}) => '?' + new URLSearchParams({ tenant_id: tenantId, ...extra }).toString();
  return {
    tenantId,
    request,
    get: (pathname) => request('GET', pathname),
    post: (pathname, body = {}) => request('POST', pathname, body),
    /** 业务只读接口（/api/sessions、/api/artifacts 等）统一带 tenant_id。 */
    scoped: (pathname, params = {}) => request('GET', `${pathname}${withTenant(params)}`),
    platform: (resource, params = {}) => request('GET', `/api/platform/${resource}${withTenant(params)}`),
    platformPost: (resource, body = {}) => request('POST', `/api/platform/${resource}${withTenant()}`, body),
    platformPut: (resource, body = {}) => request('PUT', `/api/platform/${resource}${withTenant()}`, body),
    /** 统一执行器入口（owner 本机白名单）；owner-console 会被后端解析成真实 session。 */
    invoke: (tool, input, sessionId = 'owner-console') => request('POST', '/api/tools/invoke', {
      tool, input, session_id: sessionId, tenant_id: tenantId,
    }),
  };
}

/* ----------------------------------- 清理 ---------------------------------- */

/**
 * 只删本租户：先取该租户的 session 列表（删完就没法查 jsonl 路径了），再按 tenant_id
 * 逐表删除，最后删租户目录与 trace 文件。表清单从 sqlite_master 动态取，避免漏掉新增表。
 */
function resetTenant({ dataRoot, tenantId }) {
  const dbFile = path.join(dataRoot, 'opc-agent.db');
  if (!fs.existsSync(dbFile)) {
    throw new Error(`E_SEED_RESET_NO_STORAGE: 找不到 ${dbFile}（--reset 需要后端 dataRoot 在本机）`);
  }
  const Database = require('better-sqlite3');
  const db = new Database(dbFile);
  db.pragma('busy_timeout = 5000');
  try {
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map((r) => String(r.name));
    const sessionIds = db.prepare('SELECT session_id FROM sessions WHERE tenant_id = ?')
      .all(tenantId).map((r) => String(r.session_id));
    const removed = [];
    db.transaction(() => {
      for (const table of tables) {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name));
        if (!columns.includes('tenant_id')) continue;
        const info = db.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(tenantId);
        if (info.changes) removed.push([table, info.changes]);
      }
    })();
    return {
      session_ids: sessionIds,
      rows: removed.map(([table, changes]) => ({ table, changes })),
      sessionIds,
    };
  } finally {
    db.close();
  }
}

function removeTenantFiles({ dataRoot, tenantId, sessionIds }) {
  const tenantDir = path.join(dataRoot, 'tenants', tenantId);
  if (fs.existsSync(tenantDir)) fs.rmSync(tenantDir, { recursive: true, force: true });
  for (const sessionId of sessionIds) {
    const traceFile = path.join(dataRoot, 'traces', `${sessionId}.jsonl`);
    if (fs.existsSync(traceFile)) fs.rmSync(traceFile, { force: true });
  }
}

/* ------------------------------- 造数据：组织与群 ------------------------------ */

async function ensureGroupAndAgents({ api, manifest }) {
  const agents = await api.platform('agents', { limit: '200' });
  const byName = new Map(agents.items.map((a) => [a.name, a]));
  const members = [];
  for (const spec of AGENTS) {
    let agent = byName.get(spec.name);
    if (!agent) {
      const created = await api.invoke('create_agent', {
        name: spec.name, role: spec.role, autonomy: spec.autonomy,
      });
      agent = { id: created.output.agent_id, name: created.output.name };
    }
    members.push({ agent_id: agent.id, name: agent.name, role: spec.role });
  }

  const groups = await api.platform('groups', { limit: '200' });
  let group = groups.items.find((g) => g.name === GROUP_NAME && g.kind === 'department');
  if (!group) {
    const created = await api.invoke('create_group', {
      name: GROUP_NAME, kind: 'department', join_policy: 'manager',
      rules: { description: GROUP_DESCRIPTION, [MANIFEST_KEY]: manifest },
    });
    group = { id: created.output.group_id, name: created.output.name, rules: {} };
  } else {
    // 群已存在：既补成员，也刷新 rules 里的演示清单（description 保持人话）。
    await api.invoke('group_update', {
      group_id: group.id,
      rules: { description: GROUP_DESCRIPTION, [MANIFEST_KEY]: manifest },
    }).catch(() => { /* 清单写不进去不阻塞主流程，自检会暴露真问题 */ });
  }

  for (const [index, member] of members.entries()) {
    await api.invoke('group_add_member', {
      group_id: group.id, agent_id: member.agent_id, role: index === 0 ? 'manager' : 'member',
    });
  }
  return { group, members };
}

async function readManifest(api, groupId) {
  if (!groupId) return null;
  const groups = await api.platform('groups', { limit: '200' });
  const group = groups.items.find((g) => g.id === groupId);
  const rules = group?.rules;
  if (!rules || typeof rules !== 'object') return null;
  const manifest = rules[MANIFEST_KEY];
  return manifest && typeof manifest === 'object' ? manifest : null;
}

/**
 * 员工身份发言的唯一真实路径：统一执行器 `group_send` + Agent 身份。
 *
 * HTTP 入口（`/api/tools/invoke`、`/api/platform/messages`）的身份恒为本机 owner，
 * 没有任何 Agent 身份入口；因此这里按仓库既有做法（`scripts/smoke-org-chat.mjs`）
 * 在后端 dataRoot 上加载同一套工具层与 invoke，用 `actor={type:'agent'}` 走完整策略链：
 * 需要真实 tool_grants 授权、真实群成员资格、真实审计与平台事件，落库的是同一张 messages 表。
 *
 * 代价：只能同机（要读后端 dataRoot），且必须 `node --import tsx` 运行（要加载后端 TS 模块）。
 */
async function openAgentChannel({ dataRoot, tenantId }) {
  const appRoot = path.resolve(import.meta.dirname, '..');
  const toUrl = (relative) => pathToFileURL(path.join(appRoot, relative)).href;
  try {
    const dbmod = await import(toUrl('packages/backend/src/data/db.ts'));
    dbmod.initDb(dataRoot);
    const registry = await import(toUrl('packages/backend/src/tools/registry.ts'));
    await registry.loadTools(path.join(appRoot, 'packages/backend/src/tools'));
    const { invokeByName } = await import(toUrl('packages/backend/src/tools/invoke.ts'));
    return {
      async send({ agentId, sessionId, groupId, body, replyTo, meta }) {
        const result = await invokeByName('group_send', {
          group_id: groupId,
          body,
          meta,
          ...(replyTo ? { reply_to: replyTo } : {}),
        }, {
          sessionId,
          tenantId,
          tenantDir: path.join(dataRoot, 'tenants', tenantId),
          actor: { type: 'agent', id: agentId, agent_id: agentId, session_id: sessionId },
          agentId,
          trustedInternal: false,
          maxRetries: 0,
        });
        if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}（group_send as ${agentId}）`);
        return result.output;
      },
      close() { dbmod.closeDb(); },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error('E_SEED_AGENT_CHANNEL_UNAVAILABLE: 员工身份发言要加载后端工具层，'
      + '请在 app 目录用 `node --import tsx scripts/seed-demo.mjs …` 运行，且后端 dataRoot 在本机：' + message);
  }
}

/** 员工发言的工具授权：owner 经真实接口授予（会写 audit_log 与 platform_events，授权页也看得见）。 */
async function ensureAgentGrants({ api, members }) {
  const granted = [];
  for (const member of members) {
    const current = await api.platform('tool_grants', { agent_id: member.agent_id, limit: '200' });
    const names = new Set(current.items.filter((g) => Number(g.allowed)).map((g) => g.tool_name));
    const missing = AGENT_GRANT_TOOLS.filter((name) => !names.has(name));
    if (missing.length) {
      await api.platformPut('agents/grants', {
        agent_id: member.agent_id,
        grants: [...names, ...missing].map((tool_name) => ({ tool_name })),
      });
    }
    granted.push({ agent_id: member.agent_id, name: member.name, tools: AGENT_GRANT_TOOLS });
  }
  return granted;
}

/**
 * 群聊：老板走 HTTP、员工走 Agent 身份的 group_send，reply 串成往返。
 * 幂等靠 `meta.demo_seed_index`：已存在的条目跳过，同时把它的 message_id 留给后续 reply_to。
 */
async function ensureGroupMessages({ api, agentChannel, members, groupId, ownerSessionId }) {
  const existing = await api.platform('messages', { group_id: groupId, limit: '200' });
  const idByIndex = new Map();
  for (const message of existing.items) {
    const index = message.meta && typeof message.meta === 'object' ? message.meta.demo_seed_index : null;
    if (Number.isInteger(index)) idByIndex.set(index, message.id);
  }
  const agentByName = new Map(members.map((m) => [m.name, m.agent_id]));
  let sent = 0;
  const bySender = {};
  for (const [index, spec] of GROUP_MESSAGES.entries()) {
    bySender[spec.from] = (bySender[spec.from] ?? 0) + 1;
    if (idByIndex.has(index)) continue;
    const replyTo = spec.reply === undefined ? null : idByIndex.get(spec.reply) ?? null;
    if (spec.from === 'owner') {
      const created = await api.platformPost('messages', {
        kind: 'group',
        input: { group_id: groupId, body: spec.body, meta: { demo_seed_index: index }, ...(replyTo ? { reply_to: replyTo } : {}) },
      });
      idByIndex.set(index, created.output.message_id);
    } else {
      const agentId = agentByName.get(spec.from);
      if (!agentId) throw new Error(`E_SEED_GROUP_MESSAGE_NO_AGENT: 群成员里没有「${spec.from}」`);
      const output = await agentChannel.send({
        agentId, sessionId: ownerSessionId, groupId, body: spec.body, replyTo,
        meta: { demo_seed_index: index },
      });
      idByIndex.set(index, output.message_id);
    }
    sent++;
  }
  return { sent, by_sender: bySender };
}

/* ------------------------------ 造数据：目标与任务 ----------------------------- */

async function ensureGoal(api) {
  const goals = await api.platform('goals', { limit: '200' });
  const hit = goals.items.find((g) => g.title === GOAL.title);
  if (hit) return hit.id;
  const created = await api.invoke('goal_create', GOAL);
  return created.output.goal_id;
}

async function ensureTasks({ api, goalId, members }) {
  const assigneeOf = (name) => members.find((m) => m.name === name)?.agent_id ?? null;
  const tasks = [];
  for (const [index, spec] of TASKS.entries()) {
    const created = await api.platformPost('tasks', {
      input: {
        title: spec.title,
        description: spec.description,
        acceptance: spec.acceptance,
        priority: spec.priority,
        assignee_agent_id: assigneeOf(spec.assignee),
        goal_id: goalId,
        // 幂等键：同创建者 + 同键重复创建会比对标题与负责人，不会产生第二条任务。
        idempotency_key: `demo-seed-task-${index + 1}`,
      },
    });
    const taskId = created.output.task_id;
    tasks.push({ key: spec.key, task_id: taskId, title: spec.title, status: created.output.status });
  }

  // 状态推进：done 走 task_complete（状态机 + 依赖门禁），doing 走 task_update。
  for (const [index, spec] of TASKS.entries()) {
    const task = tasks[index];
    if (spec.target.status === 'done' && task.status !== 'done') {
      await api.platformPost(`tasks/${encodeURIComponent(task.task_id)}/complete`, {
        result: spec.target.result,
      });
      task.status = 'done';
    }
    if (spec.target.status === 'doing' && task.status !== 'doing') {
      const updated = await api.invoke('task_update', {
        task_id: task.task_id,
        status: 'doing',
        description: `${spec.description}（进展：${spec.target.note}）`,
      });
      task.status = updated.output.status;
    }
  }
  return tasks;
}

/* ------------------------------- 造数据：业务链 ------------------------------- */

async function ensureChain({ api, spec }) {
  const event = await api.post('/api/events', {
    tenant_id: api.tenantId,
    kind: 'lead.inbound',
    actor: 'customer',
    payload: { name: spec.client, channel: spec.channel, intent: spec.intent, source: spec.source },
  });
  const sessionId = event.session_id;

  // 链是否真跑完：队列同步处理完应有 4 环 + review.requested。缺环直接失败，
  // 不把“只跑了半条链”当成灌入成功（审核打回时 dev 不会写产物、不会建复核）。
  const events = await api.scoped('/api/events', { session_id: sessionId });
  const kinds = events.events.map((e) => e.kind);
  const failed = events.events.filter((e) => e.status === 'failed');
  assert(kinds.includes('review.requested'), `业务链未跑完：session=${sessionId} 事件=${kinds.join('→')}`
    + (failed.length ? `；失败事件=${failed.map((e) => `${e.kind}:${e.payload?._error ?? e.status}`).join(' | ')}` : ''));

  if (spec.decision) {
    const reviews = await api.scoped('/api/reviews', { session_id: sessionId });
    for (const review of reviews.reviews) {
      if (review.status !== 'pending') continue;
      await api.post('/api/reviews/decide', {
        session_id: sessionId, tenant_id: api.tenantId,
        item_key: review.item_key,
        decision: spec.decision.decision,
        reason: spec.decision.reason,
      });
    }
  }
  return readChain({ api, spec, sessionId });
}

/** 一条链的回读（新建后与重跑复用同一份读法，自检与摘要都用它）。 */
async function readChain({ api, spec, sessionId }) {
  const scoped = { session_id: sessionId };
  const events = await api.scoped('/api/events', scoped);
  const artifacts = await api.scoped('/api/artifacts', scoped);
  const reviews = await api.scoped('/api/reviews', scoped);
  const audit = await api.scoped('/api/audit', scoped);
  const agentMessages = await api.scoped('/api/agent-messages', scoped);
  const session = await api.scoped(`/api/sessions/${encodeURIComponent(sessionId)}`).catch(() => null);
  const checkpoints = reviews.checkpoints ?? [];
  const files = (artifacts.result?.manifest?.files ?? []).map((f) => {
    const preview = readPreview(f.path);
    return { path: f.path, bytes: f.bytes, missing: f.missing, ...(preview ? { preview } : {}) };
  });
  return {
    key: spec.key,
    client: spec.client,
    channel: spec.channel,
    session_id: sessionId,
    status: session?.status ?? null,
    event_kinds: events.events.map((e) => e.kind),
    plan_path: checkpoints.find((c) => c.step === 'marketing')?.detail?.plan_path ?? null,
    dispatch: checkpoints.find((c) => c.step === 'secretary')?.detail ?? null,
    artifact_files: files,
    reviews: reviews.reviews.map((r) => ({
      item_key: r.item_key, status: r.status, content_sha256: r.content_sha256,
      artifact_path: r.artifact_path, review_path: r.review_path,
      reviewer_reason: r.reviewer_reason,
    })),
    checkpoints: checkpoints.map((c) => ({ step: c.step, item_key: c.item_key, status: c.status })),
    audit: audit.records.map((r) => ({
      verdict: r.conclusion.verdict,
      summary: r.conclusion.summary,
      model: r.conclusion.model ?? null,
      layers: r.conclusion.layers.map((l) => `${l.layer}:${l.status}`),
      degradations: r.conclusion.degradations ?? [],
    })),
    agent_messages: agentMessages.messages.map((m) => ({
      agent: m.agent, direction: m.direction, kind: m.kind, status: m.status,
    })),
  };
}

/** 产物预览只用于报告可读性：读不到（远端后端/权限不足）就省略，不影响自检。 */
function readPreview(filePath) {
  try { return fs.readFileSync(filePath, 'utf8').slice(0, 280); } catch { return null; }
}

/* ------------------------------ 造数据：记忆与审批 ----------------------------- */

async function ensureMemories({ api, sessionId }) {
  const current = await api.scoped('/api/memory', { session_id: sessionId });
  const byKey = new Map(current.memories.map((m) => [`${m.category}:${m.key}`, m]));
  const written = [];
  for (const memory of MEMORIES) {
    const hit = byKey.get(`${memory.category}:${memory.key}`);
    if (hit && hit.value === memory.value) {
      written.push({ category: memory.category, key: memory.key, version: hit.version, created: false });
      continue;
    }
    const result = await api.post('/api/memory', {
      session_id: sessionId,
      tenant_id: api.tenantId,
      input: { type: 'memory.write.request', payload: memory },
    });
    const record = result.output?.result?.record;
    written.push({
      category: memory.category, key: memory.key,
      version: record?.version ?? null, created: Boolean(result.output?.result?.created),
    });
  }
  return written;
}

async function ensurePendingApproval(api) {
  const plugins = await api.platform('plugins', { limit: '200' });
  const hit = plugins.items.find((p) => p.name === PLUGIN.name);
  if (!hit) {
    const created = await api.platformPost('plugins', { input: PLUGIN });
    return {
      plugin_id: created.output.plugin_id,
      approval_id: created.output.approval_id,
      install_status: created.output.install_status,
      created: true,
    };
  }
  return {
    plugin_id: hit.id,
    approval_id: hit.approval_id ?? null,
    install_status: hit.install_status,
    created: false,
  };
}

/* --------------------------------- 自检与汇总 -------------------------------- */

function makeChecks() {
  const list = [];
  return {
    list,
    check(name, fn) {
      return (async () => {
        try {
          const detail = await fn();
          list.push({ name, ok: true, detail });
        } catch (err) {
          list.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
        }
      })();
    },
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function snapshot(api) {
  const sessions = await api.scoped('/api/sessions');
  const tasks = await api.platform('tasks', { limit: '200' });
  const groups = await api.platform('groups', { limit: '200' });
  const groupId = groups.items.find((g) => g.name === GROUP_NAME)?.id;
  const messages = groupId ? await api.platform('messages', { group_id: groupId, limit: '200' }) : { items: [] };
  const memories = await api.scoped('/api/memory', { session_id: (await ownerConsole(api)).session_id });
  const approvals = await api.platform('approvals', { status: 'pending', limit: '200' });
  const plugins = await api.platform('plugins', { limit: '200' });
  return {
    session_ids: sessions.sessions.map((s) => s.session_id),
    task_ids: tasks.items.map((t) => t.id),
    message_ids: messages.items.map((m) => m.id),
    memory_keys: memories.memories.map((m) => `${m.category}:${m.key}`),
    pending_approval_ids: approvals.items.map((a) => a.id),
    plugin_ids: plugins.items.map((p) => p.id),
  };
}

/** owner 控制台真实 session：本机 owner 入口把别名解析成持久化 session（首次调用顺带创建）。 */
async function ownerConsole(api) {
  const result = await api.invoke('whoami', {});
  return { session_id: result.session_id };
}

async function runChecks({ api, state, midSnapshot, afterSnapshot }) {
  const checks = makeChecks();
  const chains = state.chains;

  await checks.check('session：/api/sessions 能看到两条业务 session', async () => {
    const sessions = await api.scoped('/api/sessions');
    const ids = sessions.sessions.map((s) => s.session_id);
    for (const chain of chains) {
      assert(ids.includes(chain.session_id), `缺少业务 session ${chain.session_id}`);
    }
    return { count: sessions.sessions.length, chain_sessions: chains.map((c) => c.session_id) };
  });

  await checks.check('产物：/api/artifacts 返回真实文件且 missing=false', async () => {
    const detail = [];
    for (const chain of chains) {
      const artifacts = await api.scoped('/api/artifacts', { session_id: chain.session_id });
      const files = artifacts.result?.manifest?.files ?? [];
      assert(files.length > 0, `${chain.key} 没有任何产物文件`);
      for (const file of files) {
        assert(file.missing === false, `${chain.key} 产物文件缺失 ${file.path}`);
        assert(Number(file.bytes) > 0, `${chain.key} 产物字节数为 0`);
      }
      detail.push({ chain: chain.key, files: files.length, bytes: files.reduce((n, f) => n + Number(f.bytes ?? 0), 0) });
    }
    return detail;
  });

  await checks.check('复核：/api/reviews 同时有 pending 与 approved', async () => {
    const statuses = [];
    for (const chain of chains) {
      const reviews = await api.scoped('/api/reviews', { session_id: chain.session_id });
      for (const review of reviews.reviews) statuses.push({ chain: chain.key, item_key: review.item_key, status: review.status });
    }
    assert(statuses.some((s) => s.status === 'pending'), '没有 pending 复核记录');
    assert(statuses.some((s) => s.status === 'approved'), '没有 approved 复核记录');
    return statuses;
  });

  await checks.check('审核：/api/audit 有四层校验结论', async () => {
    const out = [];
    for (const chain of chains) {
      const audit = await api.scoped('/api/audit', { session_id: chain.session_id });
      assert(audit.records.length > 0, `${chain.key} 没有审核结论`);
      const conclusion = audit.records.at(-1).conclusion;
      assert(conclusion.verdict === 'pass', `${chain.key} 审核未通过：${conclusion.verdict}`);
      out.push({ chain: chain.key, verdict: conclusion.verdict, layers: conclusion.layers.map((l) => `${l.layer}:${l.status}`) });
    }
    return out;
  });

  await checks.check('任务：列表 3 条且状态为 done/doing/todo', async () => {
    const tasks = await api.platform('tasks', { limit: '200' });
    const mine = tasks.items.filter((t) => TASKS.some((spec) => spec.title === t.title));
    assert(mine.length === 3, `任务数应为 3，实际 ${mine.length}`);
    const byStatus = new Map(mine.map((t) => [t.title, t.status]));
    for (const spec of TASKS) {
      assert(byStatus.get(spec.title) === spec.target.status,
        `${spec.title} 状态应为 ${spec.target.status}，实际 ${byStatus.get(spec.title)}`);
    }
    return mine.map((t) => ({ title: t.title, status: t.status, goal_id: t.goal_id }));
  });

  await checks.check('群聊：8–12 条消息，员工与老板都有发言', async () => {
    const messages = await api.platform('messages', { group_id: state.group_id, limit: '200' });
    const count = messages.items.length;
    assert(count >= 8 && count <= 12, `群聊消息应在 8–12 条，实际 ${count}`);
    const owner = messages.items.filter((m) => !m.from_agent_id).length;
    const agent = count - owner;
    assert(owner >= 1, '群聊里没有老板发言');
    assert(agent >= 1, '群聊里没有员工发言（员工发言必须有 from_agent_id）');
    return { group_id: state.group_id, count, from_owner: owner, from_agent: agent };
  });

  await checks.check('群聊：3 名员工各自 ≥2 条，且都有回复老板的消息', async () => {
    const messages = await api.platform('messages', { group_id: state.group_id, limit: '200' });
    const agentIds = new Map(state.members.map((m) => [m.agent_id, m.name]));
    const authorOf = new Map(messages.items.map((m) => [m.id, m.from_agent_id ?? null]));
    const perAgent = new Map();
    const replies = new Map();
    for (const message of messages.items) {
      if (!message.from_agent_id) continue;
      const name = agentIds.get(message.from_agent_id) ?? message.from_agent_id;
      perAgent.set(name, (perAgent.get(name) ?? 0) + 1);
      // 「回复老板」要真的是回复老板：reply_to 指向的消息必须没有 from_agent_id。
      if (message.reply_to && authorOf.get(message.reply_to) === null) {
        replies.set(name, (replies.get(name) ?? 0) + 1);
      }
    }
    for (const member of state.members) {
      const count = perAgent.get(member.name) ?? 0;
      assert(count >= 2, `员工「${member.name}」只在群里发了 ${count} 条（至少 2 条）`);
      assert((replies.get(member.name) ?? 0) >= 1, `员工「${member.name}」没有一条回复老板的消息`);
    }
    return { per_agent: [...perAgent], replies_to_owner: [...replies] };
  });

  await checks.check('记忆：至少 4 条客户/经验类记忆', async () => {
    const memories = await api.scoped('/api/memory', { session_id: state.chains[0].session_id });
    const keys = new Set(memories.memories.map((m) => m.key));
    for (const memory of MEMORIES) assert(keys.has(memory.key), `缺少记忆 ${memory.key}`);
    return { total: memories.memories.length, seeded: MEMORIES.map((m) => m.key) };
  });

  await checks.check('审批：至少 1 条 pending', async () => {
    const approvals = await api.platform('approvals', { status: 'pending', limit: '200' });
    assert(approvals.items.length >= 1, '没有待审批记录');
    return approvals.items.map((a) => ({ id: a.id, action: a.action, summary: a.summary }));
  });

  await checks.check('摘要：dataRoot/seed-demo.json 可复现清单可读', async () => {
    const file = path.join(state.dataRoot, 'seed-demo.json');
    assert(fs.existsSync(file), `没有写出 ${file}`);
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert(payload.schema === 'opc-demo-seed-v1', `schema 不对：${payload.schema}`);
    assert(payload.tenant_id === api.tenantId, `tenant_id 不对：${payload.tenant_id}`);
    assert(payload.chains.length === 2, `chains 数量不对：${payload.chains.length}`);
    for (const chain of payload.chains) {
      assert(chain.session_id, '摘要里缺 session_id');
      assert(chain.plan_path, '摘要里缺 plan_path');
      assert(chain.artifact_files.length > 0, '摘要里缺产物路径');
      assert(chain.reviews.length > 0 && chain.reviews[0].review_path, '摘要里缺复核路径');
    }
    return { file, counts: payload.counts };
  });

  await checks.check('幂等：同一租户再跑一遍不新增会话/任务/消息/记忆/插件', async () => {
    const grown = [];
    for (const key of ['session_ids', 'task_ids', 'message_ids', 'memory_keys', 'plugin_ids']) {
      const before = new Set(midSnapshot[key]);
      const added = afterSnapshot[key].filter((v) => !before.has(v));
      if (added.length) grown.push(`${key}+${added.length}`);
    }
    assert(grown.length === 0, `第二次“先查后建”产生了新数据：${grown.join(', ')}`);
    return {
      counts: {
        sessions: afterSnapshot.session_ids.length,
        tasks: afterSnapshot.task_ids.length,
        messages: afterSnapshot.message_ids.length,
        memories: afterSnapshot.memory_keys.length,
        plugins: afterSnapshot.plugin_ids.length,
      },
    };
  });

  await checks.check('清理：--reset 后旧数据不再存在', async () => {
    if (!state.resetInfo) return { skipped: '本次未使用 --reset' };
    const sessions = await api.scoped('/api/sessions');
    const ids = new Set(sessions.sessions.map((s) => s.session_id));
    const survivors = state.resetInfo.sessionIds.filter((id) => ids.has(id));
    assert(survivors.length === 0, `reset 后仍有旧 session：${survivors.join(', ')}`);
    return { removed_rows: state.resetInfo.rows, removed_sessions: state.resetInfo.sessionIds.length };
  });

  return checks.list;
}

function printChecklist({ api, state }) {
  const t = encodeURIComponent(api.tenantId);
  const lines = [];
  const chainUrl = (chain) => `session_id=${chain.session_id}&tenant_id=${t}`;
  lines.push('# 可直接贴给前端的清单（tenant_id=' + api.tenantId + '）');
  lines.push(`GET /api/health`);
  lines.push(`GET /api/sessions?tenant_id=${t}`);
  for (const chain of state.chains) {
    lines.push(`GET /api/events?${chainUrl(chain)}`);
    lines.push(`GET /api/artifacts?${chainUrl(chain)}`);
    lines.push(`GET /api/reviews?${chainUrl(chain)}`);
    lines.push(`GET /api/audit?${chainUrl(chain)}`);
    lines.push(`GET /api/agent-messages?${chainUrl(chain)}`);
    lines.push(`GET /api/agent-sessions?${chainUrl(chain)}`);
    lines.push(`GET /api/traces?${chainUrl(chain)}`);
  }
  lines.push(`GET /api/memory?session_id=${state.chains[0].session_id}&tenant_id=${t}`);
  lines.push(`GET /api/platform/tasks?tenant_id=${t}`);
  lines.push(`GET /api/platform/goals?tenant_id=${t}`);
  lines.push(`GET /api/platform/agents?tenant_id=${t}`);
  lines.push(`GET /api/platform/groups?tenant_id=${t}`);
  lines.push(`GET /api/platform/messages?group_id=${state.group_id}&tenant_id=${t}`);
  lines.push(`GET /api/platform/approvals?status=pending&tenant_id=${t}`);
  lines.push(`GET /api/platform/plugins?tenant_id=${t}`);
  return lines.join('\n');
}

/* ---------------------------------- 主流程 ---------------------------------- */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); return; }

  const api = createClient(args.baseUrl, args.tenant);

  const health = await api.get('/api/health');
  if (!health?.ok) throw new Error(`E_SEED_BACKEND_UNHEALTHY: ${args.baseUrl} 不是健康的 opc-agent 后端`);

  let resetInfo = null;
  if (args.reset) {
    if (!/^demo/i.test(args.tenant) && !args.forceReset) {
      throw new Error(`E_SEED_RESET_GUARD: 租户 ${args.tenant} 不以 demo 开头，拒绝清理；确认无误请加 --force-reset`);
    }
    resetInfo = resetTenant({ dataRoot: health.data_root, tenantId: args.tenant });
    removeTenantFiles({ dataRoot: health.data_root, tenantId: args.tenant, sessionIds: resetInfo.sessionIds });
    // 摘要文件在 dataRoot 根上（不在租户目录里）：只在这个租户被清时一并删除。
    fs.rmSync(path.join(health.data_root, 'seed-demo.json'), { force: true });
    console.log(`[seed] --reset 已清理 ${args.tenant}：${resetInfo.rows.reduce((n, r) => n + r.changes, 0)} 行 / ${resetInfo.sessionIds.length} 个 session`);
  }

  const owner = await ownerConsole(api);
  // 员工身份发言要加载后端工具层（HTTP 没有 Agent 身份入口），见 openAgentChannel。
  const agentChannel = await openAgentChannel({ dataRoot: health.data_root, tenantId: args.tenant });
  closeAgentChannel = () => agentChannel.close();

  // 一次完整的“先查后建”：
  // 有清单就只补缺，没有就新建；两条业务链一旦灌过就只回读，不再重跑。
  async function seedPass() {
    // 1. 组织：部门群 + 3 个成员（部门的持久清单写在群规则 rules.demo_seed 里）
    const groups = await api.platform('groups', { limit: '200' });
    const existingGroup = groups.items.find((g) => g.name === GROUP_NAME && g.kind === 'department');
    const prevManifest = existingGroup ? await readManifest(api, existingGroup.id) : null;
    const manifest = {
      version: 1,
      tenant_id: args.tenant,
      chains: prevManifest?.chains ?? {},
      group_id: existingGroup?.id ?? null,
      created_at: prevManifest?.created_at ?? new Date().toISOString(),
    };

    const org = await ensureGroupAndAgents({ api, manifest });
    manifest.group_id = org.group.id;

    // 2. 目标 + 3 个任务
    const goalId = await ensureGoal(api);
    const tasks = await ensureTasks({ api, goalId, members: org.members });
    manifest.goal_id = goalId;

    // 3. 两条业务链（清单里有 session 且还活着 → 只回读）
    const chains = [];
    for (const spec of CHAINS) {
      const known = manifest.chains[spec.key];
      if (known?.session_id) {
        const alive = await api.scoped(`/api/sessions/${encodeURIComponent(known.session_id)}`)
          .then(() => true).catch(() => false);
        if (alive) {
          chains.push(await readChain({ api, spec, sessionId: known.session_id }));
          continue;
        }
      }
      const chain = await ensureChain({ api, spec });
      chains.push(chain);
      manifest.chains[spec.key] = { session_id: chain.session_id, client: spec.client, channel: spec.channel };
    }
    await api.invoke('group_update', {
      group_id: org.group.id,
      rules: { description: GROUP_DESCRIPTION, [MANIFEST_KEY]: manifest },
    });

    // 4. 员工发言授权 + 群聊 12 条（老板走 HTTP、员工走 Agent 身份 group_send）
    const grants = await ensureAgentGrants({ api, members: org.members });
    const messages = await ensureGroupMessages({
      api, agentChannel, members: org.members, groupId: org.group.id, ownerSessionId: owner.session_id,
    });

    // 5. 记忆 4 条（同 key 同值不重写，不制造无意义的版本号）
    const memories = await ensureMemories({ api, sessionId: owner.session_id });

    // 6. 待审批：插件安装（approval 行由 plugin_install 真实登记）
    const plugin = await ensurePendingApproval(api);

    return { chains, org, goalId, tasks, grants, messages, memories, plugin, prevManifest };
  }

  const pass = await seedPass();
  // 幂等自检：同一次运行里把整套“先查后建”再跑一遍，行数/ID 不得增长。
  const midSnapshot = await snapshot(api);
  await seedPass();
  const afterSnapshot = await snapshot(api);

  const state = {
    chains: pass.chains,
    group_id: pass.org.group.id,
    members: pass.org.members,
    resetInfo,
    tasks: pass.tasks,
    messages_sent: pass.messages.sent,
    memories: pass.memories,
    plugin: pass.plugin,
    dataRoot: health.data_root,
  };

  const models = [...new Set(state.chains.flatMap((c) => c.audit.map((a) => a.model)).filter(Boolean))];
  const notes = [];
  if (models.some((m) => String(m).startsWith('fake-model'))) {
    notes.push('后端当前是 fake-model：产物由确定性模板生成（见 sessions[].artifact_files[].preview），不是真实文案。'
      + '要拿到可直接对外发布的详情页文案，用 OPC_MODEL_* 配真模型后加 --reset 重灌一次。');
  }
  notes.push('群聊里 5 条是老板（HTTP 入口，from_user_id=owner），7 条是员工（Agent 身份 group_send，'
    + '需真实 tool_grants 授权）：HTTP 没有任何 Agent 身份入口，员工发言走统一执行器并在本进程内完成，'
    + '落的是同一张 messages 表、同一批 audit_log 与 platform_events。');
  notes.push('departments 表目前没有 HTTP 写入路径（create_department 不在 /api/tools/invoke 白名单里），'
    + '本脚本用 kind=department 的群组「内容交付部」承载部门语义，群成员即 3 名员工。');

  const summary = {
    ok: false,
    mode: args.reset ? 'reset+seed' : pass.prevManifest ? 'reused' : 'created',
    base_url: args.baseUrl,
    tenant_id: args.tenant,
    data_root: health.data_root,
    owner_console_session: owner.session_id,
    sessions: pass.chains.map((c) => ({
      chain: c.key,
      session_id: c.session_id,
      client: c.client,
      channel: c.channel,
      status: c.status,
      events: c.event_kinds,
      plan_path: c.plan_path,
      dispatch: c.dispatch,
      artifact_files: c.artifact_files,
      reviews: c.reviews,
      checkpoints: c.checkpoints,
      audit: c.audit,
      agent_messages: c.agent_messages,
    })),
    org: {
      group_id: pass.org.group.id,
      group_name: GROUP_NAME,
      members: pass.org.members,
    },
    messages: {
      group_id: pass.org.group.id,
      sent_this_run: pass.messages.sent,
      by_sender: pass.messages.by_sender,
    },
    grants: pass.grants,
    goal: { goal_id: pass.goalId, ...GOAL },
    models,
    tasks: pass.tasks.map((t) => ({ task_id: t.task_id, key: t.key, title: t.title, status: t.status })),
    memories: pass.memories,
    approvals: [{
      kind: 'plugin.install', plugin_id: pass.plugin.plugin_id, approval_id: pass.plugin.approval_id,
      install_status: pass.plugin.install_status,
    }],
    checks: [],
    notes,
  };

  // 可复现摘要先落盘（自检会读它），再跑自检把结论并进同一份 JSON。
  const reproducible = await writeReproducibleSummary({ dataRoot: health.data_root, api, state, summary });

  const checks = await runChecks({ api, state, midSnapshot, afterSnapshot });
  const failed = checks.filter((c) => !c.ok);
  summary.ok = failed.length === 0;
  summary.checks = checks;
  summary.seed_demo_json = reproducible;

  console.log(JSON.stringify(summary, null, 2));
  console.log(`\n${printChecklist({ api, state })}\n`);

  if (reproducible.path) console.log(`可复现摘要：${reproducible.path}`);
  if (!failed.length) {
    console.log(`[seed] OK：${checks.length} 条自检全部通过（tenant=${args.tenant}，mode=${summary.mode}）`);
  }
  return failed;
}

/** dataRoot/seed-demo.json：一次灌入的完整“怎么复现”清单（session/产物路径 + 各项计数）。 */
async function writeReproducibleSummary({ dataRoot, api, state, summary }) {
  const counts = {
    sessions: (await api.scoped('/api/sessions')).sessions.length,
    tasks: (await api.platform('tasks', { limit: '200' })).total,
    goals: (await api.platform('goals', { limit: '200' })).total,
    agents: (await api.platform('agents', { limit: '200' })).total,
    groups: (await api.platform('groups', { limit: '200' })).total,
    messages: (await api.platform('messages', { group_id: state.group_id, limit: '200' })).total,
    memories: (await api.scoped('/api/memory', { session_id: state.chains[0].session_id })).memories.length,
    pending_approvals: (await api.platform('approvals', { status: 'pending', limit: '200' })).total,
    plugins: (await api.platform('plugins', { limit: '200' })).total,
  };
  const payload = {
    schema: 'opc-demo-seed-v1',
    generated_at: new Date().toISOString(),
    seed_mode: summary.mode,
    base_url: summary.base_url,
    tenant_id: summary.tenant_id,
    data_root: summary.data_root,
    models: summary.models,
    owner_console_session: summary.owner_console_session,
    counts,
    chains: summary.sessions.map((c) => ({
      chain: c.chain,
      session_id: c.session_id,
      client: c.client,
      channel: c.channel,
      status: c.status,
      plan_path: c.plan_path,
      artifact_files: c.artifact_files.map((f) => ({ path: f.path, bytes: f.bytes, missing: f.missing })),
      reviews: c.reviews.map((r) => ({
        item_key: r.item_key, status: r.status, artifact_path: r.artifact_path, review_path: r.review_path,
      })),
    })),
    group: { group_id: summary.org.group_id, name: summary.org.group_name, members: summary.org.members },
    messages: summary.messages,
    goal: summary.goal,
    tasks: summary.tasks,
    memories: summary.memories,
    approvals: summary.approvals,
    grants: summary.grants,
    queries: printChecklist({ api, state }).split('\n').filter((line) => line.startsWith('GET ')),
    notes: summary.notes,
  };
  const file = path.join(dataRoot, 'seed-demo.json');
  try {
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    return { path: file, counts };
  } catch (err) {
    // 远端后端 / 只读 dataRoot：不阻塞灌入，但要说清没写成。
    return { path: null, counts, warning: err instanceof Error ? err.message : String(err) };
  }
}

let closeAgentChannel = null;

main()
  .then((failed) => {
    if (closeAgentChannel) closeAgentChannel();
    if (failed.length) {
      console.error(`[seed] FAIL：${failed.length} 条自检未通过`);
      process.exit(1);
    }
  })
  .catch((err) => {
    if (closeAgentChannel) closeAgentChannel();
    console.error('[seed] 失败:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
