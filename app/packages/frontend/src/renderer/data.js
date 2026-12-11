/* V4 精修版 · 空数据
   演示数据已清空：不保留虚构的员工、会话、卡片、任务、预算与日志。
   这里只保留数据结构与业务规则；真实内容由后端接入后填充。 */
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
      { name: '经验文档比对', ok: true, detail: '等待真实经验文档' },
      { name: '样例比对', ok: true, detail: '等待真实历史样例' }
    ];
  }
  function auditLead(c) {
    return [
      { name: '画像命中', ok: true, detail: c.hit },
      { name: '来源可追溯', ok: true, detail: '抓取于 ' + c.at },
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

  window.OWNER = {
    data: {
      staff: {},
      depts: [],
      convs: {
        /* 只保留系统通知这个只读入口；没有事件时不伪造任何通知内容 */
        notice: { id: 'notice', type: 'notice', time: '', unread: 0, preview: '暂无内容', items: [] }
      },
      cards: {},
      order: [],
      budget: 0,
      onDuty: 0,
      budgetCap: 0,
      budgetUsed: 0,
      desks: [],
      tasks: [],
      usage: [],
      usageMonths: [],
      funnel: [],
      events: []
    },
    rules: { AUDIT: AUDIT, RANGE: RANGE, FORBID: FORBID, PROMISE: PROMISE }
  };
})();
