/* V4 精修版 · 交互
   一条主流程：员工交产出 → 你拍板 → 你自己发出。批准和发出永远是两个动作。 */
(function () {
  'use strict';
  var D = OWNER.data, R = OWNER.rules;
  var ui = { conv: 'emp:huoke', query: '', cur: null, detail: null, open: {}, form: {}, more: {}, pop: null,
    page: 'chat', theme: 'light', zoom: 0.75, quick: false, themeFlash: false, badge: true, daily: true, budget: true,
    desk: null, officeView: '3d', obxFilter: 'pending', obxPage: 0, obxDir: 'filter', swMenu: false, bdSection: null, range: '7',
    qSec: {}, heatPop: true, heatHovered: null, deck: {} };
  var PAGES = { '消息': 'chat', '办公室': 'office', '看板': 'board', '公司': 'company', '设置': 'settings' };
  var ICON = {
    theme: '<svg class="ic" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-contrast"></use></svg>',
    panel: '<svg class="ic" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-panel"></use></svg>',
    grid: '<svg class="ic" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-grid"></use></svg>',
    search: '<svg class="ic" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-search"></use></svg>',
    chevron: '<svg class="ic" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-chev-down"></use></svg>',
    chevR: '<svg class="ic" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-chev-right"></use></svg>',
    user: '<svg class="ic" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-user"></use></svg>',
    users: '<svg class="ic" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-users"></use></svg>',
    bell: '<svg class="ic" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-bell"></use></svg>'
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  /* 界面缩放：getBoundingClientRect 给视觉像素，offsetWidth / scrollHeight 给布局像素 */
  var ZOOM = 1;
  var ZOOMS = [0.6, 0.75, 0.9, 1, 1.25];
  function zpx(v) { return v / ZOOM; }
  function now() {
    var d = new Date();
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  var toastTimer = null;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('on'); }, 2000);
  }

  /* ── 数据查询 ── */
  function deptOf(id) { return D.depts.filter(function (d) { return d.id === id; })[0]; }
  function cardsOf(conv) {
    var out = [];
    conv.items.forEach(function (it) {
      if (it.t === 'card') out.push(D.cards[it.id]);
      else if (it.t === 'group') out = out.concat(it.ids.map(function (id) { return D.cards[id]; }));
    });
    return out;
  }
  function countOf(conv) {
    var c = { pending: 0, approved: 0, rejected: 0, sent: 0 };
    cardsOf(conv).forEach(function (k) { c[k.state]++; });
    return c;
  }
  function totalPending() {
    return Object.keys(D.convs).reduce(function (n, id) { return n + countOf(D.convs[id]).pending; }, 0);
  }
  function firstPending(conv) {
    return cardsOf(conv).filter(function (c) { return c.state === 'pending'; })[0] || null;
  }
  function nextPendingAfter(conv, card) {
    var list = cardsOf(conv), i = list.indexOf(card);
    for (var j = i + 1; j < list.length; j++) if (list[j].state === 'pending') return list[j];
    for (var k = i - 1; k >= 0; k--) if (list[k].state === 'pending') return list[k];
    return null;
  }
  function blocker(c) {
    if (c.conflict) return { kind: 'conflict', why: '冲突硬拦，需人工裁定' };
    if (c.type === 'opener' && D.cards[c.forId] && D.cards[c.forId].conflict) {
      return { kind: 'conflict', why: '对应目标客户存在冲突硬拦，裁定前不能批准' };
    }
    var fail = c.audit.items.filter(function (i) { return !i.ok; });
    if (fail.length) return { kind: 'audit', why: '校验未过：' + fail[0].name };
    return null;
  }
  function typeName(c) { return { draft: '内容草稿', lead: '目标客户', opener: '开场句' }[c.type]; }
  function stampOf(c) {
    if (c.conflict && c.state === 'pending') return { text: '硬拦', cls: 'danger' };
    if (c.state === 'pending') return { text: '待拍板', cls: 'gray' };
    if (c.state === 'approved') return { text: c.type === 'lead' ? '已批准' : '已批准 · 未发出', cls: '' };
    if (c.state === 'rejected') return { text: '已打回', cls: 'gray' };
    return { text: '已发出', cls: 'jade' };
  }
  function previewFor(conv, c) {
    if (c.pending) return c.pending + ' 项待你拍板';
    if (c.approved) return c.approved + ' 项已批准 · 待你发出';
    if (c.rejected) return c.rejected + ' 项已打回 · 等员工重写';
    return '今天的作业已处理完';
  }

  /* ── 真实数据：主窗主体 ──
     消息页主体直接消费三个只读接口：/api/sessions、/api/artifacts、/api/reviews。
     一律走 preload 桥（window.opc.platform），renderer 不自己拼后端端口，
     tenant_id 的拼法照 platform.js。
     四种状态各自一段文案，互不复用：加载中 / 请求失败 / 后端未连 / 真的没有数据。 */
  var LIVE = {
    tenant: 'local',
    autoPick: false,                            // 首次加载成功后自动把主区切到真实会话
    phase: 'loading',                           // loading | ok | empty | offline | error
    error: { code: '', message: '' },
    version: '',
    sessions: [],
    sid: '',                                    // 主区当前展示的 session
    body: 'idle',                               // idle | loading | ok | error（产物 + 复核）
    bodyError: { code: '', message: '' },
    files: [],
    reviews: [],
    seq: 0,
    bodySeq: 0
  };
  var LIVE_STATUS = { created: '已建立', running: '执行中', awaiting_review: '待复核', completed: '已完成', failed: '已失败', paused: '已暂停' };
  var LIVE_TYPE = { draft: '内容草稿', lead: '目标客户', opener: '开场句' };
  var LIVE_REVIEW = { pending: ['待复核', 'gray'], approved: ['已批准', 'jade'], rejected: ['已打回', 'danger'] };

  function isLiveConv(id) { return id === 'live'; }
  function liveReady() { return !!(window.opc && typeof window.opc.platform === 'function'); }
  function liveTenant() {
    try { return localStorage.getItem('opc-live-tenant') || 'local'; } catch (e) { return 'local'; }
  }
  /* 与 platform.js 同一套拼法：查询串后面挂 tenant_id */
  function liveApi(pathname) {
    var sep = pathname.indexOf('?') >= 0 ? '&' : '?';
    return window.opc.platform(pathname + sep + 'tenant_id=' + encodeURIComponent(LIVE.tenant));
  }
  function errCode(e) {
    if (!e) return '';
    if (e.code) return String(e.code);
    var m = /(E_[A-Z0-9_]+)/.exec(String(e.message || e));
    return m ? m[1] : '';
  }
  function errInfo(e) {
    return { code: errCode(e), message: String((e && e.message) || e || '未知错误') };
  }
  /* 桥接连不上：后端进程没起来、或端口不对。和「后端回了 5xx」必须分开报。 */
  function errOffline(e) { return /^E_BRIDGE_(UNREACHABLE|TIMEOUT)$/.test(errCode(e)); }

  function liveSession(sid) {
    for (var i = 0; i < LIVE.sessions.length; i++) {
      if (String(LIVE.sessions[i].session_id) === String(sid)) return LIVE.sessions[i];
    }
    return null;
  }
  function liveTitle(s) { return s && s.session_id ? '会话 #' + String(s.session_id).slice(0, 8) : '真实会话'; }
  function liveStatusText(st) { return LIVE_STATUS[st] || (st ? String(st) : '—'); }
  function liveClock(iso) {
    var t = String(iso || '');
    return t ? t.slice(5, 16).replace('T', ' ') : '—';
  }
  function livePending() {
    var n = 0;
    LIVE.reviews.forEach(function (r) { if (r && r.status === 'pending') n++; });
    return n;
  }
  function liveRowsOf(list) { return Array.isArray(list) ? list : []; }

  /* ---- 主区：状态块 ---- */
  /* data-live 同时是断言锚点：四种状态各自一个值，文案不共用 */
  function liveStateHtml(kind, title, sub, opt) {
    opt = opt || {};
    var alert = kind === 'error' || kind === 'offline';
    return '<section class="live-state live-state--' + kind + '" data-live="' + kind + '" role="' + (alert ? 'alert' : 'status') + '"' +
      (alert ? '' : ' aria-live="polite"') + '>' +
      (kind === 'loading' ? '<span class="live-skel" aria-hidden="true"><i></i><i></i><i></i></span>' : '') +
      '<div class="live-state-t">' + esc(title) + '</div>' +
      (sub ? '<div class="live-state-s">' + esc(sub) + '</div>' : '') +
      (opt.detail ? '<div class="live-state-d">' + esc(opt.detail) + '</div>' : '') +
      (opt.retry ? '<button class="live-retry" type="button" data-act="live-reload">' + (kind === 'offline' ? '重试连接' : '重新加载') + '</button>' : '') +
      '</section>';
  }
  function liveStreamHtml() {
    var p = LIVE.phase;
    if (p === 'loading' || p === 'idle') {
      return liveStateHtml('loading', '正在读取真实数据…', '正在连接本机后端并拉取会话列表');
    }
    if (p === 'offline') {
      return liveStateHtml('offline', '后端未连接', '真实数据来自本机后端；后端起来后这里会自动显示会话与产物。',
        { retry: true, detail: LIVE.error.message });
    }
    if (p === 'error') {
      return liveStateHtml('error', '真实数据加载失败', LIVE.error.message, { retry: true, detail: LIVE.error.code });
    }
    if (p === 'empty' || !LIVE.sid) {
      return liveStateHtml('empty', '还没有内容。后端还没有业务会话。', '在右上「真实工作区」跑一条真实演习后，会话和产物会出现在这里。', { retry: true });
    }
    return liveSessionHtml();
  }
  function liveSessionHtml() {
    var s = liveSession(LIVE.sid);
    var head = '<section class="live-sess" data-live-sess="1">' +
      '<div class="live-sess-h"><b>' + esc(liveTitle(s)) + '</b>' +
      '<span class="live-tag">' + esc(liveStatusText(s && s.status)) + '</span>' +
      '<span class="live-sess-t">' + esc(liveClock(s && (s.updated_at || s.created_at))) + '</span></div>' +
      '<div class="live-sess-id">' + esc(LIVE.sid) + '</div>' +
      (LIVE.body === 'ok' && LIVE.bodyError.message ? '<div class="live-warn">部分数据没读到：' + esc(LIVE.bodyError.message) + '</div>' : '') +
      '</section>';
    if (LIVE.body === 'loading' || LIVE.body === 'idle') {
      return head + liveStateHtml('loading', '正在读取这个会话的产物与复核…', '');
    }
    if (LIVE.body === 'error') {
      return head + liveStateHtml('error', '产物与复核读取失败', LIVE.bodyError.message, { retry: true, detail: LIVE.bodyError.code });
    }
    var art = liveArtifacts(), cards = art.cards;
    if (!cards.length) {
      return head + liveStateHtml('empty-session', '这个会话还没有产物。', '部门链没跑完或产物还没落盘；跑完一次真实演习后这里会出现产物卡片与复核状态。', { retry: true });
    }
    /* 卡片数严格等于接口返回的产物条数；只在复核记录里的早前产物单独说明，不混成卡片 */
    var extra = art.extra
      ? '<div class="live-note live-more" data-live-extra="' + art.extra + '">另有 ' + art.extra + ' 份早前产物只在复核记录里（右上「真实工作区」可逐条复核）</div>'
      : '';
    return head + extra + '<div class="live-cards">' + cards.map(liveCardHtml).join('') + '</div>';
  }
  function liveBase(p) { return String(p || '').split(/[\\/]/).pop() || ''; }
  function liveNorm(p) { return String(p || '').replace(/\\/g, '/').toLowerCase(); }
  /* 一张卡 = /api/artifacts 返回的一条产物（manifest.files），同一份只出一张。
     复核状态按产物路径贴到卡上；只在复核记录里出现的早前产物不再出卡（改为一行条数说明），
     这样主体里的卡片数永远等于接口返回的产物条数。 */
  function liveArtifacts() {
    var cards = [], byPath = {};
    liveRowsOf(LIVE.files).forEach(function (f) {
      var path = String(f.path || '');
      var key = liveNorm(path) || ('file:' + String(f.type || ''));
      if (byPath[key]) return;
      var c = { key: key, path: path, type: String(f.type || ''), bytes: Number(f.bytes) || 0, missing: !!f.missing, review: null };
      byPath[key] = c;
      cards.push(c);
    });
    var extraKeys = {}, extra = 0;
    liveRowsOf(LIVE.reviews).forEach(function (r) {
      if (!r) return;
      var path = String(r.artifact_path || '');
      var hit = byPath[liveNorm(path)] || null;
      if (!hit) {
        var base = liveBase(path);
        for (var i = 0; i < cards.length && !hit; i++) if (base && liveBase(cards[i].path) === base) hit = cards[i];
      }
      if (hit) { if (!hit.review) hit.review = r; return; }
      extraKeys[liveNorm(path) || ('review:' + String(r.item_key || ''))] = 1;
      extra = Object.keys(extraKeys).length;
    });
    return { cards: cards, extra: extra };
  }
  function liveCardHtml(c) {
    var rv = c.review;
    var st = LIVE_REVIEW[rv && rv.status] || ['未复核', 'gray'];
    var name = liveBase(c.path) || c.type || '产物';
    return '<article class="live-card" data-live-card="' + esc(name) + '" data-review="' + esc((rv && rv.status) || 'none') + '">' +
      '<header class="live-card-h"><span class="chip">' + esc(LIVE_TYPE[c.type] || c.type || '产物') + '</span>' +
      '<span class="live-file">' + esc(name) + '</span>' +
      '<span class="stamp ' + st[1] + '">' + st[0] + '</span></header>' +
      '<div class="live-card-b">' +
      '<div class="live-kv"><span>产物</span><code>' + esc(c.path || '—') + '</code></div>' +
      (c.bytes ? '<div class="live-kv"><span>字节</span><code>' + c.bytes + '</code></div>' : '') +
      (c.missing ? '<div class="live-warn">文件已不在磁盘上（清单标记缺失）</div>' : '') +
      (rv ? '<div class="live-kv"><span>复核编号</span><code>' + esc(rv.item_key) + '</code></div>' : '') +
      (rv && rv.review_path ? '<div class="live-kv"><span>复核文件</span><code>' + esc(rv.review_path) + '</code></div>' : '') +
      (rv && rv.reviewer_reason ? '<div class="live-note">理由：' + esc(rv.reviewer_reason) + '</div>' : '') +
      (rv ? '' : '<div class="live-note">这份产物还没进复核。</div>') +
      '</div></article>';
  }
  function liveRenderStream(mode) {
    var el = $('stream'), top = el.scrollTop;
    el.innerHTML = '<div class="grid-wrap"><div class="grid">' + liveStreamHtml() + '</div></div>';
    /* 右尺是按「会话里的一条内容」量的，真实区没有条目可量：清掉并收起 */
    var loc = $('loc');
    if (loc) { loc.hidden = true; loc.innerHTML = ''; }
    LOC.blocks = []; LOC.rows = []; LOC.byItem = {}; LOC.active = -1; LOC.on = -1;
    syncSpacer();
    if (mode === 'top') el.scrollTop = 0;
    else if (mode === 'bottom') el.scrollTop = el.scrollHeight;
    else el.scrollTop = top;
  }

  /* ---- 左侧会话列表：真实会话排在最上面 ---- */
  function liveRowNote(text, retry) {
    if (!retry) return '<div class="live-row-note">' + esc(text) + '</div>';
    return '<button class="live-row-note live-row-retry" type="button" data-act="live-reload">' + esc(text) + '</button>';
  }
  function liveListHtml() {
    var h = '<div class="grp">真实会话</div>';
    var p = LIVE.phase;
    if (p === 'loading' || p === 'idle') return h + liveRowNote('读取中…');
    if (p === 'offline') return h + liveRowNote('后端未连接 · 点此重试', true);
    if (p === 'error') return h + liveRowNote('读取失败：' + (LIVE.error.code || LIVE.error.message) + ' · 重试', true);
    if (p === 'empty' || !LIVE.sessions.length) return h + liveRowNote('暂无业务会话', true);
    var q = ui.query.trim().toLowerCase();
    var rows = LIVE.sessions.filter(function (s) {
      if (!q) return true;
      return liveTitle(s).toLowerCase().indexOf(q) >= 0 || String(s.session_id).toLowerCase().indexOf(q) >= 0;
    });
    if (!rows.length) return h + liveRowNote('没有匹配的真实会话');
    return h + rows.map(liveRowHtml).join('');
  }
  function liveRowHtml(s) {
    var sid = String(s.session_id);
    var on = isLiveConv(ui.conv) && LIVE.sid === sid;
    var pend = on ? livePending() : 0;
    return '<button class="row live' + (on ? ' on' : '') + '" type="button" data-live-sid="' + esc(sid) + '">' +
      '<span class="rav ' + (pend ? 'seal' : 'blue') + '" aria-hidden="true">会</span>' +
      '<span class="t">' + esc(liveTitle(s)) + '</span>' +
      '<span class="tag">' + esc(liveStatusText(s.status)) + '</span>' +
      '<span class="n' + (pend ? ' hot' : '') + '">' + (pend || '') + '</span>' +
      '<span class="s">' + esc(liveClock(s.updated_at || s.created_at)) + (pend ? ' · ' + pend + ' 条待复核' : '') + '</span></button>';
  }

  /* ---- 打开 / 刷新 ---- */
  function openLive(sid) {
    sid = String(sid || '');
    ui.conv = 'live';
    ui.cur = null;
    ui.detail = null;
    ui.form = {};
    if (!sid) { render('top'); return; }
    if (LIVE.sid === sid && LIVE.body === 'ok') { render('top'); return; }
    LIVE.sid = sid;
    render('top');
    liveLoadSession(sid);
  }
  function liveReload() {
    if (!liveReady()) { liveBridgeMissing(); return; }
    liveLoad();
  }
  function liveBridgeMissing() {
    LIVE.phase = 'offline';
    LIVE.error = { code: 'E_BRIDGE_MISSING', message: 'preload 桥接未就绪：主窗需要由 Electron 启动' };
    render('keep');
  }
  async function liveLoad() {
    if (!liveReady()) { liveBridgeMissing(); return; }
    var seq = ++LIVE.seq;
    LIVE.tenant = liveTenant();
    LIVE.phase = 'loading';
    LIVE.error = { code: '', message: '' };
    render('keep');
    var data = null, sessErr = null;
    try { data = await liveApi('/api/sessions'); } catch (e) { sessErr = e; }
    if (seq !== LIVE.seq) return;
    if (sessErr) {
      var info = errInfo(sessErr);
      var offline = errOffline(sessErr);
      /* 会话列表读不到：再看一眼连接探针，把「后端未连」和「接口报错」分成两句话 */
      if (!offline) {
        try { await window.opc.health(); } catch (e2) {
          if (errOffline(e2)) { offline = true; info = errInfo(e2); }
        }
        if (seq !== LIVE.seq) return;
      }
      LIVE.error = info;
      LIVE.phase = offline ? 'offline' : 'error';
      render('keep');
      return;
    }
    LIVE.sessions = liveRowsOf(data && data.sessions ? data.sessions : []);
    if (!LIVE.sessions.length) {
      LIVE.phase = 'empty';
      LIVE.sid = '';
      LIVE.files = []; LIVE.reviews = []; LIVE.body = 'idle';
      render('keep');
      return;
    }
    LIVE.phase = 'ok';
    var keep = LIVE.sid && liveSession(LIVE.sid);
    if (!keep) LIVE.sid = String(LIVE.sessions[0].session_id);
    if (LIVE.autoPick) { LIVE.autoPick = false; ui.conv = 'live'; }
    render('keep');
    liveLoadSession(LIVE.sid);
  }
  async function liveLoadSession(sid) {
    if (!sid) return;
    var seq = ++LIVE.bodySeq;
    LIVE.body = 'loading';
    LIVE.bodyError = { code: '', message: '' };
    render('keep');
    var art = null, artErr = null, rev = null, revErr = null;
    try { art = await liveApi('/api/artifacts?session_id=' + encodeURIComponent(sid)); } catch (e) { artErr = e; }
    try { rev = await liveApi('/api/reviews?session_id=' + encodeURIComponent(sid)); } catch (e) { revErr = e; }
    if (seq !== LIVE.bodySeq || String(sid) !== LIVE.sid) return;
    var manifest = art && art.result && art.result.manifest ? art.result.manifest : null;
    var files = manifest && Array.isArray(manifest.files) ? manifest.files : [];
    var rows = rev && Array.isArray(rev.reviews) ? rev.reviews : [];
    LIVE.files = files;
    LIVE.reviews = rows;
    /* 404 E_ARTIFACT_NOT_FOUND 是「这个会话还没有产物」，不是读取失败 */
    var artFatal = !!artErr && errCode(artErr) !== 'E_ARTIFACT_NOT_FOUND';
    var hasData = files.length > 0 || rows.length > 0;
    if (!hasData && (artFatal || revErr)) {
      LIVE.body = 'error';
      LIVE.bodyError = errInfo(artFatal ? artErr : revErr);
    } else {
      LIVE.body = 'ok';
      LIVE.bodyError = artFatal ? errInfo(artErr) : (revErr ? errInfo(revErr) : { code: '', message: '' });
    }
    render('keep');
  }
  function liveBoot() {
    LIVE.tenant = liveTenant();
    LIVE.autoPick = true;
    /* 主区跟证据面板认同一个 session：面板记在 localStorage 里的那个优先，其次才是最近的 */
    var want = '';
    try { want = localStorage.getItem('opc-live-session') || ''; } catch (e) { want = ''; }
    LIVE.sid = want;
    liveLoad();
  }

  /* ── 会话列表 ── */
  /* 头像可自定义：staff / dept / conv 上的 avatar 字段给图片地址就用图片；否则按 color + 首字 */
  function avatarHtml(conv, name) {
    var s = conv.type === 'emp' ? D.staff[conv.emp] : null;
    var d = conv.type === 'dept' ? deptOf(conv.dept) : null;
    var img = (s && s.avatar) || (d && d.avatar) || conv.avatar;
    if (img) return '<span class="rav" aria-hidden="true"><img src="' + esc(img) + '" alt=""></span>';
    var color = (s && s.color) || (d && d.color) || 'ink';
    var ch = (s && s.initial) || name.charAt(0);
    return '<span class="rav ' + color + '" aria-hidden="true">' + esc(ch) + '</span>';
  }
  function rowHtml(conv, kind, name, tag) {
    var c = countOf(conv);
    var pr = prefOf(conv.id);
    var n = c.pending, hot = true;
    if (!n) { n = conv.unread; hot = false; }
    if (pr.mute) hot = false;
    var sub = pr.fold ? '已折叠' : (conv.hasCards ? previewFor(conv, c) : conv.preview);
    return '<button class="row ' + kind + (conv.id === ui.conv ? ' on' : '') + (pr.fold ? ' folded' : '') + '" data-conv="' + conv.id + '">' +
      avatarHtml(conv, name) +
      '<span class="t">' + esc(name) + (pr.pin ? '<i class="pin" title="已置顶">置顶</i>' : '') + '</span><span class="tag">' + tag + '</span>' +
      '<span class="n' + (hot && n ? ' hot' : '') + '">' + (n || '') + '</span>' +
      '<span class="s">' + esc(sub) + '</span></button>';
  }
  function renderList() {
    var q = ui.query.trim().toLowerCase();
    var groups = [{ label: '今天', rows: [] }, { label: '未派驻', rows: [] }, { label: '系统', rows: [] }];
    D.depts.forEach(function (d) {
      var conv = D.convs['dept:' + d.id];
      var deptHit = !q || d.name.toLowerCase().indexOf(q) >= 0;
      var empHits = d.members.filter(function (m) { return D.staff[m].name.toLowerCase().indexOf(q) >= 0; });
      var g = d.members.length ? groups[0] : groups[1];
      if (deptHit) g.rows.push({ conv: conv, html: rowHtml(conv, 'dept' + (d.members.length ? '' : ' void'), d.name, d.members.length ? '群' : '空') });
      d.members.forEach(function (m) {
        if (deptHit || empHits.indexOf(m) >= 0) g.rows.push({ conv: D.convs['emp:' + m], html: rowHtml(D.convs['emp:' + m], 'emp', D.staff[m].name, '私') });
      });
    });
    if (!q || '系统通知'.indexOf(q) >= 0) groups[2].rows.push({ conv: D.convs['notice'], html: rowHtml(D.convs['notice'], 'notice', '系统通知', '通知') });
    var html = '';
    groups.forEach(function (g) {
      if (!g.rows.length) return;
      /* 置顶的会话排在本组最前 */
      var rows = g.rows.slice().sort(function (a, b) {
        return (prefOf(a.conv.id).pin ? 0 : 1) - (prefOf(b.conv.id).pin ? 0 : 1);
      });
      html += '<div class="grp">' + g.label + '</div>' + rows.map(function (r) { return r.html; }).join('');
    });
    /* 真实会话排在最上面：主区打开的会话和这里的高亮永远一致 */
    $('rows').innerHTML = liveListHtml() + (html || '<div class="no-match">没有匹配的部门或员工</div>');
    var total = totalPending() + livePending();
    $('navBadge').textContent = total;
    $('navBadge').hidden = total === 0 || !ui.badge;
    $('listPending').textContent = total;
    var listBudget = $('listBudget'), listDuty = $('listDuty');
    if (listBudget) listBudget.textContent = D.budget + '%';
    if (listDuty) listDuty.textContent = onDutyCount() + ' / ' + slotCount();
  }

  /* 真实会话的头部：只读，右侧只给一个重新读取的口子；快捷胶囊属于演示会话，这里清空 */
  function liveHead() {
    var s = liveSession(LIVE.sid);
    $('chatHead').innerHTML = '<h1>' + esc(liveTitle(s)) + '</h1>' +
      '<span class="tag">真实数据 · 只读</span>' +
      '<span class="sub">' + esc(liveStatusText(s && s.status)) + (s ? ' · ' + esc(liveClock(s.updated_at || s.created_at)) : '') + '</span>' +
      '<span class="c-h-r"><button class="hd-detail" type="button" data-act="live-reload" title="重新读取会话、产物与复核">' +
      '<span>刷新</span></button></span>';
    var ql = $('qLayer');
    if (ql) ql.innerHTML = '';
  }

  /* ── 会话头部与输入框 ── */
  function renderHead() {
    var conv = D.convs[ui.conv];
    /* 主区只要显示的是真实数据（含加载/失败/未连），头部就跟真实数据走，刷新口一直可用 */
    if (isLiveConv(ui.conv) || LIVE.phase !== 'ok') { liveHead(); return; }
    if (!conv) return;
    var h = '';
    if (conv.type === 'emp') {
      var s = D.staff[conv.emp];
      h += '<h1>' + esc(s.name) + '</h1><span class="tag">私聊</span><span class="sub">' + esc(deptOf(s.dept).name) + ' · ' + s.duty + '</span>';
    } else if (conv.type === 'dept') {
      var d = deptOf(conv.dept);
      h += '<h1>' + esc(d.name) + '</h1><span class="tag">群聊</span><span class="sub">' + (d.members.length ? d.members.length + ' 人在编' : '未派驻') + '</span>';
    } else {
      h += '<h1>系统通知</h1><span class="tag">只读</span>';
    }
    /* 头部：左边这组字始终靠左，右栏开关顶到最右边 */
    h += '<span class="c-h-r"><button class="hd-detail" type="button" data-act="q-detail" aria-pressed="' +
      (ui.detail ? 'true' : 'false') + '" title="右栏详情">' + ICON.panel + '<span>右栏</span></button></span>';
    $('chatHead').innerHTML = h;
    /* 快捷胶囊留在对话内容区右上角（消息流之上那条 .q-layer 带）：位置不动，展开时先横向再纵向 */
    var ql = $('qLayer');
    if (ql) {
      ql.innerHTML = '<span class="q-anchor">' +
        '<button class="q-cap" type="button" data-act="quick" aria-expanded="' + (ui.quick ? 'true' : 'false') + '" aria-haspopup="dialog" title="当前会话与便捷功能">' +
        ICON.grid + '<span>快捷</span></button>' + quickCardHtml() + '</span>';
    }
    if (ui.quick && !qAnim) quickSync();
  }
  function syncSpacer() {
    var st = $('stream'), layer = $('composerLayer');
    $('chat').style.setProperty('--sbw', (st.offsetWidth - st.clientWidth) + 'px');
    st.style.paddingBottom = (layer.hidden ? 0 : layer.offsetHeight + 16) + 'px';
  }
  function syncSend() {
    var say = $('say');
    $('sendBtn').disabled = say.disabled || !say.value.trim();
  }
  function autosize() {
    var ta = $('say');
    ta.style.height = 'auto';
    ta.style.height = Math.max(24, Math.min(160, ta.scrollHeight)) + 'px';
    syncSpacer();
  }
  function renderComposer() {
    var conv = D.convs[ui.conv];
    var layer = $('composerLayer'), say = $('say');
    /* 真实会话是只读证据区：不挂输入框，避免把要求发进一个不存在的会话 */
    if (!conv) {
      layer.hidden = true;
      say.disabled = true;
      $('ctxName').textContent = liveTitle(liveSession(LIVE.sid));
      $('ctxAv').textContent = '会';
      $('budget').textContent = D.budget + '%';
      autosize();
      syncSend();
      return;
    }
    var nobody = conv.type === 'dept' && !deptOf(conv.dept).members.length;
    layer.hidden = conv.type === 'notice';
    say.disabled = nobody || conv.type === 'notice';
    say.placeholder = nobody ? '未派驻，没有人会回你' : (conv.type === 'dept' ? '在群里说一句' : '提一句要求');
    var name = conv.type === 'emp' ? D.staff[conv.emp].name : (conv.type === 'dept' ? deptOf(conv.dept).name : '系统通知');
    $('ctxName').textContent = name;
    $('ctxAv').textContent = name.charAt(0);
    $('budget').textContent = D.budget + '%';
    autosize();
    syncSend();
  }

  /* ── 消息流 ── */
  function msgHtml(it) {
    var s = D.staff[it.from];
    return '<div class="msg"><div class="av ' + s.color + '">' + s.initial + '</div><div>' +
      '<div class="who"><b>' + esc(s.name) + '</b> · ' + it.at + '</div><p>' + esc(it.text) + '</p></div></div>';
  }
  function procHtml(it) {
    var s = D.staff[it.from], open = !!ui.open[it.k];
    var rows = it.calls.map(function (c) { return '<div>' + esc(c[0]) + ' · ' + esc(c[1]) + ' → ' + esc(c[2]) + '</div>'; }).join('');
    var subs = it.subs.map(function (x) { return '<div>' + esc(x) + '</div>'; }).join('');
    return '<div class="msg"><div class="av ' + s.color + '">' + s.initial + '</div><div>' +
      '<div class="who"><b>' + esc(s.name) + '</b> · ' + it.at + '</div>' +
      '<button class="proc" data-act="proc" data-k="' + it.k + '" aria-expanded="' + open + '">' +
      '<span>' + esc(it.summary) + '</span><span class="tw">' + (open ? '收起' : '展开') + '</span>' +
      '<span class="concl">' + esc(it.concl) + '</span></button>' +
      (open ? '<div class="proc-d">' + rows + '<div class="sub-h">子会话</div>' + subs + '</div>' : '') +
      '</div></div>';
  }
  function sysHtml(it) {
    return '<div class="sys"><time>' + it.at + '</time><span>' + esc(it.text) + '</span>' +
      '<button class="lk" data-act="jump" data-to="' + esc(it.link) + '">' + esc(it.link) + '</button></div>';
  }
  function emptyHtml(it) {
    return '<div class="empty-card"><h3>未派驻</h3><p>' + esc(it.reason) + '</p>' +
      '<div class="cond">' + esc(it.cond) + '</div><button class="btn" disabled>派驻（未开放）</button></div>';
  }
  function noticeHtml(it) {
    return '<ul class="notice-list">' + it.rows.map(function (r) {
      return '<li><time>' + esc(r.at) + '</time><span>' + esc(r.text) + '</span>' +
        '<button class="lk" data-act="jump" data-to="' + esc(r.link) + '">' + esc(r.link) + '</button></li>';
    }).join('') + '</ul>';
  }



  /* 卡片堆：会话里连续的卡片叠成一叠，只展开一张；右侧点状快捷栏切换
     叠在上面的那些只露一条头（类型 · 编号 · 标题 · 印章），点它就换到前台 */
  function deckTitle(c) {
    if (c.type === 'draft') return c.title;
    if (c.type === 'lead') return c.name;
    return '给 ' + c.forName;
  }
  function deckHtml(cards, startIdx, label, key) {
    key = key || cards[0].id;
    var cur = ui.deck[key];
    if (cur == null || cur < 0 || cur >= cards.length) cur = 0;
    ui.deck[key] = cur;
    var ids = cards.map(function (c) { return c.id; }).join(',');
    /* 层序：当前在最前，其余往后排，每张往上错 6px —— 一叠竖着的卡 */
    var order = [];
    for (var d = 0; d < cards.length; d++) order.push(cards[(cur + d) % cards.length].id);
    var h = '<div class="deck" data-i="' + startIdx + '" data-key="' + key + '" data-ids="' + ids +
      '" style="--bands:' + (cards.length - 1) + '">' +
      '<div class="deck-main"><div class="deck-stack"><div class="deck-pile">';
    order.forEach(function (cid, d) {
      var cd = D.cards[cid];
      h += '<div class="deck-layer' + (d === 0 ? ' on' : '') + '" data-id="' + cid + '" data-i="' + (startIdx + cards.indexOf(cd)) +
        '" style="--d:' + d + ';transform:translateY(' + (-6 * d) + 'px)">' + cardHtml(cd) + '</div>';
    });
    h += '</div></div></div><div class="deck-side">' + (label ? '<span class="deck-lbl">' + esc(label) + '</span>' : '') +
      '<nav class="deck-rail" aria-label="卡片快捷栏">';
    cards.forEach(function (c, i) {
      var cd = D.cards[c.id], st = stampOf(cd);
      h += '<button class="deck-dot' + (i === cur ? ' on' : '') + '" type="button" data-act="deck-page" data-id="' + cd.id +
        '" aria-label="第 ' + (i + 1) + ' 张 · ' + esc(typeName(cd) + ' ' + cd.no) +
        '" title="' + esc(typeName(cd) + ' ' + cd.no + ' · ' + deckTitle(cd) + ' · ' + st.text) + '"></button>';
    });
    h += '</nav><span class="deck-n">第 ' + (cur + 1) + ' / ' + cards.length + ' 张</span></div></div>';
    return h;
  }
  /* 换层：旧卡上滑进叠里，新卡从叠里滑到前面；高度也跟着过渡，不硬跳 */
  function deckSwitch(deck, id, manual) {
    var ids = (deck.dataset.ids || '').split(',');
    var k = ids.indexOf(id);
    if (k < 0) return;
    if (manual !== false) deck._pgOff = true;
    var all = [].slice.call(deck.querySelectorAll('.deck-layer'));
    var layers = {};
    all.forEach(function (l) { layers[l.dataset.id] = l; });
    var cur = deck.querySelector('.deck-layer.on');
    if (!cur || cur.dataset.id === id) return;
    var next = layers[id];
    if (!next) return;
    var pile = deck.querySelector('.deck-pile');
    var newD = {}, d;
    for (d = 0; d < ids.length; d++) newD[ids[(k + d) % ids.length]] = d;
    /* 后层卡片被裁成 6px 卡边，量它本体才是新卡的自然高度 */
    var cardEl = next.firstElementChild;
    var h0 = pile.offsetHeight, h1 = cardEl ? cardEl.offsetHeight : next.offsetHeight;

    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    /* 新卡先按旧卡的高度摆着，换层时高度一起过渡 */
    if (h1 !== h0 && !reduce) {
      next.style.height = h0 + 'px';
      next.style.overflow = 'hidden';
    }

    /* 旧卡先按住高度：它退到叠里时缩成一条边，不会挂在前卡下面 */
    cur.style.height = h0 + 'px';
    cur.style.overflow = 'hidden';

    cur.classList.remove('on');
    next.classList.add('on');
    all.forEach(function (l) {
      var dd = newD[l.dataset.id];
      l.style.setProperty('--d', dd);
      l.style.transform = 'translateY(' + (-6 * dd) + 'px)';
    });
    /* 高度过渡：新卡从旧卡的高度长到自己的高度 */
    if (h1 !== h0 && !reduce) {
      var ha = next.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }],
        { duration: 280, easing: 'cubic-bezier(.2,.8,.25,1)' });
      if (ha.finished && ha.finished.then) ha.finished.then(function () {
        next.style.height = ''; next.style.overflow = '';
      }, function () {});
    }
    /* 旧卡缩回一条边 */
    if (!reduce) {
      var ho = cur.animate([{ height: h0 + 'px' }, { height: '6px' }],
        { duration: 280, easing: 'cubic-bezier(.2,.8,.25,1)' });
      if (ho.finished && ho.finished.then) ho.finished.then(function () {
        cur.style.height = ''; cur.style.overflow = '';
      }, function () {});
    }
    /* 新卡淡入：旧卡留在下面被盖住，是叠化不是硬切 */
    if (deck._fade) { try { deck._fade.cancel(); } catch (err) {} deck._fade = null; }
    if (!reduce) {
      var an = next.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: 'ease' });
      deck._fade = an;
      if (an.finished && an.finished.then) an.finished.then(function () { deck._fade = null; }, function () {});
    }

    /* 动画走完把锁高解开，卡片之后还能再展开 */
    clearTimeout(deck._deckT);
    deck._deckT = setTimeout(function () {
      all.forEach(function (l) { l.style.height = ''; l.style.overflow = ''; });
    }, 400);

    ui.deck[deck.dataset.key] = k;
    [].slice.call(deck.querySelectorAll('.deck-dot')).forEach(function (b, i) { b.classList.toggle('on', i === k); });
    var n = deck.querySelector('.deck-n');
    if (n) n.textContent = '第 ' + (k + 1) + ' / ' + ids.length + ' 张';
  }
  /* ── 长卡片自动分段读 ──
     卡片被切在视口下沿时，用户不该自己拖：停手一会儿，系统一屏一屏往下带，
     读完这张顺手翻下一张。手动点过圆点、按过数字键、滚过轮子 = 用户接管。 */
  var PG_SETTLE = 1100, PG_STEP = 900;
  var pg = { touched: false, at: 0 };
  /* 卡片在消息流里的位置（布局像素） */
  function pgTop(deck, on) {
    var st = $('stream'), sr = st.getBoundingClientRect();
    return st.scrollTop + zpx(on.getBoundingClientRect().top - sr.top);
  }
  function pgScroll(st, top) {
    st._auto = true;
    st.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    setTimeout(function () { st._auto = false; }, 700);
  }
  function pgStep(deck) {
    var st = $('stream');
    var on = deck.querySelector('.deck-layer.on');
    if (!on) return;
    var card = on.firstElementChild || on;
    var top = pgTop(deck, on), bottom = top + card.offsetHeight;
    var viewEnd = st.scrollTop + st.clientHeight;
    if (bottom > viewEnd + 24) {
      /* 这张还没读完 → 往下带一段（一屏以内） */
      var need = bottom + 24 - viewEnd;
      var step = Math.min(need, Math.max(120, st.clientHeight - 64));
      pgScroll(st, st.scrollTop + step);
      return;
    }
    /* 读完了 → 顺手翻下一张（只翻一次，翻完就停） */
    if (deck._pgFlip) { deck._pg = 'done'; return; }
    var ids = (deck.dataset.ids || '').split(',');
    var cur = ids.indexOf(on.dataset.id);
    if (cur < 0 || cur >= ids.length - 1) { deck._pg = 'done'; return; }
    deck._pgFlip = true;
    deckSwitch(deck, ids[cur + 1], false);
    ui.deckFocus = deck.dataset.key;
    var on2 = deck.querySelector('.deck-layer.on');
    if (on2) pgScroll(st, pgTop(deck, on2) - 8);
  }
  function pgTick() {
    if (ui.page !== 'chat' || !pg.touched) return;
    var nowT = Date.now();
    if (nowT - pg.at < PG_SETTLE) return;
    var st = $('stream');
    var decks = st.querySelectorAll('.deck');
    for (var i = 0; i < decks.length; i++) {
      var deck = decks[i];
      if (deck._pgOff || deck._pg === 'done') continue;
      var on = deck.querySelector('.deck-layer.on');
      if (!on) continue;
      var card = on.firstElementChild || on;
      var sr = st.getBoundingClientRect(), r = on.getBoundingClientRect();
      if (r.bottom < sr.top || r.top > sr.bottom) continue;   /* 不在视野里，不管 */
      var top = pgTop(deck, on);
      var cut = top + card.offsetHeight - (st.scrollTop + st.clientHeight);
      if (!deck._pg) {
        if (cut < 24) continue;                                 /* 这张没被切 → 不带也不翻 */
        deck._pg = 'paging';
      }
      if (nowT < (deck._pgNext || 0)) continue;
      deck._pgNext = nowT + PG_STEP;
      pgStep(deck);
      return;
    }
  }

  /* 会话条目带索引：给右侧刻度条做定位锚点 */
  function renderItem(it, i) {
    return renderItemInner(it).replace(/^<([a-z]+)/, '<$1 data-i="' + i + '"');
  }
  function renderItemInner(it) {
    switch (it.t) {
      case 'msg': return msgHtml(it);
      case 'me': return '<div class="msg mine"><div class="bubble">' + esc(it.text) + '</div><time>' + it.at + '</time></div>';
      case 'proc': return procHtml(it);
      case 'card': return cardHtml(D.cards[it.id]);
      case 'sys': return sysHtml(it);
      case 'empty': return emptyHtml(it);
      case 'notice': return noticeHtml(it);
    }
    return '';
  }
  function renderStream(mode) {
    var el = $('stream'), top = el.scrollTop;
    /* 办公室 / 看板 / 设置页：会话区是隐藏的，不要留一份重复 DOM（重复 id、键盘快捷键会打到看不见的卡上） */
    if (ui.page !== 'chat') { el.innerHTML = ''; return; }
    /* 真实数据：主体先看数据状态（加载 / 失败 / 未连 / 真空），就绪后按选中会话出产物与复核 */
    if (LIVE.phase !== 'ok' || isLiveConv(ui.conv)) { liveRenderStream(mode); return; }
    var conv = D.convs[ui.conv];
    var head = '';
    if (conv.hasCards && !countOf(conv).pending) head = '<div class="none">今天没有要你拍板的事 · 下次作业 09:00</div>';
    var items = conv.items, html = '', i = 0;
    if (!items.length) html = '<div class="none">系统通知暂无条目。</div>';
    while (i < items.length) {
      if (items[i].t === 'card') {
        var j = i; while (j < items.length && items[j].t === 'card') j++;
        html += deckHtml(items.slice(i, j), i);
        i = j;
      } else if (items[i].t === 'group') {
        var g = items[i];
        html += deckHtml(g.ids.map(function (id) { return D.cards[id]; }), i, g.label, g.key);
        i++;
      } else {
        html += renderItem(items[i], i); i++;
      }
    }
    el.innerHTML = '<div class="grid-wrap"><div class="grid">' + head + html + '</div></div>';
    syncSpacer();
    if (mode === 'top') el.scrollTop = 0;
    else if (mode === 'bottom') el.scrollTop = el.scrollHeight;
    else el.scrollTop = top;
    locBuild();
    locLayout();
  }

  /* ── 快速定位刻度条：会话栏左侧的竖尺 ──
     一排短横杠，一杠 = 会话里的一条内容；悬浮浮出一张清单，
     清单一行一条（我的提问 / 员工回答 / 产物 / 系统），点一行直接跳过去。 */
  var LOC = { blocks: [], rows: [], byItem: {}, active: -1, on: -1, hideT: null };

  function locState(c) {
    if (c.conflict && c.state === 'pending') return '硬拦';
    return { pending: '待拍板', approved: '已批准', rejected: '已打回', sent: '已发出' }[c.state] || '';
  }
  /* 一条内容 = 清单里的一项，分三组：我的要求 / 员工回复 / 产物等 */
  function locRow(it) {
    var g = 'art', tag = '', txt = '', st = '', cls = '', title = '', body = '', time = '';
    if (it.t === 'me') {
      g = 'ask'; tag = '提问'; txt = it.text;
    } else if (it.t === 'msg') {
      g = 'reply'; tag = '回答'; txt = it.text; time = it.at || '';
      var sp = splitSentence(it.text);
      title = sp.t; body = sp.b;
    } else if (it.t === 'proc') {
      g = 'art'; tag = '过程'; title = it.summary || '过程'; body = it.concl || ''; txt = title;
    } else if (it.t === 'card') {
      var c = D.cards[it.id];
      if (!c) return null;
      g = 'art'; tag = '产物'; title = c.no + ' · v' + c.version; body = deckTitle(c); txt = title;
      st = locState(c); cls = 'st-' + c.state;
    } else if (it.t === 'group') {
      var pend = 0;
      it.ids.forEach(function (id) { if (D.cards[id] && D.cards[id].state === 'pending') pend++; });
      g = 'art'; tag = '产物'; title = it.label; body = '共 ' + it.ids.length + ' 张'; txt = title;
      st = pend ? pend + ' 待拍板' : '已处理'; cls = pend ? 'st-pending' : 'st-mix';
    } else if (it.t === 'sys') {
      g = 'art'; tag = '系统'; title = '系统通知'; body = it.text || ''; txt = it.text || '';
    } else if (it.t === 'empty') {
      g = 'art'; tag = '空岗'; title = '未派驻'; body = it.reason || ''; txt = it.reason || '';
    } else if (it.t === 'notice') {
      var rs = it.rows || [];
      g = 'art'; tag = '通知'; title = '系统通知';
      body = rs.length ? rs.length + ' 条 · ' + rs[0].text : '系统通知';
      txt = body;
    } else return null;
    return { g: g, tag: tag, txt: txt, title: title, body: body, time: time, st: st, cls: cls };
  }
  /* 一句话拆成「标题 + 正文」：第一个句号前是标题，后面是正文 */
  function splitSentence(s) {
    var t = String(s || '').trim();
    var m = t.match(/^[\s\S]*?[。！？]/);
    if (m && m[0].length < t.length) return { t: m[0], b: t.slice(m[0].length).trim() };
    return { t: t, b: '' };
  }
  /* 量出每条内容在滚动内容里的位置，画成刻度 */
  function locBuild() {
    var el = $('loc'), stream = $('stream');
    if (!el || !stream) return;
    var conv = D.convs[ui.conv];
    var grid = stream.querySelector('.grid');
    if (!grid) { el.innerHTML = ''; return; }
    var sRect = stream.getBoundingClientRect();
    var kids = grid.children, blocks = [], cur = null;
    for (var i = 0; i < kids.length; i++) {
      var kid = kids[i], di = kid.getAttribute('data-i');
      if (di !== null) { cur = { i: parseInt(di, 10), els: [kid] }; blocks.push(cur); }
      else if (cur) cur.els.push(kid);
    }
    blocks.forEach(function (b) {
      var top = 1e9, bot = -1e9;
      b.els.forEach(function (e) {
        var r = e.getBoundingClientRect();
        var t = zpx(r.top - sRect.top) + stream.scrollTop;
        if (t < top) top = t;
        if (t + zpx(r.height) > bot) bot = t + zpx(r.height);
      });
      b.top = top; b.h = Math.max(8, bot - top);
    });
    LOC.blocks = blocks;
    LOC.rows = [];
    LOC.byItem = {};
    conv.items.forEach(function (it, i) {
      var r = locRow(it);
      if (!r) return;
      LOC.rows.push({ i: i, g: r.g, tag: r.tag, txt: r.txt, title: r.title, body: r.body, time: r.time, st: r.st, cls: r.cls });
      LOC.byItem[i] = r;
    });
    LOC.active = locActive();
    locPaint();
  }
  /* 当前视口停在第几条 */
  function locActive() {
    var stream = $('stream');
    if (!stream || !LOC.blocks.length) return -1;
    var y = stream.scrollTop + 24, act = LOC.blocks[0].i;
    LOC.blocks.forEach(function (b) { if (b.top <= y) act = b.i; });
    return act;
  }
  function locPaint() {
    var el = $('loc'), stream = $('stream');
    if (!el || !stream || el.hidden) return;
    LOC.on = -1;
    var H = el.clientHeight;
    var html = '';
    /* 紧凑一列：等距短杠、整体居中，不再稀稀拉拉拉满一屏 */
    var DH = 4, n = LOC.blocks.length;
    var PITCH = n ? Math.min(10, Math.max(4, (H - 16) / n)) : 10;
    var top0 = n ? Math.max(0, (H - n * PITCH) / 2) : 0;
    LOC.blocks.forEach(function (b, idx) {
      var t = top0 + idx * PITCH;
      var label = (LOC.byItem[b.i] || {}).txt || '';
      html += '<button class="loc-tick' + (b.i === LOC.active ? ' on' : '') + '" type="button" data-b="' + b.i + '"' +
        ' style="--t:' + t.toFixed(1) + 'px;--h:' + DH + 'px"' +
        ' title="' + esc(label) + '" aria-label="' + esc(label) + '"></button>';
    });
    html += '<div class="loc-panel" id="locPanel" hidden>';
    /* 详情卡拆成三张：我的要求 / 员工回复 / 产物等 */
    [{ g: 'ask', name: '我的要求' }, { g: 'reply', name: '员工回复' }, { g: 'art', name: '产物等' }].forEach(function (G) {
      var rows = LOC.rows.filter(function (r) { return r.g === G.g; });
      if (!rows.length) return;
      html += '<section class="dc-sec"><h4 class="dc-h">' + esc(G.name) + '<i>' + rows.length + '</i></h4><div class="dc-items">';
      rows.forEach(function (r) {
        if (G.g === 'ask') {
          /* 我的要求：一条气泡 */
          html += '<button class="loc-row dc-bub" type="button" data-b="' + r.i + '">' +
            '<span class="tx">' + esc(r.txt) + '</span></button>';
        } else {
          /* 员工回复 / 产物：一张卡（标题 + 时间/状态 + 正文） */
          html += '<button class="loc-row dc-card" type="button" data-b="' + r.i + '">' +
            '<span class="dc-t">' + esc(r.title) + '</span>' +
            '<span class="dc-m">' +
              (r.time ? '<span class="dc-time">' + esc(r.time) + '</span>' : '') +
              (r.st ? '<span class="dc-st ' + r.cls + '">' + esc(r.st) + '</span>'
                    : '<span class="dc-go">' + ICON.chevR + '</span>') +
            '</span>' +
            (r.body ? '<span class="dc-b">' + esc(r.body) + '</span>' : '') +
            '</button>';
        }
      });
      html += '</div></section>';
    });
    html += '</div>';
    el.innerHTML = html;
  }
  function locLayout() {
    var el = $('loc'), chat = $('chat'), stream = $('stream');
    if (!el || !chat) return;
    if (ui.page !== 'chat') { el.hidden = true; return; }
    var cRect = chat.getBoundingClientRect(), sRect = stream.getBoundingClientRect();
    var grid = stream.querySelector('.grid');
    if (!grid) { el.hidden = true; return; }
    /* 真实数据主体没有「一条内容」可量：没刻度就不显示这把尺 */
    if (!LOC.blocks.length) { el.hidden = true; el.innerHTML = ''; return; }
    if (zpx(cRect.width) < 780) { el.hidden = true; return; }
    var gRect = grid.getBoundingClientRect();
    var cols = getComputedStyle(grid).gridTemplateColumns.split(' ').map(parseFloat);
    var col1 = cols[0] || 40;
    var lineX = zpx(gRect.left - cRect.left) + col1 / 2;
    var compH = $('composerLayer').hidden ? 0 : $('composerLayer').offsetHeight;
    el.hidden = false;
    el.style.top = zpx(sRect.top - cRect.top).toFixed(0) + 'px';
    el.style.height = Math.max(160, zpx(sRect.height) - compH).toFixed(0) + 'px';
    el.style.left = (lineX - 20).toFixed(0) + 'px';
    el.style.right = 'auto';
    locPaint();
  }
  /* 高亮当前那一条：刻度变蓝，清单里对应那行也选中 */
  function locActiveSet(bi) {
    var el = $('loc');
    if (!el) return;
    var ts = el.querySelectorAll('.loc-tick');
    for (var i = 0; i < ts.length; i++) {
      ts[i].classList.toggle('on', ts[i].getAttribute('data-b') === String(bi));
    }
    var rs = el.querySelectorAll('.loc-row');
    for (var j = 0; j < rs.length; j++) {
      rs[j].classList.toggle('on', rs[j].getAttribute('data-b') === String(bi));
    }
  }
  function locShow() {
    if (LOC.hideT) { clearTimeout(LOC.hideT); LOC.hideT = null; }
    var panel = $('locPanel');
    if (!panel) return;
    panel.hidden = false;
    panel.classList.add('on');
  }
  function locHover(tick) {
    var panel = $('locPanel');
    if (!panel) return;
    var bi = parseInt(tick.getAttribute('data-b'), 10);
    locShow();
    LOC.on = bi;
    locActiveSet(bi);
    var box = $('loc');
    requestAnimationFrame(function () {
      var H = box.clientHeight;
      panel.style.maxHeight = Math.min(560, Math.max(220, H)) + 'px';
      var ph = panel.offsetHeight;
      var tc = tick.offsetTop + tick.offsetHeight / 2;
      var y = tc - ph / 2;
      if (y < 0) y = 0;
      if (y > H - ph) y = Math.max(0, H - ph);
      panel.style.top = y.toFixed(0) + 'px';
      var row = panel.querySelector('.loc-row[data-b="' + bi + '"]');
      if (row) panel.scrollTop = Math.max(0, row.offsetTop - (panel.clientHeight - row.offsetHeight) / 2);
    });
  }
  function locHide() {
    if (LOC.hideT) clearTimeout(LOC.hideT);
    LOC.hideT = setTimeout(function () {
      LOC.hideT = null;
      var panel = $('locPanel');
      if (panel) { panel.classList.remove('on'); panel.hidden = true; }
      LOC.on = -1;
      LOC.active = locActive();
      locActiveSet(LOC.active);
    }, 180);
  }
  function locJump(bi) {
    var stream = $('stream');
    var b = null;
    LOC.blocks.forEach(function (x) { if (x.i === bi) b = x; });
    if (!b) return;
    stream.scrollTo({ top: Math.max(0, b.top - 16), behavior: reduced() ? 'auto' : 'smooth' });
    var el = b.els[0];
    if (el) {
      el.classList.remove('loc-flash');
      void el.offsetWidth;
      el.classList.add('loc-flash');
      setTimeout(function () { el.classList.remove('loc-flash'); }, 1100);
    }
  }

  /* ── 卡片 ── */
  function auditListHtml(c) {
    return '<ul class="audit-list">' + c.audit.items.map(function (i) {
      return '<li><i class="mk' + (i.ok ? '' : ' bad') + '"></i><span><span class="nm">' + esc(i.name) +
        '</span><br><span class="dt">' + esc(i.detail) + '</span></span></li>';
    }).join('') + '</ul>';
  }
  function bodyHtml(c) {
    var h = '';
    if (c.type === 'draft') {
      h += '<h3>' + esc(c.title) + '</h3><p class="body">' + esc(c.body) + '</p>' +
        '<div class="meta"><span>渠道 <b>' + esc(c.channel) + '</b></span><span class="num">' + c.words + ' 字</span></div>';
    } else if (c.type === 'lead') {
      h += '<h3>' + esc(c.name) + '</h3><p class="body">' + esc(c.hit) + '</p>' +
        '<div class="meta"><span>平台 <b>' + esc(c.platform) + '</b></span><span>抓取 <b class="num">' + c.at + '</b></span></div>';
    } else {
      h += '<h3>给 ' + esc(c.forName) + '</h3><p class="body quote">' + esc(c.body) + '</p>' +
        '<div class="meta"><span class="num">' + c.body.length + ' 字</span><span>理由 <b>' + esc(c.rationale) + '</b></span></div>';
    }
    if (c.conflict) {
      h += '<div class="conflict"><b>冲突硬拦 · 无法判先后</b>' + esc(c.conflict.why) +
        '<div class="why">A：' + esc(c.conflict.a) + '<br>B：' + esc(c.conflict.b) + '</div>' +
        '<div class="why">' + esc(c.conflict.need) + ' <button class="why-link" data-act="detail" data-id="' + c.id + '">看详情</button></div></div>';
    }
    if (c.type === 'opener' && D.cards[c.forId] && D.cards[c.forId].conflict) {
      h += '<div class="conflict"><b>暂不能批准</b>对应目标客户存在冲突硬拦，裁定前不建议发出。' +
        '<div class="why"><button class="why-link" data-act="detail" data-id="' + c.forId + '">看冲突详情</button></div></div>';
    }
    if (c.resolved) h += '<p class="resolved">已人工裁定：' + esc(c.resolved) + '</p>';
    if (c.reason) h += '<p class="reason">打回理由：' + esc(c.reason) + '</p>';
    if (c.state === 'approved') {
      h += '<p class="note">' + (c.type === 'lead' ? '已批准 · 已进今日名单。'
        : '已批准 · 未发出。发出这一步由你点：复制文案 → 打开平台 → 标记已发出。') + '</p>';
    }
    return h;
  }
  function formHtml(c, f) {
    var h = '<div class="form on" data-form="' + c.id + '">';
    if (f.mode === 'edit') {
      if (c.type === 'draft') {
        h += '<div class="field"><label for="ft-' + c.id + '">标题</label><input id="ft-' + c.id + '" type="text" value="' + esc(c.title) + '"></div>';
      }
      h += '<div class="field"><label for="fb-' + c.id + '">' + (c.type === 'opener' ? '开场句' : '正文（节选）') +
        '</label><textarea id="fb-' + c.id + '">' + esc(c.body) + '</textarea></div>' +
        '<p class="err" role="alert"></p><div class="form-acts">' +
        '<button class="btn primary" data-act="submit" data-id="' + c.id + '">保存这一句</button>' +
        '<button class="btn" data-act="cancel" data-id="' + c.id + '">取消<kbd>Esc</kbd></button></div>';
    } else {
      h += '<div class="field"><label for="fb-' + c.id + '">打回理由（必填，员工下次作业会带上）</label>' +
        '<textarea id="fb-' + c.id + '" placeholder="例：标题太长，砍到 18 字以内"></textarea></div>' +
        '<p class="err" role="alert"></p><div class="form-acts">' +
        '<button class="btn primary" data-act="submit" data-id="' + c.id + '">确认打回</button>' +
        '<button class="btn" data-act="cancel" data-id="' + c.id + '">取消<kbd>Esc</kbd></button></div>';
    }
    return h + '</div>';
  }
  function actionsHtml(c, blk) {
    var k = function (s) { return '<kbd>' + s + '</kbd>'; };
    if (c.state === 'pending') {
      var h = '<button class="btn primary" data-act="approve" data-id="' + c.id + '"' + (blk ? ' disabled' : '') + '>批准' + k('A') + '</button>';
      if (c.type !== 'lead') h += '<button class="btn" data-act="edit" data-id="' + c.id + '">改一句' + k('E') + '</button>';
      h += '<button class="btn" data-act="reject" data-id="' + c.id + '">打回' + k('R') + '</button>';
      return h;
    }
    if (c.state === 'approved') {
      if (c.type === 'lead') return '<span class="ro">已进今日名单 · 只读</span>';
      return '<button class="btn" data-act="copy" data-id="' + c.id + '">复制文案</button>' +
        '<button class="btn" data-act="open" data-id="' + c.id + '">打开平台</button>' +
        '<button class="btn" data-act="sent" data-id="' + c.id + '">标记已发出</button>';
    }
    if (c.state === 'rejected') return '<button class="btn" data-act="redraft" data-id="' + c.id + '">重新起草</button>';
    return '<span class="ro">已发出 · 只读</span>';
  }
  function checkHtml(c) {
    var a = c.audit, ok = a.pass === a.total, open = !!ui.open['audit:' + c.id];
    var fail = a.items.filter(function (i) { return !i.ok; })[0];
    return '<button class="check' + (ok ? '' : ' bad') + '" data-act="audit" data-id="' + c.id + '" aria-expanded="' + open + '">' +
      '校验 ' + a.pass + '/' + a.total + (ok ? ' 通过' : ' · ' + esc(fail.name.replace('硬规则 · ', ''))) +
      ' · ' + (open ? '收起' : '展开') + '</button>';
  }
  function cardHtml(c) {
    var st = stampOf(c), blk = blocker(c), f = ui.form[c.id];
    var h = '<article class="card' + (ui.cur === c.id ? ' cur' : '') + '" data-card="' + c.id + '" data-state="' + c.state + '">' +
      '<header class="card-h"><span class="chip">' + typeName(c) + '</span>' +
      '<span class="no">' + esc(c.no.replace(typeName(c) + ' ', '')) + ' · v' + c.version + '</span>' +
      '<span class="stamp ' + st.cls + (ui.pop === c.id ? ' pop' : '') + '">' + st.text + '</span></header>' +
      '<div class="card-b">' + bodyHtml(c) + '</div>' +
      (f ? formHtml(c, f) : '') +
      '<footer class="card-f">' + checkHtml(c) + '<div class="acts">' + actionsHtml(c, blk) + '</div></footer>' +
      (ui.open['audit:' + c.id] ? '<div class="audit-d">' + auditListHtml(c) + '</div>' : '') +
      '</article>';
    return h;
  }

  /* 会话偏好：免打扰 / 折叠 / 置顶，按会话记 */
  /* 会话偏好：免打扰 / 折叠 / 置顶，按会话记 */
  function prefOf(cid) {
    ui.cpref = ui.cpref || {};
    if (!ui.cpref[cid]) ui.cpref[cid] = { mute: false, fold: false, pin: false };
    return ui.cpref[cid];
  }
  /* 员工设置卡：点头像弹出来的一页设置 —— 他要干什么（职责）+ 他是谁（资料） */
  function peerCardHtml(conv) {
    var s = conv.type === 'emp' ? D.staff[conv.emp] : null;
    var d = conv.type === 'dept' ? deptOf(conv.dept) : null;
    var name = s ? s.name : (d ? d.name : '系统通知');
    var dept = s ? deptOf(s.dept) : d;
    var convC = s ? D.convs['emp:' + s.id] : conv;
    var c = countOf(convC);
    /* 今天排给他的活：看板任务表 */
    var tasks = D.tasks.filter(function (t) { return t.who === name; });
    var plan = tasks.map(function (t) { return t.label || t.title; });
    var quota = [], rules = [], doing = [];
    tasks.forEach(function (t) {
      var parts = (t.sub || '').split(' · ');
      if (t.col === 'doing') { doing.push(t.label || t.title); return; }
      if (parts[0]) quota.push(parts[0]);
      if (parts[1]) rules.push(parts[1]);
    });
    /* 派活说明：总办群里点名他的那条 */
    var brief = '';
    var zong = D.convs['dept:zongban'];
    if (zong) {
      zong.items.forEach(function (it) {
        if (!brief && it.t === 'msg' && it.text && it.text.indexOf(name) >= 0) brief = it.text;
      });
    }
    var desk = D.desks.filter(function (x) { return x.emp === (s ? s.id : ''); })[0];
    var byType = {};
    cardsOf(convC).forEach(function (k) { byType[k.type] = (byType[k.type] || 0) + 1; });
    var out = [];
    if (byType.draft) out.push(byType.draft + ' 条内容草稿');
    if (byType.lead) out.push(byType.lead + ' 个目标客户');
    if (byType.opener) out.push(byType.opener + ' 句开场句');
    var h = '<aside class="pcard" id="peerCard">';
    h += '<div class="pcard-top"><span class="pcard-av">' + avatarHtml(conv, name) + '</span>' +
      '<span class="pcard-nm"><b>' + esc(name) + '</b><i>' + esc(dept ? dept.name : '—') + ' · ' +
      esc(s ? s.duty : (d ? (d.members.length ? d.members.length + ' 人在编' : '未派驻') : '只读')) + '</i></span>' +
      '<button class="pcard-more" type="button" data-act="peer-more" aria-label="更多">···</button></div>';
    h += '<div class="pcard-sec"><div class="pcard-h">职责</div>' +
      '<div class="pcard-row"><span>派活</span><b>' + esc(brief || '总办派活') + '</b></div>' +
      '<div class="pcard-row"><span>每日产出</span><b>' + (quota.length ? esc(quota.join(' · ')) : '今天没有排任务') + '</b></div>' +
      '<div class="pcard-row"><span>产出要求</span><b>' + (rules.length ? esc(rules.join(' · ')) : '—') + '</b></div>' +
      (doing.length ? '<div class="pcard-row"><span>在做</span><b>' + esc(doing.join(' · ')) + '</b></div>' : '') +
      '<div class="pcard-row"><span>硬规矩</span><b>批准与发出由你点；待拍板时不挂发布工具</b></div></div>';
    h += '<div class="pcard-sec"><div class="pcard-h">资料</div>' +
      '<div class="pcard-row"><span>部门</span><b>' + esc(dept ? dept.name : '—') + '</b></div>' +
      '<div class="pcard-row"><span>岗位</span><b>' + esc(name) + (s ? ' · ' + esc(s.duty) : '') + '</b></div>' +
      '<div class="pcard-row"><span>工位</span><b>' + (desk ? '已落座 · ' + esc(deskSub(desk)) : '未派驻') + '</b></div>' +
      '<div class="pcard-row"><span>今日产出</span><b>' + (out.length ? esc(out.join(' · ')) : '还没有产出') + '</b></div>' +
      '<div class="pcard-row"><span>当前产出</span><b>' + c.pending + ' 项待拍板</b></div></div>';
    h += '<div class="pcard-acts"><button type="button" data-act="peer-msg">发消息</button>' +
      (desk ? '<button type="button" data-act="peer-desk">看工位</button>' : '') +
      '<button type="button" data-act="peer-arts">看产出</button></div>';
    return h + '</aside>';
  }
  /* 右栏首个卡片：这一头是谁 + 会话级开关（版式参考微信会话信息面板） */
  function detailInfoHtml(conv) {
    var s = conv.type === 'emp' ? D.staff[conv.emp] : null;
    var d = conv.type === 'dept' ? deptOf(conv.dept) : null;
    var name = s ? s.name : (d ? d.name : '系统通知');
    var meta = s ? (deptOf(s.dept).name + ' · ' + s.duty) : (d ? (d.members.length ? d.members.length + ' 人在编' : '未派驻') : '只读');
    var p = prefOf(conv.id);
    function sw(k, label) {
      return '<div class="d-row"><span>' + label + '</span><span class="d-sw' + (p[k] ? ' on' : '') +
        '" role="switch" aria-checked="' + (p[k] ? 'true' : 'false') + '" data-act="pref" data-k="' + k + '" tabindex="0" title="' + label + '"></span></div>';
    }
    return '<section class="d-info">' +
      '<div class="d-info-top">' +
        '<span class="d-pe"><button class="d-av" type="button" data-act="peer-card" aria-label="查看名片">' +
          avatarHtml(conv, name) + '</button><span class="d-name">' + esc(name) + '</span></span>' +
        '<button class="d-add" type="button" data-act="peer-add"><span class="d-plus">+</span><span>添加</span></button>' +
      '</div>' +
      '<div class="d-meta">' + esc(meta) + '</div>' +
      '<button class="d-row d-row-link" type="button" data-act="find-chat">查找聊天内容' + ICON.chevR + '</button>' +
      sw('mute', '消息免打扰') + sw('fold', '折叠该会话') + sw('pin', '置顶该会话') +
      '<button class="d-danger" type="button" data-act="clear-chat">清空聊天记录</button>' +
      '</section>';
  }

  /* ── 详情面板 ── */
  /* 详情面板：默认关闭，只在你手动打开时出现（卡片上的「详情」、Enter、快捷面板）。
     打开后跟着当前选中卡片走；点 ×、按 Esc、点遮罩或切会话都会收起。 */
  function renderDetail() {
    var el = $('detail'), app = $('app');
    if (ui.page !== 'chat') { app.classList.remove('detail-open'); el.innerHTML = ''; syncGridInset(); ui.peerCard = false; return; }
    if (!ui.detail) { app.classList.remove('detail-open'); el.innerHTML = ''; syncGridInset(); ui.peerCard = false; return; }
    var c = D.cards[ui.detail];
    app.classList.add('detail-open');
    syncGridInset();
    var h = '<header class="d-h"><span class="t">' + esc(c.no) + ' · v' + c.version + '</span>' +
      '<button class="x" data-act="close-detail" aria-label="关闭详情">×</button></header><div class="d-b">';
    h += detailInfoHtml(D.convs[ui.conv]);
    h += '<section><h4>校验明细</h4>' + auditListHtml(c) + '</section>';
    h += '<section><h4>来源引用</h4><ul class="src-list">' + c.sources.map(function (s) {
      return '<li><span>' + esc(s.label) + '</span><span class="ref">' + esc(s.ref) + '</span></li>';
    }).join('') + '</ul></section>';
    if (c.conflict) {
      h += '<section><h4>冲突硬拦</h4><div class="d-note"><b>无法判先后</b><br>A：' + esc(c.conflict.a) +
        '<br>B：' + esc(c.conflict.b) + '<br><br>' + esc(c.conflict.need) +
        '<div class="resolve-acts">' +
        '<button class="btn" data-act="resolve" data-id="' + c.id + '" data-pick="a">选 A</button>' +
        '<button class="btn" data-act="resolve" data-id="' + c.id + '" data-pick="b">选 B</button>' +
        '<button class="btn" data-act="resolve" data-id="' + c.id + '" data-pick="both">两个都留</button>' +
        '</div></div></section>';
    }
    if (c.reason) h += '<section><h4>打回理由</h4><div class="d-note">' + esc(c.reason) + '</div></section>';
    h += '<section><h4>版本历史</h4><ol class="ver-list">' + c.history.slice().reverse().map(function (v) {
      var isCur = v.v === c.version;
      return '<li><details' + (isCur ? ' open' : '') + '><summary><span class="v">v' + v.v + '</span>' +
        '<span>' + esc(v.note) + ' · ' + v.at + '</span>' + (isCur ? '<span class="cur-tag">当前</span>' : '') +
        '</summary><div class="old"><b>' + esc(v.title) + '</b>' + esc(v.body) + '</div></details></li>';
    }).join('') + '</ol></section>';
    h += '<section><h4>硬规矩</h4><div class="d-note">批准不等于发出；待拍板时发布工具不挂载；打回必须写理由；改一句保留旧版并重跑校验。</div></section>';
    h += '</div>';
    if (ui.peerCard) h += peerCardHtml(D.convs[ui.conv]);
    el.innerHTML = h;
  }

  /* ── 右栏展开时的左沿补偿 ──
     右栏一开，正文列被压窄，12 列等分后第 2 列的左沿会跟着左移，
     头部那组字、消息左沿就跟着跑了。这里给 .chat .grid 加一段左内边距，
     把「条目左沿相对网格左沿的偏移」补回右栏关闭时的值，靠右的内容自然向左缩。
     宽容器下偏移 = 第 1 列宽 + 沟槽；窄容器（容器查询 760px 以下，条目铺满 12 列）下偏移为 0。 */
  var GRID_N = 12, GRID_GUT = 24, CONT_W = 760;
  var gridClosed = null;
  function gridOff(gw, chatW) {
    if (chatW <= CONT_W) return 0;
    return (gw - GRID_GUT * (GRID_N - 1)) / GRID_N + GRID_GUT;
  }
  /* 右栏挤掉的宽度：窄屏时右栏是浮层，不挤正文 */
  function detailShrink() {
    var d = $('detail');
    if (!d) return 0;
    var cs = getComputedStyle(d);
    if (cs.position === 'fixed') return 0;
    var openW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--detail-w')) || 0;
    return Math.max(0, openW - (parseFloat(cs.borderLeftWidth) || 0));
  }
  function syncGridInset() {
    var root = document.documentElement;
    var grid = document.querySelector('#stream .grid');
    var chat = $('chat'), app = $('app');
    if (!grid || !chat || !app) return;
    var chatW = zpx(chat.getBoundingClientRect().width);
    var gw = zpx(grid.getBoundingClientRect().width);
    if (!app.classList.contains('detail-open')) {
      root.style.setProperty('--grid-inset', '0px');
      gridClosed = { gw: gw, chat: chatW, off: gridOff(gw, chatW) };
      return;
    }
    if (!gridClosed) return;
    var shrink = detailShrink();
    var expectChat = gridClosed.chat - shrink;
    /* 展开动画收尾后，用实测宽度反推关闭态几何：窗口缩放后也能跟上 */
    if (Math.abs(chatW - expectChat) < 1.5) {
      var gwC = gw + shrink, chatC = chatW + shrink;
      gridClosed = { gw: gwC, chat: chatC, off: gridOff(gwC, chatC) };
    }
    var chatFinal = gridClosed.chat - shrink;
    var gwOpen = gridClosed.gw - shrink;
    var I = (chatFinal <= CONT_W)
      ? gridClosed.off
      : (GRID_N * (gridClosed.off - GRID_GUT) - (gwOpen - GRID_GUT * (GRID_N - 1))) / (GRID_N - 1);
    root.style.setProperty('--grid-inset', (I > 0 ? I : 0).toFixed(2) + 'px');
  }

  /* ── 主题、偏好、页面 ── */
  function reduced() { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
  function currentTheme() { return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'; }
  /* 页面切换包在 View Transition 里：同组指示器滑动、跨组淡入淡出都靠它 */
  function withVT(fn) {
    /* 隐藏文档（最小化/后台窗口）里 View Transition 会以 InvalidStateError 中断；
       此时直接更新，ready/finished 的 rejection 已在下面吞掉。 */
    if (reduced() || document.hidden || !document.startViewTransition) { fn(); return; }
    try {
      var vt = document.startViewTransition(fn);
      vt.finished.then(function () {}, function () {});
      vt.ready.then(function () {}, function () {});   /* 过渡被跳过时 ready 会 reject，别让它冒成未捕获错误 */
    }
    catch (e) { fn(); }
  }
  /* 主题过渡顺序（方案 §6.6）：减弱动效直接切 → View Transition 整页交叉淡化 → 退路加 .theme-anim */
  function applyTheme(next, silent) {
    if (next !== 'light' && next !== 'dark') return;
    var root = document.documentElement;
    var run = function () {
      root.setAttribute('data-theme', next);
      ui.theme = next;
      /* 主题是全局外观：设置窗口改了主窗口也要跟着变 */
      try { if (window.opc && window.opc.setTheme) window.opc.setTheme(next); } catch (e) {}
      if (!silent) { try { localStorage.setItem('owner-demo-theme', next); } catch (e) {} }
      renderHead(); renderNav(); renderPage(); placeRailInd();
    };
    if (reduced()) { run(); return; }
    if (document.startViewTransition) { withVT(run); return; }
    root.classList.add('theme-anim');
    run();
    setTimeout(function () { root.classList.remove('theme-anim'); }, 460);
  }
  var flashTimer = null;
  function toggleTheme() {
    /* 主题组的高亮不滑动：跨组只做淡入淡出 */
    ui.themeFlash = true;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(function () { ui.themeFlash = false; placeRailInd(); }, 900);
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  }
  function openSettingsWindow() {
    try {
      if (window.opc && window.opc.openSettings) { window.opc.openSettings(); return; }
    } catch (e) {}
    toast('设置窗口需要桌面版打开');
  }
  /* 设置窗口改了主题 / 缩放，主窗口实时跟随 */
  function syncFromSettingsWindow() {
    try {
      if (window.opc && window.opc.onTheme) {
        window.opc.onTheme(function (t) { if (t && t !== currentTheme()) applyTheme(t, true); });
      }
      if (window.opc && window.opc.onZoom) {
        window.opc.onZoom(function (z) {
          if (typeof z !== 'number' || z <= 0) return;
          /* 走主窗口自己的 setZoom：它会重排栅格与指示块，只改 CSS 变量会错位 */
          try { setZoom(z); } catch (e) { document.documentElement.style.setProperty('--ui-zoom', String(z)); }
        });
      }
    } catch (e) {}
  }
  function pref(key, val) { try { localStorage.setItem(key, val ? '1' : '0'); } catch (e) {} }
  function initPrefs() {
    var th = 'light';
    try { th = localStorage.getItem('owner-demo-theme') || localStorage.getItem('opc-demo-theme') || 'light'; } catch (e) {}
    if (th !== 'dark') th = 'light';
    document.documentElement.setAttribute('data-theme', th);
    ui.theme = th;
    try {
      ui.badge = localStorage.getItem('owner-demo-badge') !== '0';
      ui.daily = localStorage.getItem('owner-demo-daily') !== '0';
      ui.budget = localStorage.getItem('owner-demo-budget') !== '0';
    } catch (e) {}
    try {
      var z = parseFloat(localStorage.getItem('owner-demo-zoom'));
      if (ZOOMS.indexOf(z) >= 0) ui.zoom = z;
    } catch (e) {}
    applyZoom(true);
  }
  /* 界面缩放：改完立刻重排，并把依赖实测的几何重算一遍 */
  function applyZoom(silent) {
    var v = ui.zoom || 1;
    ZOOM = v;
    document.documentElement.style.setProperty('--ui-zoom', v);
    if (silent) return;
    syncSpacer(); placeRailInd(); syncGridInset(); locLayout(); locBuild();
    if (ui.quick) { qSegSync(); quickSync(); }
  }
  function setZoom(v) {
    if (ZOOMS.indexOf(v) < 0) return;
    ui.zoom = v;
    try { localStorage.setItem('owner-demo-zoom', String(v)); } catch (e) {}
    applyZoom(false);
    renderPage();
    toast('界面缩放：' + Math.round(v * 100) + '%');
  }
  function setOpt(k) {
    if (k === 'grid') { setGrid(!$('app').classList.contains('grid-on')); return; }
    if (k === 'badge') { ui.badge = !ui.badge; pref('owner-demo-badge', ui.badge); }
    else if (k === 'daily') { ui.daily = !ui.daily; pref('owner-demo-daily', ui.daily); toast('演示开关：每日 09:00 汇总' + (ui.daily ? '已开启' : '已关闭')); }
    else if (k === 'budget') { ui.budget = !ui.budget; pref('owner-demo-budget', ui.budget); toast('演示开关：预算闸门提醒' + (ui.budget ? '已开启' : '已关闭')); }
    renderList(); renderPage();
  }
  function resetPrefs() {
    try {
      ['owner-demo-theme', 'opc-demo-theme', 'owner-demo-grid', 'owner-demo-badge', 'owner-demo-daily', 'owner-demo-budget', 'owner-demo-zoom']
        .forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
    setGrid(false, true);
    ui.badge = true; ui.daily = true; ui.budget = true;
    ui.zoom = 0.75; applyZoom(true);
    applyTheme('light', true);
    renderList(); renderPage();
    toast('已清除本机偏好');
  }

  /* ── 导航：分组指示器 ── */
  function renderNav() {
    Array.prototype.forEach.call(document.querySelectorAll('#railNav .ib'), function (b) {
      var on = PAGES[b.dataset.nav] === ui.page;
      b.classList.toggle('on', on);
      b.setAttribute('aria-current', on ? 'page' : 'false');
    });
  }
  function placeRailInd() {
    var ind = $('railInd');
    if (ind) {
      var act = document.querySelector('#railNav .ib.on');
      if (!act) { ind.style.opacity = '0'; }
      else {
        ind.style.opacity = '1';
        ind.style.width = act.offsetWidth + 'px';
        ind.style.height = act.offsetHeight + 'px';
        ind.style.transform = 'translate(' + act.offsetLeft + 'px,' + act.offsetTop + 'px)';
      }
    }
    var tind = $('railIndTheme'), tbtn = document.querySelector('#railTheme .ib');
    if (tind && tbtn) {
      tind.style.width = tbtn.offsetWidth + 'px';
      tind.style.height = tbtn.offsetHeight + 'px';
      tind.style.transform = 'translate(' + tbtn.offsetLeft + 'px,' + tbtn.offsetTop + 'px)';
      tind.classList.toggle('on', !!ui.themeFlash);
    }
  }
  function pageNameOf(key) {
    var names = Object.keys(PAGES);
    for (var i = 0; i < names.length; i++) if (PAGES[names[i]] === key) return names[i];
    return '消息';
  }
  function switchPage(key, then) {
    if (key === ui.page) { if (then) then(); return; }
    withVT(function () {
      ui.page = key;
      ui.quick = false;
      $('app').setAttribute('data-page', key);
      var lbl = $('winPage');
      if (lbl) lbl.textContent = pageNameOf(key);
      if (key !== 'chat') ui.form = {};
      if (key === 'board') ui.heatPop = true;
      render('keep');
      if (key !== 'chat') $('page').scrollTop = 0;
      if (then) then();
    });
  }
  function setPage(name) { switchPage(PAGES[name] || 'chat'); }
  /* 从办公室 / 看板回到某个会话 */
  function gotoChat(convId, then) {
    if (!D.convs[convId]) return;
    switchPage('chat', function () { openConv(convId); if (then) then(); });
  }

  /* ── 快捷卡：一张分节的清单
     当前会话（员工信息）/ 任务计划进度 / 产物 / 花费 / 便捷功能 / 查找 ── */
  function qItem(act, icon, label, st) {
    return '<button class="q-item" type="button" data-act="' + act + '">' + icon +
      '<span>' + esc(label) + '</span>' + (st ? '<span class="st">' + esc(st) + '</span>' : '') + '</button>';
  }
  function qSec(id, title, body, note) {
    var on = !ui.qSec || ui.qSec[id] !== false;
    return '<section class="q-sec"><button class="q-sec-h" type="button" data-act="q-sec" data-id="' + id + '" aria-expanded="' + (on ? 'true' : 'false') + '">' +
      '<span class="q-sec-t">' + title + (note ? '<i>' + esc(note) + '</i>' : '') + '</span>' + ICON.chevron + '</button>' +
      '<div class="q-sec-b"' + (on ? '' : ' hidden') + '>' + body + '</div></section>';
  }
  function sealWord(s) {
    return { pending: '待拍板', approved: '已批准', rejected: '已打回', sent: '已发出' }[s] || s;
  }
  /* 当前会话：这一头是谁 */
  function qWho(conv) {
    var s = conv.type === 'emp' ? D.staff[conv.emp] : null;
    var d = conv.type === 'dept' ? deptOf(conv.dept) : null;
    var name = s ? s.name : (d ? d.name : '系统通知');
    var meta = s ? (deptOf(s.dept).name + ' · ' + s.duty) : (d ? (d.members.length ? d.members.length + ' 人在编' : '未派驻') : '只读');
    var kind = s ? '私聊' : (d ? '群聊' : '通知');
    return '<div class="q-who">' + avatarHtml(conv, name) +
      '<span class="q-who-t"><b>' + esc(name) + '</b><i>' + esc(meta) + '</i></span>' +
      '<span class="q-who-k">' + kind + '</span></div>';
  }
  /* 任务计划进度：看板上的任务按人取 */
  function qTask(conv) {
    var names = conv.type === 'emp' ? [D.staff[conv.emp].name]
      : (conv.type === 'dept' ? deptOf(conv.dept).members.map(function (m) { return D.staff[m].name; }) : []);
    var ts = D.tasks.filter(function (t) { return names.indexOf(t.who) >= 0; });
    var c = { todo: 0, doing: 0, done: 0 };
    ts.forEach(function (t) { c[t.col] = (c[t.col] || 0) + 1; });
    var total = c.todo + c.doing + c.done;
    if (!total) return { html: '<div class="q-note">这一头今天没有排到任务。</div>', note: '' };
    /* 清单式：每条任务一个状态圈，完成了打勾，进行中点蓝，其余空圈 */
    var h = '<div class="q-todo">';
    ts.forEach(function (t) {
      var st = t.col === 'done' ? 'done' : (t.col === 'doing' ? 'doing' : 'todo');
      var sub = (t.sub || '').split(' · ')[0];
      h += '<div class="q-todo-r"><span class="q-chk ' + st + '"></span>' +
        '<span class="q-todo-t">' + esc(t.label || t.title) + '</span>' +
        (sub ? '<i class="q-todo-s">' + esc(sub) + '</i>' : '') + '</div>';
    });
    h += '</div>';
    return { html: h, note: '待办 ' + c.todo + ' · 进行中 ' + c.doing + ' · 已完成 ' + c.done };
  }
  /* 产物：这个会话里落下来的东西 */
  function qArts(conv) {
    var direct = [], groups = [];
    conv.items.forEach(function (it) {
      if (it.t === 'card' && D.cards[it.id]) direct.push(D.cards[it.id]);
      else if (it.t === 'group') groups.push({ label: it.label, n: it.ids.length });
    });
    if (!direct.length) {
      if (!groups.length) return '<div class="q-note">这个会话还没有产物。</div>';
      return groups.map(function (g) {
        return '<div class="q-art"><span>' + esc(g.label) + '</span><span class="q-art-s">' + g.n + ' 项</span></div>';
      }).join('');
    }
    var c = countOf(conv);
    var h = '<div class="q-arts">';
    direct.slice(0, 3).forEach(function (k) {
      h += '<button class="q-art" type="button" data-act="q-art" data-id="' + k.id + '"><span>' + esc(k.no) + '</span>' +
        '<span class="q-art-s st-' + k.state + '">' + sealWord(k.state) + '</span></button>';
    });
    h += '</div><div class="q-art-sum">共 ' + cardsOf(conv).length + ' 项 · 待拍板 ' + c.pending + ' · 已批准 ' + c.approved + '</div>';
    return h;
  }
  /* 花费：今日预算与这一头的调用量 */
  function qCost(conv) {
    var calls = 0, subs = 0;
    conv.items.forEach(function (it) {
      if (it.t !== 'proc' || !it.summary) return;
      var m = /(\d+)\s*次工具调用/.exec(it.summary); if (m) calls = +m[1];
      var s = /(\d+)\s*个子会话/.exec(it.summary); if (s) subs = +s[1];
    });
    /* 看板那套热力图原样搬过来：格子、入场动画、悬停放大全都跟看板一致 */
    return '<div class="q-seg" id="qSeg"><i class="q-seg-thumb"></i>' + RANGES.map(function (r) {
        return '<button class="q-seg-b' + (r.id === ui.range ? ' on' : '') + '" type="button" data-act="q-range" data-id="' + r.id +
          '" aria-pressed="' + (r.id === ui.range ? 'true' : 'false') + '">' + r.label + '</button>';
      }).join('') + '</div>' +
      '<div class="q-heat" id="qHeat">' + heatHtml(ui.range, true) + '</div>' +
      '<div class="q-kv"><span>今日预算 <b>¥' + D.budgetUsed + '</b></span><span>工具调用 <b>' + calls + '</b> 次</span><span>子会话 <b>' + subs + '</b> 个</span></div>' +
      '<div class="q-note">上限 ¥' + D.budgetCap + ' · 已用 ' + D.budget + '% · 到 80% 自动降级，100% 停手</div>';
  }
  function quickCardHtml() {
    var conv = D.convs[ui.conv];
    var grid = $('app').classList.contains('grid-on'), dark = currentTheme() === 'dark';
    var c = countOf(conv);
    var plan = qTask(conv);
    var fn = qItem('grid', ICON.grid, '网格参考线', grid ? '开' : '关') +
      qItem('theme', ICON.theme, dark ? '切换到浅色' : '切换到深色', dark ? '深色' : '浅色');
    var find = qItem('q-search', ICON.search, '搜索部门或员工', '⌘K');
    return '<div class="q-card" id="qCard" role="dialog" aria-label="快捷"><div class="q-in">' +
      qSec('cur', '当前会话', qWho(conv), conv.type === 'emp' ? '私聊' : (conv.type === 'dept' ? '群聊' : '通知')) +
      qSec('plan', '任务计划进度', plan.html, plan.note) +
      qSec('arts', '产物', qArts(conv), c.pending ? '待拍板 ' + c.pending : '') +
      qSec('cost', '花费', qCost(conv)) +
      qSec('fn', '便捷功能', fn) +
      qSec('find', '查找', find) +
      '</div></div>';
  }
  /* 天数切换：热力图在卡片里横向平移换掉，胶囊里的选中块滑过去；不重绘整张卡 */
  /* 天数切换：热力图在卡片里横向平移换掉，胶囊里的选中块滑过去；不重绘整张卡。
     旧块当场下架、新块从右侧滑入 —— 任何时刻只有一块，不会出现两块叠在一起 */
  function qRangeSwap() {
    var box = $('qHeat');
    if (!box) return;
    var card = $('qCard');
    var cur = card ? card.offsetHeight : 0;
    var tmp = document.createElement('div');
    tmp.innerHTML = heatHtml(ui.range, true);
    var neu = tmp.querySelector('.heat');
    if (!neu) return;
    box.innerHTML = '';
    while (tmp.firstChild) box.appendChild(tmp.firstChild);
    neu.classList.add('in');
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { neu.classList.remove('in'); });
    });
    var seg = $('qSeg');
    if (seg) {
      Array.prototype.forEach.call(seg.querySelectorAll('.q-seg-b'), function (b) {
        var on = b.dataset.id === ui.range;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      qSegSync();
    }
    /* 卡片高度跟着一起过渡，不跳 */
    if (card) {
      card.style.height = 'auto';
      var h = card.scrollHeight;
      card.style.height = cur + 'px';
      requestAnimationFrame(function () { card.style.height = h + 'px'; });
    }
    heatRoot = neu;
    heatApply(null);
  }
  /* 胶囊里的选中块滑到当前天数上 */
  function qSegSync() {
    var seg = $('qSeg');
    if (!seg) return;
    var on = seg.querySelector('.q-seg-b.on');
    var thumb = seg.querySelector('.q-seg-thumb');
    if (!on || !thumb) return;
    thumb.style.width = on.offsetWidth + 'px';
    thumb.style.transform = 'translateX(' + on.offsetLeft + 'px)';
  }
  /* 展开：胶囊原地不动，卡片直接向下长出来 */
  var qAnim = false;
  function quickSync() {
    var card = $('qCard');
    if (!card) return;
    if (ui.quick) {
      card.classList.add('on');
      card.style.height = card.scrollHeight + 'px';
      qSegSync();
    } else {
      card.style.height = '0px';
      card.classList.remove('on');
    }
  }
  function quickOpen() {
    qAnim = true;
    ui.quick = true;
    renderHead();
    var cap = document.querySelector('.q-cap'), card = $('qCard');
    if (!cap || !card) { qAnim = false; return; }
    card.style.height = '0px';
    card.classList.remove('on');
    requestAnimationFrame(function () {
      card.classList.add('on');
      card.style.height = card.scrollHeight + 'px';
      qSegSync();
      setTimeout(function () { qAnim = false; }, 260);
    });
  }
  function quickClose() {
    qAnim = true;
    ui.quick = false;
    var cap = document.querySelector('.q-cap'), card = $('qCard');
    if (!cap || !card) { qAnim = false; renderHead(); return; }
    cap.setAttribute('aria-expanded', 'false');
    card.style.height = card.scrollHeight + 'px';
    requestAnimationFrame(function () {
      card.classList.remove('on');
      card.style.height = '0px';
    });
    setTimeout(function () { qAnim = false; renderHead(); }, 280);
  }
  /* 分节折叠：直接动 DOM，卡片高度过渡，状态记在 ui.qSec 里供下次重绘用 */
  function toggleQSec(id) {
    ui.qSec = ui.qSec || {};
    var willOpen = ui.qSec[id] === false;
    ui.qSec[id] = willOpen;
    var head = document.querySelector('.q-sec-h[data-id="' + id + '"]');
    var body = head ? head.nextElementSibling : null;
    var card = $('qCard');
    if (!head || !body || !card) { renderHead(); return; }
    card.style.height = 'auto';
    var h0 = card.scrollHeight;
    head.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    body.hidden = !willOpen;
    var h1 = card.scrollHeight;
    card.style.height = h0 + 'px';
    void card.offsetHeight;
    card.style.height = h1 + 'px';
  }
  function toggleDetail() {
    if (ui.detail) { closeDetail(); return; }
    var conv = D.convs[ui.conv];
    if (!conv) { toast('真实数据会话是只读的，右栏详情只对演示会话里的卡片开放'); return; }
    var id = ui.cur || (firstPending(conv) || {}).id;
    if (!id) { toast('这个会话里没有可看的卡片'); return; }
    openDetail(id);
  }

  /* ── 设置页：名称左 · 控件右 · 单条一行；无外层卡片框；组间 32 / 组内 12；删除类单独成组 ── */
  function optRow(k, title, sub, on) {
    return '<button class="setrow" type="button" data-act="opt" data-k="' + k + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
      '<span class="m"><span class="t">' + esc(title) + '</span><span class="d">' + esc(sub) + '</span></span>' +
      '<span class="c"><span class="switch' + (on ? ' on' : '') + '"><i></i></span></span></button>';
  }
  function settingsHtml() {
    var th = currentTheme();
    var h = '<div class="page-in"><div class="page-h"><h1>设置</h1></div>' +
      '<p class="page-note">这里只放偏好。不提供技能、工作流、提示词配置，也不提供一键群发与定时自动发。</p>';
    h += '<section class="setgroup"><h2>外观</h2><div class="setbody">' +
      '<div class="setrow"><span class="m"><span class="t">主题</span>' +
      '<span class="d">明暗两套同结构、同档位、同对齐线；暗色下字重自动降一档；切换有 0.42 秒过渡</span></span>' +
      '<span class="c"><span class="seg">' +
      '<button type="button" class="seg-b' + (th === 'light' ? ' on' : '') + '" data-act="theme-set" data-id="light">亮色</button>' +
      '<button type="button" class="seg-b' + (th === 'dark' ? ' on' : '') + '" data-act="theme-set" data-id="dark">暗色</button>' +
      '</span></span></div>' +
      '<div class="setrow"><span class="m"><span class="t">界面缩放</span>' +
      '<span class="d">整站等比缩放：窗口不够宽时缩一档就能看全，默认 75%</span></span>' +
      '<span class="c"><span class="seg">' +
      ZOOMS.map(function (z) {
        return '<button type="button" class="seg-b' + (ui.zoom === z ? ' on' : '') + '" data-act="zoom-set" data-id="' + z + '">' +
          Math.round(z * 100) + '%</button>';
      }).join('') +
      '</span></span></div>' +
      optRow('grid', '显示网格', '叠加 12 列 / 24px 沟槽参考线，用来当场检查对齐', $('app').classList.contains('grid-on')) +
      '</div></section>';
    h += '<section class="setgroup"><h2>提醒</h2><div class="setbody">' +
      optRow('badge', '待拍板角标', '导航栏上的数字；关掉后不再显示', ui.badge) +
      optRow('daily', '每日 09:00 汇总', '秘书把待拍板数量送到消息里（演示开关）', ui.daily) +
      optRow('budget', '预算闸门提醒', '到 80% / 100% 时通知你（演示开关）', ui.budget) +
      '</div></section>';
    h += '<section class="setgroup"><h2>关于 Owner</h2>' +
      '<dl class="kv"><dt>应用</dt><dd>OWNER · 一人公司 agent · v4 精修版</dd>' +
      '<dt>底图</dt><dd>底图为自绘平面图；工位坐标按百分比钉在底图上</dd></dl>' +
      '<ul class="rules">' +
      '<li><b>批准 ≠ 发出</b>批准只是把产出放进待发清单；发出这一步由你自己点。</li>' +
      '<li><b>待拍板时发布工具不挂载</b>挂上了也不代发，系统不会替你对外动作。</li>' +
      '<li><b>打回必须写理由</b>理由会跟着员工下一次作业走；改一句保留旧版并重跑校验。</li>' +
      '</ul></section>';
    h += '<section class="setgroup"><h2>设置窗口</h2><div class="setbody">' +
      '<div class="setrow"><span class="m"><span class="t">完整设置</span>' +
      '<span class="d">独立窗口：14 个一级项、可搜索定位、开关即时生效；Ctrl + , 打开</span></span>' +
      '<span class="c"><button type="button" class="btn primary" data-act="open-settings">打开设置窗口</button></span></div>' +
      '</div></section>';
    h += '<section class="setgroup setgroup--danger"><h2>本机数据</h2><div class="setbody">' +
      '<div class="setrow"><span class="m"><span class="t">清除本机偏好</span>' +
      '<span class="d">清掉主题、网格与提醒开关的本地记录</span></span>' +
      '<span class="c"><button type="button" class="btn danger" data-act="reset-prefs">清除</button></span></div>' +
      '</div></section>';
    return h + '</div>';
  }
  /* ── 办公室：整幅底图 + 侧栏。只做「看」和「进」，不承载审批 ── */
  function totalApproved() {
    return Object.keys(D.convs).reduce(function (n, id) { return n + countOf(D.convs[id]).approved; }, 0);
  }
  function deskOf(id) { return D.desks.filter(function (d) { return d.id === id; })[0] || null; }
  /* 物理工位：桌椅是装修出来的，跟数据里有没有人无关。
     立体场景按 DESK_POS 摆 6 张桌子；页面标题和侧栏清单必须用同一份口径，
     否则会出现「3D 里明明有 6 张桌子、标题写 0 个工位」。 */
  /* 平面底图上的百分比坐标：两列三行，和底图里画的六张桌对齐。
     数据里有 x/y 就用数据的，没有才用这张表兜底。 */
  var PLAN_POS = {
    d1: [46.5, 12.6], d2: [78.0, 12.6], d3: [46.5, 45.4],
    d4: [78.0, 45.4], d5: [46.5, 85.3], d6: [78.0, 85.3]
  };
  function deskSlots() {
    var slots = (window.Office3D && window.Office3D.deskSlots) ? window.Office3D.deskSlots() : [];
    if (!slots.length) return D.desks;
    return slots.map(function (s) {
      var d = deskOf(s.id);
      if (d) return d;
      var pos = PLAN_POS[s.id] || [50, 50];
      return { id: s.id, x: pos[0], y: pos[1], emp: null, dept: s.zone, status: 'empty', label: s.zoneName, tone: s.tone };
    });
  }
  function slotCount() { return deskSlots().length; }
  function deptNameOf(id) { var d = id ? deptOf(id) : null; return d ? d.name : ''; }
  function onDutyCount() { return D.desks.filter(function (d) { return !!d.emp; }).length; }
  /* 方案 §2.2：在岗标记 = 员工名 + 部门；空工位标记 = 部门名 + 未派驻 */
  function deskName(d) {
    if (d.emp) return D.staff[d.emp].name;
    if (d.label) return d.label;
    return deptNameOf(d.dept) || '空工位';
  }
  function deskSub(d) {
    if (d.emp) return deptNameOf(D.staff[d.emp].dept);
    return '未派驻';
  }
  /* 30 天判据：主动询价与收到回复都取自看板漏斗，不另造数 */
  function funnelVal(name) {
    var row = D.funnel.filter(function (r) { return r[0] === name; })[0];
    return row ? row[1] : 0;
  }
  /* 空工位原因：部门工位读会话里的空态文案，保证办公室与会话口径一致；预留工位读 desks.why */
  function deskWhy(d) {
    var conv = d.dept ? D.convs['dept:' + d.dept] : null;
    if (conv) {
      var it = conv.items.filter(function (x) { return x.t === 'empty'; })[0];
      if (it) return { reason: it.reason, cond: it.cond };
    }
    return { reason: d.why || '这个工位还没有派驻员工。', cond: '' };
  }
  function deskPending(d) { return d.emp ? countOf(D.convs['emp:' + d.emp]).pending : 0; }
  function deskHtml(d) {
    var on = !!d.emp, pend = deskPending(d);
    return '<button class="desk ' + (on ? 'on' : 'empty') + '" type="button" data-act="desk" data-id="' + d.id + '"' +
      ' style="left:' + d.x + '%;top:' + d.y + '%;--tone:' + (d.tone || 'transparent') + '"' +
      ' aria-label="' + esc(deskName(d) + (on ? ' · 在岗' : ' · 未派驻')) + '">' +
      '<span class="desk-top"><i class="desk-led' + (on ? '' : ' off') + '"></i>' +
      '<span class="desk-name">' + esc(deskName(d)) + '</span></span>' +
      (deskSub(d) ? '<span class="desk-dept">' + esc(deskSub(d)) + '</span>' : '') +
      (pend ? '<span class="desk-badge">' + pend + '</span>' : '') +
      '</button>';
  }
  function statHtml(num, label) {
    return '<div class="stat"><div class="stat-num">' + num + '</div><div class="stat-label">' + esc(label) + '</div></div>';
  }
  /* 日志：一条时间轴 + 事件大卡片。卡片 = 时间 + 事件 + 指标项，指标项下面挂说明。
     状态从内容判出来：拦下但已处置 = 绿，仍需处理 = 红，过程 = 蓝 */
  function logSev(e) {
    var all = [e.text];
    (function walk(n) { (n.children || []).forEach(function (c) { all.push(c.text); walk(c); }); })(e);
    var s = all.join(' ');
    if (/拦下/.test(e.text)) return /已重写|已落盘|已同步|已处置/.test(s) ? 'ok' : 'alert';
    if (/停手|降级|打红/.test(e.text)) return 'alert';
    if (/落盘|完成|已重写|已同步/.test(e.text)) return 'ok';
    return 'info';
  }
  /* 一条指标文本拆成「名 + 值」：只有值是以数字开头的那一段才算值 */
  function logSplit(text) {
    var m = /^(.+?)\s+(\d[\d.]*%?(?:\s.*)?)$/.exec(text);
    if (m) return { k: m[1], v: m[2] };
    return { k: text, v: '' };
  }
  function logItemsHtml(node) {
    return (node.children || []).map(function (c) {
      var sp = logSplit(c.text);
      var subs = (c.children || []).map(function (g) {
        return '<p class="log-sub">' + esc(g.text) + '</p>';
      }).join('');
      return '<div class="log-item"><div class="log-m"><span class="k">' + esc(sp.k) + '</span>' +
        (sp.v ? '<span class="v">' + esc(sp.v) + '</span>' : '') + '</div>' + subs + '</div>';
    }).join('');
  }
  function eventsHtml() {
    return '<div class="logcard"><header class="logcard-h"><span class="t">日志</span><span class="tag">只读</span></header>' +
      '<div class="log">' + D.events.map(function (e) {
        return '<article class="log-node" data-sev="' + logSev(e) + '">' +
          '<div class="log-node-h"><span class="log-time">' + esc(e.at || '') + '</span>' +
          '<span class="log-text">' + esc(e.text) + '</span></div>' +
          '<div class="log-items">' + logItemsHtml(e) + '</div></article>';
      }).join('') + '</div></div>';
  }
  /* 侧栏：今日 / 工位 / 日志。选中空工位时，原因卡置顶（方案 §2.2 / §3.1）
     侧栏只做「看」和「进」：审批动作不出现在这里 */
  function officeDockHtml() {
    var sel = ui.desk ? deskOf(ui.desk) : null;
    var h = '<aside class="dock" aria-label="办公室侧栏">';
    if (sel && sel.emp) {
      var st = D.staff[sel.emp], p2 = deskPending(sel);
      h += '<div class="deskcard"><div class="deskcard-title">' + esc(st.name) + ' · ' + esc(deptNameOf(st.dept)) + '</div>' +
        '<div class="deskcard-body">' + esc(sel.note || '在岗') + (p2 ? ' · 待你拍板 ' + p2 + ' 项' : ' · 今天没有要你拍板的事') + '</div>' +
        '<button class="btn" type="button" data-act="desk-conv" data-id="' + sel.emp + '">进入会话</button></div>';
    } else if (sel) {
      var w = deskWhy(sel);
      h += '<div class="deskcard"><div class="deskcard-title">' + esc(sel.full || deskName(sel)) + ' · 未派驻</div>' +
        '<div class="deskcard-body">' + esc(w.reason) + '</div>' +
        (w.cond ? '<div class="deskcard-cond">' + esc(w.cond) + '</div>' : '') +
        '<button class="btn" type="button" disabled>派驻（未开放）</button></div>';
    }
    h += '<section><h3>今日</h3><div class="dock-grid">' +
      statHtml(String(totalPending()), '待拍板') +
      statHtml(String(totalApproved()), '已批准 · 待发出') +
      statHtml(onDutyCount() + ' / ' + slotCount(), '在岗工位') +
      '<div class="stat"><div class="stat-num">' + D.budget + '<small>%</small></div>' +
      '<div class="stat-label">今日预算已用 ¥' + D.budgetUsed + ' / ¥' + D.budgetCap + '</div>' +
      '<div class="stat-meter"><i style="width:' + D.budget + '%"></i></div></div>' +
      '<div class="stat wide"><div class="stat-num">' + funnelVal('主动询价') + '</div>' +
      '<div class="stat-label">主动询价（30 天判据）· 收到回复 ' + funnelVal('收到回复') + '</div></div>' +
      '</div><div class="dock-acts">' +
      '<button class="btn" type="button" data-act="dock-outbox">去待发箱拍板</button>' +
      '<button class="btn" type="button" data-act="dock-budget">看预算</button></div></section>';
    h += '<section><h3>工位</h3><div class="seatlist">' + deskSlots().map(function (d) {
      var on = !!d.emp, p = deskPending(d), s = on ? D.staff[d.emp] : null;
      return '<button class="seatrow' + (ui.desk === d.id ? ' on' : '') + '" type="button" data-act="seat" data-id="' + d.id + '">' +
        (on ? '<span class="seatrow-av ' + (s.color || '') + '">' + esc(s.initial) + '</span>' : '<i class="desk-led off"></i>') +
        '<span class="who"><b>' + esc(deskName(d)) + '</b><span>' +
        esc(on ? (deptNameOf(s.dept) + ' · ' + (d.note || '在岗')) : '未派驻') + '</span></span>' +
        (on && p ? '<span class="seatrow-n">' + p + '</span>' : '') +
        '</button>';
    }).join('') + '</div></section>';
    h += '<section>' + eventsHtml() + '</section>';
    return h + '</aside>';
  }
  /* 办公室有两种看法：立体（three.js）和平面（底图钉工位）。
     立体是按部门分区的真实写字楼，平面是原来那张底图；两边共用同一份 desks 数据，
     没有派驻员工时立体照样把桌椅和分区摆出来，只是灯是灰的。 */
  function officeHtml() {
    var is3d = ui.officeView === '3d';
    return '<div class="office"><div class="stage">' +
      '<div class="stage-title">办公室 · ' + onDutyCount() + ' 人在岗 / ' + slotCount() + ' 个工位</div>' +
      '<div class="o3d-bar">' +
      '<div class="vswitch" role="group" aria-label="办公室视图">' +
      '<button type="button" data-act="office-view" data-view="3d" class="' + (is3d ? 'on' : '') + '" aria-pressed="' + (is3d ? 'true' : 'false') + '">立体</button>' +
      '<button type="button" data-act="office-view" data-view="flat" class="' + (is3d ? '' : 'on') + '" aria-pressed="' + (is3d ? 'false' : 'true') + '">平面</button>' +
      '</div>' +
      (is3d ? '<div class="vswitch" role="group" aria-label="视角">' +
        '<button type="button" data-act="office-cam" data-cam="iso">斜视</button>' +
        '<button type="button" data-act="office-cam" data-cam="top">俯视</button>' +
        '<button type="button" data-act="office-cam" data-cam="eye">平视</button>' +
        '</div>' : '') +
      (is3d ? '<div class="vswitch" role="group" aria-label="老板机位">' +
        '<button type="button" data-act="office-cam" data-cam="boss">跟老板</button>' +
        '<button type="button" data-act="office-cam" data-cam="pov">老板视角</button>' +
        '</div>' : '') +
      '</div>' +
      (is3d ? '<div class="o3d" id="office3d"></div>'
        : '<div class="floor"><img src="assets/office-floor.svg" alt="办公室平面底图">' +
          deskSlots().map(deskHtml).join('') + '</div>') +
      '</div>' + officeDockHtml() + '</div>';
  }
  function deskClick(id) {
    var d = deskOf(id);
    if (!d) return;
    ui.desk = id;
    if (d.emp) { gotoChat('emp:' + d.emp); return; }
    renderPage();
  }
  /* 立体视图的桥：平面和立体读同一份 D.desks，办公室的数据口径只有这一处。
     3D 模块不直接碰 D，只认这七个方法。 */
  window.OwnerDesk = {
    desks: D.desks, staff: D.staff,
    name: deskName, sub: deskSub, dept: deptNameOf,
    pending: deskPending, why: deskWhy,
    selected: function () { return ui.desk; },
    select: function (id) { ui.desk = id; renderPage(); },
    openConv: function (emp) { gotoChat('emp:' + emp); }
  };
  /* 立体视图的挂载：切页或切视图时收放 canvas。
     同一个 canvas 只是换爹，WebGL 上下文不重建，视角也留着。 */
  function syncOffice3D() {
    if (!window.Office3D) return;
    if (ui.page === 'office' && ui.officeView === '3d') {
      window.Office3D.mount($('office3d'));
      window.Office3D.refresh();
      window.Office3D.select(ui.desk);
    } else {
      window.Office3D.unmount();
    }
  }

  /* ── 看板：一页三段（待发箱·拍板 / 任务看板 / 预算与判据） ── */
  var OBX = [{ id: 'all', label: '全部' }, { id: 'pending', label: '待拍板' },
    { id: 'approved', label: '已批准 · 待发出' }, { id: 'rejected', label: '已打回' }];
  var OBX_EMPTY = {
    all: '今天的产出都处理完了。',
    pending: '没有待拍板的产出。全部拍完后，对应任务会落到「已完成」。',
    approved: '还没有已批准的产出。批准之后，发出这一步由你自己点。',
    rejected: '没有被打回的产出。'
  };
  var COLS = [{ id: 'todo', name: '待你处理' }, { id: 'doing', name: '进行中' }, { id: 'done', name: '已完成' }];
  function allCards() {
    var out = [];
    D.order.forEach(function (cid) { out = out.concat(cardsOf(D.convs[cid])); });
    return out;
  }
  function pendingOfType(type) {
    return allCards().filter(function (c) { return c.type === type && c.state === 'pending'; }).length;
  }
  /* 待发箱：一行一条产出。行内操作与会话页共用同一套 act()，硬边界完全一致 */
  function rowTitle(c) {
    if (c.type === 'draft') return c.title;
    if (c.type === 'lead') return c.name;
    return '给 ' + c.forName;
  }
  function rowSub(c) {
    if (c.type === 'draft') return c.channel + ' · ' + c.words + ' 字';
    if (c.type === 'lead') return c.platform + ' · ' + c.hit;
    return c.body.length + ' 字 · ' + c.rationale;
  }
  function rowFlag(c) {
    var b = blocker(c);
    if (!b) return '';
    if (c.conflict) return '<span class="obx-flag">冲突硬拦 · 需人工裁定</span>';
    if (b.kind === 'conflict') return '<span class="obx-flag">对应目标客户未裁定</span>';
    return '<span class="obx-flag">校验未过 · ' + esc(b.why.replace('校验未过：', '')) + '</span>';
  }
  function rowActionsHtml(c, blk) {
    var h = '';
    if (c.state === 'pending') {
      h += '<button class="btn primary" type="button" data-act="approve" data-id="' + c.id + '"' + (blk ? ' disabled' : '') + '>批准</button>';
      if (c.type !== 'lead') h += '<button class="btn" type="button" data-act="edit" data-id="' + c.id + '">改一句</button>';
      h += '<button class="btn" type="button" data-act="reject" data-id="' + c.id + '">打回</button>';
    } else if (c.state === 'approved') {
      if (c.type === 'lead') h += '<span class="ro">已进今日名单 · 只读</span>';
      else h += '<button class="btn" type="button" data-act="copy" data-id="' + c.id + '">复制文案</button>' +
        '<button class="btn" type="button" data-act="open" data-id="' + c.id + '">打开平台</button>' +
        '<button class="btn" type="button" data-act="sent" data-id="' + c.id + '">标记已发出</button>';
    } else if (c.state === 'rejected') h += '<button class="btn" type="button" data-act="redraft" data-id="' + c.id + '">重新起草</button>';
    else h += '<span class="ro">已发出 · 只读</span>';
    return h;
  }
  function obxRowHtml(c) {
    var blk = blocker(c), st = stampOf(c), f = ui.form[c.id];
    var h = '<div class="obx-line' + (ui.cur === c.id ? ' cur' : '') + (c.conflict ? ' hard' : '') + '" data-card="' + c.id + '" data-state="' + c.state + '">';
    h += '<span class="obx-kind">' + typeName(c) + '</span>';
    h += '<span class="obx-main"><b>' + esc(rowTitle(c)) + '</b><span>' + esc(rowSub(c)) + '</span>';
    h += c.reason ? '<span class="obx-flag">打回理由：' + esc(c.reason) + '</span>' : rowFlag(c);
    h += '<span class="obx-meta"><button class="lk" type="button" data-act="detail" data-id="' + c.id + '">详情</button></span></span>';
    h += '<span class="obx-right"><span class="obx-stamp ' + (st.cls === '' ? 'seal' : st.cls) + '">' + st.text + '</span>' +
      '<span class="obx-acts">' + rowActionsHtml(c, blk) + '</span></span>';
    h += '</div>';
    if (f) h += '<div class="obx-form">' + formHtml(c, f) + '</div>';
    return h;
  }
  function outboxHtml() {
    var all = allCards();
    var n = { all: all.length, pending: 0, approved: 0, rejected: 0 };
    all.forEach(function (c) { if (n[c.state] !== undefined) n[c.state]++; });
    var list = all.filter(function (c) { return ui.obxFilter === 'all' ? true : c.state === ui.obxFilter; });
    var oi = 0;
    OBX.forEach(function (f, i) { if (f.id === ui.obxFilter) oi = i; });
    var h = '<div class="bd-head"><h2>待发箱 · 拍板</h2><span class="bd-count">待拍板 <b>' + n.pending + '</b>' +
      (n.approved ? ' · <button class="bd-jump" type="button" data-act="obx-filter" data-id="approved">待发出 ' + n.approved + '</button>' : '') +
      ' · 已打回 ' + n.rejected + '</span></div>';
    h += '<p class="obx-note">批准不等于发出，发出这一步永远由你点。</p>';
    /* 不按类型分组：整块一张大卡，左右箭头翻页，点直接跳页 */
    /* 三型交错：内容草稿 / 目标客户 / 开场句 各出一条，避免看起来像分类 */
    var buckets = {};
    list.forEach(function (c) { (buckets[c.type] || (buckets[c.type] = [])).push(c); });
    var types = Object.keys(buckets).sort();
    var flat = [];
    var maxLen = 0;
    types.forEach(function (t) { maxLen = Math.max(maxLen, buckets[t].length); });
    for (var k = 0; k < maxLen; k++) {
      for (var ti = 0; ti < types.length; ti++) {
        if (buckets[types[ti]][k]) flat.push(buckets[types[ti]][k]);
      }
    }
    list = flat;
    var PER = 3;
    var pages = Math.max(1, Math.ceil(list.length / PER));
    if (ui.obxPage == null) ui.obxPage = 0;
    if (ui.obxPage > pages - 1) ui.obxPage = pages - 1;
    if (ui.obxPage < 0) ui.obxPage = 0;
    var page = list.slice(ui.obxPage * PER, ui.obxPage * PER + PER);
    var chevL = '<svg class="ic" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-chev-left"></use></svg>';
    var chevR = '<svg class="ic" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-chev-right"></use></svg>';
    if (!list.length) {
      h += '<div class="bd-empty"><b>这一档是空的</b><span>' + esc(OBX_EMPTY[ui.obxFilter] || '') + '</span></div>';
    } else {
      h += '<div class="obx-stage" data-dir="' + (ui.obxDir || 'filter') + '">' +
        '<button class="obx-arrow" type="button" data-act="obx-page" data-step="prev" aria-label="上一页" title="上一页"' + (ui.obxPage <= 0 ? ' disabled' : '') + '>' + chevL + '</button>' +
        '<div class="obx-card">' + page.map(obxRowHtml).join('') + '</div>' +
        '<button class="obx-arrow" type="button" data-act="obx-page" data-step="next" aria-label="下一页" title="下一页"' + (ui.obxPage >= pages - 1 ? ' disabled' : '') + '>' + chevR + '</button>' +
        '</div>';
    }
    /* 筛选档 + 分页点合并成一条，居中放在条目下面：分类在上，小点在下 */
    h += '<div class="obx-ctrl">' +
      '<div class="sw-car">' +
      '<div class="sw-car-row">' +
      '<button class="sw-arrow" type="button" data-act="obx-step" data-id="' + OBX[(oi + OBX.length - 1) % OBX.length].id + '" aria-label="上一档" title="上一档"><svg class="ic" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-chev-left"></use></svg></button>' +
      '<button class="sw-slide" type="button" data-act="sw-menu" aria-haspopup="listbox" aria-expanded="' + (ui.swMenu ? 'true' : 'false') + '" title="选择分类">' + OBX[oi].label + '<span class="n">' + n[OBX[oi].id] + '</span><i class="sw-caret" aria-hidden="true"></i></button>' +
      '<button class="sw-arrow" type="button" data-act="obx-step" data-id="' + OBX[(oi + 1) % OBX.length].id + '" aria-label="下一档" title="下一档"><svg class="ic" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="square" aria-hidden="true"><use href="#ic-chev-right"></use></svg></button>' +
      '</div>' +
      '<div class="sw-pop' + (ui.swMenu ? ' on' : '') + '" role="listbox" aria-label="选择分类">' + OBX.map(function (f) {
        return '<button class="sw-pop-i' + (ui.obxFilter === f.id ? ' on' : '') + '" type="button" role="option" aria-selected="' + (ui.obxFilter === f.id ? 'true' : 'false') + '" data-act="obx-filter" data-id="' + f.id + '">' + f.label + '<span class="n">' + n[f.id] + '</span></button>';
      }).join('') + '</div>' +
      '</div>' +
      '<div class="obx-dots">';
    for (var i = 0; i < pages; i++) {
      h += '<button class="obx-dot' + (i === ui.obxPage ? ' on' : '') + '" type="button" data-act="obx-page" data-page="' + i +
        '" aria-label="第 ' + (i + 1) + ' 页" title="第 ' + (i + 1) + ' 页"></button>';
    }
    h += '</div>' +
      '<span class="obx-pager-n">第 ' + (ui.obxPage + 1) + ' / ' + pages + ' 页 · 共 ' + list.length + ' 条</span>' +
      '</div>';
    return h;
  }
  /* 任务卡：type 决定它跟哪一类产出同源计数；这一类全部拍完，任务自动落到「已完成」 */
  function taskCol(t) {
    if (!t.type) return t.col;
    return pendingOfType(t.type) === 0 ? 'done' : 'todo';
  }
  function tasksHtml() {
    var h = '<div class="bd-head"><h2>任务看板</h2><span class="bd-count">计数与待发箱同源 · 拍完全部自动落到「已完成」</span></div><div class="kanban">';
    COLS.forEach(function (col) {
      var items = D.tasks.filter(function (t) { return taskCol(t) === col.id; });
      h += '<div class="kcol kcol--' + col.id + '"><div class="kcol-head"><span class="kcol-name">' + col.name + '</span><span class="kcol-n">' + items.length + '</span></div><div class="kcol-body">';
      if (!items.length) h += '<div class="kempty">这一列现在是空的</div>';
      items.forEach(function (t) {
        var cnt = t.type ? pendingOfType(t.type) : 0;
        var title = t.type ? (cnt > 0 ? t.label + ' ' + cnt + ' 项待你拍板' : t.label + ' · 已全部拍板') : t.title;
        h += '<button class="kcard" type="button" data-act="task" data-id="' + t.id + '">' +
          '<span class="kcard-top"><span class="kcard-av ' + (t.tone || '') + '">' + esc(t.avatar) + '</span>' +
          '<span class="kcard-who">' + esc(t.who) + '</span>' + (cnt ? '<span class="kcard-n">' + cnt + '</span>' : '') + '</span>' +
          '<span class="kcard-title">' + esc(title) + '</span>' +
          '<span class="kcard-sub">' + esc(t.sub) + '</span></button>';
      });
      h += '</div></div>';
    });
    return h + '</div>';
  }
  /* 用量范围：7 / 15 / 30 天按天看，1 年按月汇总 */
  var RANGES = [{ id: '7', label: '7 天', title: '近 7 天用量' },
    { id: '15', label: '15 天', title: '近 15 天用量' },
    { id: '30', label: '30 天', title: '近 30 天用量' },
    { id: 'y', label: '1 年', title: '近 1 年用量' }];
  function rangeOf(id) {
    for (var i = 0; i < RANGES.length; i++) if (RANGES[i].id === id) return RANGES[i];
    return RANGES[0];
  }
  function usageCols(range) {
    if (range === 'y') {
      return D.usageMonths.map(function (m, i) {
        var last = i === D.usageMonths.length - 1;
        return { label: m.label, v: m.v, tip: m.label + (last ? '（至今）' : '') + ' · ¥' + m.v };
      });
    }
    var n = parseInt(range, 10) || 7;
    return D.usage.slice(-n).map(function (u) {
      return { label: u.label, v: u.v, tip: u.label + ' ' + u.week + ' · ¥' + u.v };
    });
  }
  /* 小方块热力图：一列 = 一个时间单位，列内 5 格按同一权重梯度排布，格越亮用量越高。
     pop = true 时逐列 Q 弹入场（切换范围的瞬间）；其余渲染不做入场，避免每次重绘都动。 */
  function heatHtml(range, pop) {
    var cols = usageCols(range), max = 0, i, w;
    if (!cols.length) return '<div class="bd-empty"><b>还没有用量数据</b><span>真实模型调用发生后会在这里显示每日花费。</span></div>';
    cols.forEach(function (c) { if (c.v > max) max = c.v; });
    var W = [0.12, 0.2, 0.3, 0.24, 0.14];
    var cell = cols.length > 20 ? 12 : 14;
    var h = '<div class="heat' + (pop ? ' heat--pop' : '') + '" style="--cell:' + cell + 'px" role="img" aria-label="' +
      esc(rangeOf(range).title) + '热力图">';
    for (i = 0; i < cols.length; i++) {
      h += '<div class="heat-col"' + (pop ? ' style="animation-delay:' + Math.min(i * 16, 320) + 'ms"' : '') + '>';
      for (w = 0; w < W.length; w++) {
        var lvl = Math.max(0.1, Math.min(1, Math.round(cols[i].v / max * W[w] * 2.8 * 10) / 10));
        h += '<i class="heat-c' + (i === cols.length - 1 ? ' today' : '') + '" style="opacity:' + lvl +
          '" title="' + esc(cols[i].tip) + '"></i>';
      }
      h += '</div>';
    }
    h += '</div>';
    var last = cols[cols.length - 1];
    h += '<div class="bd-metric-sub">列 = ' + cols[0].label + ' → ' + last.label +
      (range === 'y' ? ' · 每月合计' : '') + ' · 单位 ¥ · 格越亮用量越高</div>';
    return h;
  }
  /* 用量块单独成段：切换范围时只换这一段，不重绘整页，待发箱与滚动都不受影响 */
  function usageSectionHtml(pop) {
    return '<section class="bd-metric" data-metric="usage"><div class="bd-metric-h"><span class="t">' +
      esc(rangeOf(ui.range).title) + '</span>' +
      '<span class="rng">' + RANGES.map(function (r) {
        return '<button class="rng-b' + (r.id === ui.range ? ' on' : '') + '" type="button" data-act="bd-range" data-id="' + r.id +
          '" aria-pressed="' + (r.id === ui.range ? 'true' : 'false') + '">' + r.label + '</button>';
      }).join('') + '</span></div>' +
      heatHtml(ui.range, pop) + '</section>';
  }
  /* 悬停：当前格放大，周围格顺势退位一点点（按距离衰减的排斥）。
     列容器在弹入动画后带 transform，会自成层叠上下文，所以要把悬停所在列整体抬高。 */
  var HEAT_R = 42, HEAT_PUSH = 4, HEAT_SHRINK = 0.07, heatRoot = null;
  function heatApply(cell) {
    /* 谁的格子就动谁：看板里的、快捷卡里的，互不干扰 */
    if (cell && cell.closest) {
      var own = cell.closest('.heat');
      if (own) heatRoot = own;
    }
    var root = heatRoot || document.querySelector('#page .heat') || document.querySelector('.heat');
    if (!root) return;
    heatRoot = root;
    var cells = root.querySelectorAll('.heat-c');
    var cols = root.querySelectorAll('.heat-col');
    if (!cells.length) return;
    var i, j;
    if (!cell || !cell.parentElement) {
      for (i = 0; i < cells.length; i++) { cells[i].style.transform = ''; cells[i].style.zIndex = ''; }
      for (j = 0; j < cols.length; j++) cols[j].style.zIndex = '';
      return;
    }
    var rects = [];
    for (i = 0; i < cells.length; i++) {
      var rr = cells[i].getBoundingClientRect();
      rects.push({ left: rr.left / ZOOM, top: rr.top / ZOOM, width: rr.width / ZOOM, height: rr.height / ZOOM });
    }
    var hi = -1;
    for (i = 0; i < cells.length; i++) if (cells[i] === cell) hi = i;
    var hr = rects[hi], hx = hr.left + hr.width / 2, hy = hr.top + hr.height / 2;
    var hotCol = cell.parentElement;
    for (j = 0; j < cols.length; j++) cols[j].style.zIndex = cols[j] === hotCol ? '4' : '';
    for (i = 0; i < cells.length; i++) {
      var c = cells[i];
      if (i === hi) {
        c.style.transform = 'scale(1.42)';
        c.style.zIndex = '3';
        continue;
      }
      var r = rects[i], cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      var dx = cx - hx, dy = cy - hy, d = Math.sqrt(dx * dx + dy * dy);
      if (d < HEAT_R && d > 0.01) {
        var k = 1 - d / HEAT_R, push = k * HEAT_PUSH;
        c.style.transform = 'translate(' + (dx / d * push).toFixed(2) + 'px,' + (dy / d * push).toFixed(2) +
          'px) scale(' + (1 - k * HEAT_SHRINK).toFixed(3) + ')';
      } else {
        c.style.transform = '';
      }
      c.style.zIndex = '';
    }
  }
  function budgetHtml() {
    var pct = D.budget;
    var state = pct >= 100 ? '全体停手' : (pct >= 80 ? '已降级：内容草稿 3 条 → 1 条' : '未触发降级');
    var h = '<div class="bd-head"><h2>预算与判据</h2><span class="bd-count">只做参考</span></div>';
    h += '<div class="bd-metrics">';
    h += '<section class="bd-metric"><div class="bd-metric-h"><span class="t">今日预算</span><span class="r">今日</span></div>' +
      '<div class="bd-big">¥' + D.budgetUsed + '<small>已用</small></div>' +
      '<div class="bd-bar bd-bar--lead"><b style="width:' + pct + '%;background:var(--jade)"></b>' +
      '<i class="bd-tick" style="left:80%"></i><i class="bd-tick" style="left:100%"></i></div>' +
      '<div class="bd-metric-sub">¥' + D.budgetUsed + ' / ¥' + D.budgetCap + ' · ' + state + '</div></section>';
    h += usageSectionHtml(ui.heatPop);
    ui.heatPop = false;
    h += '</div>';
    h += '<div class="bd-limits">';
    h += '<section class="bd-limit"><div class="bd-limit-h"><span class="t">今天</span><span class="r">已用 ' + pct + '%</span></div>' +
      '<i class="bd-bar"><b style="width:' + pct + '%;background:var(--blue)"></b></i>' +
      '<div class="bd-limit-sub">¥' + D.budgetUsed + ' / ¥' + D.budgetCap + '</div></section>';
    h += '<section class="bd-limit"><div class="bd-limit-h"><span class="t">80% 降级</span><span class="r">内容草稿 3 → 1</span></div>' +
      '<i class="bd-bar"><b style="width:80%;background:var(--amber)"></b></i>' +
      '<div class="bd-limit-sub">到点自动执行</div></section>';
    h += '<section class="bd-limit"><div class="bd-limit-h"><span class="t">100% 停手</span><span class="r">全体停手</span></div>' +
      '<i class="bd-bar"><b style="width:100%;background:var(--amber)"></b></i>' +
      '<div class="bd-limit-sub">停止全部产出</div></section>';
    h += '</div>';
    h += '<section class="bd-metric"><div class="bd-metric-h"><span class="t">30 天判据</span><span class="r">以 100 个目标客户为基数</span></div>' +
      '<div class="funnel">' + D.funnel.map(function (f) {
        return '<div class="funnel-row"><span>' + esc(f[0]) + '</span><span class="funnel-bar"><i style="width:' + f[1] + '%"></i></span>' +
          '<span class="funnel-num">' + f[1] + '</span></div>';
      }).join('') + '</div><p class="bd-note">主动询价 ' + funnelVal('主动询价') + ' 个：比「愿意付钱」更可信的信号，所以它是唯一判据。</p></section>';
    h += '<div class="logwrap" data-sec="events">' + eventsHtml() + '</div>';
    return h;
  }
  function boardHtml() {
    return '<div class="page-in"><div class="page-h"><h1>看板</h1><span class="tag">今日</span>' +
      '<div class="sw-row"><div class="sw-group">' +
      '<button class="sw-btn" type="button" data-act="bd-anchor" data-id="outbox">拍板<span class="n">' + totalPending() + '</span></button>' +
      '<button class="sw-btn" type="button" data-act="bd-anchor" data-id="tasks">任务</button>' +
      '<button class="sw-btn" type="button" data-act="bd-anchor" data-id="budget">预算</button>' +
      '</div></div></div>' +
      '<section class="bd-sec" data-sec="outbox">' + outboxHtml() + '</section>' +
      '<section class="bd-sec" data-sec="tasks">' + tasksHtml() + '</section>' +
      '<section class="bd-sec" data-sec="budget">' + budgetHtml() + '</section>' +
      '</div>';
  }
  function scrollSection(id) {
    var el = document.querySelector('#page [data-sec="' + id + '"]');
    if (!el) return;
    ui.bdSection = id;
    el.scrollIntoView({ block: 'start' });
    markSection(id);
  }
  /* 顶部三张同级卡片：跟随滚动高亮当前段，看起来才像「切换」 */
  function markSection(id) {
    var btns = document.querySelectorAll('#page .page-in .sw-btn[data-act="bd-anchor"]');
    if (!btns.length) return;
    Array.prototype.forEach.call(btns, function (b) {
      var on = b.getAttribute('data-id') === id;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  var spyTick = false;
  function spySection() {
    if (ui.page !== 'board') return;
    var pg = $('page');
    var secs = pg.querySelectorAll('.bd-sec');
    if (!secs.length) return;
    var top = zpx(pg.getBoundingClientRect().top) + 96;
    var cur = secs[0].getAttribute('data-sec');
    for (var i = 0; i < secs.length; i++) {
      if (zpx(secs[i].getBoundingClientRect().top) <= top) cur = secs[i].getAttribute('data-sec');
    }
    markSection(cur);
  }
  function gotoBoard(sec, filter) {
    if (filter) ui.obxFilter = filter;
    if (ui.page !== 'board') switchPage('board'); else renderPage();
    ui.bdSection = sec;
    /* 页面切换包在 View Transition 里，等渲染落地再滚 */
    requestAnimationFrame(function () { requestAnimationFrame(function () { scrollSection(sec); }); });
  }
  function taskClick(id) {
    var t = D.tasks.filter(function (x) { return x.id === id; })[0];
    if (!t) return;
    if (taskCol(t) === 'todo') { gotoBoard('outbox', 'pending'); return; }
    if (t.go === 'outbox') { gotoBoard('outbox', 'all'); return; }
    gotoChat(t.go);
  }
  /* 条目变少时，下面那两行不该「啪」地缩上去：把旧高度补到新卡上再过渡回去 */
  function animCardHeight(oldH) {
    if (!oldH) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var target = $('page').querySelector('.obx-card') || $('page').querySelector('.bd-empty');
    if (!target) return;
    var newH = Math.round(target.offsetHeight);
    if (Math.abs(newH - oldH) < 1) return;
    target.style.overflow = 'hidden';
    target.style.height = oldH + 'px';
    var a = target.animate(
      [{ height: oldH + 'px' }, { height: newH + 'px' }],
      { duration: 300, easing: 'cubic-bezier(.2,.7,.2,1)' }
    );
    var done = function () { target.style.height = ''; target.style.overflow = ''; };
    if (a.finished && a.finished.then) a.finished.then(done, function () {});
    else setTimeout(done, 320);
  }
  function renderPage() {
    var el = $('page');
    if (!el) return;
    var platform = document.getElementById('opc-platform');
    if (platform) platform.classList.toggle('open', ui.page === 'company');
    document.getElementById('opc-live')?.classList.toggle('platform-open', ui.page === 'company');
    if (ui.page === 'company') { el.className = 'page'; el.innerHTML = ''; syncOffice3D(); return; }
    if (ui.page === 'chat') { el.className = 'page'; el.innerHTML = ''; syncOffice3D(); return; }
    var top = el.scrollTop;
    var oldBox = el.querySelector('.obx-card') || el.querySelector('.bd-empty');
    var oldH = oldBox ? oldBox.offsetHeight : 0;
    el.className = 'page' + (ui.page === 'office' ? ' page--office' : '');
    el.innerHTML = ui.page === 'settings' ? settingsHtml() : (ui.page === 'office' ? officeHtml() : boardHtml());
    el.scrollTop = top;
    syncOffice3D();
    if (ui.page === 'board') {
      requestAnimationFrame(spySection);
      animCardHeight(oldH);
    }
  }

  function render(mode) {
    renderList();
    renderHead();
    renderComposer();
    renderStream(mode);
    renderDetail();
    renderNav();
    renderPage();
    placeRailInd();
  }

  /* ── 动作 ── */
  function closeFormsExcept(id) {
    Object.keys(ui.form).forEach(function (k) { if (k !== id) delete ui.form[k]; });
  }
  function focusForm(id) {
    var box = document.querySelector('[data-form="' + id + '"]');
    if (!box) return;
    box.scrollIntoView({ block: 'center' });
    var ta = box.querySelector('textarea');
    if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  }
  function after(c) {
    /* 只有在会话页才推进「当前选中」；在看板里拍板不改动会话的选中，也不把页面滚走 */
    if (ui.page === 'chat' && c.state !== 'pending') {
      var next = nextPendingAfter(D.convs[ui.conv], c);
      ui.cur = next ? next.id : c.id;
    }
    ui.pop = c.id;
    render('keep');
    ui.pop = null;
    if (ui.page === 'chat') {
      var el = document.querySelector('[data-card="' + ui.cur + '"]');
      if (el) el.scrollIntoView({ block: 'nearest' });
    }
  }
  function rerunAudit(c) {
    var items = R.AUDIT[c.type](c);
    if (c.type === 'draft') { items[3].detail = '改后重跑 · 通过'; items[4].detail = '改后重跑 · 通过'; }
    if (c.type === 'opener') { items[1].detail = c.rationale + ' · 改后重跑'; }
    c.audit = { items: items };
    c.audit.pass = items.filter(function (i) { return i.ok; }).length;
    c.audit.total = items.length;
  }
  function submit(c) {
    var f = ui.form[c.id];
    var box = document.querySelector('[data-form="' + c.id + '"]');
    if (!f || !box) return;
    var err = box.querySelector('.err');
    var ta = box.querySelector('textarea');
    var text = ta.value.trim();
    if (f.mode === 'reject') {
      if (!text) { err.textContent = '打回必须写理由，员工下次作业会带上这条'; ta.focus(); return; }
      c.state = 'rejected';
      c.reason = text;
      delete ui.form[c.id];
      toast('已打回 · 员工下次作业带上这条理由');
      after(c);
      return;
    }
    var titleEl = box.querySelector('input[type=text]');
    var title = titleEl ? titleEl.value.trim() : c.title;
    if (titleEl && !title) { err.textContent = '标题不能为空'; titleEl.focus(); return; }
    if (!text) { err.textContent = '正文不能为空'; ta.focus(); return; }
    c.words += text.length - c.body.length;
    c.title = title;
    c.body = text;
    c.version += 1;
    c.history.push({ v: c.version, at: now(), note: '你改了一句', title: title, body: text });
    c.state = 'pending';
    c.reason = '';
    rerunAudit(c);
    delete ui.form[c.id];
    var pass = c.audit.pass === c.audit.total;
    toast('已改成 v' + c.version + ' · 重新过校验：' + c.audit.pass + '/' + c.audit.total + (pass ? ' 通过' : ' 仍未过'));
    after(c);
  }
  function resolve(id, pick) {
    var c = D.cards[id];
    if (!c || !c.conflict) return;
    var label = { a: '选 A（' + c.conflict.a.split(' · ')[0] + '）', b: '选 B（' + c.conflict.b.split(' · ')[0] + '）', both: '两个都留' }[pick];
    c.conflict = null;
    c.resolved = label;
    rerunAudit(c);
    c.audit.items[2].detail = '已人工裁定：' + label;
    c.history.push({ v: c.version, at: now(), note: '你裁定了冲突：' + label, title: c.name, body: c.hit });
    toast('已裁定 · 冲突解除，可以拍板');
    ui.cur = c.id;
    render('keep');
  }

  function act(id, a) {
    var c = D.cards[id];
    if (!c) return;
    closeFormsExcept(id);
    if (a === 'approve') {
      var blk = blocker(c);
      if (blk) { toast(blk.why); return; }
      c.state = 'approved';
      c.history.push({ v: c.version, at: now(), note: '你批准了', title: c.type === 'lead' ? c.name : c.title, body: c.body });
      toast(c.type === 'lead' ? '已批准 · 已进今日名单' : '已批准 · 未发出');
      after(c);
    } else if (a === 'edit') {
      if (c.type === 'lead') { toast('目标客户卡不能改，只能批准或打回'); return; }
      if (c.state !== 'pending') { toast('只有待拍板的卡片可以改'); return; }
      ui.form[c.id] = { mode: 'edit' };
      render('keep');
      focusForm(c.id);
    } else if (a === 'reject') {
      if (c.state !== 'pending') { toast('只有待拍板的卡片可以打回'); return; }
      ui.form[c.id] = { mode: 'reject' };
      render('keep');
      focusForm(c.id);
    } else if (a === 'cancel') {
      delete ui.form[c.id];
      render('keep');
    } else if (a === 'submit') {
      submit(c);
    } else if (a === 'copy') {
      toast('文案已复制（演示）');
    } else if (a === 'open') {
      toast('已打开平台（演示）');
    } else if (a === 'sent') {
      c.state = 'sent';
      c.history.push({ v: c.version, at: now(), note: '你标记已发出', title: c.title, body: c.body });
      toast('已标记发出 · 留痕');
      after(c);
    } else if (a === 'redraft') {
      c.state = 'pending';
      c.reason = '';
      c.history.push({ v: c.version, at: now(), note: '交给员工重新起草', title: c.type === 'lead' ? c.name : c.title, body: c.body });
      toast('已交给员工重新起草');
      after(c);
    }
  }

  /* ── 选中、详情、会话切换 ── */
  function setCur(id, scroll) {
    ui.cur = id;
    /* 右栏开着时跟着当前选中卡片走 */
    if (ui.detail) ui.detail = id;
    Array.prototype.forEach.call(document.querySelectorAll('#stream [data-card]'), function (el) {
      el.classList.toggle('cur', el.dataset.card === id);
    });
    if (ui.detail) renderDetail();
    if (scroll) {
      var el = document.querySelector('[data-card="' + id + '"]');
      if (el) el.scrollIntoView({ block: 'center' });
    }
  }
  function move(dir) {
    var ids = Array.prototype.map.call(document.querySelectorAll('#stream [data-card]'), function (el) { return el.dataset.card; });
    if (!ids.length) return;
    var i = ids.indexOf(ui.cur);
    var n = i < 0 ? (dir > 0 ? 0 : ids.length - 1) : Math.min(ids.length - 1, Math.max(0, i + dir));
    setCur(ids[n], true);
  }
  function openDetail(id) {
    /* 详情右栏只长在会话页：看板里点「详情」先回到这张卡所在的会话 */
    if (ui.page !== 'chat') {
      var c = D.cards[id];
      var cid = c ? D.order.filter(function (k) { return cardsOf(D.convs[k]).indexOf(c) >= 0; })[0] : null;
      if (!cid) return;
      gotoChat(cid, function () { openDetail(id); });
      return;
    }
    ui.detail = id;
    if (ui.cur !== id) setCur(id, false);
    renderDetail();
  }
  function closeDetail() {
    ui.detail = null;
    renderDetail();
  }
  function openConv(id) {
    /* 真实会话不是演示会话：不进 D.convs，走自己那条只读渲染路径 */
    if (isLiveConv(id)) { openLive(LIVE.sid); return; }
    if (!D.convs[id]) id = Object.keys(D.convs)[0];
    if (!id || !D.convs[id]) return;
    ui.conv = id;
    ui.cur = null;
    ui.detail = null;
    ui.form = {};
    D.convs[id].unread = 0;
    var first = firstPending(D.convs[id]);
    if (first) ui.cur = first.id;
    render('top');
  }
  function anyForm() { return Object.keys(ui.form).length > 0; }

  /* ── 事件 ── */
  document.addEventListener('click', function (e) {
    if (ui.quick && !e.target.closest('.q-layer') && !e.target.closest('.hd-detail')) quickClose();
    if (ui.peerCard && !e.target.closest('.pcard') && !e.target.closest('.d-av')) { ui.peerCard = false; renderDetail(); }
    if (ui.swMenu && !e.target.closest('.sw-car')) {
      ui.swMenu = false;
      var pop0 = document.querySelector('.sw-pop');
      if (pop0) pop0.classList.remove('on');
      var sb0 = document.querySelector('.sw-slide');
      if (sb0) sb0.setAttribute('aria-expanded', 'false');
    }
    var t = e.target.closest('[data-act]');
    if (t) {
      var a = t.dataset.act;
      if (a === 'audit') { var k = 'audit:' + t.dataset.id; ui.open[k] = !ui.open[k]; render('keep'); }
      else if (a === 'proc') { ui.open[t.dataset.k] = !ui.open[t.dataset.k]; render('keep'); }
      else if (a === 'deck-page') {
        var deck = t.closest('.deck');
        if (deck) {
          pg.touched = true; pg.at = Date.now();
          deckSwitch(deck, t.dataset.id); ui.deckFocus = deck.dataset.key;
        }
      }
      else if (a === 'detail') { openDetail(t.dataset.id); }
      else if (a === 'resolve') { resolve(t.dataset.id, t.dataset.pick); }
      else if (a === 'close-detail') { closeDetail(); }
      else if (a === 'desk') { deskClick(t.dataset.id); }
      else if (a === 'seat') { ui.desk = t.dataset.id; renderPage(); }
      else if (a === 'office-view') { ui.officeView = t.dataset.view; renderPage(); }
      else if (a === 'office-cam') { if (window.Office3D) window.Office3D.preset(t.dataset.cam); }
      else if (a === 'desk-conv') { gotoChat('emp:' + t.dataset.id); }
      else if (a === 'obx-filter') { ui.obxFilter = t.dataset.id; ui.obxPage = 0; ui.obxDir = 'filter'; ui.swMenu = false; renderPage(); }
      else if (a === 'obx-step') { ui.obxFilter = t.dataset.id; ui.obxPage = 0; ui.obxDir = 'filter'; ui.swMenu = false; renderPage(); }
      else if (a === 'sw-menu') {
        ui.swMenu = !ui.swMenu;
        var pop = document.querySelector('.sw-pop');
        if (pop) pop.classList.toggle('on', ui.swMenu);
        var sb = document.querySelector('.sw-slide');
        if (sb) sb.setAttribute('aria-expanded', ui.swMenu ? 'true' : 'false');
      }
      else if (a === 'obx-page') {
        if (t.dataset.step === 'prev') { ui.obxPage--; ui.obxDir = 'prev'; }
        else if (t.dataset.step === 'next') { ui.obxPage++; ui.obxDir = 'next'; }
        else { ui.obxPage = parseInt(t.dataset.page, 10) || 0; ui.obxDir = 'jump'; }
        renderPage();
      }
      else if (a === 'bd-anchor') { scrollSection(t.dataset.id); }
      else if (a === 'bd-range') {
        if (t.dataset.id === ui.range) return;
        ui.range = t.dataset.id;
        var sec = document.querySelector('#page .bd-metric[data-metric="usage"]');
        if (sec) {
          sec.outerHTML = usageSectionHtml(true);
          ui.heatHovered = null;
        }
      }
      else if (a === 'task') { taskClick(t.dataset.id); }
      else if (a === 'dock-outbox') { gotoBoard('outbox', 'pending'); }
      else if (a === 'dock-budget') { gotoBoard('budget'); }
      else if (a === 'jump') {
        var to = t.dataset.to || '';
        if (to.indexOf('看板') !== 0) { toast('「' + to + '」不在本次精修范围'); return; }
        if (to.indexOf('预算') >= 0) gotoBoard('budget');
        else if (to.indexOf('日志') >= 0 || to.indexOf('事件') >= 0) gotoBoard('events');
        else if (to.indexOf('拍板') >= 0) gotoBoard('outbox', 'pending');
        else gotoBoard('outbox');
      }
      else if (a === 'win-min') { document.body.classList.toggle('win-min'); }
      else if (a === 'win-max') { document.body.classList.toggle('win-max'); }
      else if (a === 'win-close') {
        document.body.classList.add('win-closed');
        var opener = document.querySelector('.win-open');
        if (opener) opener.hidden = false;
      }
      else if (a === 'win-open') {
        document.body.classList.remove('win-closed');
        var opener2 = document.querySelector('.win-open');
        if (opener2) opener2.hidden = true;
      }
      else if (a === 'nav') { setPage(t.dataset.nav); }
      else if (a === 'quick') { if (ui.quick) quickClose(); else quickOpen(); }
      else if (a === 'q-sec') { toggleQSec(t.dataset.id); }
      else if (a === 'q-art') { quickClose(); setCur(t.dataset.id, true); }
      else if (a === 'q-range') {
        if (t.dataset.id === ui.range) return;
        ui.range = t.dataset.id;
        qRangeSwap();
      }
      else if (a === 'peer-card') { ui.peerCard = !ui.peerCard; renderDetail(); }
      else if (a === 'peer-more') { toast('更多操作：后续细化'); }
      else if (a === 'peer-msg') { ui.peerCard = false; renderDetail(); $('say').focus(); }
      else if (a === 'peer-desk') {
        /* 去办公室并选中这个工位，但不跳进会话 */
        ui.peerCard = false;
        var pconv = D.convs[ui.conv];
        var pdsk = D.desks.filter(function (x) { return x.emp === pconv.emp; })[0];
        if (pdsk) switchPage('office', function () { ui.desk = pdsk.id; renderPage(); });
      }
      else if (a === 'peer-arts') { ui.peerCard = false; gotoBoard('outbox'); }
      else if (a === 'pref') {
        var pr = prefOf(ui.conv), pk = t.dataset.k;
        pr[pk] = !pr[pk];
        renderDetail();
        renderList();
      }
      else if (a === 'find-chat') {
        var cv = D.convs[ui.conv];
        var nm = cv.type === 'emp' ? D.staff[cv.emp].name : (cv.type === 'dept' ? deptOf(cv.dept).name : '');
        $('q').value = nm;
        ui.query = nm;
        renderList();
        $('q').focus();
        $('q').select();
      }
      else if (a === 'clear-chat') { toast('清空聊天记录不在本次精修范围'); }
      else if (a === 'peer-add') { toast('添加协作人：后续细化'); }
      else if (a === 'q-detail') { toggleDetail(); renderHead(); }
      else if (a === 'q-search') { ui.quick = false; renderHead(); $('q').focus(); $('q').select(); }
      else if (a === 'theme') { ui.quick = false; toggleTheme(); }
      else if (a === 'zoom-set') { setZoom(parseFloat(t.dataset.id)); }
      else if (a === 'theme-set') { applyTheme(t.dataset.id); }
      else if (a === 'opt') { setOpt(t.dataset.k); }
      else if (a === 'reset-prefs') { resetPrefs(); }
      else if (a === 'open-settings') { openSettingsWindow(); }
      else if (a === 'attach') { toast('附件上传不在本次精修范围'); }
      else if (a === 'rule') { toast('硬规矩：批准 ≠ 发出，系统不代发，发出由你点'); }
      else if (a === 'grid') { ui.quick = false; setGrid(!$('app').classList.contains('grid-on')); }
      else if (a === 'live-reload') { liveReload(); }
      else { act(t.dataset.id, a); }
      return;
    }
    var liveRow = e.target.closest('[data-live-sid]');
    if (liveRow) { openLive(liveRow.dataset.liveSid); return; }
    var row = e.target.closest('[data-conv]');
    if (row) { openConv(row.dataset.conv); return; }
    var card = e.target.closest('[data-card]');
    if (card) setCur(card.dataset.card, false);
  });

  /* 悬停热力格：当前格放大，周围格退位 */
  document.addEventListener('pointerover', function (e) {
    if (reduced()) return;
    var cell = e.target && e.target.closest ? e.target.closest('.heat-c') : null;
    if (cell === ui.heatHovered) return;
    ui.heatHovered = cell;
    heatApply(cell);
  });
  document.addEventListener('pointerout', function (e) {
    if (reduced()) return;
    if (!ui.heatHovered) return;
    var to = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('.heat-c') : null;
    if (to) return;
    ui.heatHovered = null;
    heatApply(null);
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && ui.swMenu) {
      ui.swMenu = false;
      var popE = document.querySelector('.sw-pop');
      if (popE) popE.classList.remove('on');
      var sbE = document.querySelector('.sw-slide');
      if (sbE) sbE.setAttribute('aria-expanded', 'false');
      return;
    }
    var tag = e.target.tagName;
    var typing = tag === 'INPUT' || tag === 'TEXTAREA';
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      $('q').focus();
      $('q').select();
      return;
    }
    if (e.key === 'Escape') {
      if (ui.quick) { quickClose(); return; }
      if (typing) {
        var box = e.target.closest('.form');
        if (box) { delete ui.form[box.dataset.form]; e.target.blur(); render('keep'); return; }
        e.target.blur();
        return;
      }
      if (anyForm()) { ui.form = {}; render('keep'); return; }
      if (ui.detail) { closeDetail(); return; }
      if (ui.query) { ui.query = ''; $('q').value = ''; renderList(); }
      return;
    }
    if (typing) return;
    if (e.key === '/') { e.preventDefault(); $('say').focus(); return; }
    var k = e.key.toLowerCase();
    if (k === 'j' || e.key === 'ArrowDown') { e.preventDefault(); move(1); return; }
    if (k === 'k' || e.key === 'ArrowUp') { e.preventDefault(); move(-1); return; }
    if (k === 'g') { setGrid(!$('app').classList.contains('grid-on')); return; }
    /* 选卡与拍板快捷键只在会话页生效 */
    if (ui.page !== 'chat') return;
    /* 数字键：直接切到卡片堆里的第几张 */
    if (/^[1-9]$/.test(e.key)) {
      var dk = ui.deckFocus ? document.querySelector('.deck[data-key="' + ui.deckFocus + '"]') : null;
      if (!dk) dk = document.querySelector('.deck');
      if (dk) {
        var dids2 = (dk.dataset.ids || '').split(',');
        var di2 = parseInt(e.key, 10) - 1;
        if (di2 < dids2.length) {
          e.preventDefault();
          pg.touched = true; pg.at = Date.now();
          deckSwitch(dk, dids2[di2]); ui.deckFocus = dk.dataset.key;
        }
        return;
      }
    }
    if (anyForm()) return;
    if (k === 'a' || k === 'e' || k === 'r') {
      var c = ui.cur && D.cards[ui.cur];
      /* preventDefault：否则这个字母会落进刚获得焦点的文本框（打回理由里会多一个 r） */
      if (c) { e.preventDefault(); act(c.id, k === 'a' ? 'approve' : (k === 'e' ? 'edit' : 'reject')); }
      return;
    }
    if (e.key === 'Enter' && tag !== 'BUTTON') {
      var c2 = ui.cur && D.cards[ui.cur];
      if (c2) { e.preventDefault(); openDetail(c2.id); }
    }
  });

  $('q').addEventListener('input', function () { ui.query = this.value; renderList(); });
  $('stream').addEventListener('scroll', function () {
    if (!this._auto) { pg.touched = true; pg.at = Date.now(); }
    if (LOC.on >= 0) return;
    LOC.active = locActive();
    locActiveSet(LOC.active);
  }, { passive: true });
  /* 卡片上滚滚轮：翻这一叠卡，不滚消息流 */
  $('stream').addEventListener('wheel', function (e) {
    var deck = e.target.closest && e.target.closest('.deck');
    if (!deck) return;
    var ids = (deck.dataset.ids || '').split(',');
    if (ids.length < 2) return;
    e.preventDefault();
    pg.touched = true; pg.at = Date.now();
    if (deck._wheelLock) return;
    deck._wheelAcc = (deck._wheelAcc || 0) + e.deltaY;
    if (Math.abs(deck._wheelAcc) < 16) return;
    var dir = deck._wheelAcc > 0 ? 1 : -1;
    deck._wheelAcc = 0;
    var on = deck.querySelector('.deck-layer.on');
    var cur = on ? ids.indexOf(on.dataset.id) : 0;
    if (cur < 0) cur = 0;
    deckSwitch(deck, ids[(cur + dir + ids.length) % ids.length]);
    ui.deckFocus = deck.dataset.key;
    deck._wheelLock = true;
    setTimeout(function () { deck._wheelLock = false; }, 300);
  }, { passive: false });
  document.addEventListener('pointerover', function (e) {
    if (LOC.hideT && e.target.closest && e.target.closest('.loc')) { clearTimeout(LOC.hideT); LOC.hideT = null; }
    var r = e.target.closest && e.target.closest('.loc-row');
    if (r) {
      var ri = parseInt(r.getAttribute('data-b'), 10);
      LOC.on = ri; LOC.active = ri;
      locActiveSet(ri);
      return;
    }
    var t = e.target.closest && e.target.closest('.loc-tick');
    if (t) locHover(t);
  });
  document.addEventListener('pointerout', function (e) {
    var inLoc = e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('.loc');
    var t = e.target.closest && e.target.closest('.loc-tick');
    if (t && !inLoc) locHide();
    var p = e.target.closest && e.target.closest('.loc-panel');
    if (p && !inLoc) locHide();
  });
  document.addEventListener('click', function (e) {
    var r = e.target.closest && e.target.closest('.loc-row');
    if (r) { locJump(parseInt(r.getAttribute('data-b'), 10)); locHide(); return; }
    var t = e.target.closest && e.target.closest('.loc-tick');
    if (t) locJump(parseInt(t.getAttribute('data-b'), 10));
  });
  if (window.ResizeObserver) {
    var locRO = new ResizeObserver(function () { requestAnimationFrame(function () { locLayout(); syncGridInset(); }); });
    locRO.observe($('chat'));
  }

  setInterval(pgTick, 250);

  $('page').addEventListener('scroll', function () {
    if (ui.page !== 'board' || spyTick) return;
    spyTick = true;
    requestAnimationFrame(function () { spyTick = false; spySection(); });
  }, { passive: true });

  function send() {
    var say = $('say'), text = say.value.trim();
    if (!text || say.disabled) return;
    var conv = D.convs[ui.conv];
    if (!conv || conv.type === 'notice') return;
    conv.items.push({ t: 'me', at: now(), text: text, k: conv.id + ':' + conv.items.length });
    conv.time = now();
    say.value = '';
    autosize();
    render('bottom');
    var who = conv.type === 'emp' ? conv.emp : (deptOf(conv.dept).members[0] || null);
    if (!who) return;
    setTimeout(function () {
      conv.items.push({ t: 'msg', from: who, at: now(), text: '收到，我记下了。', k: conv.id + ':' + conv.items.length });
      if (ui.conv === conv.id) render('bottom'); else renderList();
    }, 500);
  }
  $('composer').addEventListener('submit', function (e) { e.preventDefault(); send(); });
  $('say').addEventListener('input', function () { autosize(); syncSend(); });
  $('say').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (!$('sendBtn').disabled) send();
  });
  window.addEventListener('resize', function () {
    syncSpacer();
    placeRailInd();
  });

  function setGrid(on, silent) {
    $('app').classList.toggle('grid-on', on);
    Array.prototype.forEach.call(document.querySelectorAll('[data-act="grid"]'), function (b) {
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (!silent) { try { localStorage.setItem('owner-demo-grid', on ? '1' : '0'); } catch (e) {} }
    renderHead(); renderPage();
  }
  function initGrid() {
    var on = false;
    try { on = localStorage.getItem('owner-demo-grid') === '1'; } catch (e) {}
    setGrid(on);
  }

  /* ── 启动 ── */
  var firstConv = Object.keys(D.convs)[0];
  if (firstConv) ui.conv = firstConv;
  initPrefs();
  syncFromSettingsWindow();
  initGrid();
  $('app').setAttribute('data-page', ui.page);
  /* 真实数据先置成「加载中」再首绘：绝不能让空态先闪一下 */
  LIVE.phase = 'loading';
  liveBoot();
  openConv(firstConv);
})();
