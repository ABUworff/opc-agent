/* 真实通用 Agent 工作台（Task 11）：独立模块，不依赖演示数据。
 *
 * 约定：
 *  - 所有写操作只走平台 API（/api/platform/**），不再向 /api/tools/invoke 传伪 session。
 *  - 每个资源独立 catch：某个资源失败时保留上一次成功的数据并单独报错，绝不让整页变成空列表。
 *  - 不使用 window.prompt（Electron 45 已移除）：所有输入都是卡片/组织页内联表单。
 *  - 所有插值统一走 esc()，不引入框架或构建步骤。
 */
(function () {
  'use strict';
  var root = document.getElementById('opc-platform');
  if (!root || !window.opc || typeof window.opc.platform !== 'function') return;

  var TENANT = localStorage.getItem('opc-live-tenant') || 'local';
  var POLL_MS = 15000;           // 兜底轮询（SSE 之外的保险）
  var EVENT_DEBOUNCE_MS = 350;   // SSE 事件合并刷新
  var SWARM_MAX_AGENTS = 8;      // 与后端 HARD_LIMITS.maxSwarmAgents 对齐，仅用于表单提示
  var LIST_LIMIT = 200;

  var TABS = [
    ['chat', '沟通'], ['tasks', '任务'], ['goals', '目标/计划'], ['approvals', '审批'],
    ['swarms', 'Swarm'], ['ext', '扩展'], ['org', '组织'], ['tools', '工具']
  ];

  /* 只读资源：key 与 state 字段同名，path 为平台列表接口。 */
  var RESOURCES = [
    { key: 'agents', label: '员工', path: '/api/platform/agents' },
    { key: 'groups', label: '群组', path: '/api/platform/groups' },
    { key: 'tasks', label: '任务', path: '/api/platform/tasks' },
    { key: 'goals', label: '目标', path: '/api/platform/goals' },
    { key: 'plans', label: '计划', path: '/api/platform/plans' },
    { key: 'planSteps', label: '计划步骤', path: '/api/platform/plan_steps' },
    { key: 'approvals', label: '审批', path: '/api/platform/approvals?status=pending' },
    { key: 'swarms', label: 'Swarm 小队', path: '/api/platform/swarms' },
    { key: 'swarmMembers', label: 'Swarm 成员', path: '/api/platform/swarm_members' },
    { key: 'skills', label: '技能', path: '/api/platform/skills' },
    { key: 'plugins', label: '插件', path: '/api/platform/plugins' },
    { key: 'runs', label: 'Agent 运行', path: '/api/platform/agent_runs' },
    { key: 'grants', label: '工具授权', path: '/api/platform/tool_grants' }
  ];

  var state = {
    tab: 'chat',
    agents: [], groups: [], tasks: [], goals: [], plans: [], planSteps: [], approvals: [],
    swarms: [], swarmMembers: [], skills: [], plugins: [], runs: [], grants: [], tools: [],
    messages: [],
    loads: {},           // key -> { label, status:'ok'|'empty'|'offline'|'denied'|'limit'|'error', code, message }
    expanded: {},        // ui 展开态：'task:<id>' / 'grant:<id>' / 'swarm:<id>'
    errorSig: '', errorDismissed: false,
    selectedGroup: '', selectedSwarm: '',
    live: { status: 'connecting', attempt: 0, nextInMs: 0 },
    lastRefreshAt: '', afterId: 0,
    refreshing: null, eventTimer: null, streamBound: false, pollTimer: null,
    scroll: {},
    /* CU：状态一律以后端 GET /api/platform/cu/status 为准（本地内存只做请求参数与展示缓存）。 */
    cu: {
      session_id: '', permission: 'manual', stopped: false, adapter: '',
      message: '', load: null, syncedAt: ''
    }
  };

  /* ---------------- 基础工具 ---------------- */
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(v, dflt) {
    var n = Number(v);
    return Number.isFinite(n) ? n : (dflt == null ? 0 : dflt);
  }
  /** class 名只留安全字符：状态值来自后端，拼进 class 前仍需过滤。 */
  function cls(v) { return String(v == null ? '' : v).replace(/[^a-z0-9_-]/gi, ''); }
  function stamp(iso) {
    var s = String(iso == null ? '' : iso);
    return s ? s.slice(5, 16).replace('T', ' ') : '—';
  }
  function nowClock() {
    var d = new Date();
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
  }
  function liveSessionId() {
    try { return localStorage.getItem('opc-live-session') || ''; } catch (e) { return ''; }
  }
  function api(pathname, init) {
    var sep = pathname.indexOf('?') >= 0 ? '&' : '?';
    return window.opc.platform(pathname + sep + 'tenant_id=' + encodeURIComponent(TENANT), init);
  }
  function listPath(base) { return base + (base.indexOf('?') >= 0 ? '&' : '?') + 'limit=' + LIST_LIMIT; }

  function errorCode(e) {
    if (!e) return '';
    if (e.code) return String(e.code);
    var m = /(E_[A-Z0-9_]+)/.exec(String(e.message || e));
    return m ? m[1] : '';
  }
  function errorKind(e) {
    var code = errorCode(e);
    if (/^E_BRIDGE_(UNREACHABLE|TIMEOUT)$/.test(code)) return 'offline';
    if (/PERMISSION|FORBIDDEN|DENIED|UNAUTHORIZED/.test(code)) return 'denied';
    if (/LIMIT|QUOTA|BUDGET|RATE_LIMIT/.test(code)) return 'limit';
    return 'error';
  }
  function describeError(e) {
    return { kind: errorKind(e), code: errorCode(e), message: String((e && e.message) || e || '未知错误') };
  }
  var KIND_TEXT = { offline: '连接失败', denied: '无权限', limit: '超出限额', error: '加载失败' };

  /** 写操作统一入口：先按契约发 {input:{...}}；后端对 id 动作端点若按扁平入参校验，用扁平体重试一次（动作幂等）。 */
  async function postWithInput(pathname, input) {
    var inner = input || {};
    try {
      return await api(pathname, { method: 'POST', body: { input: inner } });
    } catch (e) {
      if (!/E_(SCHEMA_INVALID|INVALID_INPUT|TOOL_INPUT_INVALID)/.test(errorCode(e))) throw e;
      return api(pathname, { method: 'POST', body: inner });
    }
  }

  function toast(text, bad) {
    var el = root.querySelector('.opcp-toast');
    if (!el) return;
    el.textContent = String(text == null ? '' : text);
    el.classList.toggle('bad', !!bad);
    el.classList.add('on');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () { el.classList.remove('on'); }, 3600);
  }
  function toastError(e) {
    var info = describeError(e);
    var prefix = info.kind !== 'error' && KIND_TEXT[info.kind] ? KIND_TEXT[info.kind] + '：' : '';
    toast(prefix + info.message, true);
  }
  async function guard(btn, fn) {
    if (btn) {
      if (btn.dataset.busy === '1') return undefined;
      btn.dataset.busy = '1';
      btn.disabled = true;
    }
    try { return await fn(); } finally {
      if (btn) { btn.dataset.busy = ''; btn.disabled = false; }
    }
  }

  /* ---------------- 加载态 ---------------- */
  function setLoad(key, label, status, extra) {
    state.loads[key] = {
      label: label, status: status,
      code: (extra && extra.code) || '', message: (extra && extra.message) || ''
    };
  }
  function loadInfo(key) { return state.loads[key] || null; }
  function loadFailed(key) {
    var info = loadInfo(key);
    return !!info && ['offline', 'denied', 'limit', 'error'].indexOf(info.status) >= 0;
  }
  /** 空态与错误态必须能区分：失败时把错误码/消息带进空态文案。 */
  function loadHint(key, fallback) {
    var info = loadInfo(key);
    if (!info) return fallback;
    if (!loadFailed(key)) return fallback;
    var code = info.code && info.message.indexOf(info.code) < 0 ? info.code + ' ' : '';
    return (info.label || key) + ' ' + (KIND_TEXT[info.status] || '加载失败') + '：' + code + info.message;
  }
  function failures() {
    var out = [];
    Object.keys(state.loads).forEach(function (key) {
      var info = state.loads[key];
      if (!info || !loadFailed(key)) return;
      out.push({ key: key, label: info.label || key, kind: info.status, code: info.code, message: info.message });
    });
    return out;
  }

  /* ---------------- 数据加载 ---------------- */
  async function loadOne(res) {
    try {
      var payload = await api(listPath(res.path));
      var items = payload && Array.isArray(payload.items) ? payload.items : [];
      state[res.key] = items;
      setLoad(res.key, res.label, items.length ? 'ok' : 'empty');
      return 'ok';
    } catch (e) {
      // 失败时保留上一次成功的数据。
      var info = describeError(e);
      setLoad(res.key, res.label, info.kind, info);
      return info.kind;
    }
  }
  async function loadTools() {
    try {
      var payload = await api('/api/platform/tools');
      var items = payload && Array.isArray(payload.tools) ? payload.tools : [];
      state.tools = items;
      setLoad('tools', '工具目录', items.length ? 'ok' : 'empty');
      return 'ok';
    } catch (e) {
      var info = describeError(e);
      setLoad('tools', '工具目录', info.kind, info);
      return info.kind;
    }
  }
  async function loadMessages() {
    if (!state.selectedGroup) { state.messages = []; setLoad('messages', '群消息', 'empty'); return 'empty'; }
    try {
      var payload = await api('/api/platform/messages?group_id=' + encodeURIComponent(state.selectedGroup) + '&limit=100');
      state.messages = payload && Array.isArray(payload.items) ? payload.items : [];
      setLoad('messages', '群消息', state.messages.length ? 'ok' : 'empty');
      return 'ok';
    } catch (e) {
      var info = describeError(e);
      setLoad('messages', '群消息', info.kind, info);
      return info.kind;
    }
  }

  async function runRefresh() {
    var results = await Promise.all(RESOURCES.map(loadOne));
    results.push(await loadTools());
    if (!state.selectedGroup && state.groups.length) state.selectedGroup = state.groups[0].id;
    results.push(await loadMessages());
    if (!state.selectedSwarm && state.swarms.length) state.selectedSwarm = state.swarms[0].id;
    // CU 不是列表资源：单独读一次服务端状态，急停/权限的真实值以此为准。
    results.push(await loadCuStatus());
    state.lastRefreshAt = nowClock();
    var offline = results.filter(function (k) { return k === 'offline'; }).length;
    if (offline > 0) state.live = { status: 'down', attempt: state.live.attempt, nextInMs: 0 };
  }

  /** 单飞刷新：手动刷新与 15s 轮询不会并发。 */
  function refresh(opts) {
    if (state.refreshing) return state.refreshing;
    var silent = !!(opts && opts.silent);
    var task = runRefresh().then(function () {
      state.refreshing = null;
      finishPaint(silent);
    }, function (e) {
      state.refreshing = null;
      setLoad('__page', '工作台', describeError(e).kind, describeError(e));
      finishPaint(silent);
    });
    state.refreshing = task;
    return task;
  }
  function refreshQuiet() { return refresh({ silent: true }); }
  function finishPaint() { render(); }

  /* ---------------- 渲染骨架 ---------------- */
  function liveClass() {
    if (state.live.status === 'streaming') return 'on';
    if (state.live.status === 'down') return 'down';
    return 'wait';
  }
  function liveText() {
    if (state.live.status === 'streaming') return '实时';
    if (state.live.status === 'reconnecting') {
      var secs = Math.max(1, Math.round(num(state.live.nextInMs, 1000) / 1000));
      return '重连中 ' + secs + 's';
    }
    if (state.live.status === 'down') return '离线';
    return '连接中';
  }
  function errorBar() {
    var fails = failures();
    var sig = fails.map(function (f) { return f.key + ':' + f.kind; }).join('|');
    if (sig !== state.errorSig) { state.errorSig = sig; state.errorDismissed = false; }
    if (!fails.length || state.errorDismissed) return '';
    var lines = fails.map(function (f) {
      var code = f.code && f.message.indexOf(f.code) < 0 ? f.code + ' ' : '';
      return '<li><b>' + esc(f.label) + '</b> ' + esc(KIND_TEXT[f.kind] || '加载失败') + '：' + esc(code + f.message) + '</li>';
    }).join('');
    return '<div class="opcp-error" role="alert"><div><b>' + fails.length + ' 个资源未能加载</b><ul>' + lines + '</ul></div>' +
      '<span class="opcp-error-acts"><button type="button" data-act="retry">重试</button>' +
      '<button type="button" data-act="dismiss-error" title="关闭错误提示">×</button></span></div>';
  }
  function syncText() { return state.lastRefreshAt ? '刷新于 ' + state.lastRefreshAt : '尚未刷新'; }
  function shell(content) {
    var tabs = TABS.map(function (t) {
      var badge = t[0] === 'approvals'
        ? '<i' + (state.approvals.length ? '' : ' hidden') + '>' + state.approvals.length + '</i>' : '';
      return '<button type="button" data-act="tab" data-tab="' + esc(t[0]) + '" class="' + (state.tab === t[0] ? 'on' : '') + '">' +
        esc(t[1]) + badge + '</button>';
    }).join('');
    root.innerHTML =
      '<div class="opcp-head">' +
        '<div class="opcp-title"><b>公司运行台</b><span class="opcp-tenant">' + esc(TENANT) + '</span></div>' +
        '<div class="opcp-meta">' +
          '<i class="opcp-conn ' + cls(liveClass()) + '" title="平台事件流（SSE）连接状态">' + esc(liveText()) + '</i>' +
          '<span class="opcp-sync" title="最近一次数据刷新时间">' + esc(syncText()) + '</span>' +
        '</div>' +
        '<button type="button" class="opcp-refresh" data-act="refresh" title="刷新全部数据" aria-label="刷新全部数据">↻<span>刷新</span></button>' +
      '</div>' +
      '<div class="opcp-tabs" role="tablist">' + tabs + '</div>' +
      errorBar() +
      '<div class="opcp-body">' + content + '</div>' +
      '<div class="opcp-toast" role="status" aria-live="polite"></div>';
  }

  /* ---- 渲染前后的界面状态保全 ----
   * render() 是全量重建 innerHTML，所以「正在输入的内容」「展开的 details」「滚动位置」
   * 必须在重建前捕获、重建后复原；否则 15s 轮询与 SSE 事件刷新会把用户填了一半的表单清空。
   * 定位键只依赖稳定标识（祖先 data-task/data-agent/data-skill/data-plugin/data-approval/
   * data-form 等 + 控件自身 name/data-bind/data-draft），与节点顺序无关。 */
  var FIELD_SEL = '.opcp input, .opcp select, .opcp textarea';
  var KEY_ATTRS = ['form', 'task', 'agent', 'skill', 'plugin', 'approval', 'swarm', 'plan', 'draft', 'details'];

  function ownKey(el) {
    return el.getAttribute('name') || el.getAttribute('data-bind') || el.getAttribute('data-draft') ||
      el.getAttribute('data-act') || el.id || el.type || el.tagName.toLowerCase();
  }
  function fieldKey(el) {
    var parts = [];
    var node = el;
    while (node && node !== root && node.getAttribute) {
      var attrs = node.attributes || [];
      for (var i = 0; i < attrs.length; i++) {
        var name = attrs[i].name;
        if (name.indexOf('data-') !== 0) continue;
        if (KEY_ATTRS.indexOf(name.slice(5)) < 0) continue;
        parts.push(name + '=' + attrs[i].value);
      }
      node = node.parentElement;
    }
    return parts.join('/') + '|' + el.tagName.toLowerCase() + ':' + ownKey(el);
  }
  function captureFields() {
    var out = [];
    var active = document.activeElement;
    var nodes = root.querySelectorAll(FIELD_SEL);
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var numeric = n.type === 'number' || n.type === 'range';
      out.push({
        key: fieldKey(n), value: numeric ? n.value : String(n.value == null ? '' : n.value),
        checked: !!n.checked, focused: n === active,
        start: typeof n.selectionStart === 'number' ? n.selectionStart : null,
        end: typeof n.selectionEnd === 'number' ? n.selectionEnd : null
      });
    }
    return out;
  }
  function findField(key) {
    var nodes = root.querySelectorAll(FIELD_SEL);
    for (var i = 0; i < nodes.length; i++) {
      if (fieldKey(nodes[i]) === key) return nodes[i];
    }
    return null;
  }
  function restoreFields(list) {
    (list || []).forEach(function (d) {
      var node = findField(d.key);
      if (!node) return;
      if (node.type === 'checkbox' || node.type === 'radio') node.checked = !!d.checked;
      else if (d.value !== node.value) node.value = d.value;
      if (!d.focused) return;
      try {
        node.focus({ preventScroll: true });
        if (d.start !== null && d.end !== null && typeof node.setSelectionRange === 'function') {
          node.setSelectionRange(d.start, d.end);
        }
      } catch (e) { /* input[type=number] 等不支持选区时忽略 */ }
    });
  }
  /** 旧接口保留：完成/授权表单仍按 data-draft 定位。 */
  function findDraft(key) {
    var nodes = root.querySelectorAll('[data-draft]');
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute('data-draft') === key) return nodes[i];
    }
    return null;
  }
  function detailsKey(d) {
    var id = d.getAttribute('data-plan') || d.getAttribute('data-details') || '';
    return id ? 'details:' + id : '';
  }
  function captureDetails() {
    var out = [];
    var nodes = root.querySelectorAll('.opcp details');
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].open) out.push(detailsKey(nodes[i]) || 'details:#' + i);
    }
    return out;
  }
  function restoreDetails(list) {
    var open = {};
    (list || []).forEach(function (k) { open[k] = true; });
    var nodes = root.querySelectorAll('.opcp details');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].open = !!open[detailsKey(nodes[i]) || 'details:#' + i];
    }
  }
  function render() {
    var fields = captureFields();
    var openDetails = captureDetails();
    var body = root.querySelector('.opcp-body');
    if (body) state.scroll[state.tab] = body.scrollTop;
    var tabBar = root.querySelector('.opcp-tabs');
    var tabScroll = tabBar ? tabBar.scrollLeft : 0;
    var msgs = root.querySelector('.opcp-msgs');
    var atBottom = msgs ? (msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 24) : true;
    shell(viewHtml());
    restoreDetails(openDetails);
    restoreFields(fields);
    var next = root.querySelector('.opcp-body');
    if (next) next.scrollTop = state.scroll[state.tab] || 0;
    var nextTabs = root.querySelector('.opcp-tabs');
    if (nextTabs && tabScroll) nextTabs.scrollLeft = tabScroll;
    var nextMsgs = root.querySelector('.opcp-msgs');
    if (nextMsgs && atBottom) nextMsgs.scrollTop = nextMsgs.scrollHeight;
  }
  function paintStatus() {
    var conn = root.querySelector('.opcp-conn');
    if (conn) { conn.className = 'opcp-conn ' + cls(liveClass()); conn.textContent = liveText(); }
    var sync = root.querySelector('.opcp-sync');
    if (sync) sync.textContent = syncText();
    var badge = root.querySelector('.opcp-tabs [data-tab="approvals"] i');
    if (badge) { badge.textContent = String(state.approvals.length); badge.hidden = !state.approvals.length; }
  }
  function viewHtml() {
    if (state.tab === 'tasks') return tasksView();
    if (state.tab === 'goals') return goalsView();
    if (state.tab === 'approvals') return approvalsView();
    if (state.tab === 'swarms') return swarmsView();
    if (state.tab === 'ext') return extView();
    if (state.tab === 'org') return orgView();
    if (state.tab === 'tools') return toolsView();
    return chatView();
  }

  /* ---------------- 通用片段 ---------------- */
  function status(s) { return '<span class="opcp-status ' + cls(s) + '">' + esc(s || '—') + '</span>'; }
  function flag(on, label) {
    return '<span class="opcp-flag ' + (on ? 'on' : '') + '">' + esc(label) + (on ? ' ✓' : ' ✗') + '</span>';
  }
  function empty(title, detail) {
    return '<div class="opcp-empty"><b>' + esc(title) + '</b><span>' + esc(detail) + '</span></div>';
  }
  function agentName(id) {
    if (!id) return '老板';
    var hit = state.agents.filter(function (a) { return a.id === id; })[0];
    return hit ? hit.name : String(id);
  }
  function agentOptions(selected) {
    return state.agents.map(function (a) {
      return '<option value="' + esc(a.id) + '"' + (selected === a.id ? ' selected' : '') + '>' + esc(a.name) + '</option>';
    }).join('');
  }
  function listText(list) {
    if (Array.isArray(list)) return list.join('、');
    return String(list == null ? '' : list);
  }
  function isOpen(key) { return !!state.expanded[key]; }
  function setOpen(key, open) { if (open) state.expanded[key] = true; else delete state.expanded[key]; }

  /* ---------------- 沟通 ---------------- */
  function chatView() {
    var list = state.groups.map(function (g) {
      return '<button type="button" data-act="group" data-id="' + esc(g.id) + '" class="opcp-conv ' + (state.selectedGroup === g.id ? 'on' : '') + '">' +
        '<b># ' + esc(g.name) + '</b><span>' + esc(g.kind === 'department' ? '部门群' : '项目群') + '</span></button>';
    }).join('') || '<p class="opcp-mini-empty">' + esc(loadHint('groups', '还没有群')) + '</p>';
    var roster = state.agents.map(function (a) {
      return '<div class="opcp-person"><span class="opcp-avatar">' + esc(String(a.name || '?').slice(0, 1)) + '</span>' +
        '<div><b>' + esc(a.name) + '</b><span>' + esc(a.role) + ' · ' + esc(a.status) + '</span></div></div>';
    }).join('') || '<p class="opcp-mini-empty">' + esc(loadHint('agents', '还没有员工')) + '</p>';
    var msgs = state.messages.map(function (m) {
      return '<article class="opcp-msg"><header><b>' + esc(agentName(m.from_agent_id)) + '</b><time>' + esc(stamp(m.created_at)) + '</time></header>' +
        '<p>' + esc(m.body) + '</p></article>';
    }).join('') || '<p class="opcp-mini-empty">' + esc(loadHint('messages', '暂无消息：以老板身份发出的群消息会持久化在这里。')) + '</p>';
    var disabled = state.selectedGroup ? '' : ' disabled';
    return '<div class="opcp-chat"><aside><h3>群组</h3>' + list + '<h3>员工</h3>' + roster + '</aside>' +
      '<section class="opcp-thread"><div class="opcp-msgs">' + msgs + '</div>' +
      '<form data-form="group-send"><input name="body" maxlength="20000" placeholder="以老板身份发到当前群（owner 控制台）" required' + disabled + '>' +
      '<button type="submit" data-act="group-send"' + disabled + '>发送</button></form></section></div>';
  }

  /* ---------------- 任务 ---------------- */
  function tasksView() {
    var cols = [['todo', '待办'], ['doing', '进行中'], ['blocked', '阻塞'], ['done', '完成']];
    var create = '<div class="opcp-toolbar"><form data-form="task-create" class="opcp-form">' +
      '<input name="title" placeholder="新任务标题（必填）" maxlength="200" required>' +
      '<select name="assignee_agent_id"><option value="">未分配</option>' + agentOptions('') + '</select>' +
      '<select name="priority"><option value="normal">普通</option><option value="high">高</option>' +
      '<option value="urgent">紧急</option><option value="low">低</option></select>' +
      '<input name="acceptance" placeholder="验收标准（可选）" maxlength="2000">' +
      '<button type="submit" data-act="task-create">创建任务</button></form></div>';
    var board = '<div class="opcp-board">' + cols.map(function (c) {
      var items = state.tasks.filter(function (t) { return t.status === c[0]; });
      var inner = items.length ? items.map(taskCard).join('')
        : '<p class="opcp-mini-empty">' + esc(loadHint('tasks', '无任务')) + '</p>';
      return '<section><h3>' + esc(c[1]) + '<i>' + items.length + '</i></h3>' + inner + '</section>';
    }).join('') + '</div>';
    return create + board;
  }
  function taskCard(t) {
    var id = String(t.id);
    var editor = isOpen('task:' + id)
      ? '<div class="opcp-inline">' +
          '<textarea data-draft="task-result:' + esc(id) + '" rows="3" maxlength="4000" placeholder="验收结果（必填）：做了什么、怎么验证的"></textarea>' +
          '<div class="opcp-row"><button type="button" class="primary" data-act="task-complete" data-id="' + esc(id) + '">保存并完成</button>' +
          '<button type="button" data-act="task-close" data-id="' + esc(id) + '">取消</button></div>' +
        '</div>'
      : '';
    var footer = t.status === 'done'
      ? '<span class="opcp-hint">已完成 · ' + esc(stamp(t.completed_at || t.updated_at)) + '</span>'
      : '<button type="button" data-act="task-open" data-id="' + esc(id) + '">完成…</button>';
    return '<article class="opcp-card" data-task="' + esc(id) + '">' +
      '<div><b>' + esc(t.title) + '</b>' + status(t.priority) + '</div>' +
      '<p>' + esc(t.acceptance || t.description || '未填写验收标准') + '</p>' +
      '<footer><span>' + esc(agentName(t.assignee_agent_id)) + ' · ' + esc(stamp(t.updated_at)) + '</span>' + footer + '</footer>' +
      editor + '</article>';
  }
  async function completeTask(btn, id) {
    var card = btn.closest('[data-task]');
    var ta = card ? card.querySelector('[data-draft]') : null;
    var text = ta ? String(ta.value || '').trim() : '';
    if (!text) { toast('请先填写验收结果', true); if (ta) ta.focus(); return; }
    await guard(btn, async function () {
      await api('/api/platform/tasks/' + encodeURIComponent(id) + '/complete', {
        method: 'POST', body: { result: text, acceptance: text }
      });
      setOpen('task:' + id, false);
      toast('任务已完成');
      await refreshQuiet();
    });
  }

  /* ---------------- 目标 / 计划 ---------------- */
  function goalCard(g) {
    var progress = Math.max(0, Math.min(100, num(g.progress, 0)));
    return '<article class="opcp-card"><div><b>' + esc(g.title) + '</b>' + status(g.status) + '</div>' +
      '<p>' + esc(g.acceptance || g.description || '未填写验收标准') + '</p>' +
      '<div class="opcp-progress"><i style="width:' + progress + '%"></i></div>' +
      '<footer><span>' + esc(agentName(g.owner_agent_id)) + '</span><span>' + progress + '%</span></footer></article>';
  }
  function planBlock(p) {
    var steps = state.planSteps.filter(function (s) { return s.plan_id === p.id; });
    var rows = steps.map(function (s) {
      var deps = s.depends_on;
      if (typeof deps === 'string') {
        try { deps = JSON.parse(deps); } catch (e) { deps = []; }
      }
      if (!Array.isArray(deps)) deps = [];
      return '<li class="opcp-step"><div><b>' + esc(s.step_key) + ' · ' + esc(s.title) + '</b>' + status(s.status) + '</div>' +
        '<span class="opcp-hint">依赖：' + esc(deps.length ? deps.join('、') : '无') +
        ' · 验收：' + esc(s.acceptance || '未填写') +
        (s.task_id ? ' · 任务 ' + esc(s.task_id) : '') + '</span></li>';
    }).join('') || '<li class="opcp-mini-empty">该计划暂无步骤</li>';
    return '<details class="opcp-plan" data-plan="' + esc(p.id) + '"><summary><b>' + esc(p.title) + '</b>' + status(p.status) + '</summary>' +
      '<p class="opcp-hint">目标 ' + esc(p.goal_id || '未关联') + ' · ' + steps.length + ' 步 · 更新 ' + esc(stamp(p.updated_at)) + '</p>' +
      '<ul class="opcp-steps">' + rows + '</ul></details>';
  }
  function goalsView() {
    var goalList = state.goals.map(goalCard).join('') ||
      empty('还没有目标', loadHint('goals', '目标用于关联计划和任务，可由 Agent 通过 goal_create 建立。'));
    var planList = state.plans.map(planBlock).join('') ||
      empty('还没有计划', loadHint('plans', '计划与步骤由 plan_create / plan_step_add 建立，展开可看依赖与验收。'));
    return '<div class="opcp-split"><section><h3>目标<i>' + state.goals.length + '</i></h3>' + goalList + '</section>' +
      '<section><h3>计划与步骤<i>' + state.plans.length + '</i></h3>' + planList + '</section></div>';
  }

  /* ---------------- 审批 ---------------- */
  function approvalsView() {
    if (!state.approvals.length) {
      return empty('没有待处理审批', loadHint('approvals', '高风险命令、创建员工、安装插件等动作会在这里等待你的决定。'));
    }
    return state.approvals.map(function (a) {
      return '<article class="opcp-approval" data-approval="' + esc(a.id) + '">' +
        '<header><div><b>' + esc(a.action) + '</b><p>' + esc(a.summary) + '</p></div>' + status(a.risk) + '</header>' +
        '<dl><dt>申请人</dt><dd>' + esc(agentName(a.agent_id)) + '</dd>' +
        '<dt>状态</dt><dd>' + esc(a.status) + ' / ' + esc(a.execution_status) + '</dd>' +
        '<dt>申请时间</dt><dd>' + esc(stamp(a.requested_at)) + '</dd>' +
        '<dt>过期时间</dt><dd>' + esc(stamp(a.expires_at)) + '</dd>' +
        '<dt>审批 id</dt><dd>' + esc(a.id) + '</dd></dl>' +
        (a.status === 'pending'
          ? '<form data-form="decide" data-id="' + esc(a.id) + '">' +
            '<input name="reason" placeholder="决定理由（可选）" maxlength="2000">' +
            '<button type="submit" data-act="decide" data-decision="rejected" class="danger">拒绝</button>' +
            '<button type="submit" data-act="decide" data-decision="approved" class="primary">批准</button></form>'
          : '') +
        '</article>';
    }).join('');
  }

  /* ---------------- Swarm ---------------- */
  function swarmMembers(id) { return state.swarmMembers.filter(function (m) { return m.swarm_id === id; }); }
  function swarmCard(s) {
    var id = String(s.id);
    var members = swarmMembers(id);
    var terminal = ['completed', 'failed', 'canceled'].indexOf(String(s.status)) >= 0;
    var memberRows = members.map(function (m) {
      return '<li class="opcp-member"><div><b>' + esc(m.name) + '</b>' +
        '<span class="opcp-hint">' + esc(m.role) + ' · ' + esc(m.agent_id || '未绑定 Agent') + '</span></div>' + status(m.status) +
        (m.error ? '<p class="opcp-note bad">' + esc(m.error) + '</p>'
          : (m.result ? '<p>' + esc(String(m.result).slice(0, 400)) + '</p>' : '')) + '</li>';
    }).join('') || '<li class="opcp-mini-empty">' + esc(loadHint('swarmMembers', '暂无成员记录')) + '</li>';
    var result = s.result == null ? '' : String(typeof s.result === 'string' ? s.result : JSON.stringify(s.result, null, 2));
    return '<article class="opcp-card opcp-swarm" data-swarm="' + esc(id) + '">' +
      '<div><b>' + esc(s.goal) + '</b>' + status(s.status) + '</div>' +
      '<p class="opcp-hint">' + esc(id) + ' · 深度 ' + num(s.depth, 0) + '/' + num(s.max_depth, 0) +
      ' · 成员 ' + members.length + '/' + num(s.max_agents, 0) +
      ' · 预算 ' + num(s.used_budget, 0) + '/' + (s.budget == null ? '不限' : num(s.budget, 0)) +
      ' · ' + esc(stamp(s.created_at)) + '</p>' +
      (result ? '<pre class="opcp-result">' + esc(result.length > 1200 ? result.slice(0, 1200) + '…' : result) + '</pre>' : '') +
      '<footer><span class="opcp-hint">' + esc(terminal ? '已结束' : '进行中') + '</span><span class="opcp-row">' +
      '<button type="button" data-act="swarm-open" data-id="' + esc(id) + '">' + (isOpen('swarm:' + id) ? '收起成员' : '查看成员') + '</button>' +
      '<button type="button" data-act="swarm-aggregate" data-id="' + esc(id) + '"' + (terminal ? '' : ' disabled title="小队尚未结束"') + '>汇总结果</button>' +
      '<button type="button" class="danger" data-act="swarm-cancel" data-id="' + esc(id) + '"' + (terminal ? ' disabled' : '') + '>取消小队</button>' +
      '</span></footer>' +
      (isOpen('swarm:' + id) ? '<ul class="opcp-members">' + memberRows + '</ul>' : '') +
      '</article>';
  }
  function swarmsView() {
    var form = '<div class="opcp-toolbar"><form data-form="swarm-create" class="opcp-form opcp-form--stack">' +
      '<input name="goal" placeholder="小队目标（必填）：例如 完成官网改版方案" maxlength="2000" required>' +
      '<div class="opcp-row">' +
      '<label class="opcp-field"><span>成员数</span><input name="member_count" type="number" min="1" max="' + SWARM_MAX_AGENTS + '" value="2"></label>' +
      '<label class="opcp-field"><span>预算（可选）</span><input name="budget" type="number" min="1" placeholder="如 120000"></label>' +
      '</div>' +
      '<textarea name="members" rows="3" placeholder=\'成员 JSON（可选，填了就优先使用）：[{"name":"researcher","role":"research","task":"调研竞品"}]\'></textarea>' +
      '<button type="submit" data-act="swarm-create" class="primary">创建小队</button></form></div>';
    var cards = state.swarms.map(swarmCard).join('') ||
      empty('还没有 Swarm 小队', loadHint('swarms', '填写目标后创建；每个成员会获得独立 Session、任务与真实 Agent 运行。'));
    var runs = state.runs.map(function (r) {
      return '<article class="opcp-card opcp-run"><div><b>' + esc(agentName(r.agent_id)) + '</b>' + status(r.status) + '</div>' +
        '<p class="opcp-hint">轮次 ' + num(r.turn, 0) + '/' + num(r.max_turns, 0) + ' · 用量 ' + num(r.used_budget, 0) + '/' + num(r.budget, 0) + '</p>' +
        '<small>' + esc(r.error || r.result || r.id) + '</small></article>';
    }).join('') || '<p class="opcp-mini-empty">' + esc(loadHint('runs', '没有运行记录')) + '</p>';
    return form + '<div class="opcp-split"><section><h3>小队<i>' + state.swarms.length + '</i></h3>' + cards + '</section>' +
      '<section><h3>Agent 运行记录<i>' + state.runs.length + '</i></h3>' +
      '<div class="opcp-toolbar"><form data-form="run-agent" class="opcp-form">' +
      '<select name="agent_id" required>' + agentOptions('') + '</select>' +
      '<input name="input" placeholder="交给员工的目标（需已配置工具模型）" maxlength="4000" required>' +
      '<button type="submit" data-act="run-agent">启动 Agent</button></form></div>' + runs + '</section></div>';
  }

  /* ---------------- 扩展：技能 / 插件 ---------------- */
  function extView() {
    return '<div class="opcp-split opcp-split--wide">' +
      '<section><h3>技能<i>' + state.skills.length + '</i></h3>' + skillForm() + skillsList() + '</section>' +
      '<section><h3>插件<i>' + state.plugins.length + '</i></h3>' + pluginForm() + pluginsList() + '</section></div>';
  }
  function skillForm() {
    return '<details class="opcp-plan" data-details="skill-register"><summary><b>注册技能</b><span class="opcp-hint">skill_register</span></summary>' +
      '<form data-form="skill-register" class="opcp-form opcp-form--stack">' +
      '<div class="opcp-row"><input name="name" placeholder="技能名称（必填）" maxlength="80" required>' +
      '<input name="version" placeholder="版本" value="1.0.0" maxlength="20">' +
      '<select name="scope"><option value="tenant">tenant</option><option value="agent">agent</option></select></div>' +
      '<textarea name="content" rows="3" maxlength="20000" placeholder="技能正文（提示词/流程说明，必填；不得包含密钥）" required></textarea>' +
      '<input name="permissions" placeholder="声明工具名，逗号分隔（可选）">' +
      '<button type="submit" data-act="skill-register">注册技能</button></form></details>';
  }
  function skillsList() {
    if (!state.skills.length) {
      return '<p class="opcp-mini-empty">' + esc(loadHint('skills', '还没有技能：用上方表单注册，或让 Agent 调 skill_register。')) + '</p>';
    }
    return state.skills.map(function (s) {
      var id = String(s.id);
      return '<article class="opcp-card opcp-ext" data-skill="' + esc(id) + '">' +
        '<div><b>' + esc(s.name) + '</b>' + status(s.enabled ? 'done' : 'pending') + '</div>' +
        '<p class="opcp-hint">v' + esc(s.version) + ' · ' + esc(s.scope || 'tenant') + ' · 更新 ' + esc(stamp(s.updated_at)) + '</p>' +
        '<div class="opcp-flags">' + flag(!!s.approved, '已批准') + flag(!!s.enabled, '已启用') + '</div>' +
        (listText(s.permissions) ? '<p class="opcp-hint">声明工具：' + esc(listText(s.permissions)) + '</p>' : '') +
        '<footer><span class="opcp-hint">' + esc(id) + '</span><span class="opcp-row">' +
        (s.enabled
          ? '<button type="button" data-act="skill-disable" data-id="' + esc(id) + '">停用</button>'
          : '<button type="button" class="primary" data-act="skill-enable" data-id="' + esc(id) + '">启用</button>') +
        '</span></footer>' +
        '<div class="opcp-row"><select data-bind="' + esc(id) + '">' + agentOptions('') + '</select>' +
        '<button type="button" data-act="skill-bind" data-id="' + esc(id) + '">绑定</button>' +
        '<button type="button" data-act="skill-unbind" data-id="' + esc(id) + '">解绑</button></div></article>';
    }).join('');
  }
  function pluginForm() {
    return '<details class="opcp-plan" data-details="plugin-install"><summary><b>安装插件</b><span class="opcp-hint">plugin_install（需审批）</span></summary>' +
      '<form data-form="plugin-install" class="opcp-form opcp-form--stack">' +
      '<div class="opcp-row"><input name="name" placeholder="插件名称（必填）" maxlength="80" required>' +
      '<input name="version" placeholder="版本（必填）" value="1.0.0" maxlength="20" required></div>' +
      '<input name="source" placeholder="来源描述（必填；仅元数据，不会加载代码）" maxlength="400" required>' +
      '<input name="tools" placeholder="声明工具名，逗号分隔（必填，至少一个已注册工具）" maxlength="1000" required>' +
      '<input name="permissions" placeholder="权限，逗号分隔（可选）">' +
      '<input name="description" placeholder="说明（可选）" maxlength="500">' +
      '<button type="submit" data-act="plugin-install">登记安装（进入审批）</button></form></details>';
  }
  function pluginsList() {
    if (!state.plugins.length) {
      return '<p class="opcp-mini-empty">' + esc(loadHint('plugins', '还没有插件：安装会先创建 pending_approval，批准并信任后才能启用。')) + '</p>';
    }
    return state.plugins.map(function (p) {
      var id = String(p.id);
      var install = String(p.install_status || '');
      var hint = '';
      if (install === 'pending_approval') hint = '安装审批未决定：到「审批」页处理 plugin.install';
      else if (install === 'rejected') hint = '安装审批已拒绝，无法启用';
      else if (p.approved && install !== 'installed') hint = '已批准：先「应用安装」再启用';
      else if (install === 'installed' && !p.trusted) hint = '已安装但未信任：启用前需先信任';
      var manifest = p.manifest && typeof p.manifest === 'object' ? String(p.manifest.description || '') : '';
      return '<article class="opcp-card opcp-ext" data-plugin="' + esc(id) + '" data-approval="' + esc(p.approval_id || '') + '">' +
        '<div><b>' + esc(p.name) + '</b>' + status(install || 'unknown') + '</div>' +
        '<p class="opcp-hint">v' + esc(p.version) + ' · ' + esc(p.source) + ' · 更新 ' + esc(stamp(p.updated_at)) + '</p>' +
        '<div class="opcp-flags">' + flag(!!p.approved, '已审批') + flag(!!p.trusted, '已信任') + flag(!!p.enabled, '已启用') +
        '<span class="opcp-flag">' + esc(install || '—') + '</span></div>' +
        (manifest ? '<p>' + esc(manifest) + '</p>' : '') +
        (listText(p.permissions) ? '<p class="opcp-hint">权限：' + esc(listText(p.permissions)) + '</p>' : '') +
        (hint ? '<p class="opcp-note">' + esc(hint) + '</p>' : '') +
        '<footer><span class="opcp-hint">审批 ' + esc(p.approval_id || '无') + '</span><span class="opcp-row">' +
        (p.trusted
          ? '<button type="button" data-act="plugin-untrust" data-id="' + esc(id) + '">取消信任</button>'
          : '<button type="button" data-act="plugin-trust" data-id="' + esc(id) + '">信任</button>') +
        '<button type="button" data-act="plugin-apply" data-id="' + esc(id) + '">应用安装</button>' +
        (p.enabled
          ? '<button type="button" data-act="plugin-disable" data-id="' + esc(id) + '">停用</button>'
          : '<button type="button" class="primary" data-act="plugin-enable" data-id="' + esc(id) + '">启用</button>') +
        '</span></footer>' +
        '<div class="opcp-row"><select data-bind="' + esc(id) + '">' + agentOptions('') + '</select>' +
        '<button type="button" data-act="plugin-bind" data-id="' + esc(id) + '">绑定</button>' +
        '<button type="button" data-act="plugin-unbind" data-id="' + esc(id) + '">解绑</button></div></article>';
    }).join('');
  }

  /* ---------------- 组织 ---------------- */
  function grantNames(agentId) {
    return state.grants.filter(function (g) {
      return g.agent_id === agentId && (g.allowed === true || g.allowed === 1);
    }).map(function (g) { return g.tool_name; }).join(', ');
  }
  function orgView() {
    var agents = state.agents.map(function (a) {
      var id = String(a.id);
      var editor = isOpen('grant:' + id)
        ? '<div class="opcp-inline"><textarea data-draft="grant:' + esc(id) + '" rows="2" maxlength="4000" ' +
          'placeholder="允许的工具名，逗号分隔（如 tool_search,whoami）">' + esc(grantNames(id)) + '</textarea>' +
          '<div class="opcp-row"><button type="button" class="primary" data-act="grant-save" data-id="' + esc(id) + '">保存授权</button>' +
          '<button type="button" data-act="grant-close" data-id="' + esc(id) + '">取消</button></div></div>'
        : '';
      return '<article class="opcp-card opcp-agent" data-agent="' + esc(id) + '">' +
        '<div class="opcp-person"><span class="opcp-avatar">' + esc(String(a.name || '?').slice(0, 1)) + '</span>' +
        '<div><b>' + esc(a.name) + '</b><span>' + esc(a.role) + ' · ' + esc(a.autonomy) + ' · ' + esc(a.status) + '</span></div>' +
        '<button type="button" data-act="grant-open" data-id="' + esc(id) + '">授权…</button></div>' +
        '<p class="opcp-hint">已授权工具：' + esc(grantNames(id) || '无（默认拒绝）') + '</p>' + editor + '</article>';
    }).join('') || empty('还没有员工', loadHint('agents', '让秘书或 Agent 通过 create_agent 建立员工。'));
    var groups = state.groups.map(function (g) {
      return '<article class="opcp-card"><b># ' + esc(g.name) + '</b><p>' + esc((g.rules && g.rules.description) || g.kind || '') + '</p></article>';
    }).join('') || '<p class="opcp-mini-empty">' + esc(loadHint('groups', '还没有群组')) + '</p>';
    return '<div class="opcp-split"><section><h3>员工与工具授权<i>' + state.agents.length + '</i></h3>' + agents + '</section>' +
      '<section><h3>部门与群<i>' + state.groups.length + '</i></h3>' + groups + '</section></div>';
  }
  async function saveGrant(btn, agentId) {
    var card = btn.closest('[data-agent]');
    var ta = card ? card.querySelector('[data-draft]') : null;
    var names = String(ta ? ta.value : '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    await guard(btn, async function () {
      await api('/api/platform/agents/grants', {
        method: 'PUT',
        body: { agent_id: agentId, grants: names.map(function (name) { return { tool_name: name, allowed: true }; }) }
      });
      setOpen('grant:' + agentId, false);
      toast('授权已更新（' + names.length + ' 个工具）');
      await refreshQuiet();
    });
  }

  /* ---------------- 工具目录 + CU ---------------- */
  function toolsView() {
    var cards = state.tools.map(function (t) {
      return '<article class="opcp-card"><div><b>' + esc(t.name) + '</b>' + status(t.risk) + '</div>' +
        '<p>' + esc(t.description) + '</p>' +
        '<footer><span>' + esc(t.family) + ' · ' + esc(t.approval) + ' · ' + num(t.timeout_ms, 0) + 'ms</span>' +
        '<button type="button" data-act="tool-schema">Schema</button></footer>' +
        '<pre hidden>' + esc(JSON.stringify(t, null, 2)) + '</pre></article>';
    }).join('') || empty('没有工具', loadHint('tools', '工具目录为空：后端注册表可能尚未就绪。'));
    return '<div class="opcp-tools">' + cards + '</div>' + cuPanel();
  }
  /* ---------------- CU 状态：一律以后端为准 ----------------
   * renderer 内存不是真相：应用重启 / 另一个窗口 / 后端被 CLI 急停之后，
   * 只有 GET /api/platform/cu/status?session_id=… 能说明 CU 到底停没停。 */
  var CU_LEVELS = ['disabled', 'readonly', 'manual', 'auto'];

  /** 请求用的 session：表单里正在输入的值优先，其次上次同步值，最后本站活跃 session。 */
  function cuSessionId() {
    var input = root.querySelector('form[data-form="cu"] input[name="session_id"]');
    var typed = input ? String(input.value || '').trim() : '';
    return typed || String(state.cu.session_id || '').trim() || liveSessionId();
  }
  function asBool(v) { return v === true || v === 1 || v === 'true' || v === '1'; }
  /** 只接受后端确实给出的字段，缺字段不覆盖本地缓存（例如 adapter 未下发时不擦除）。 */
  function applyCuStatus(payload) {
    var src = payload && typeof payload === 'object' ? payload : {};
    if (src.session_id != null && String(src.session_id)) state.cu.session_id = String(src.session_id);
    if (src.permission != null && String(src.permission)) state.cu.permission = String(src.permission);
    if ('stopped' in src) state.cu.stopped = asBool(src.stopped);
    if ('adapter' in src) state.cu.adapter = src.adapter == null ? '' : String(src.adapter);
    state.cu.syncedAt = nowClock();
  }
  async function loadCuStatus() {
    var sid = cuSessionId();
    if (!sid) {
      // 真实后端要求 session_id（否则 400 E_SCHEMA_INVALID）：没有会话就不打请求，只在面板里说明。
      state.cu.load = { kind: 'empty', code: 'E_CU_SESSION_REQUIRED', message: '需要 session id 才能读取服务端 CU 状态' };
      return 'empty';
    }
    var pathname = '/api/platform/cu/status';
    pathname += '?session_id=' + encodeURIComponent(sid);
    try {
      applyCuStatus(await api(pathname));
      state.cu.load = null;
      return 'ok';
    } catch (e) {
      // CU 状态读不到不该把整页标红：只在 CU 面板内提示，其余视图照常。
      state.cu.load = describeError(e);
      return state.cu.load.kind;
    }
  }
  function cuAdapter() {
    var adapter = String(state.cu.adapter || '');
    if (!adapter) return '';
    var mock = /mock|stub|fake|noop|dry/i.test(adapter);
    return '<span class="opcp-flag ' + (mock ? 'warn' : 'on') + '" title="后端 CU adapter">adapter ' + esc(adapter) + '</span>' +
      (mock ? '<span class="opcp-hint">mock：写操作会显式不可用，此处状态仅用于联调。</span>' : '');
  }
  function cuPanel() {
    var sid = state.cu.session_id || liveSessionId();
    var opts = CU_LEVELS.map(function (l) {
      return '<option value="' + esc(l) + '"' + (state.cu.permission === l ? ' selected' : '') + '>' + esc(l) + '</option>';
    }).join('');
    var failed = state.cu.load;
    var failNote = '';
    if (failed && failed.code === 'E_CU_SESSION_REQUIRED') {
      failNote = '<p class="opcp-note">还没有 session id：填上会话后 CU 状态会从服务端读取，当前显示的是本地默认值。</p>';
    } else if (failed) {
      failNote = '<p class="opcp-note bad">CU 状态读取失败（' + esc(failed.code || failed.kind) + '）：' + esc(failed.message) +
        '。急停/权限按钮仍可提交，结果以后端回读为准。</p>';
    }
    return '<section class="opcp-cu"><h3>CU 权限与急停<i>' + esc(state.cu.syncedAt ? '状态 ' + state.cu.syncedAt : '未同步') + '</i></h3>' +
      '<p class="opcp-hint">权限按 session 持久化（disabled 禁用 / readonly 只读 / manual 逐步审批 / auto 自主），急停是全局开关。' +
      '下面显示的是后端 <code>GET /api/platform/cu/status</code> 回读结果，刷新与重启后一致。</p>' +
      '<form data-form="cu" class="opcp-form">' +
      '<label class="opcp-field"><span>会话</span><input name="session_id" value="' + esc(sid) + '" placeholder="session id（留空=仅全局急停）" maxlength="200"></label>' +
      '<label class="opcp-field"><span>权限</span><select name="permission">' + opts + '</select></label>' +
      '<label class="opcp-field"><span>理由</span><input name="reason" placeholder="变更理由（可选）" maxlength="200"></label>' +
      '<button type="submit" data-act="cu-save" class="primary">保存权限</button></form>' +
      '<div class="opcp-row opcp-cu-state">' +
      '<span class="opcp-status ' + cls(state.cu.stopped ? 'stopped' : 'active') + '">急停：' + (state.cu.stopped ? '已停止' : '未停止') + '</span>' +
      '<span class="opcp-status ' + cls(state.cu.permission) + '">权限 ' + esc(state.cu.permission) + '</span>' +
      cuAdapter() +
      '<button type="button" data-act="cu-estop" class="' + (state.cu.stopped ? '' : 'danger') + '">' +
      (state.cu.stopped ? '恢复 CU' : '全局急停') + '</button></div>' +
      failNote +
      (state.cu.message ? '<p class="opcp-note">' + esc(state.cu.message) + '</p>' : '') +
      '</section>';
  }

  /* ---------------- 交互：点击 ---------------- */
  function bindSelect(btn) {
    var scope = btn.closest('article') || root;
    var sel = scope.querySelector('select[data-bind]');
    return sel ? sel.value : '';
  }
  function actionId(btn) { return btn.dataset.id || ''; }

  root.addEventListener('click', async function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
    if (!btn) return;
    // 表单提交按钮交给 submit 处理器，避免一次点击走两条路径。
    if (btn.type === 'submit' && btn.form) return;
    var act = btn.dataset.act || '';
    var id = actionId(btn);
    try {
      if (act === 'tab') { state.tab = btn.dataset.tab || 'chat'; render(); return; }
      if (act === 'refresh' || act === 'retry') { await refresh({ silent: false }); return; }
      if (act === 'dismiss-error') { state.errorDismissed = true; render(); return; }
      if (act === 'group') { state.selectedGroup = id; await loadMessages(); render(); return; }
      if (act === 'task-open' || act === 'task-close') {
        setOpen('task:' + id, act === 'task-open');
        render();
        var ta = findDraft('task-result:' + id);
        if (ta) ta.focus();
        return;
      }
      if (act === 'task-complete') { await completeTask(btn, id); return; }
      if (act === 'grant-open' || act === 'grant-close') {
        setOpen('grant:' + id, act === 'grant-open');
        render();
        var gta = findDraft('grant:' + id);
        if (gta) gta.focus();
        return;
      }
      if (act === 'grant-save') { await saveGrant(btn, id); return; }
      if (act === 'swarm-open') { setOpen('swarm:' + id, !isOpen('swarm:' + id)); render(); return; }
      if (act === 'swarm-cancel') {
        await guard(btn, async function () {
          await postWithInput('/api/platform/swarms/' + encodeURIComponent(id) + '/cancel', {});
          toast('已请求取消小队');
          await refreshQuiet();
        });
        return;
      }
      if (act === 'swarm-aggregate') {
        await guard(btn, async function () {
          await postWithInput('/api/platform/swarms/' + encodeURIComponent(id) + '/aggregate', {});
          toast('已汇总小队结果');
          await refreshQuiet();
        });
        return;
      }
      if (act === 'skill-enable' || act === 'skill-disable') {
        var sAct = act === 'skill-enable' ? 'enable' : 'disable';
        await guard(btn, async function () {
          await postWithInput('/api/platform/skills/' + encodeURIComponent(id) + '/' + sAct, {});
          toast('技能已' + (sAct === 'enable' ? '启用' : '停用'));
          await refreshQuiet();
        });
        return;
      }
      if (act === 'skill-bind' || act === 'skill-unbind') {
        var sAgent = bindSelect(btn);
        if (!sAgent) { toast('请先选择要绑定的员工', true); return; }
        var sBind = act === 'skill-bind' ? 'bind' : 'unbind';
        await guard(btn, async function () {
          await postWithInput('/api/platform/skills/' + encodeURIComponent(id) + '/' + sBind, { agent_id: sAgent });
          toast('技能已' + (sBind === 'bind' ? '绑定' : '解绑'));
          await refreshQuiet();
        });
        return;
      }
      if (act === 'plugin-trust' || act === 'plugin-untrust') {
        var trusted = act === 'plugin-trust';
        await guard(btn, async function () {
          await postWithInput('/api/platform/plugins/' + encodeURIComponent(id) + '/trust', { trusted: trusted });
          toast(trusted ? '已信任插件' : '已取消信任');
          await refreshQuiet();
        });
        return;
      }
      if (act === 'plugin-apply') {
        var pCard = btn.closest('[data-plugin]');
        var approvalId = pCard ? String(pCard.getAttribute('data-approval') || '') : '';
        await guard(btn, async function () {
          await postWithInput('/api/platform/plugins/' + encodeURIComponent(id) + '/apply',
            approvalId ? { approval_id: approvalId } : {});
          toast('已应用插件安装');
          await refreshQuiet();
        });
        return;
      }
      if (act === 'plugin-enable' || act === 'plugin-disable') {
        var pAct = act === 'plugin-enable' ? 'enable' : 'disable';
        await guard(btn, async function () {
          await postWithInput('/api/platform/plugins/' + encodeURIComponent(id) + '/' + pAct, {});
          toast('插件已' + (pAct === 'enable' ? '启用' : '停用'));
          await refreshQuiet();
        });
        return;
      }
      if (act === 'plugin-bind' || act === 'plugin-unbind') {
        var pAgent = bindSelect(btn);
        if (!pAgent) { toast('请先选择要绑定的员工', true); return; }
        var pBind = act === 'plugin-bind' ? 'bind' : 'unbind';
        await guard(btn, async function () {
          await postWithInput('/api/platform/plugins/' + encodeURIComponent(id) + '/' + pBind, { agent_id: pAgent });
          toast('插件已' + (pBind === 'bind' ? '绑定' : '解绑'));
          await refreshQuiet();
        });
        return;
      }
      if (act === 'cu-estop') {
        var target = !state.cu.stopped;
        await guard(btn, async function () {
          var sid = cuSessionId();
          var body = { stopped: target };
          if (sid) body.session_id = sid;
          var res = await api('/api/platform/cu/estop', { method: 'POST', body: body });
          // 后端响应先落一次，再回读 status：宁可多一次 GET，也不让本地内存与持久化相反。
          if (res && typeof res === 'object' && 'stopped' in res) {
            applyCuStatus({ stopped: res.stopped, session_id: sid });
          }
          state.cu.message = target ? '已触发急停（写操作应被拒绝）。' : '已解除急停。';
          await loadCuStatus();
          toast(target ? '已全局急停' : '已恢复 CU');
          render();
        });
        return;
      }
      if (act === 'tool-schema') {
        var art = btn.closest('article');
        var pre = art ? art.querySelector('pre') : null;
        if (pre) pre.hidden = !pre.hidden;
        return;
      }
    } catch (e) {
      toastError(e);
    }
  });

  /* ---------------- 交互：提交 ---------------- */
  function formObject(form) {
    var out = {};
    new FormData(form).forEach(function (value, key) {
      out[key] = typeof value === 'string' ? value : '';
    });
    return out;
  }
  function parseMembers(text) {
    var raw = String(text || '').trim();
    if (!raw) return null;
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error('成员 JSON 解析失败：' + ((e && e.message) || String(e)));
    }
    if (!Array.isArray(parsed) || !parsed.length) throw new Error('成员 JSON 必须是非空数组');
    parsed.forEach(function (m, i) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('第 ' + (i + 1) + ' 个成员必须是对象');
      if (!m.name || !m.task) throw new Error('第 ' + (i + 1) + ' 个成员缺少 name 或 task');
    });
    return parsed;
  }
  function autoMembers(goal, count) {
    var n = Math.max(1, Math.min(SWARM_MAX_AGENTS, Math.round(num(count, 2))));
    var out = [];
    for (var i = 1; i <= n; i++) out.push({ name: 'worker-' + i, role: 'worker', task: goal });
    return out;
  }

  root.addEventListener('submit', async function (ev) {
    var form = ev.target;
    if (!form || !form.dataset || !form.dataset.form) return;
    ev.preventDefault();
    var kind = form.dataset.form;
    var data = formObject(form);
    var submitter = ev.submitter || null;
    if (submitter && submitter.dataset && submitter.dataset.busy === '1') return;
    try {
      if (kind === 'group-send') {
        var body = String(data.body || '').trim();
        if (!body) { toast('消息不能为空', true); return; }
        if (!state.selectedGroup) { toast('请先选择群组', true); return; }
        await guard(submitter, async function () {
          await api('/api/platform/messages', { method: 'POST', body: { kind: 'group', input: { group_id: state.selectedGroup, body: body } } });
          form.reset();
          await loadMessages();
          render();
        });
        return;
      }
      if (kind === 'task-create') {
        var title = String(data.title || '').trim();
        if (!title) { toast('任务标题必填', true); return; }
        var input = { title: title, priority: String(data.priority || 'normal'), acceptance: String(data.acceptance || '').trim() };
        if (data.assignee_agent_id) input.assignee_agent_id = data.assignee_agent_id;
        await guard(submitter, async function () {
          await postWithInput('/api/platform/tasks', input);
          toast('任务已创建');
          await refreshQuiet();
        });
        return;
      }
      if (kind === 'decide') {
        var decision = submitter && submitter.dataset ? submitter.dataset.decision : '';
        if (decision !== 'approved' && decision !== 'rejected') { toast('请选择批准或拒绝', true); return; }
        await guard(submitter, async function () {
          await api('/api/platform/approvals/' + encodeURIComponent(form.dataset.id || '') + '/decide', {
            method: 'POST', body: { decision: decision, reason: String(data.reason || '') }
          });
          toast(decision === 'approved' ? '已批准' : '已拒绝');
          await refreshQuiet();
        });
        return;
      }
      if (kind === 'run-agent') {
        await guard(submitter, async function () {
          await api('/api/platform/agents/runs', { method: 'POST', body: { agent_id: data.agent_id, input: String(data.input || '') } });
          toast('Agent 已启动');
          state.tab = 'swarms';
          await refreshQuiet();
        });
        return;
      }
      if (kind === 'swarm-create') {
        var goal = String(data.goal || '').trim();
        if (!goal) { toast('小队目标必填', true); return; }
        var members = parseMembers(data.members) || autoMembers(goal, data.member_count);
        var swarmInput = { goal: goal, members: members };
        if (String(data.budget || '').trim()) swarmInput.budget = num(data.budget, 0);
        await guard(submitter, async function () {
          await postWithInput('/api/platform/swarms', swarmInput);
          form.reset();
          state.tab = 'swarms';
          toast('小队已创建（' + members.length + ' 名成员）');
          await refreshQuiet();
        });
        return;
      }
      if (kind === 'skill-register') {
        var sName = String(data.name || '').trim();
        var sContent = String(data.content || '').trim();
        if (!sName || !sContent) { toast('技能名称与正文必填', true); return; }
        var skillInput = {
          name: sName,
          version: String(data.version || '1.0.0').trim() || '1.0.0',
          scope: data.scope === 'agent' ? 'agent' : 'tenant',
          content: sContent,
          permissions: String(data.permissions || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean)
        };
        await guard(submitter, async function () {
          await postWithInput('/api/platform/skills', skillInput);
          form.reset();
          toast('技能已注册（默认未启用）');
          await refreshQuiet();
        });
        return;
      }
      if (kind === 'plugin-install') {
        var pName = String(data.name || '').trim();
        var pVersion = String(data.version || '').trim();
        var pSource = String(data.source || '').trim();
        if (!pName || !pVersion || !pSource) { toast('插件名称、版本与来源必填', true); return; }
        var pluginInput = {
          name: pName, version: pVersion, source: pSource,
          tools: String(data.tools || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean),
          permissions: String(data.permissions || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean)
        };
        // 后端要求插件至少声明一个已注册工具（否则 E_EXTENSION_UNKNOWN_TOOL）。
        if (!pluginInput.tools.length) { toast('请至少声明一个已注册的工具名', true); return; }
        if (String(data.description || '').trim()) pluginInput.manifest = { description: String(data.description).trim() };
        await guard(submitter, async function () {
          await postWithInput('/api/platform/plugins', pluginInput);
          form.reset();
          state.tab = 'ext';
          toast('安装已登记，等待审批');
          await refreshQuiet();
        });
        return;
      }
      if (kind === 'cu') {
        var sid = String(data.session_id || '').trim();
        var permission = String(data.permission || 'manual');
        if (!sid) { toast('调整权限需要 session id', true); return; }
        await guard(submitter, async function () {
          var res = await api('/api/platform/cu/permission', {
            method: 'POST', body: { session_id: sid, permission: permission, reason: String(data.reason || '') }
          });
          // 后端的回显只是「已生效」的证据，最终展示仍然回读 status（可能被策略改写）。
          var echo = res && res.permission;
          var echoed = echo && typeof echo === 'object' ? String(echo.permission || '') : String(echo || '');
          state.cu.session_id = sid;
          if (echoed) state.cu.permission = echoed;
          state.cu.message = '权限已提交 ' + permission + '（' + sid + '），状态以后端回读为准。';
          await loadCuStatus();
          toast('CU 权限已更新');
          render();
        });
        return;
      }
    } catch (e) {
      toastError(e);
    }
  });

  /* ---------------- SSE：只注册一次，断线后由主进程退避重连 ---------------- */
  function scheduleRefresh() {
    if (state.eventTimer) return;
    state.eventTimer = setTimeout(function () {
      state.eventTimer = null;
      refresh({ silent: true });
    }, EVENT_DEBOUNCE_MS);
  }
  function onEvent(event) {
    if (!event || typeof event !== 'object') return;
    var type = String(event.type || '');
    if (type === 'stream.disconnected') {
      state.live = { status: 'reconnecting', attempt: num(event.attempt, 1), nextInMs: num(event.retry_in_ms, 0) };
      paintStatus();
      return;
    }
    if (type === 'stream.connected') {
      var recovered = state.live.status !== 'streaming';
      state.live = { status: 'streaming', attempt: 0, nextInMs: 0 };
      if (event.after_id != null) state.afterId = Math.max(state.afterId, num(event.after_id, 0));
      paintStatus();
      if (recovered) scheduleRefresh();
      return;
    }
    if (event.id != null) state.afterId = Math.max(state.afterId, num(event.id, 0));
    state.live = { status: 'streaming', attempt: 0, nextInMs: 0 };
    var kind = String(event.kind || event.type || '');
    if (/^(message|task|goal|plan|approval|swarm|skill|plugin|cu|agent)/.test(kind)) scheduleRefresh();
    else paintStatus();
  }
  function initStream() {
    if (state.streamBound) return;
    state.streamBound = true;
    try {
      window.opc.platformEvents(TENANT, state.afterId, onEvent);
    } catch (e) {
      state.live = { status: 'down', attempt: 0, nextInMs: 0 };
      setLoad('__stream', '事件流', 'offline', describeError(e));
    }
  }

  /* ---------------- 启动 ---------------- */
  function start() {
    initStream();
    refresh({ silent: true });
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(function () {
      if (document.visibilityState === 'hidden') return;
      refresh({ silent: true });
    }, POLL_MS);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') refresh({ silent: true });
    });
    window.addEventListener('online', function () { refresh({ silent: true }); });
  }
  start();
})();
