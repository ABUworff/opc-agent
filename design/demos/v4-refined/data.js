/* V4 精修版 · 数据与校验规则
   数据可假，流程与规则要真：批准≠发出、发布工具未挂载、打回必填理由、改一句保留旧版并重跑校验。 */
(function () {
  var RANGE = { '小红书': [300, 600], '公众号': [400, 800], '抖音': [150, 300] };
  var FORBID = ['一定', '最', '第一', '绝对', '唯一'];
  var PROMISE = ['保证', '一定', '100%', '包您', '绝对'];

  function hits(list, text) { return list.filter(function (w) { return text.indexOf(w) >= 0; }); }

  function auditDraft(c) {
    var r = RANGE[c.channel] || [0, 9999];
    var bad = hits(FORBID, c.body);
    return [
      { name: '硬规则 · 字数在渠道区间', ok: c.words >= r[0] && c.words <= r[1], detail: '正文 ' + c.words + ' 字 · ' + c.channel + ' ' + r[0] + '–' + r[1] },
      { name: '硬规则 · 标题不超过 20 字', ok: c.title.length <= 20, detail: '标题 ' + c.title.length + ' 字 · 上限 20' },
      { name: '硬规则 · 无绝对化用语', ok: bad.length === 0, detail: bad.length ? '节选含「' + bad.join(' / ') + '」' : '节选未命中禁用词' },
      { name: '经验文档比对', ok: true, detail: '命中 3 条经验，未发现冲突' },
      { name: '样例比对', ok: true, detail: '与 2 篇通过稿结构一致' }
    ];
  }
  function auditLead(c) {
    return [
      { name: '画像命中', ok: true, detail: c.hit },
      { name: '来源可追溯', ok: true, detail: '主页链接可打开 · 抓取于 ' + c.at },
      { name: '30 天去重', ok: !c.conflict, detail: c.conflict ? c.conflict.why : '不在近 30 天名单里' }
    ];
  }
  function auditOpener(c) {
    var bad = hits(PROMISE, c.body);
    return [
      { name: '硬规则 · 开场句不超过 40 字', ok: c.body.length <= 40, detail: c.body.length + ' 字 · 上限 40' },
      { name: '含具体理由', ok: true, detail: c.rationale },
      { name: '硬规则 · 无承诺性用语', ok: bad.length === 0, detail: bad.length ? '含「' + bad.join(' / ') + '」' : '未命中' }
    ];
  }
  var AUDIT = { draft: auditDraft, lead: auditLead, opener: auditOpener };

  var cards = {};
  function score(c) {
    c.audit = { items: AUDIT[c.type](c) };
    c.audit.pass = c.audit.items.filter(function (i) { return i.ok; }).length;
    c.audit.total = c.audit.items.length;
  }
  function base(id, type, no, at) {
    return { id: id, type: type, no: no, version: 1, at: at, state: 'pending', reason: '', history: [], sources: [], conflict: null };
  }
  function draft(id, no, channel, words, title, body, at) {
    var c = base(id, 'draft', no, at);
    c.channel = channel; c.words = words; c.title = title; c.body = body;
    c.history.push({ v: 1, at: at, note: '员工提交', title: title, body: body });
    c.sources = [
      { label: '经验文档 · 获客话术 v3', ref: 'memory/exp-014' },
      { label: '样例 · 2026-11-28 通过稿', ref: 'sample-092' },
      { label: '渠道规则 · ' + channel, ref: 'rules/' + channel + '-2026-11' }
    ];
    score(c);
    cards[id] = c;
    return c;
  }
  function lead(id, no, name, platform, hit, at, conflict) {
    var c = base(id, 'lead', no, at);
    c.name = name; c.platform = platform; c.hit = hit; c.conflict = conflict || null;
    c.history.push({ v: 1, at: at, note: '员工提交', title: name, body: hit });
    c.sources = [
      { label: '来源主页', ref: 'example.com/lead/' + id },
      { label: '画像规则 · ICP 2026-11', ref: 'rules/icp-2026-11' }
    ];
    score(c);
    cards[id] = c;
    return c;
  }
  function opener(id, no, forId, forName, body, reason, at) {
    var c = base(id, 'opener', no, at);
    c.forId = forId; c.forName = forName; c.body = body; c.rationale = reason;
    c.history.push({ v: 1, at: at, note: '员工提交', title: '给 ' + forName, body: body });
    c.sources = [
      { label: '对应目标客户', ref: forName },
      { label: '话术经验 · 首次触达', ref: 'memory/exp-021' }
    ];
    score(c);
    cards[id] = c;
    return c;
  }

  draft('d1', '内容草稿 01', '小红书', 386, '先算账，再谈增长',
    '中小老板怕的不是没客户，是不知道钱花在哪。这条先给一张三栏表：获客成本、成交周期、复购率，看完就知道该砍哪一栏。', '09:12');
  draft('d2', '内容草稿 02', '公众号', 512, '招一个人不如养一个流程',
    '把每天重复的三件事写成流程，让新来的人第二天就一定能照着做。附一份可直接抄的流程表。', '09:12');
  draft('d3', '内容草稿 03', '抖音', 220, '客户问价格，先别报数',
    '先问三句：他现在的流程、每月的量、想先解决哪一件。三句问完，价格自己就出来了。', '09:12');

  var LEADS = [
    ['@老周说制造', '小红书', '制造业老板 · 50–200 人 · 上周问过获客成本'],
    ['@林姐的店', '抖音', '本地生活 · 3 家门店 · 评论区问过报价'],
    ['@阿泽做外贸', '小红书', '外贸 · 10 人以内 · 近两周发过询盘吐槽'],
    ['@陈工聊效率', '公众号', '软件外包 · 20 人 · 写过招人难的帖子'],
    ['@小满妈妈', '小红书', '母婴 · 个人 IP · 粉丝 1.2 万'],
    ['@王总谈管理', '抖音', '管理咨询 · 15 人 · 视频里提过流程混乱'],
    ['@阿May', '小红书', '跨境 · 5 人 · 主页挂独立站'],
    ['@老吴修车', '抖音', '汽修连锁 · 8 家店 · 评论区问过获客'],
    ['@晴子设计', '小红书', '设计工作室 · 3 人 · 近期问过报价单'],
    ['@赵老板的厂', '公众号', '五金加工 · 60 人 · 招工帖里提过缺订单']
  ];
  var OPENERS = [
    ['周老板，看你上周问获客成本，这张三栏表可能用得上。', '引用「上周问过获客成本」'],
    ['林姐，3 家门店的报价口径不统一的话，可以先看这份。', '引用「评论区问过报价」'],
    ['阿泽，10 人以内的团队，先把询盘跟进流程跑顺。', '引用「10 人以内」'],
    ['陈工，招人难的那篇我看了，流程表可能比再招一个人省事。', '引用「写过招人难的帖子」'],
    ['小满妈妈，1.2 万粉丝的号，先把私信回复流程定下来。', '引用「粉丝 1.2 万」'],
    ['王总，视频里说的流程混乱，这三步拆分可以直接用。', '引用「提过流程混乱」'],
    ['阿May，独立站有流量但询盘少的话，先看跟进节奏。', '引用「主页挂独立站」'],
    ['老吴，8 家店的获客成本如果各算各的，可以先并一张表。', '引用「8 家店」'],
    ['晴子，3 个人的工作室，报价单先定一版再谈客户。', '引用「近期问过报价单」'],
    ['赵老板，缺订单的时候，先看老客户复购这张表。', '引用「招工帖里提过缺订单」']
  ];
  var leadIds = [], openerIds = [];
  LEADS.forEach(function (row, i) {
    var n = ('0' + (i + 1)).slice(-2);
    var conflict = null;
    if (i === 2) {
      conflict = {
        why: '与 12-05 名单里的 @阿泽外贸笔记 判定为同一人，无法判先后',
        a: '@阿泽做外贸 · 小红书 · 12-08 抓取',
        b: '@阿泽外贸笔记 · 小红书 · 12-05 抓取',
        need: '人工裁定：选一个，或两个都留。裁定前这张卡不能批准。'
      };
    }
    lead('l' + (i + 1), '目标客户 ' + n, row[0], row[1], row[2], '09:14', conflict);
    leadIds.push('l' + (i + 1));
    opener('o' + (i + 1), '开场句 ' + n, 'l' + (i + 1), row[0], OPENERS[i][0], OPENERS[i][1], '09:16');
    openerIds.push('o' + (i + 1));
  });

  var staff = {
    /* 头像可自定义：avatar 给图片地址（本地文件或 http 链接）即可；不给就按 color + initial 显示 */
    mishu: { id: 'mishu', name: '秘书', dept: 'zongban', initial: '秘', color: 'blue', duty: '在岗',
      avatar: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#2B5BD7"/><circle cx="20" cy="15" r="6" fill="#fff"/><path d="M8 34c0-7 5-11 12-11s12 4 12 11z" fill="#fff"/></svg>') },
    huoke: { id: 'huoke', name: '获客员工', dept: 'yingxiao', initial: '获', color: 'seal', duty: '在岗' }
  };
  var depts = [
    { id: 'zongban', name: '总办', members: ['mishu'] },
    { id: 'yingxiao', name: '营销部', members: ['huoke'] },
    { id: 'kaifa', name: '开发部', members: [] },
    { id: 'zhijian', name: '质检部', members: [] }
  ];

  var convs = {};
  convs['dept:zongban'] = {
    id: 'dept:zongban', type: 'dept', dept: 'zongban', time: '09:13', unread: 0,
    preview: '获客员工：产出已落盘，等老板拍板',
    items: [
      { t: 'msg', from: 'mishu', at: '09:12', text: '今天的活派完了：获客员工交 3 条内容草稿、10 个目标客户、10 句开场句，都进了待发箱。' },
      { t: 'msg', from: 'huoke', at: '09:13', text: '收到，产出已落盘，等老板拍板。' }
    ]
  };
  convs['emp:mishu'] = {
    id: 'emp:mishu', type: 'emp', emp: 'mishu', time: '09:06', unread: 0,
    preview: '预算已用 62%，够用两天',
    items: [
      { t: 'sys', at: '08:30', text: '预算闸门已到 62%', link: '看板 · 预算段' },
      { t: 'msg', from: 'mishu', at: '09:05', text: '预算已用 62%，按这两天的用量还够用两天。今天的活已经派给获客员工了。' },
      { t: 'msg', from: 'mishu', at: '09:06', text: '到 80% 我会降级：内容草稿从 3 条减到 1 条；到 100% 全体停手。这两条不用你操作，我盯着。' }
    ]
  };
  convs['dept:yingxiao'] = {
    id: 'dept:yingxiao', type: 'dept', dept: 'yingxiao', time: '09:13', unread: 1,
    preview: '秘书：草稿 02 让老板改一句就行',
    items: [
      { t: 'msg', from: 'huoke', at: '09:12', text: '3 条内容草稿待拍板，草稿 02 有一项硬规则没过。' },
      { t: 'msg', from: 'mishu', at: '09:13', text: '记下了。草稿 02 让老板改一句就行，不用整条打回。' }
    ]
  };
  convs['emp:huoke'] = {
    id: 'emp:huoke', type: 'emp', emp: 'huoke', time: '09:16', unread: 0, hasCards: true,
    preview: '',
    items: [
      { t: 'me', at: '09:11', text: '今天的内容草稿先出 3 条，目标客户和开场句一起给我。' },
      { t: 'msg', from: 'huoke', at: '09:12', text: '今天的三条内容草稿写完了，10 个目标客户和 10 句开场句也一起交了。草稿 02 有一项硬规则没过，我标出来了。' },
      { t: 'proc', from: 'huoke', at: '09:12', summary: '过程 · 6 次工具调用 · 2 个子会话',
        concl: '结论：3 条草稿 2 条过校验、1 条待改；10 个目标客户 9 个可用、1 个与历史名单冲突',
        calls: [
          ['write_artifact', '草稿 01 · 小红书', '386 字 · 通过'],
          ['write_artifact', '草稿 02 · 公众号', '512 字 · 含绝对化用语'],
          ['write_artifact', '草稿 03 · 抖音', '220 字 · 通过'],
          ['grep', '经验文档 / 获客话术', '命中 3 条'],
          ['read', '样例 / 2026-11-28', '2 篇通过稿'],
          ['write_artifact', '目标客户 10 条 + 开场句 10 句', '落盘 review/2026-12-08/']
        ],
        subs: ['校验 agent：硬规则 + 经验 + 样例 + 模型结论', '记忆 agent：写回 2 条经验'] },
      { t: 'card', id: 'd1' },
      { t: 'card', id: 'd2' },
      { t: 'card', id: 'd3' },
      { t: 'msg', from: 'huoke', at: '09:14', text: '下面是今天的 10 个目标客户，先看前 3 个。第 3 个和 12-05 的名单撞了，我硬拦了，需要你裁定。' },
      { t: 'group', key: 'leads', label: '目标客户', ids: leadIds, show: 3 },
      { t: 'msg', from: 'huoke', at: '09:16', text: '开场句按目标客户各写了一句，先看前 2 句。' },
      { t: 'group', key: 'openers', label: '开场句', ids: openerIds, show: 2 },
      { t: 'sys', at: '09:16', text: '今日作业已全部落盘 · 待发箱已同步', link: '看板 · 拍板段' }
    ]
  };
  convs['dept:kaifa'] = {
    id: 'dept:kaifa', type: 'dept', dept: 'kaifa', time: '', unread: 0,
    preview: '未派驻 · 起步版不启用',
    items: [{ t: 'empty', reason: '开发部还没有派驻员工。起步版不启用：开发工具链与验收标准还没定，先不派驻。', cond: '派驻条件：工具链验收通过，并且至少跑通 1 条真实开发任务。' }]
  };
  convs['dept:zhijian'] = {
    id: 'dept:zhijian', type: 'dept', dept: 'zhijian', time: '', unread: 0,
    preview: '未派驻 · 起步版不启用',
    items: [{ t: 'empty', reason: '质检部还没有派驻员工。起步版不启用：四层校验暂时由独立的校验 agent 承担。', cond: '派驻条件：校验规则沉淀到可交接的程度，并且有独立的抽检流程。' }]
  };
  convs['notice'] = {
    id: 'notice', type: 'notice', time: '08:30', unread: 2,
    preview: '预算闸门已到 62%',
    items: [{ t: 'notice', rows: [
      { at: '08:30', text: '预算闸门已到 62%', link: '看板 · 预算段' },
      { at: '昨天 21:40', text: 'checkpoint 续跑：session 2026-12-07-01 从第 3 步继续', link: '看板 · 日志' },
      { at: '昨天 18:02', text: '校验 agent 打红 1 条草稿：含绝对化用语', link: '看板 · 日志' }
    ] }]
  };

  Object.keys(convs).forEach(function (cid) {
    convs[cid].items.forEach(function (it, i) { it.k = cid + ':' + i; });
  });

  /* 办公室：六个工位两列三行。坐标是百分比，钉在底图上（两条列中线 46.5% / 78.0%，三条行中线 12.6% / 45.4% / 85.3%）。
     换底图必须重新标定坐标。部门空工位不写原因：渲染时读会话里的空态文案，保证办公室与会话口径一致。 */
  var desks = [
    { id: 'd1', x: 46.5, y: 12.6, emp: 'mishu', dept: 'zongban', status: 'on', tone: '#5B8BF5', note: '今日汇报已送达' },
    { id: 'd2', x: 78.0, y: 12.6, emp: 'huoke', dept: 'yingxiao', status: 'on', tone: '#E0523A', note: '日作业进行中' },
    { id: 'd3', x: 46.5, y: 45.4, dept: 'kaifa', status: 'empty' },
    { id: 'd4', x: 78.0, y: 45.4, dept: 'zhijian', status: 'empty' },
    { id: 'd5', x: 46.5, y: 85.3, dept: 'yingxiao', label: '营销部空岗', full: '营销部 · 其余岗位', status: 'empty',
      why: '营销部只有获客员工在编，其余岗位等获客跑通后再派。' },
    { id: 'd6', x: 78.0, y: 85.3, dept: null, label: '预留工位', full: '预留工位', status: 'empty',
      why: '留给后面新增的员工。派驻只加触发条件和数据来源，不改数据结构。' }
  ];

  /* 任务看板：任务粒度（今天的一个作业单元），与待发箱里的产出条目不是同一层东西，因此不重复。
     type 决定它跟哪一类产出同源计数；全部拍完自动落到「已完成」。 */
  var tasks = [
    { id: 'k1', col: 'todo', who: '获客员工', avatar: '获', tone: 'seal', label: '内容草稿', type: 'draft', sub: '3 条 / 日 · 渠道区间与字数都要过校验', go: 'outbox' },
    { id: 'k2', col: 'todo', who: '获客员工', avatar: '获', tone: 'seal', label: '目标客户', type: 'lead', sub: '10 个 / 日 · 逐条写画像命中理由', go: 'outbox' },
    { id: 'k3', col: 'todo', who: '获客员工', avatar: '获', tone: 'seal', label: '开场句', type: 'opener', sub: '每目标 1 句 · 缺具体理由会被打红', go: 'outbox' },
    { id: 'k4', col: 'doing', who: '获客员工', avatar: '获', tone: 'seal', title: 'checkpoint 续跑：日作业从第 3 步继续', sub: 'run_20261207_0900', go: 'emp:huoke' },
    { id: 'k5', col: 'doing', who: '秘书', avatar: '秘', tone: 'blue', title: '预算闸门巡检', sub: '今日用量 62%，未触发降级', go: 'emp:mishu' },
    { id: 'k6', col: 'done', who: '秘书', avatar: '秘', tone: 'blue', title: '今日汇报已送达', sub: '今天 08:30', go: 'emp:mishu' },
    { id: 'k7', col: 'done', who: '系统', avatar: '系', tone: '', title: '打红用例 12/12 通过', sub: '昨天 21:05', go: 'notice' }
  ];

  /* 看板 · 预算与判据 */
  /* 用量：近 400 天日值。固定种子生成，刷新不变；末尾 7 天与手写值一致（8.2 … 18.6）。
     1 年视图按月汇总（最后一个月是当月至今，列标「至今」）。 */
  var WEEK_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  function buildUsage() {
    var seed = 20261208;
    function rnd() { seed = (seed * 48271) % 2147483647; return seed / 2147483647; }
    var end = new Date(2026, 11, 8), n = 400, days = [], mons = {}, order = [], i, d, v, key;
    var last7 = [8.2, 11.0, 9.6, 14.8, 12.1, 10.4, 18.6];
    for (i = 0; i < n; i++) {
      d = new Date(end.getTime() - (n - 1 - i) * 86400000);
      v = 8 + rnd() * 7;
      if (d.getDay() === 0 || d.getDay() === 6) v = v * 0.5 + 1.5;
      v = v + (i / n) * 3.5;
      days.push({ dt: d, label: ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2),
        week: WEEK_CN[d.getDay()], v: Math.round(v * 10) / 10 });
    }
    for (i = 0; i < 7; i++) days[n - 7 + i].v = last7[i];
    days.forEach(function (u) {
      key = u.dt.getFullYear() + '-' + (u.dt.getMonth() + 1);
      if (mons[key] === undefined) { mons[key] = { label: (u.dt.getMonth() + 1) + ' 月', v: 0 }; order.push(key); }
      mons[key].v += u.v;
    });
    var months = order.slice(-12).map(function (k) {
      return { label: mons[k].label, v: Math.round(mons[k].v * 10) / 10 };
    });
    return { days: days, months: months };
  }
  var USAGE = buildUsage();
  var funnel = [['目标筛选', 100], ['开场句过审', 96], ['拍板触达', 30], ['收到回复', 4], ['主动询价', 0]];
  /* 日志：树结构。一级事件、二级条目、三级结论 */
  var events = [
    { at: '09:41', text: '预算闸门巡检', children: [
      { text: '今日用量 62%', children: [
        { text: '未触发降级' }
      ] },
      { text: '降级阈值', children: [
        { text: '80% 内容草稿 3 条 → 1 条' },
        { text: '100% 全体停手' }
      ] }
    ] },
    { at: '09:16', text: '今日作业已全部落盘', children: [
      { text: '待发箱已同步', children: [
        { text: '3 条内容草稿 · 10 个目标客户 · 10 句开场句' }
      ] },
      { text: '打红 1 条', children: [
        { text: '草稿 02 含绝对化用语' }
      ] }
    ] },
    { at: '09:12', text: 'checkpoint 续跑', children: [
      { text: 'session 2026-12-07-01', children: [
        { text: '从第 3 步继续' }
      ] }
    ] },
    { at: '昨天', text: '校验拦下 1 句开场句', children: [
      { text: '缺具体理由', children: [
        { text: '已重写' }
      ] }
    ] }
  ];

  window.OWNER = {
    data: {
      staff: staff, depts: depts, convs: convs, cards: cards,
      order: ['dept:zongban', 'emp:mishu', 'dept:yingxiao', 'emp:huoke', 'dept:kaifa', 'dept:zhijian', 'notice'],
      budget: 62, onDuty: 2, budgetCap: 30, budgetUsed: 18.6,
      desks: desks, tasks: tasks, usage: USAGE.days, usageMonths: USAGE.months, funnel: funnel, events: events
    },
    rules: { AUDIT: AUDIT, RANGE: RANGE, FORBID: FORBID, PROMISE: PROMISE }
  };
})();
