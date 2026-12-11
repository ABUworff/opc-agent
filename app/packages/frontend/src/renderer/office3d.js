/* 办公室 · 立体视图（three.js r160）
   ───────────────────────────────────────────────────────────────
   一层真实办公写字楼：两条工位区带 + 中间横向走廊 + 南北次要过道，
   南侧是门厅（前台 / 电梯厅 / 等候区），西侧整面落地窗。
   按部门分区：总办 / 营销部 / 质检部 / 开发部 / 预留工位（另有档案区、洽谈区、茶水间）。
   墙面有奋斗标语，中庭有企业文化墙。工位数据来自 data.js，口径与平面视图同源。

   轨道控制自己实现（不引 examples/jsm），three 用本地 UMD 版，
   file:// 直接双击也能跑，不吃 ESM 的 CORS 限制。

   规则沿用设计稿：办公室只做「看」和「进」，不做审批。
   点工位 = 选中（右侧栏出卡片）；双击在岗工位 = 进会话。 */
(function () {
  'use strict';
  var T = window.THREE;
  if (!T) { console.warn('[office3d] three.js 未加载，立体视图不可用'); return; }

  var ROOM = { w: 26, d: 18, h: 3.4 };
  var DESK_Y = 0.74;
  var SEAT_Z = 1.02;
  var FONT = '"Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif';

  /* 区带划分：row A（北） / 走廊 / row B（南），区与区之间留出过道 */
  var CORRIDOR = { z0: -2.9, z1: -0.5 };      // 横向主走廊
  var LOBBY_Z = 6.0;                          // 门厅起始线

  var ZONES = [
    { id: 'zongban', name: '总办', en: 'HEAD OFFICE', kind: 'exec', x: -9.5, z: -5.65, w: 5.8, d: 5.5, tone: '#5B8BF5', desks: ['d1'] },
    { id: 'yingxiao', name: '营销部', en: 'SALES', kind: 'sales', x: -1.5, z: -5.65, w: 7.8, d: 5.5, tone: '#E0523A', desks: ['d2', 'd5'] },
    { id: 'zhijian', name: '质检部', en: 'QUALITY', kind: 'qc', x: 6.5, z: -5.65, w: 5.8, d: 5.5, tone: '#C28B45', desks: ['d4'] },
    { id: 'archive', name: '档案区', en: 'ARCHIVE', kind: 'archive', x: 11.5, z: -5.65, w: 1.8, d: 5.5, tone: '#8A7F6E', desks: [] },
    { id: 'kaifa', name: '开发部', en: 'ENGINEERING', kind: 'dev', x: -8.8, z: 2.75, w: 7.2, d: 6.5, tone: '#4BA584', desks: ['d3'] },
    { id: 'reserve', name: '预留工位', en: 'RESERVED', kind: 'reserve', x: -1.5, z: 2.75, w: 4.6, d: 6.5, tone: '#7C8594', desks: ['d6'] },
    { id: 'lounge', name: '洽谈区', en: 'LOUNGE', kind: 'lounge', x: 4.6, z: 2.75, w: 4.8, d: 6.5, tone: '#5D8C63', desks: [] },
    { id: 'pantry', name: '茶水间', en: 'PANTRY', kind: 'pantry', x: 10.4, z: 2.75, w: 4.0, d: 6.5, tone: '#B08968', desks: [] }
  ];
  /* 工位落点：每张桌离隔断留出坐人的空间 */
  var DESK_POS = {
    d1: [-9.5, -5.4], d2: [-3.4, -5.4], d5: [0.4, -5.4],
    d3: [-8.8, 2.6], d4: [6.5, -5.4], d6: [-1.5, 2.6]
  };

  /* 墙上的奋斗标语 */
  var SLOGANS = [
    { text: '越努力 越幸运', sub: 'HARD WORK LUCKY', wall: 'n', x: -8.6, y: 2.5, w: 5.4, tone: '#E8D9B8' },
    { text: '干就完了', sub: 'JUST DO IT', wall: 'n', x: -1.2, y: 2.5, w: 4.4, tone: '#F0C46A' },
    { text: '把活干漂亮', sub: 'DO IT RIGHT', wall: 'n', x: 6.4, y: 2.5, w: 5.0, tone: '#E8D9B8' },
    { text: '与其焦虑 不如开工', sub: 'STOP WORRY START', wall: 's', x: -6.6, y: 2.5, w: 6.2, tone: '#F0C46A' },
    { text: '日拱一卒 功不唐捐', sub: 'DAILY GRIND PAYS OFF', wall: 's', x: 6.8, y: 2.5, w: 6.4, tone: '#E8D9B8' },
    { text: '今天多干一点 明天少求人', sub: 'WORK TODAY RELAX TOMORROW', wall: 'e', z: -3.2, y: 2.45, w: 7.0, tone: '#E8D9B8' },
    { text: '心中有火 眼里有光', sub: 'FIRE IN HEART LIGHT IN EYES', wall: 'e', z: 2.6, y: 2.45, w: 5.0, tone: '#8FB8FF' }
  ];

  var INK = { name: '#E9ECF1', sub: '#AEB6C2', dim: '#7C8594', jade: '#4BA584', seal: '#C8402B' };

  var state = {
    renderer: null, scene: null, camera: null, ctl: null,
    container: null, raf: 0, ro: null,
    desks: {}, pickables: [],
    selected: null, hoverId: null,
    clock: null
  };

  function bridge() { return window.OwnerDesk || null; }
  function zoneOf(deskId) {
    for (var i = 0; i < ZONES.length; i++) {
      if (ZONES[i].desks.indexOf(deskId) >= 0) return ZONES[i];
    }
    return null;
  }
  /* 工位信息：有数据就按数据，没数据就按它所在的分区说清楚「这是哪个部门的位置、还没派驻」。
     产品里 data.js 的 desks 可能是空的，办公室不能因此显示成没有名字的方块。 */
  function deskInfo(d, zone) {
    var b = bridge();
    var zoneName = zone ? zone.name : '';
    var zoneTone = zone ? zone.tone : '';
    if (!b) {
      return { title: d.label || zoneName || '工位', sub: '', tone: d.tone || zoneTone || '#5B8BF5', on: false, pending: 0, note: '', why: '' };
    }
    /* 数据里 emp 指向一个不存在的员工时按空工位处理，不要抛异常把整个场景带崩 */
    var on = !!(d.emp && b.staff[d.emp]);
    var title = on ? b.name(d) : (d.label || b.dept(d.dept) || zoneName || '空工位');
    var sub = on ? b.dept(b.staff[d.emp].dept) : '未派驻';
    var why = '';
    if (!on) {
      var w = b.why(d);
      why = (w && w.reason) || d.why || '';
    }
    return {
      title: title, sub: sub, on: on,
      tone: d.tone || (on ? '#5B8BF5' : (zoneTone || '#5A6270')),
      pending: b.pending(d) || 0,
      note: d.note || '',
      why: why
    };
  }
  /* 物理工位：桌子和分区是装修出来的，跟有没有人无关。
     数据里给了就用人，没给就是一张空桌子——办公室不会因为数据是空的就少几张桌子。 */
  function deskList() {
    var b = bridge();
    var byId = {};
    ((b && b.desks) || []).forEach(function (d) { byId[d.id] = d; });
    var out = [];
    Object.keys(DESK_POS).forEach(function (id) {
      out.push(byId[id] || { id: id, emp: null, dept: null, status: 'empty' });
      delete byId[id];
    });
    Object.keys(byId).forEach(function (id) { out.push(byId[id]); });
    return out;
  }

  /* ── 材质 ── */
  function std(color, o) {
    o = o || {};
    return new T.MeshStandardMaterial({
      color: new T.Color(color),
      roughness: o.rough == null ? 0.78 : o.rough,
      metalness: o.metal == null ? 0.06 : o.metal,
      emissive: o.emissive ? new T.Color(o.emissive) : new T.Color(0x000000),
      emissiveIntensity: o.emissiveI == null ? 1 : o.emissiveI,
      transparent: !!o.transparent, opacity: o.opacity == null ? 1 : o.opacity,
      side: o.side || T.FrontSide, depthWrite: o.depthWrite !== false,
      map: o.map || null
    });
  }
  var M = {};
  function buildMaterials() {
    M.floor = std('#FFFFFF', { rough: 0.9, metal: 0.03, map: floorTexture() });
    M.corridor = std('#FFFFFF', { rough: 0.98, map: carpetTexture('#39404A', 0.5) });
    M.wall = std('#23262C', { rough: 0.9 });
    M.wallDeep = std('#141619', { rough: 0.95 });
    M.ceil = std('#FFFFFF', { rough: 0.95, map: null, emissive: '#7E8794', emissiveI: 0.5 });
    M.ceilGrid = std('#9BA3AE', { rough: 0.7, metal: 0.3, emissive: '#39414C', emissiveI: 0.5 });
    M.slat = std('#34373E', { rough: 0.7 });
    M.base = std('#202329', { rough: 0.8 });
    M.deskTop = std('#EAE7E1', { rough: 0.36, metal: 0.04 });
    M.deskTop2 = std('#DCD7CE', { rough: 0.45 });
    M.leg = std('#9BA1AA', { rough: 0.36, metal: 0.62 });
    M.dark = std('#2C3036', { rough: 0.55, metal: 0.3 });
    M.dark2 = std('#1D2025', { rough: 0.5, metal: 0.25 });
    M.black = std('#14171B', { rough: 0.4, metal: 0.2 });
    M.screen = std('#0D1015', { rough: 0.22, metal: 0.1 });
    M.keyboard = std('#33373E', { rough: 0.6 });
    M.keycap = std('#4A5058', { rough: 0.7 });
    M.seat = std('#31353D', { rough: 0.9 });
    M.seatPad = std('#3A3F48', { rough: 0.95 });
    M.chairFrame = std('#4B505A', { rough: 0.42, metal: 0.62 });
    M.counter = std('#23262B', { rough: 0.8 });
    M.counterTop = std('#D9D5CD', { rough: 0.3 });
    M.plant = std('#4E7A55', { rough: 0.88, side: T.DoubleSide });
    M.plant2 = std('#5F9166', { rough: 0.88, side: T.DoubleSide });
    M.plant3 = std('#3F6748', { rough: 0.88, side: T.DoubleSide });
    M.stem = std('#5A4632', { rough: 0.9 });
    M.pot = std('#8C7F6E', { rough: 0.9 });
    M.pot2 = std('#6E6A64', { rough: 0.85 });
    M.soil = std('#3A2F26', { rough: 1 });
    M.chairLounge = std('#9DA3AC', { rough: 0.95 });
    M.lampShade = std('#4C515B', { rough: 0.55, metal: 0.45 });
    M.bulb = std('#FFE9C6', { rough: 1, emissive: '#FFD9A0', emissiveI: 2.4 });
    M.panel = std('#FFFFFF', { rough: 1, emissive: '#FFF6E6', emissiveI: 2.8 });
    M.skin = std('#E8C9A8', { rough: 0.9 });
    M.skin2 = std('#D8B08A', { rough: 0.9 });
    M.hair = std('#2A2320', { rough: 0.95 });
    M.hair2 = std('#3C2E26', { rough: 0.95 });
    M.glass = std('#9FB4C8', { rough: 0.05, metal: 0.1, transparent: true, opacity: 0.12, depthWrite: false });
    M.windowGlass = std('#BFD8EE', { rough: 0.04, metal: 0.05, transparent: true, opacity: 0.22, depthWrite: false });
    M.frame = std('#5A606B', { rough: 0.4, metal: 0.55 });
    M.paper = std('#EFEDE7', { rough: 0.85 });
    M.wood = std('#6B4F38', { rough: 0.7 });
    M.accent = std('#C8402B', { rough: 0.5 });
    M.cork = std('#6B5535', { rough: 0.95 });
  }

  /* ── 画布贴图 ── */
  function cv(w, h) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }
  function tex(canvas, rep) {
    var t = new T.CanvasTexture(canvas);
    t.colorSpace = T.SRGBColorSpace;
    t.anisotropy = 4;
    if (rep) { t.wrapS = t.wrapT = T.RepeatWrapping; t.repeat.set(rep[0], rep[1]); }
    return t;
  }
  function floorTexture() {
    var s = 512, c = cv(s, s), g = c.getContext('2d');
    g.fillStyle = '#35383E'; g.fillRect(0, 0, s, s);
    for (var i = 0; i < 2600; i++) {
      var x = Math.random() * s, y = Math.random() * s, r = Math.random() * 2.2;
      g.fillStyle = 'rgba(255,255,255,' + (Math.random() * 0.04).toFixed(3) + ')';
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
    g.strokeStyle = 'rgba(0,0,0,0.4)'; g.lineWidth = 3;
    g.strokeRect(0, 0, s, s);
    return tex(c, [ROOM.w, ROOM.d]);
  }
  /* 地毯砖 */
  function carpetTexture(color, fleck) {
    var s = 256, c = cv(s, s), g = c.getContext('2d');
    g.fillStyle = color; g.fillRect(0, 0, s, s);
    var n = Math.round(4200 * (fleck || 1));
    for (var i = 0; i < n; i++) {
      var x = Math.random() * s, y = Math.random() * s;
      g.fillStyle = 'rgba(255,255,255,' + (Math.random() * 0.06).toFixed(3) + ')';
      g.fillRect(x, y, 1.8, 1.8);
    }
    g.strokeStyle = 'rgba(0,0,0,0.22)'; g.lineWidth = 2;
    g.strokeRect(0, 0, s, s);
    return tex(c);
  }
  function sloganTexture(sl) {
    var w = 1024, h = 256, c = cv(w, h), g = c.getContext('2d');
    g.clearRect(0, 0, w, h);
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '700 96px ' + FONT;
    g.fillStyle = sl.tone;
    g.shadowColor = 'rgba(0,0,0,0.45)'; g.shadowBlur = 18; g.shadowOffsetY = 6;
    g.fillText(sl.text, w / 2, h / 2 - 26);
    g.shadowBlur = 0; g.shadowOffsetY = 0;
    g.font = '500 30px ' + FONT;
    g.fillStyle = 'rgba(232,220,196,0.42)';
    g.fillText(sl.sub, w / 2, h / 2 + 62);
    return tex(c);
  }
  function signTexture(zone) {
    var w = 512, h = 256, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = '#12151A'; g.fillRect(0, 0, w, h);
    g.fillStyle = zone.tone; g.fillRect(0, 0, 14, h);
    g.textAlign = 'left'; g.textBaseline = 'middle';
    g.font = '700 84px ' + FONT;
    g.fillStyle = '#EDF0F5';
    g.fillText(zone.name, 46, h / 2 - 26);
    g.font = '500 26px ' + FONT;
    g.fillStyle = 'rgba(200,208,218,0.5)';
    g.fillText(zone.en, 48, h / 2 + 48);
    return tex(c);
  }
  function boardTexture() {
    var w = 1024, h = 640, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = '#E9ECEF'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#2A6BD8'; g.lineWidth = 5; g.lineCap = 'round';
    var boxes = [[90, 90, 260, 110, '需求'], [430, 90, 260, 110, '开发'], [770, 90, 190, 110, '自测'],
      [430, 330, 260, 110, '联调'], [770, 330, 190, 110, '交付']];
    boxes.forEach(function (b) {
      g.strokeRect(b[0], b[1], b[2], b[3]);
      g.fillStyle = '#2A6BD8'; g.font = '600 44px ' + FONT;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(b[4], b[0] + b[2] / 2, b[1] + b[3] / 2);
    });
    function arrow(x1, y1, x2, y2) {
      g.strokeStyle = '#2A6BD8'; g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
      g.beginPath(); g.moveTo(x2, y2); g.lineTo(x2 - 16, y2 - 9); g.lineTo(x2 - 16, y2 + 9); g.closePath(); g.fill();
    }
    arrow(350, 145, 428, 145); arrow(690, 145, 768, 145); arrow(865, 200, 560, 328); arrow(690, 385, 768, 385);
    g.strokeStyle = '#E0523A'; g.lineWidth = 4; g.setLineDash([12, 10]);
    g.beginPath(); g.moveTo(120, 330); g.lineTo(400, 330); g.stroke(); g.setLineDash([]);
    g.fillStyle = '#E0523A'; g.font = '600 38px ' + FONT; g.textAlign = 'left';
    g.fillText('需求变更走这里', 120, 300);
    return tex(c);
  }
  function screenTexture(kind) {
    var w = 512, h = 320, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = '#0C1017'; g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(255,255,255,0.05)';
    g.fillRect(0, 0, w, 34);
    g.fillStyle = '#7C8798'; g.font = '600 18px ' + FONT; g.textAlign = 'left';
    g.fillText(kind === 'dev' ? 'build · ci' : kind === 'qc' ? '质检 · 12/12' : '今日数据', 16, 23);
    if (kind === 'dev') {
      g.fillStyle = '#5FC98C'; g.font = '500 16px monospace';
      var lines = ['$ npm run build', '✓ 128 modules', '✓ lint passed', '$ npm test', '✓ 46 passed'];
      lines.forEach(function (l, i) { g.fillText(l, 18, 74 + i * 30); });
    } else if (kind === 'qc') {
      for (var i = 0; i < 12; i++) {
        g.fillStyle = i < 10 ? '#4BA584' : '#E0523A';
        g.fillRect(20 + (i % 6) * 80, 80 + Math.floor(i / 6) * 110, 56, 56);
      }
    } else {
      var bars = [40, 62, 48, 88, 70, 96];
      for (var b = 0; b < bars.length; b++) {
        g.fillStyle = b === 5 ? '#E0523A' : '#5B8BF5';
        g.fillRect(40 + b * 72, 240 - bars[b] * 1.6, 44, bars[b] * 1.6);
      }
      g.strokeStyle = 'rgba(91,139,245,0.5)'; g.lineWidth = 2;
      g.beginPath();
      for (var k = 0; k < bars.length; k++) {
        var px = 62 + k * 72, py = 240 - bars[k] * 1.6;
        if (k === 0) g.moveTo(px, py); else g.lineTo(px, py);
      }
      g.stroke();
    }
    return tex(c);
  }
  /* 键盘：逐颗键帽 */
  function keyboardTexture() {
    var w = 512, h = 192, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = '#2E323A'; g.fillRect(0, 0, w, h);
    var rows = [14, 14, 13, 12, 9];
    var y = 14;
    for (var r = 0; r < rows.length; r++) {
      var n = rows[r], wKey = (w - 40) / 14;
      for (var i = 0; i < n; i++) {
        g.fillStyle = r === 4 && i > 3 ? '#4A5058' : '#3C414A';
        g.fillRect(20 + i * wKey, y, wKey - 4, 28);
      }
      y += 34;
    }
    return tex(c);
  }
  /* 桌面计划板 */
  function deskPadTexture() {
    var w = 256, h = 320, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = '#F3F1EC'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#D8D3C8'; g.fillRect(0, 0, w, 44);
    g.fillStyle = '#3A3F48'; g.font = '700 20px ' + FONT; g.textAlign = 'left';
    g.fillText('本周', 14, 29);
    g.strokeStyle = 'rgba(60,66,76,0.25)'; g.lineWidth = 2;
    for (var i = 0; i < 6; i++) {
      g.beginPath(); g.moveTo(12, 66 + i * 40); g.lineTo(w - 12, 66 + i * 40); g.stroke();
    }
    g.fillStyle = '#C8402B';
    g.fillRect(18, 52, 8, 8);
    g.fillStyle = '#2A6BD8';
    g.fillRect(36, 92, 8, 8);
    return tex(c);
  }
  /* 企业文化墙 */
  function cultureTexture() {
    var w = 1024, h = 700, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = '#14171C'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#1E222A'; g.fillRect(16, 16, w - 32, h - 32);
    g.textAlign = 'center';
    g.fillStyle = '#F0C46A';
    g.font = '700 82px ' + FONT;
    g.fillText('奋 斗', w / 2, 126);
    g.font = '500 26px ' + FONT;
    g.fillStyle = 'rgba(214,222,234,0.42)';
    g.fillText('OWNER · ONE PERSON COMPANY', w / 2, 172);
    var cols = [
      ['使命', ['把一个人的活，', '干成一支队伍'], '#5B8BF5'],
      ['愿景', ['让每个小公司，', '都有一支 AI 团队'], '#E0523A'],
      ['价值观', ['批准 ≠ 发出', '先交付，后说话'], '#4BA584']
    ];
    cols.forEach(function (col, i) {
      var x = 96 + i * 300;
      g.fillStyle = col[2];
      g.fillRect(x, 232, 260, 6);
      g.font = '700 46px ' + FONT;
      g.fillText(col[0], x + 130, 296);
      g.font = '400 31px ' + FONT;
      g.fillStyle = 'rgba(216,222,232,0.82)';
      col[1].forEach(function (line, k) { g.fillText(line, x + 130, 372 + k * 48); });
    });
    g.strokeStyle = 'rgba(255,255,255,0.08)'; g.lineWidth = 2;
    g.strokeRect(16, 16, w - 32, h - 32);
    return tex(c);
  }
  function noticeTexture() {
    var w = 512, h = 384, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = '#6B5535'; g.fillRect(0, 0, w, h);
    for (var i = 0; i < 900; i++) {
      g.fillStyle = 'rgba(0,0,0,' + (Math.random() * 0.08).toFixed(3) + ')';
      g.fillRect(Math.random() * w, Math.random() * h, 3, 3);
    }
    var notes = [['#F0C46A', 40, 40, 150, 110], ['#E0523A', 220, 60, 120, 90], ['#5B8BF5', 360, 40, 110, 120],
      ['#8FB8FF', 60, 200, 130, 100], ['#4BA584', 230, 210, 140, 90], ['#F0C46A', 380, 220, 100, 100]];
    notes.forEach(function (n) {
      g.save();
      g.translate(n[1], n[2]);
      g.rotate((Math.random() - 0.5) * 0.16);
      g.fillStyle = 'rgba(0,0,0,0.25)';
      g.fillRect(3, 4, n[2], n[3]);
      g.fillStyle = n[0];
      g.fillRect(0, 0, n[2], n[3]);
      g.fillStyle = 'rgba(0,0,0,0.35)';
      for (var k = 0; k < 4; k++) g.fillRect(12, 18 + k * 18, n[2] - 24 - Math.random() * 20, 4);
      g.restore();
    });
    return tex(c);
  }
  /* 电梯门 */
  function elevatorTexture() {
    var w = 256, h = 512, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = '#8E959E'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#7B828B'; g.fillRect(0, 0, 4, h);
    g.strokeStyle = 'rgba(0,0,0,0.5)'; g.lineWidth = 3;
    g.beginPath(); g.moveTo(w / 2, 0); g.lineTo(w / 2, h); g.stroke();
    g.fillStyle = '#20242A'; g.fillRect(w / 2 - 22, 26, 44, 26);
    g.fillStyle = '#F0C46A'; g.font = '700 18px monospace'; g.textAlign = 'center';
    g.fillText('12', w / 2, 46);
    return tex(c);
  }

  /* ── 几何 helper ── */
  function roundedShape(w, d, r) {
    var s = new T.Shape(), x = -w / 2, y = -d / 2;
    s.moveTo(x + r, y);
    s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r);
    s.lineTo(x + w, y + d - r); s.quadraticCurveTo(x + w, y + d, x + w - r, y + d);
    s.lineTo(x + r, y + d); s.quadraticCurveTo(x, y + d, x, y + d - r);
    s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
    return s;
  }
  function slab(w, d, h, r, material, x, y, z) {
    var geo = new T.ExtrudeGeometry(roundedShape(Math.max(0.02, w - 0.03), Math.max(0.02, d - 0.03), r), {
      depth: h, bevelEnabled: true, bevelSize: 0.008, bevelThickness: 0.008, bevelSegments: 2, curveSegments: 6
    });
    geo.rotateX(-Math.PI / 2);
    geo.translate(0, -h / 2, 0);
    var m = new T.Mesh(geo, material);
    m.position.set(x || 0, y || 0, z || 0);
    m.castShadow = true; m.receiveShadow = true;
    return m;
  }
  function box(w, h, d, material, x, y, z, ry) {
    var m = new T.Mesh(new T.BoxGeometry(w, h, d), material);
    m.position.set(x, y, z);
    if (ry) m.rotation.y = ry;
    m.castShadow = true; m.receiveShadow = true;
    return m;
  }
  function cyl(rt, rb, h, material, x, y, z, seg) {
    var m = new T.Mesh(new T.CylinderGeometry(rt, rb, h, seg || 16), material);
    m.position.set(x, y, z);
    m.castShadow = true; m.receiveShadow = true;
    return m;
  }
  function sph(r, material, x, y, z, seg) {
    var m = new T.Mesh(new T.SphereGeometry(r, seg || 16, seg ? Math.max(10, seg / 2) : 12), material);
    m.position.set(x, y, z);
    m.castShadow = true;
    return m;
  }
  function tube(points, radius, material, seg) {
    var curve = new T.CatmullRomCurve3(points.map(function (p) { return new T.Vector3(p[0], p[1], p[2]); }));
    var m = new T.Mesh(new T.TubeGeometry(curve, seg || 20, radius, 6, false), material);
    m.castShadow = true;
    return m;
  }
  /* 叶片：一枚带尖的椭圆面片 */
  function leafGeo(len, wid) {
    var s = new T.Shape();
    s.moveTo(0, 0);
    s.bezierCurveTo(wid, len * 0.32, wid * 0.85, len * 0.72, 0, len);
    s.bezierCurveTo(-wid * 0.85, len * 0.72, -wid, len * 0.32, 0, 0);
    return new T.ShapeGeometry(s, 10);
  }

  /* ── 绿植库 ── */
  function noShadow(m) { m.castShadow = false; return m; }
  function leafMesh(len, wid, mat, x, y, z, rx, ry, rz) {
    var m = new T.Mesh(leafGeo(len, wid), mat);
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, rz);
    m.castShadow = false;
    return m;
  }
  /* 琴叶榕：陶盆 + 土 + 主干 + 分枝 + 一圈叶片 */
  function buildFicus(g, x, z, sc, seed) {
    var p = new T.Group();
    var rnd = function (i) { return ((seed * 9301 + i * 49297) % 233280) / 233280; };
    var pot = cyl(0.3 * sc, 0.36 * sc, 0.46 * sc, M.pot, 0, 0.23 * sc, 0, 22);
    p.add(pot);
    p.add(cyl(0.325 * sc, 0.325 * sc, 0.05 * sc, M.pot2, 0, 0.47 * sc, 0, 22));
    p.add(cyl(0.29 * sc, 0.29 * sc, 0.03 * sc, M.soil, 0, 0.46 * sc, 0, 20));
    p.add(cyl(0.045 * sc, 0.075 * sc, 1.15 * sc, M.stem, 0, 1.02 * sc, 0, 10));
    var branches = 5;
    for (var b = 0; b < branches; b++) {
      var a = b / branches * Math.PI * 2 + rnd(b) * 0.6;
      var hy = (1.35 + rnd(b + 9) * 0.75) * sc;
      var reach = (0.3 + rnd(b + 3) * 0.28) * sc;
      var tipx = Math.cos(a) * reach, tipz = Math.sin(a) * reach;
      p.add(tube([[0, hy - 0.3 * sc, 0], [tipx * 0.55, hy - 0.06 * sc, tipz * 0.55], [tipx, hy, tipz]], 0.022 * sc, M.stem, 10));
      for (var l = 0; l < 5; l++) {
        var t = 0.35 + l * 0.16;
        var lx = tipx * t, lz = tipz * t;
        var ly = hy - 0.3 * sc * (1 - t) + 0.1 * sc;
        var mat = l % 2 ? M.plant : M.plant2;
        var lm = leafMesh(0.3 * sc, 0.15 * sc, mat, lx, ly, lz, -0.9 - rnd(l + b * 5) * 0.7, a + rnd(l + 2) * 0.9, rnd(l + 7) * 0.6 - 0.3);
        p.add(lm);
      }
    }
    p.position.set(x, 0, z);
    g.add(p);
    return p;
  }
  /* 虎尾兰：一圈直立的剑形叶 */
  function buildSnake(g, x, z, sc, seed) {
    var p = new T.Group();
    p.add(cyl(0.17 * sc, 0.21 * sc, 0.3 * sc, M.pot2, 0, 0.15 * sc, 0, 18));
    p.add(cyl(0.19 * sc, 0.19 * sc, 0.03 * sc, M.soil, 0, 0.3 * sc, 0, 16));
    for (var i = 0; i < 9; i++) {
      var a = i / 9 * Math.PI * 2;
      var lean = 0.16 + (i % 3) * 0.09;
      var h = (0.85 + (i % 4) * 0.16) * sc;
      var lm = leafMesh(h, 0.075 * sc, i % 2 ? M.plant3 : M.plant, 0, 0.3 * sc, 0, 0, 0, 0);
      lm.geometry.rotateX(-Math.PI / 2);
      lm.geometry.translate(0, 0, 0);
      var holder = new T.Group();
      holder.add(lm);
      holder.position.set(0, 0.3 * sc, 0);
      holder.rotation.set(-lean * Math.cos(a), a, lean * Math.sin(a));
      lm.position.set(0, 0, 0);
      lm.rotation.set(0, 0, 0);
      lm.geometry = leafGeo(h, 0.075 * sc);
      lm.geometry.rotateX(-Math.PI / 2);
      p.add(holder);
    }
    p.position.set(x, 0, z);
    g.add(p);
    return p;
  }
  /* 绿萝：垂吊藤蔓 */
  function buildPothos(g, x, y, z, sc, seed) {
    var p = new T.Group();
    p.add(cyl(0.13 * sc, 0.16 * sc, 0.22 * sc, M.pot, 0, 0.11 * sc, 0, 16));
    p.add(cyl(0.14 * sc, 0.14 * sc, 0.02 * sc, M.soil, 0, 0.22 * sc, 0, 14));
    for (var v = 0; v < 4; v++) {
      var a = v / 4 * Math.PI * 2 + seed * 0.7;
      var dx = Math.cos(a) * 0.16 * sc, dz = Math.sin(a) * 0.16 * sc;
      var len = (0.7 + (v % 3) * 0.3) * sc;
      var vine = tube([
        [dx, 0.2 * sc, dz],
        [dx * 1.4, 0.2 * sc - len * 0.35, dz * 1.4],
        [dx * 1.1, 0.2 * sc - len * 0.7, dz * 1.1],
        [dx * 1.5, 0.2 * sc - len, dz * 1.5]
      ], 0.012 * sc, M.stem, 14);
      p.add(vine);
      for (var l = 1; l <= 4; l++) {
        var t = l / 5;
        var hx = dx * (1 + 0.3 * Math.sin(t * 3)), hz = dz * (1 + 0.3 * Math.cos(t * 3));
        var hy = 0.2 * sc - len * t;
        p.add(leafMesh(0.14 * sc, 0.11 * sc, l % 2 ? M.plant : M.plant2, hx, hy, hz, -2.2, a + l, 0.2));
      }
    }
    p.position.set(x, y, z);
    g.add(p);
    return p;
  }
  /* 桌面小盆栽：多肉 / 小绿植 */
  function buildDeskPlant(g, x, y, z, sc, kind) {
    var p = new T.Group();
    var pot = cyl(0.075 * sc, 0.06 * sc, 0.1 * sc, kind === 1 ? M.pot2 : M.pot, 0, 0.05 * sc, 0, 14);
    p.add(pot);
    p.add(cyl(0.07 * sc, 0.07 * sc, 0.015 * sc, M.soil, 0, 0.1 * sc, 0, 12));
    if (kind === 1) {
      /* 多肉：几颗胖叶 */
      for (var i = 0; i < 6; i++) {
        var a = i / 6 * Math.PI * 2;
        var s2 = sph(0.05 * sc, M.plant3, Math.cos(a) * 0.045 * sc, 0.13 * sc, Math.sin(a) * 0.045 * sc, 10);
        s2.scale.set(1, 0.7, 1.4);
        s2.rotation.y = -a;
        p.add(s2);
      }
    } else {
      for (var j = 0; j < 7; j++) {
        var a2 = j / 7 * Math.PI * 2 + 0.4;
        p.add(leafMesh(0.16 * sc, 0.08 * sc, j % 2 ? M.plant : M.plant2, Math.cos(a2) * 0.03 * sc, 0.1 * sc, Math.sin(a2) * 0.03 * sc, -0.7 - (j % 3) * 0.25, a2, 0.2));
      }
    }
    p.position.set(x, y, z);
    g.add(p);
    return p;
  }
  /* 长条绿篱：走廊边的种植箱 */
  function buildHedge(g, x, z, w, ry) {
    var p = new T.Group();
    p.add(box(w, 0.44, 0.5, M.pot2, 0, 0.22, 0));
    p.add(box(w - 0.06, 0.05, 0.44, M.soil, 0, 0.45, 0));
    var n = Math.max(4, Math.round(w * 3));
    for (var i = 0; i < n; i++) {
      var t = (i + 0.5) / n - 0.5;
      var b = sph(0.19 + (i % 3) * 0.03, i % 2 ? M.plant : M.plant2, t * w, 0.55 + (i % 2) * 0.05, (i % 2 ? 0.06 : -0.06), 10);
      b.scale.set(1, 0.85, 1);
      noShadow(b);
      p.add(b);
    }
    p.position.set(x, 0, z);
    p.rotation.y = ry || 0;
    g.add(p);
    return p;
  }
  /* 文件架：一排文件夹 */
  function buildBinders(g, x, y, z, n, ry, tone) {
    var b = new T.Group();
    var colors = [M.accent, M.deskTop2, M.paper, M.counterTop, tone || M.plant];
    for (var i = 0; i < n; i++) {
      var c = colors[i % colors.length];
      var h = 0.3 + (i % 3) * 0.02;
      var m = box(0.055, h, 0.24, c, i * 0.062, h / 2, 0);
      if (i % 4 === 0) m.rotation.z = 0.08;
      b.add(m);
      var lbl = box(0.04, 0.1, 0.005, M.paper, i * 0.062, h * 0.62, 0.125);
      b.add(lbl);
    }
    b.position.set(x, y, z);
    b.rotation.y = ry || 0;
    g.add(b);
    return b;
  }

  /* ── 办公用品 ── */
  function buildSupplies(g, kind, idx) {
    var top = DESK_Y + 0.03;
    /* 桌垫 */
    g.add(slab(0.92, 0.42, 0.004, 0.02, M.dark2, 0, DESK_Y + 0.025, 0.06));
    /* 键盘（带键帽贴图） */
    var kb = slab(0.44, 0.16, 0.022, 0.012, M.keyboard, 0.0, DESK_Y + 0.04, 0.14);
    g.add(kb);
    var kbTop = new T.Mesh(new T.PlaneGeometry(0.42, 0.14), new T.MeshBasicMaterial({ map: keyboardTexture() }));
    kbTop.rotation.x = -Math.PI / 2;
    kbTop.position.set(0.0, DESK_Y + 0.052, 0.14);
    g.add(kbTop);
    /* 鼠标 + 滚轮 */
    g.add(slab(0.075, 0.115, 0.032, 0.035, M.dark2, 0.42, DESK_Y + 0.045, 0.14));
    var wheel = cyl(0.016, 0.016, 0.02, M.keycap, 0.42, DESK_Y + 0.062, 0.115, 10);
    wheel.rotation.x = Math.PI / 2;
    g.add(wheel);
    /* 笔筒 + 笔 */
    g.add(cyl(0.05, 0.045, 0.13, M.dark2, -0.62, DESK_Y + 0.085, -0.16, 14));
    var penCols = [M.accent, M.plant, M.deskTop2, M.counterTop];
    for (var p = 0; p < 4; p++) {
      var pen = cyl(0.007, 0.007, 0.17, penCols[p], -0.62 + (p - 1.5) * 0.018, DESK_Y + 0.16, -0.16 + (p % 2) * 0.02, 6);
      pen.rotation.z = (p - 1.5) * 0.09;
      pen.rotation.x = (p % 2 ? 1 : -1) * 0.05;
      g.add(pen);
    }
    /* 订书机 + 胶带 */
    g.add(box(0.16, 0.045, 0.06, M.accent, -0.3, DESK_Y + 0.045, -0.3, 0.3));
    g.add(box(0.13, 0.03, 0.05, M.dark2, -0.3, DESK_Y + 0.075, -0.3, 0.3));
    var tape = new T.Mesh(new T.TorusGeometry(0.045, 0.016, 6, 14), M.paper);
    tape.position.set(-0.64, DESK_Y + 0.05, 0.3);
    tape.rotation.x = Math.PI / 2;
    g.add(tape);
    /* 文件叠 + 便签 */
    for (var s = 0; s < 3; s++) {
      g.add(box(0.28, 0.008, 0.21, M.paper, 0.62 + s * 0.004, DESK_Y + 0.035 + s * 0.009, 0.3, 0.2 + s * 0.05));
    }
    g.add(box(0.08, 0.03, 0.08, M.bulb, 0.5, DESK_Y + 0.04, -0.12));
    for (var n = 0; n < 3; n++) {
      g.add(box(0.05, 0.002, 0.05, [M.bulb, M.accent, M.plant][n], 0.36 + n * 0.06, DESK_Y + 0.028, -0.05, 0.2 * n));
    }
    /* 斜置文件架 */
    var tray = new T.Group();
    tray.add(box(0.28, 0.012, 0.34, M.dark2, 0, 0.006, 0));
    tray.add(box(0.28, 0.2, 0.012, M.dark2, 0, 0.1, -0.16));
    tray.add(box(0.26, 0.16, 0.008, M.paper, 0, 0.09, -0.13));
    tray.position.set(0.78, DESK_Y + 0.025, -0.16);
    tray.rotation.y = -0.35;
    g.add(tray);
    /* 计划板 */
    var pad = new T.Mesh(new T.PlaneGeometry(0.16, 0.2), new T.MeshBasicMaterial({ map: deskPadTexture() }));
    pad.position.set(-0.78, DESK_Y + 0.16, 0.18);
    pad.rotation.y = 0.5;
    pad.rotation.x = -0.18;
    g.add(pad);
    g.add(box(0.17, 0.21, 0.012, M.dark2, -0.785, DESK_Y + 0.158, 0.175, 0.5));
    g.add(box(0.14, 0.02, 0.1, M.dark2, -0.78, DESK_Y + 0.035, 0.18));
    /* 马克杯 + 水杯 */
    g.add(cyl(0.045, 0.038, 0.1, M.paper, 0.3, DESK_Y + 0.075, 0.32, 14));
    var handle = new T.Mesh(new T.TorusGeometry(0.03, 0.008, 6, 12), M.paper);
    handle.position.set(0.345, DESK_Y + 0.075, 0.32);
    handle.rotation.y = Math.PI / 2;
    g.add(handle);
    g.add(cyl(0.035, 0.035, 0.2, M.windowGlass, -0.18, DESK_Y + 0.13, 0.34, 12));
    g.add(cyl(0.037, 0.037, 0.02, M.accent, -0.18, DESK_Y + 0.24, 0.34, 12));
    /* 桌下：主机 + 抽屉 + 线槽 */
    g.add(box(0.2, 0.44, 0.42, M.black, 0.56, 0.23, -0.12));
    g.add(box(0.02, 0.4, 0.36, M.dark, 0.46, 0.23, -0.12));
    var led = sph(0.012, std('#7FE0A8', { rough: 1, emissive: '#4BA584', emissiveI: 2.5 }), 0.455, 0.38, -0.12, 8);
    g.add(led);
    g.add(box(1.3, 0.1, 0.12, M.dark2, 0, 0.56, -0.4));
    /* 走线 */
    g.add(tube([[0.2, DESK_Y + 0.06, -0.34], [0.24, 0.4, -0.42], [0.28, 0.06, -0.38]], 0.012, M.dark2, 12));
    /* 台灯 */
    if (idx % 2 === 0) {
      var lamp = new T.Group();
      lamp.add(cyl(0.085, 0.095, 0.028, M.dark2, 0, 0.014, 0, 16));
      lamp.add(cyl(0.016, 0.016, 0.42, M.dark2, 0, 0.22, 0, 8));
      var arm2 = cyl(0.014, 0.014, 0.3, M.dark2, 0.08, 0.4, 0, 8);
      arm2.rotation.z = -1.1;
      lamp.add(arm2);
      var shade = cyl(0.05, 0.11, 0.13, M.lampShade, 0.2, 0.44, 0, 16);
      shade.rotation.z = 0.5;
      lamp.add(shade);
      lamp.add(sph(0.035, M.bulb, 0.24, 0.4, 0, 10));
      lamp.position.set(0.68, DESK_Y + 0.02, -0.28);
      g.add(lamp);
      var pl = new T.PointLight(0xFFD9A0, 3.2, 3, 2);
      pl.position.set(0.92, DESK_Y + 0.44, -0.28);
      g.add(pl);
    }
    /* 桌面小盆栽 */
    if (idx % 3 !== 0) buildDeskPlant(g, -0.68, DESK_Y + 0.03, -0.16, 1, idx % 3 === 1 ? 1 : 0);
  }
  /* 显示器：可转动的挂臂 */
  /* 显示器：屏幕竖直、正对桌前的人（不后仰、不侧转）。
     arm=true 走挂臂，屏幕挂在组原点右侧 0.33；arm=false 走底座，屏幕就在组原点。 */
  function buildMonitor(g, x, y, z, ry, w, kind, arm) {
    var mon = new T.Group();
    var sx = arm ? 0.33 : 0;            // 屏幕在组内的横向位置
    if (arm) {
      mon.add(slab(0.26, 0.18, 0.022, 0.02, M.dark2, 0, 0.011, 0));
      mon.add(cyl(0.028, 0.03, 0.22, M.dark2, 0, 0.12, 0, 10));
      mon.add(sph(0.035, M.dark2, 0, 0.23, 0, 10));
      var a = cyl(0.022, 0.022, 0.34, M.dark2, 0.15, 0.27, 0, 8);
      a.rotation.z = -0.9;
      mon.add(a);
    } else {
      mon.add(slab(0.26, 0.17, 0.022, 0.02, M.dark2, 0, 0.011, -0.02));
      mon.add(cyl(0.03, 0.034, 0.24, M.dark2, 0, 0.13, -0.03, 12));
      mon.add(sph(0.036, M.dark2, 0, 0.24, -0.03, 10));
    }
    var frame = box(w, w * 0.58, 0.024, M.black, sx, 0.33, 0);
    mon.add(frame);
    var scr = new T.Mesh(new T.PlaneGeometry(w - 0.045, w * 0.58 - 0.04), new T.MeshBasicMaterial({ map: screenTexture(kind) }));
    scr.position.set(sx, 0.33, 0.014);
    mon.add(scr);
    mon.position.set(x, y, z);
    mon.rotation.y = ry || 0;
    g.add(mon);
    return mon;
  }

  /* ── 椅子 ── */
  function buildChair(kind, x, z, ry) {
    var c = new T.Group();
    var high = kind === -1;
    c.add(slab(0.5, 0.48, 0.11, 0.09, M.seatPad, 0, 0.47, 0));
    c.add(slab(0.44, 0.42, 0.05, 0.07, M.seat, 0, 0.4, 0));
    var back = slab(0.46, 0.07, high ? 0.8 : 0.54, 0.07, M.seat, 0, high ? 0.93 : 0.78, 0.21);
    back.rotation.x = -0.13;
    c.add(back);
    var meshBack = slab(0.4, 0.03, high ? 0.62 : 0.4, 0.05, M.dark2, 0, high ? 0.95 : 0.8, 0.24);
    meshBack.rotation.x = -0.13;
    c.add(meshBack);
    if (high) c.add(slab(0.3, 0.07, 0.2, 0.06, M.seatPad, 0, 1.36, 0.25));
    [-0.27, 0.27].forEach(function (ax) {
      c.add(box(0.045, 0.18, 0.045, M.chairFrame, ax, 0.62, 0.05));
      c.add(slab(0.07, 0.25, 0.045, 0.03, M.dark2, ax, 0.72, 0.01));
    });
    c.add(cyl(0.042, 0.05, 0.3, M.chairFrame, 0, 0.29, 0, 12));
    c.add(cyl(0.07, 0.07, 0.05, M.dark2, 0, 0.42, 0, 12));
    for (var i = 0; i < 5; i++) {
      var a = i / 5 * Math.PI * 2;
      c.add(box(0.46, 0.035, 0.055, M.chairFrame, Math.cos(a) * 0.23, 0.075, Math.sin(a) * 0.23, -a));
      c.add(cyl(0.036, 0.036, 0.06, M.dark2, Math.cos(a) * 0.45, 0.035, Math.sin(a) * 0.45, 10));
    }
    c.position.set(x || 0, 0, z || 0);
    c.rotation.y = ry || 0;
    return c;
  }

  /* ── 人（精细版） ── */
  function buildPerson(tone, working, variant) {
    var p = new T.Group();
    var shirt = std(tone, { rough: 0.85 });
    shirt.emissive = new T.Color(tone);
    shirt.emissiveIntensity = 0.14;
    var pants = std('#2C3138', { rough: 0.92 });
    var shoe = std('#1A1D22', { rough: 0.6 });
    var skin = variant === 2 ? M.skin2 : M.skin;
    var hairMat = variant === 1 ? M.hair2 : M.hair;

    /* 鞋 + 小腿 + 大腿 */
    [-0.1, 0.1].forEach(function (lx) {
      p.add(slab(0.13, 0.27, 0.07, 0.03, shoe, lx, 0.035, 0.44));
      p.add(box(0.135, 0.42, 0.15, pants, lx, 0.27, 0.37));
      p.add(box(0.15, 0.17, 0.44, pants, lx, 0.56, 0.2));
    });
    p.add(slab(0.37, 0.3, 0.16, 0.06, pants, 0, 0.56, 0.1));
    /* 躯干 */
    var torso = new T.Mesh(new T.CylinderGeometry(0.195, 0.225, 0.46, 18), shirt);
    torso.position.set(0, 0.85, 0.03);
    torso.castShadow = true;
    p.add(torso);
    /* 领口 */
    var collar = new T.Mesh(new T.TorusGeometry(0.115, 0.022, 6, 16), shirt);
    collar.position.set(0, 1.07, 0.03);
    collar.rotation.x = Math.PI / 2;
    p.add(collar);
    /* 肩 */
    var shoulders = sph(0.215, shirt, 0, 1.03, 0.03, 16);
    shoulders.scale.set(1.16, 0.5, 0.86);
    p.add(shoulders);
    /* 脖子 + 头 */
    p.add(cyl(0.062, 0.072, 0.1, skin, 0, 1.1, 0.03, 12));
    var head = sph(0.113, skin, 0, 1.2, 0.03, 20);
    head.scale.set(1, 1.08, 1.02);
    p.add(head);
    p.add(sph(0.028, skin, -0.108, 1.2, 0.02, 10));
    p.add(sph(0.028, skin, 0.108, 1.2, 0.02, 10));
    var nose = new T.Mesh(new T.ConeGeometry(0.022, 0.05, 8), skin);
    nose.position.set(0, 1.185, 0.115);
    nose.rotation.x = Math.PI / 2.1;
    p.add(nose);
    p.add(sph(0.017, M.black, -0.043, 1.222, 0.1, 8));
    p.add(sph(0.017, M.black, 0.043, 1.222, 0.1, 8));
    p.add(box(0.05, 0.008, 0.012, hairMat, -0.043, 1.248, 0.102));
    p.add(box(0.05, 0.008, 0.012, hairMat, 0.043, 1.248, 0.102));
    /* 发型：短发 / 丸子头 / 马尾 */
    var hair = sph(0.122, hairMat, 0, 1.235, 0.012);
    hair.scale.set(1.06, 0.9, 1.08);
    p.add(hair);
    if (variant === 1) {
      p.add(sph(0.065, hairMat, 0, 1.315, -0.088, 12));
    } else if (variant === 2) {
      p.add(tube([[0, 1.305, -0.06], [0, 1.25, -0.145], [0, 1.12, -0.175]], 0.03, hairMat, 10));
    } else {
      p.add(box(0.21, 0.035, 0.07, hairMat, 0, 1.288, 0.068));
    }
    /* 眼镜（只给一个人） */
    if (variant === 3) {
      [-0.045, 0.045].forEach(function (ex) {
        var ring = new T.Mesh(new T.TorusGeometry(0.035, 0.006, 5, 14), M.black);
        ring.position.set(ex, 1.222, 0.108);
        p.add(ring);
      });
      p.add(box(0.05, 0.006, 0.006, M.black, 0, 1.222, 0.112));
    }
    /* 手臂：上臂固定，肘部可动 */
    var arms = [];
    [-0.235, 0.235].forEach(function (ax) {
      var upper = cyl(0.056, 0.05, 0.3, shirt, ax, 0.88, 0.05, 10);
      upper.rotation.x = 0.5;
      p.add(upper);
      var pivot = new T.Group();
      pivot.position.set(ax, 0.79, -0.05);
      var fore = cyl(0.05, 0.045, 0.3, shirt, 0, 0, -0.13, 10);
      fore.rotation.x = Math.PI / 2;
      pivot.add(fore);
      var cuff = cyl(0.052, 0.05, 0.03, shirt, 0, 0, -0.27, 10);
      cuff.rotation.x = Math.PI / 2;
      pivot.add(cuff);
      var hand = sph(0.05, skin, 0, 0, -0.31, 12);
      hand.scale.set(1, 0.62, 1.25);
      pivot.add(hand);
      p.add(pivot);
      arms.push(pivot);
    });
    p.position.set(0, 0, SEAT_Z);
    p.userData.arms = arms;
    p.userData.working = !!working;
    p.userData.torso = torso;
    p.userData.head = head;
    return p;
  }

  /* ── 工位 ── */
  function buildDesk(d, zone, index) {
    var g = new T.Group();
    var pos = DESK_POS[d.id] || [0, 0];
    g.position.set(pos[0], 0, pos[1]);
    var kind = zone ? zone.kind : 'exec';
    var on = !!d.emp;

    /* 桌面 + 挡板 + 腿 */
    g.add(slab(1.78, 0.92, 0.045, 0.05, M.deskTop, 0, DESK_Y, 0));
    g.add(box(1.62, 0.32, 0.02, M.deskTop2, 0, 0.5, -0.45));
    [-0.8, 0.8].forEach(function (lx) {
      g.add(box(0.06, 0.72, 0.06, M.leg, lx, 0.36, -0.38));
      g.add(box(0.06, 0.72, 0.06, M.leg, lx, 0.36, 0.38));
      g.add(box(0.08, 0.04, 0.84, M.leg, lx, 0.02, 0));
    });
    g.add(box(1.52, 0.04, 0.05, M.leg, 0, 0.18, -0.38));
    /* 抽屉柜 */
    var ped = new T.Group();
    ped.add(slab(0.44, 0.58, 0.62, 0.02, M.deskTop2, 0, 0.31, 0.06));
    for (var i = 0; i < 3; i++) {
      ped.add(box(0.4, 0.16, 0.02, M.counterTop, 0, 0.13 + i * 0.19, 0.36));
      ped.add(box(0.16, 0.02, 0.03, M.leg, 0, 0.13 + i * 0.19, 0.38));
    }
    ped.position.set(-0.6, 0, 0.02);
    g.add(ped);
    /* 显示器 */
    var screenKind = kind === 'dev' ? 'dev' : (kind === 'qc' ? 'qc' : 'data');
    if (kind === 'dev') {
      buildMonitor(g, -0.40, DESK_Y + 0.03, -0.32, 0, 0.58, screenKind, false);
      buildMonitor(g, 0.40, DESK_Y + 0.03, -0.32, 0, 0.58, screenKind, false);
    } else {
      buildMonitor(g, -0.33, DESK_Y + 0.03, -0.32, 0, 0.66, screenKind, true);
    }
    buildSupplies(g, kind, index);
    /* 状态灯 */
    var led = sph(0.04, std(INK.jade, { rough: 1, emissive: INK.jade, emissiveI: 2.4 }), -0.82, DESK_Y + 0.05, 0.34, 12);
    g.add(led);
    /* 工位牌 */
    var plate = new T.Mesh(new T.PlaneGeometry(0.5, 0.25), new T.MeshBasicMaterial({ map: deskPlateTexture(d, zone) }));
    plate.position.set(0.5, DESK_Y + 0.13, 0.47);
    g.add(plate);
    /* 椅子 */
    g.add(buildChair(0, 0, SEAT_Z, 0));
    return { group: g, led: led };
  }
  function deskPlateTexture(d, zone) {
    var w = 256, h = 128, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = '#14171C'; g.fillRect(0, 0, w, h);
    g.fillStyle = zone ? zone.tone : '#5B8BF5';
    g.fillRect(0, 0, 6, h);
    g.textAlign = 'left'; g.textBaseline = 'middle';
    g.font = '700 46px ' + FONT;
    g.fillStyle = '#E7EAEF';
    g.fillText(zone ? zone.name : '工位', 18, 42);
    g.font = '500 22px ' + FONT;
    g.fillStyle = 'rgba(190,198,210,0.55)';
    g.fillText(d.id.toUpperCase() + ' · ' + (d.emp ? '在岗' : '待派驻'), 18, 92);
    return tex(c);
  }

  /* ── 房间：墙 / 窗 / 吊顶 / 走廊 ── */
  var WALLS = [];
  var CEIL = null;
  function buildRoom(scene) {
    var g = new T.Group();
    var floor = new T.Mesh(new T.PlaneGeometry(ROOM.w, ROOM.d), M.floor);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    g.add(floor);

    /* 走廊地毯：一条浅色动线 */
    var corr = new T.Mesh(new T.PlaneGeometry(ROOM.w - 0.6, CORRIDOR.z1 - CORRIDOR.z0), M.corridor);
    corr.rotation.x = -Math.PI / 2;
    corr.position.set(0, 0.006, (CORRIDOR.z0 + CORRIDOR.z1) / 2);
    corr.receiveShadow = true;
    g.add(corr);
    /* 门厅地毯 */
    var lobby = new T.Mesh(new T.PlaneGeometry(ROOM.w - 0.6, LOBBY_Z - ROOM.d / 2 + 0.2), M.corridor);
    lobby.rotation.x = -Math.PI / 2;
    lobby.position.set(0, 0.006, (LOBBY_Z + ROOM.d / 2) / 2 - 0.1);
    lobby.receiveShadow = true;
    g.add(lobby);

    var sideW = (ROOM.w / 2 - 1.6) * 2;
    var defs = [
      { key: 'n', out: [0, 0, -1], c: [0, 0, -ROOM.d / 2] },
      { key: 's', out: [0, 0, 1], c: [0, 0, ROOM.d / 2] },
      { key: 'w', out: [-1, 0, 0], c: [-ROOM.w / 2, 0, 0] },
      { key: 'e', out: [1, 0, 0], c: [ROOM.w / 2, 0, 0] }
    ];
    var grp = {};
    defs.forEach(function (d) {
      var wg = new T.Group();
      grp[d.key] = wg;
      WALLS.push({ obj: wg, out: new T.Vector3(d.out[0], d.out[1], d.out[2]), c: new T.Vector3(d.c[0], d.c[1], d.c[2]) });
      g.add(wg);
    });

    /* 北墙 + 墙裙 */
    grp.n.add(box(ROOM.w + 0.5, ROOM.h, 0.24, M.wall, 0, ROOM.h / 2, -ROOM.d / 2 - 0.12));
    grp.n.add(box(ROOM.w, 0.14, 0.06, M.base, 0, 0.07, -ROOM.d / 2 + 0.03));
    grp.n.add(box(ROOM.w, 0.1, 0.04, M.base, 0, 1.0, -ROOM.d / 2 + 0.02));
    /* 南墙（中间玻璃入口） */
    grp.s.add(box(sideW, ROOM.h, 0.24, M.wall, -(1.6 + sideW / 2), ROOM.h / 2, ROOM.d / 2 + 0.12));
    grp.s.add(box(sideW, ROOM.h, 0.24, M.wall, (1.6 + sideW / 2), ROOM.h / 2, ROOM.d / 2 + 0.12));
    grp.s.add(box(3.4, ROOM.h - 2.4, 0.3, M.wallDeep, 0, 2.4 + (ROOM.h - 2.4) / 2, ROOM.d / 2 + 0.12));
    grp.s.add(box(3.0, 2.4, 0.08, M.glass, 0, 1.2, ROOM.d / 2 - 0.05));
    grp.s.add(box(0.08, 2.4, 0.14, M.frame, -1.5, 1.2, ROOM.d / 2 - 0.05));
    grp.s.add(box(0.08, 2.4, 0.14, M.frame, 1.5, 1.2, ROOM.d / 2 - 0.05));
    grp.s.add(box(3.08, 0.1, 0.14, M.frame, 0, 2.42, ROOM.d / 2 - 0.05));
    var sign = new T.Mesh(new T.PlaneGeometry(2.6, 0.65), new T.MeshBasicMaterial({ map: doorSignTexture(), transparent: true }));
    sign.position.set(0, 3.05, ROOM.d / 2 + 0.01);
    grp.s.add(sign);
    /* 西墙：整面落地窗 + 上下实体墙 */
    grp.w.add(box(0.24, 0.9, ROOM.d, M.wall, -ROOM.w / 2 - 0.12, 0.45, 0));
    grp.w.add(box(0.24, 0.55, ROOM.d, M.wall, -ROOM.w / 2 - 0.12, ROOM.h - 0.28, 0));
    grp.w.add(box(0.06, 0.14, ROOM.d, M.base, -ROOM.w / 2 + 0.03, 0.07, 0));
    var glassBand = box(0.06, 2.0, ROOM.d - 0.4, M.windowGlass, -ROOM.w / 2 + 0.02, 1.95, 0);
    glassBand.castShadow = false;
    grp.w.add(glassBand);
    for (var m = 0; m < 15; m++) {
      grp.w.add(box(0.14, 2.1, 0.09, M.frame, -ROOM.w / 2 + 0.02, 1.95, -8.4 + m * 1.2));
    }
    grp.w.add(box(0.16, 0.1, ROOM.d - 0.4, M.frame, -ROOM.w / 2 + 0.02, 2.98, 0));
    grp.w.add(box(0.16, 0.08, ROOM.d - 0.4, M.frame, -ROOM.w / 2 + 0.02, 0.94, 0));
    /* 东墙 */
    grp.e.add(box(0.24, ROOM.h, ROOM.d, M.wall, ROOM.w / 2 + 0.12, ROOM.h / 2, 0));
    grp.e.add(box(0.06, 0.14, ROOM.d, M.base, ROOM.w / 2 - 0.03, 0.07, 0));
    grp.e.add(box(0.06, 0.1, ROOM.d, M.base, ROOM.w / 2 - 0.03, 1.0, 0));

    /* 窗外的城市：给落地窗一个像样的景深 */
    var backdrop = new T.Mesh(new T.PlaneGeometry(ROOM.d + 6, 9), new T.MeshBasicMaterial({ map: cityTexture(), side: T.DoubleSide }));
    backdrop.position.set(-ROOM.w / 2 - 1.6, 2.2, 0);
    backdrop.rotation.y = Math.PI / 2;
    grp.w.add(backdrop);

    /* 墙面标语 */
    SLOGANS.forEach(function (sl) {
      var mesh = new T.Mesh(new T.PlaneGeometry(sl.w, sl.w / 4), new T.MeshBasicMaterial({
        map: sloganTexture(sl), transparent: true, depthWrite: false
      }));
      if (sl.wall === 'n') { mesh.position.set(sl.x, sl.y, -ROOM.d / 2 + 0.14); grp.n.add(mesh); }
      else if (sl.wall === 's') { mesh.position.set(sl.x, sl.y, ROOM.d / 2 - 0.14); mesh.rotation.y = Math.PI; grp.s.add(mesh); }
      else if (sl.wall === 'w') { mesh.position.set(-ROOM.w / 2 + 0.14, sl.y, sl.z); mesh.rotation.y = Math.PI / 2; grp.w.add(mesh); }
      else { mesh.position.set(ROOM.w / 2 - 0.14, sl.y, sl.z); mesh.rotation.y = -Math.PI / 2; grp.e.add(mesh); }
    });
    scene.add(g);

    /* 吊顶：镜头抬高时整组隐藏 */
    CEIL = new T.Group();
    var tiles = new T.Mesh(new T.PlaneGeometry(ROOM.w, ROOM.d), std('#FFFFFF', { rough: 0.95, map: ceilTexture(), emissive: '#5A6470', emissiveI: 0.45 }));
    tiles.rotation.x = Math.PI / 2;
    tiles.position.set(0, ROOM.h, 0);
    CEIL.add(tiles);
    for (var cx = -11; cx <= 11; cx += 2.75) {
      for (var cz = -7; cz <= 7; cz += 2.6) {
        var lp = new T.Mesh(new T.PlaneGeometry(1.2, 0.6), M.panel);
        lp.rotation.x = Math.PI / 2;
        lp.position.set(cx, ROOM.h - 0.02, cz);
        CEIL.add(lp);
        CEIL.add(box(1.32, 0.08, 0.72, M.ceilGrid, cx, ROOM.h - 0.01, cz));
      }
    }
    /* 出风口 */
    for (var v = 0; v < 4; v++) {
      var vent = box(1.1, 0.06, 0.5, M.ceilGrid, -8 + v * 5.4, ROOM.h - 0.04, -6.6);
      CEIL.add(vent);
      for (var k = 0; k < 5; k++) CEIL.add(box(1.0, 0.02, 0.04, M.dark2, -8 + v * 5.4, ROOM.h - 0.08, -6.8 + k * 0.1));
    }
    scene.add(CEIL);
  }
  function cityTexture() {
    var w = 1024, h = 512, c = cv(w, h), g = c.getContext('2d');
    var sky = g.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, '#2C3E55');
    sky.addColorStop(0.55, '#4E6A88');
    sky.addColorStop(0.72, '#8FA9C4');
    sky.addColorStop(1, '#2A3040');
    g.fillStyle = sky; g.fillRect(0, 0, w, h);
    /* 远处楼群 */
    var x = 0;
    while (x < w) {
      var bw = 40 + Math.random() * 90;
      var bh = 90 + Math.random() * 210;
      var by = h * 0.72 - bh;
      g.fillStyle = 'rgba(18,24,34,0.88)';
      g.fillRect(x, by, bw, bh);
      g.fillStyle = 'rgba(255,214,150,0.55)';
      for (var r = 0; r < Math.floor(bh / 26); r++) {
        for (var cc = 0; cc < Math.floor(bw / 22); cc++) {
          if (Math.random() > 0.55) g.fillRect(x + 8 + cc * 22, by + 12 + r * 26, 9, 12);
        }
      }
      x += bw + 6 + Math.random() * 20;
    }
    g.fillStyle = 'rgba(20,26,36,0.9)';
    g.fillRect(0, h * 0.72, w, h * 0.28);
    return tex(c);
  }
  function ceilTexture() {
    var s = 256, c = cv(s, s), g = c.getContext('2d');
    g.fillStyle = '#DDE1E7'; g.fillRect(0, 0, s, s);
    g.strokeStyle = 'rgba(120,130,145,0.55)'; g.lineWidth = 3;
    g.strokeRect(0, 0, s, s);
    g.fillStyle = 'rgba(255,255,255,0.5)';
    for (var i = 0; i < 900; i++) g.fillRect(Math.random() * s, Math.random() * s, 2, 2);
    return tex(c, [ROOM.w / 1.2, ROOM.d / 1.2]);
  }
  function updateWalls() {
    for (var i = 0; i < WALLS.length; i++) {
      var w = WALLS[i];
      var v = new T.Vector3().subVectors(state.camera.position, w.c);
      w.obj.visible = v.dot(w.out) <= 0;
    }
    if (CEIL) CEIL.visible = state.camera.position.y < ROOM.h - 0.15;
  }
  function doorSignTexture() {
    var w = 512, h = 128, c = cv(w, h), g = c.getContext('2d');
    g.clearRect(0, 0, w, h);
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '700 60px ' + FONT;
    g.fillStyle = '#E4E8EF';
    g.fillText('OWNER', w / 2, h / 2 - 14);
    g.font = '500 22px ' + FONT;
    g.fillStyle = 'rgba(200,208,218,0.55)';
    g.fillText('ONE PERSON COMPANY', w / 2, h / 2 + 32);
    return tex(c);
  }

  /* ── 分区：地毯 + 玻璃隔断 + 标牌 ── */
  function tint(hex, dark, ratio) {
    var c = new T.Color(hex), d = new T.Color(dark);
    return '#' + c.clone().lerp(d, ratio).getHexString();
  }
  function buildPartition(g, x, z, len, axis, h) {
    var p = new T.Group();
    var hh = h || 1.45;
    var glass = box(axis === 'x' ? len : 0.05, hh - 0.1, axis === 'x' ? 0.05 : len, M.glass, 0, hh / 2 + 0.05, 0);
    glass.castShadow = false;
    p.add(glass);
    if (axis === 'x') {
      p.add(box(len, 0.06, 0.09, M.frame, 0, hh, 0));
      p.add(box(len, 0.05, 0.08, M.frame, 0, 0.08, 0));
      var n = Math.max(2, Math.round(len / 1.8));
      for (var i = 1; i < n; i++) p.add(box(0.045, hh, 0.07, M.frame, -len / 2 + len * i / n, hh / 2, 0));
      p.add(box(0.07, hh, 0.09, M.frame, -len / 2, hh / 2, 0));
      p.add(box(0.07, hh, 0.09, M.frame, len / 2, hh / 2, 0));
    } else {
      p.add(box(0.09, 0.06, len, M.frame, 0, hh, 0));
      p.add(box(0.08, 0.05, len, M.frame, 0, 0.08, 0));
      p.add(box(0.09, hh, 0.07, M.frame, 0, hh / 2, -len / 2));
      p.add(box(0.09, hh, 0.07, M.frame, 0, hh / 2, len / 2));
    }
    p.position.set(x, 0, z);
    g.add(p);
    return p;
  }
  function buildZoneSign(g, zone, x, z) {
    var s = new T.Group();
    var plate = new T.Mesh(new T.PlaneGeometry(1.7, 0.85), new T.MeshBasicMaterial({ map: signTexture(zone) }));
    plate.position.set(0, 2.15, 0.03);
    s.add(plate);
    s.add(box(1.76, 0.91, 0.04, M.dark2, 0, 2.15, 0));
    s.add(box(0.05, 1.15, 0.05, M.frame, -0.74, 1.05, 0));
    s.add(box(0.05, 1.15, 0.05, M.frame, 0.74, 1.05, 0));
    s.add(box(1.56, 0.05, 0.32, M.frame, 0, 0.03, 0));
    s.position.set(x, 0, z);
    g.add(s);
  }
  function buildZones(g) {
    ZONES.forEach(function (zone) {
      if (zone.kind === 'pantry' || zone.kind === 'lounge') {
        var fl = new T.Mesh(new T.PlaneGeometry(zone.w, zone.d), std('#FFFFFF', { rough: 0.98, map: carpetTexture(tint(zone.tone, '#2B2F36', 0.7), 0.6) }));
        fl.rotation.x = -Math.PI / 2;
        fl.position.set(zone.x, 0.006, zone.z);
        fl.receiveShadow = true;
        g.add(fl);
      } else {
        var rugMat = std('#FFFFFF', { rough: 0.98, map: carpetTexture(tint(zone.tone, '#2B2F36', 0.68)) });
        var rug = new T.Mesh(new T.PlaneGeometry(zone.w, zone.d), rugMat);
        rug.rotation.x = -Math.PI / 2;
        rug.position.set(zone.x, 0.008, zone.z);
        rug.receiveShadow = true;
        g.add(rug);
      }
      /* 隔断：朝走廊一侧留门洞 */
      var north = zone.z < 0;
      var edge = north ? zone.z + zone.d / 2 : zone.z - zone.d / 2;
      if (zone.kind !== 'pantry') {
        var half = zone.w / 2 - 0.75;
        buildPartition(g, zone.x - zone.w / 2 + half / 2 + 0.1, edge, half, 'x', ROOM.h);
        buildPartition(g, zone.x + zone.w / 2 - half / 2 - 0.1, edge, half, 'x', ROOM.h);
      }
      if (zone.desks.length) buildZoneSign(g, zone, zone.x + zone.w / 2 - 1.1, edge + (north ? 0.45 : -0.45));
      buildZoneProps(g, zone);
    });
  }

  /* ── 各区陈设 ── */
  function buildZoneProps(g, zone) {
    var zx = zone.x, zz = zone.z, w = zone.w, d = zone.d;
    var tone = new T.Color(zone.tone);
    if (zone.kind === 'exec') {
      var tw = slab(2.4, 1.05, 0.06, 0.08, M.wood, zx, 0.75, zz - 1.4);
      g.add(tw);
      g.add(box(0.14, 0.72, 0.85, M.leg, zx, 0.36, zz - 1.4));
      [[-0.9, 0], [0.9, 0], [0, -0.8], [0, 0.8]].forEach(function (o) {
        g.add(buildChair(-1, zx + o[0], zz - 1.4 + o[1], o[1] ? 0 : Math.PI));
      });
      for (var i = 0; i < 6; i++) {
        var fx = zx - 1.3 + (i % 3) * 1.3, fy = 1.8 + Math.floor(i / 3) * 0.62;
        g.add(box(0.44, 0.56, 0.05, M.frame, fx, fy, zz - d / 2 + 0.22));
        g.add(box(0.36, 0.46, 0.02, i % 3 ? M.paper : tone, fx, fy, zz - d / 2 + 0.26));
      }
      g.add(box(1.2, 0.75, 0.45, M.counter, zx + 1.9, 0.38, zz + d / 2 - 0.45));
      g.add(box(1.24, 0.04, 0.49, M.counterTop, zx + 1.9, 0.77, zz + d / 2 - 0.45));
      buildBinders(g, zx + 1.55, 0.79, zz + d / 2 - 0.45, 6, 0, tone);
      buildFicus(g, zx - w / 2 + 0.7, zz + d / 2 - 0.8, 1.05, 3);
      buildSnake(g, zx + w / 2 - 0.6, zz - d / 2 + 0.7, 0.9, 7);
    } else if (zone.kind === 'sales') {
      var sh = new T.Group();
      for (var r = 0; r < 3; r++) {
        sh.add(box(1.5, 0.04, 0.34, M.counterTop, 0, 0.7 + r * 0.45, 0));
        for (var c = 0; c < 4; c++) {
          var hue = [M.paper, tone, M.plant2, M.pot][(r + c) % 4];
          sh.add(box(0.2, 0.26, 0.2, hue, -0.54 + c * 0.36, 0.85 + r * 0.45, 0));
        }
      }
      sh.add(box(0.06, 1.7, 0.36, M.frame, -0.76, 0.85, 0));
      sh.add(box(0.06, 1.7, 0.36, M.frame, 0.76, 0.85, 0));
      sh.position.set(zx + 2.4, 0, zz - d / 2 + 0.6);
      g.add(sh);
      for (var b = 0; b < 5; b++) {
        g.add(box(0.62, 0.42, 0.44, M.counterTop, zx - w / 2 + 0.9 + (b % 2) * 0.7, 0.22 + Math.floor(b / 2) * 0.44, zz + d / 2 - 0.9));
      }
      var wb = new T.Mesh(new T.PlaneGeometry(1.9, 1.2), new T.MeshBasicMaterial({ map: boardTexture() }));
      wb.position.set(zx - 1.6, 1.6, zz - d / 2 + 0.28);
      g.add(wb);
      g.add(box(1.98, 1.28, 0.06, M.frame, zx - 1.6, 1.6, zz - d / 2 + 0.24));
      g.add(slab(1.2, 0.8, 0.05, 0.04, M.counterTop, zx + 2.2, 0.74, zz + d / 2 - 1.2));
      g.add(cyl(0.05, 0.06, 0.72, M.frame, zx + 2.2, 0.36, zz + d / 2 - 1.2, 10));
      g.add(buildChair(0, zx + 1.6, zz + d / 2 - 1.2, Math.PI / 2));
      g.add(buildChair(0, zx + 2.8, zz + d / 2 - 1.2, -Math.PI / 2));
      buildFicus(g, zx + w / 2 - 0.7, zz + d / 2 - 0.8, 1, 5);
      buildPothos(g, zx + 2.4, 1.5, zz - d / 2 + 0.6, 0.9, 2);
    } else if (zone.kind === 'qc') {
      var bench = new T.Group();
      bench.add(box(2.2, 0.08, 0.7, M.counterTop, 0, 0.9, 0));
      bench.add(box(2.1, 0.86, 0.04, M.counter, 0, 0.45, -0.33));
      bench.add(box(0.06, 0.86, 0.66, M.frame, -1.05, 0.45, 0));
      bench.add(box(0.06, 0.86, 0.66, M.frame, 1.05, 0.45, 0));
      for (var t = 0; t < 5; t++) {
        bench.add(box(0.2, 0.14, 0.2, t % 2 ? M.dark2 : M.pot, -0.8 + t * 0.4, 1.01, 0.05));
      }
      bench.add(cyl(0.05, 0.05, 0.12, M.accent, 0.9, 1.0, -0.2, 10));
      bench.position.set(zx - 1.4, 0, zz - d / 2 + 0.9);
      g.add(bench);
      g.add(box(2.0, 1.0, 0.05, M.dark2, zx + 1.6, 1.7, zz - d / 2 + 0.26));
      for (var k = 0; k < 12; k++) {
        g.add(box(0.07, 0.26, 0.05, k % 3 ? M.leg : M.accent, zx + 0.8 + (k % 6) * 0.32, 1.78 - Math.floor(k / 6) * 0.42, zz - d / 2 + 0.3));
      }
      var shelf = new T.Group();
      shelf.add(box(1.1, 1.9, 0.42, M.dark2, 0, 0.95, 0));
      for (var s2 = 0; s2 < 3; s2++) {
        shelf.add(box(1.04, 0.42, 0.04, M.counterTop, 0, 0.5 + s2 * 0.55, 0.23));
        shelf.add(box(0.34, 0.2, 0.3, s2 % 2 ? M.paper : tone, -0.28 + (s2 % 2) * 0.5, 0.81 + s2 * 0.55, 0.02));
      }
      shelf.position.set(zx + w / 2 - 0.7, 0, zz + d / 2 - 0.7);
      g.add(shelf);
      buildBinders(g, zx + w / 2 - 1.1, 0.71, zz + d / 2 - 0.7, 5, -Math.PI / 2, tone);
      buildSnake(g, zx - w / 2 + 0.6, zz + d / 2 - 0.7, 0.85, 11);
    } else if (zone.kind === 'archive') {
      for (var sh2 = 0; sh2 < 2; sh2++) {
        var unit = new T.Group();
        unit.add(box(1.5, 2.2, 0.5, M.dark2, 0, 1.1, 0));
        for (var lv = 0; lv < 4; lv++) {
          unit.add(box(1.44, 0.04, 0.46, M.counterTop, 0, 0.35 + lv * 0.55, 0.02));
          buildBinders(unit, -0.6, 0.37 + lv * 0.55, 0.02, 9, 0, tone);
        }
        unit.position.set(zx, 0, zz - 1.6 + sh2 * 3.2);
        g.add(unit);
      }
      g.add(box(0.5, 0.6, 0.5, M.counterTop, zx + 0.9, 0.3, zz + 2.2));
    } else if (zone.kind === 'dev') {
      var bw = new T.Mesh(new T.PlaneGeometry(2.6, 1.6), new T.MeshBasicMaterial({ map: boardTexture() }));
      bw.position.set(zx - 1.8, 1.7, zz - d / 2 + 0.28);
      g.add(bw);
      g.add(box(2.7, 1.7, 0.06, M.frame, zx - 1.8, 1.7, zz - d / 2 + 0.24));
      var wall = new T.Group();
      for (var s3 = 0; s3 < 3; s3++) {
        var scr = new T.Mesh(new T.PlaneGeometry(0.86, 0.52), new T.MeshBasicMaterial({ map: screenTexture('dev') }));
        scr.position.set((s3 - 1) * 0.95, 1.75, 0.03);
        wall.add(scr);
        wall.add(box(0.94, 0.6, 0.05, M.dark2, (s3 - 1) * 0.95, 1.75, 0));
      }
      wall.add(box(3.0, 0.05, 0.3, M.frame, 0, 1.42, 0));
      wall.position.set(zx + 1.8, 0, zz - d / 2 + 0.6);
      g.add(wall);
      var rack = new T.Group();
      rack.add(box(0.7, 1.9, 0.8, M.dark2, 0, 0.95, 0));
      for (var u = 0; u < 6; u++) {
        rack.add(box(0.62, 0.2, 0.04, M.dark, 0, 0.35 + u * 0.27, 0.41));
        rack.add(box(0.06, 0.05, 0.03, u % 2 ? M.plant2 : M.bulb, 0.2, 0.35 + u * 0.27, 0.44));
      }
      rack.position.set(zx + w / 2 - 0.7, 0, zz + 0.2);
      g.add(rack);
      /* 懒人沙发 + 折叠椅 */
      g.add(sph(0.62, M.chairLounge, zx - 2.4, 0.34, zz + 1.9, 14));
      g.add(sph(0.3, M.chairLounge, zx - 2.4, 0.26, zz + 1.9, 12));
      for (var f = 0; f < 4; f++) {
        g.add(box(0.5, 0.08, 0.94, M.chairFrame, zx + 1.2 + (f % 2) * 0.16, 0.06 + Math.floor(f / 2) * 0.1, zz + d / 2 - 0.8 + (f % 2) * 0.2));
      }
      buildFicus(g, zx - w / 2 + 0.6, zz + d / 2 - 0.8, 1, 13);
    } else if (zone.kind === 'reserve') {
      for (var f2 = 0; f2 < 6; f2++) {
        g.add(box(0.5, 0.08, 0.94, M.chairFrame, zx - 1.2 + (f2 % 2) * 0.16, 0.06 + Math.floor(f2 / 2) * 0.1, zz + d / 2 - 0.9 + (f2 % 2) * 0.2));
      }
      g.add(box(0.7, 0.5, 0.5, M.counterTop, zx + 1.1, 0.25, zz + d / 2 - 0.9));
      g.add(box(0.6, 0.42, 0.44, M.paper, zx + 1.1, 0.71, zz + d / 2 - 0.9));
      g.add(box(0.6, 0.42, 0.44, M.counterTop, zx + 1.1, 0.25, zz - d / 2 + 0.8));
      buildSnake(g, zx - w / 2 + 0.5, zz - d / 2 + 0.8, 0.8, 17);
    } else if (zone.kind === 'lounge') {
      /* 洽谈区：圆桌 + 沙发 + 屏风 */
      g.add(cyl(0.75, 0.75, 0.05, M.counterTop, zx - 0.6, 0.74, zz - 0.6, 28));
      g.add(cyl(0.09, 0.12, 0.72, M.frame, zx - 0.6, 0.36, zz - 0.6, 14));
      g.add(cyl(0.38, 0.42, 0.04, M.frame, zx - 0.6, 0.02, zz - 0.6, 18));
      for (var c2 = 0; c2 < 4; c2++) {
        var a2 = c2 / 4 * Math.PI * 2 + 0.6;
        g.add(buildChair(0, zx - 0.6 + Math.cos(a2) * 1.15, zz - 0.6 + Math.sin(a2) * 1.15, -a2 + Math.PI / 2));
      }
      g.add(slab(1.8, 0.7, 0.36, 0.1, M.chairLounge, zx + 1.1, 0.4, zz + 1.6));
      var lb = slab(1.8, 0.2, 0.5, 0.1, M.chairLounge, zx + 1.1, 0.66, zz + 1.9);
      lb.rotation.x = -0.15;
      g.add(lb);
      g.add(slab(0.7, 0.7, 0.04, 0.05, M.wood, zx + 1.1, 0.42, zz + 0.75));
      g.add(cyl(0.05, 0.05, 0.4, M.frame, zx + 1.1, 0.2, zz + 0.75, 10));
      var tv = new T.Mesh(new T.PlaneGeometry(1.4, 0.8), new T.MeshBasicMaterial({ map: screenTexture('data') }));
      tv.position.set(zx + 1.1, 1.5, zz - d / 2 + 0.2);
      g.add(tv);
      g.add(box(1.5, 0.9, 0.05, M.dark2, zx + 1.1, 1.5, zz - d / 2 + 0.16));
      buildFicus(g, zx - w / 2 + 0.6, zz - d / 2 + 0.7, 0.95, 19);
      buildHedge(g, zx + w / 2 - 0.4, zz + 1.4, 1.6, Math.PI / 2);
    } else if (zone.kind === 'pantry') {
      var px = zx - w / 2 + 0.7;
      g.add(box(1.0, 0.88, 4.4, M.counter, px, 0.44, zz));
      g.add(box(1.12, 0.07, 4.5, M.counterTop, px, 0.915, zz));
      var cm = new T.Group();
      cm.add(slab(0.52, 0.66, 0.62, 0.03, M.dark2, 0, 0.31, 0));
      cm.add(box(0.44, 0.05, 0.48, M.dark, 0, 0.36, 0.14));
      cm.add(box(0.28, 0.03, 0.02, std('#FF9E6B', { rough: 1, emissive: '#FF7A3C', emissiveI: 1.8 }), 0, 0.5, 0.33));
      cm.position.set(px + 0.02, 0.95, zz - 1.2);
      g.add(cm);
      for (var i2 = 0; i2 < 6; i2++) {
        g.add(cyl(0.05, 0.04, 0.1, M.counterTop, px - 0.16, 1.0, zz + 0.4 + i2 * 0.17, 12));
      }
      g.add(cyl(0.11, 0.13, 0.24, M.dark2, px, 1.02, zz + 0.1, 14));
      /* 冰箱 + 高脚凳 */
      g.add(box(0.78, 1.9, 0.72, M.deskTop2, zx + w / 2 - 0.5, 0.95, zz - 1.8));
      g.add(box(0.03, 1.7, 0.04, M.leg, zx + w / 2 - 0.89, 0.95, zz - 1.4));
      for (var st = 0; st < 3; st++) {
        g.add(cyl(0.19, 0.19, 0.06, M.wood, px + 1.0, 0.68, zz - 1.4 + st * 0.9, 16));
        g.add(cyl(0.04, 0.05, 0.62, M.chairFrame, px + 1.0, 0.33, zz - 1.4 + st * 0.9, 10));
        g.add(cyl(0.19, 0.19, 0.03, M.chairFrame, px + 1.0, 0.03, zz - 1.4 + st * 0.9, 16));
      }
      /* 上层置物架 + 绿萝 */
      g.add(box(0.36, 0.04, 3.0, M.counterTop, zx + w / 2 - 0.28, 1.75, zz + 0.8));
      for (var sh3 = 0; sh3 < 4; sh3++) {
        g.add(box(0.26, 0.22, 0.3, sh3 % 2 ? M.paper : M.pot2, zx + w / 2 - 0.28, 1.88, zz + 0.1 + sh3 * 0.5));
      }
      buildPothos(g, zx + w / 2 - 0.28, 1.77, zz + 1.6, 0.85, 23);
      buildSnake(g, px - 0.2, zz + 2.2, 0.8, 29);
    }
  }

  /* ── 门厅 / 前台 / 电梯厅 / 公共区 ── */
  function buildCommon(g) {
    /* 前台 */
    var rx = -1.4, rz = ROOM.d / 2 - 1.5;
    g.add(slab(2.6, 0.75, 1.05, 0.06, M.counter, rx, 0.52, rz));
    g.add(slab(2.7, 0.84, 0.05, 0.05, M.counterTop, rx, 1.07, rz));
    g.add(box(0.55, 0.32, 0.02, std('#0C1017', { rough: 1, emissive: '#1E3A5F', emissiveI: 1.2 }), rx + 0.8, 1.25, rz - 0.05));
    g.add(box(0.5, 0.28, 0.03, M.dark2, rx + 0.8, 1.24, rz - 0.07));
    /* 等候区沙发 */
    var wx = 3.6, wz = ROOM.d / 2 - 1.6;
    g.add(slab(2.2, 0.8, 0.38, 0.12, M.chairLounge, wx, 0.4, wz));
    var wb = slab(2.2, 0.2, 0.55, 0.1, M.chairLounge, wx, 0.68, wz + 0.36);
    wb.rotation.x = -0.14;
    g.add(wb);
    g.add(slab(0.72, 0.74, 0.05, 0.05, M.wood, wx - 0.1, 0.44, wz - 0.8));
    g.add(cyl(0.05, 0.05, 0.42, M.frame, wx - 0.1, 0.22, wz - 0.8, 10));
    /* 电梯厅（东墙） */
    var ex = ROOM.w / 2 - 0.16, ez = ROOM.d / 2 - 2.4;
    [-0.75, 0.75].forEach(function (off, i) {
      var lift = new T.Mesh(new T.PlaneGeometry(1.1, 2.3), new T.MeshBasicMaterial({ map: elevatorTexture() }));
      lift.position.set(ex - 0.02, 1.15, ez + off);
      lift.rotation.y = -Math.PI / 2;
      g.add(lift);
      g.add(box(0.1, 2.42, 1.22, M.frame, ex - 0.04, 1.21, ez + off));
    });
    g.add(box(0.06, 0.24, 0.12, M.dark2, ex - 0.04, 1.2, ez));
    g.add(box(0.04, 0.08, 0.08, M.bulb, ex - 0.08, 1.2, ez));
    /* 文化墙 */
    var cw = new T.Group();
    var face = new T.Mesh(new T.PlaneGeometry(3.4, 2.32), new T.MeshBasicMaterial({ map: cultureTexture() }));
    face.position.set(0, 1.42, 0.05);
    cw.add(face);
    var back = new T.Mesh(new T.PlaneGeometry(3.4, 2.32), new T.MeshBasicMaterial({ map: noticeTexture() }));
    back.position.set(0, 1.42, -0.05);
    back.rotation.y = Math.PI;
    cw.add(back);
    cw.add(box(3.52, 2.44, 0.1, M.dark2, 0, 1.42, 0));
    cw.add(box(0.14, 0.14, 0.8, M.frame, -1.4, 0.07, 0));
    cw.add(box(0.14, 0.14, 0.8, M.frame, 1.4, 0.07, 0));
    cw.position.set(-6.6, 0, ROOM.d / 2 - 0.9);
    g.add(cw);
    /* 打印 / 复印区 */
    var ps = new T.Group();
    ps.add(slab(1.8, 0.7, 0.85, 0.03, M.counter, 0, 0.42, 0));
    ps.add(slab(1.86, 0.76, 0.05, 0.03, M.counterTop, 0, 0.87, 0));
    ps.add(box(0.62, 0.44, 0.5, M.dark2, -0.4, 1.11, 0));
    ps.add(box(0.5, 0.06, 0.42, M.dark, -0.4, 1.34, 0.02));
    ps.add(box(0.34, 0.26, 0.03, std('#0C1017', { rough: 1, emissive: '#1E3A5F', emissiveI: 1.1 }), -0.4, 1.14, 0.26));
    for (var i = 0; i < 4; i++) ps.add(box(0.3, 0.04, 0.22, M.paper, 0.5, 0.92 + i * 0.045, 0.1, 0.1));
    ps.position.set(-9.4, 0, ROOM.d / 2 - 1.1);
    g.add(ps);
    /* 复印机（落地大件） */
    g.add(box(0.9, 1.1, 0.7, M.deskTop2, -10.9, 0.55, ROOM.d / 2 - 1.6));
    g.add(box(0.7, 0.08, 0.6, M.dark2, -10.9, 1.14, ROOM.d / 2 - 1.6));
    g.add(box(0.5, 0.3, 0.03, std('#0C1017', { rough: 1, emissive: '#1E3A5F', emissiveI: 1.1 }), -10.9, 0.95, ROOM.d / 2 - 1.95));
    /* 饮水机 */
    var wc = new T.Group();
    wc.add(box(0.42, 1.2, 0.42, M.dark2, 0, 0.6, 0));
    wc.add(box(0.3, 0.36, 0.06, std('#A9C8E6', { rough: 0.1, transparent: true, opacity: 0.55 }), 0, 0.86, 0.22));
    wc.add(box(0.12, 0.06, 0.1, M.leg, 0, 1.1, 0.18));
    wc.position.set(0.6, 0, CORRIDOR.z1 + 0.5);
    g.add(wc);
    /* 垃圾桶 + 回收箱 */
    g.add(cyl(0.19, 0.16, 0.5, M.dark2, -2.6, 0.25, CORRIDOR.z1 + 0.4, 14));
    g.add(cyl(0.19, 0.16, 0.5, M.dark2, -2.1, 0.25, CORRIDOR.z1 + 0.4, 14));
    /* 衣帽架 */
    var cr = new T.Group();
    cr.add(cyl(0.03, 0.03, 1.7, M.frame, 0, 0.85, 0, 10));
    for (var h = 0; h < 4; h++) {
      var a = h / 4 * Math.PI * 2;
      cr.add(box(0.04, 0.04, 0.32, M.frame, Math.cos(a) * 0.16, 1.6, Math.sin(a) * 0.16, -a));
      cr.add(box(0.22, 0.7, 0.1, h % 2 ? M.dark : M.chairLounge, Math.cos(a) * 0.3, 1.2, Math.sin(a) * 0.3, -a));
    }
    cr.position.set(1.6, 0, ROOM.d / 2 - 0.7);
    g.add(cr);
    /* 走廊绿植带 */
    buildHedge(g, -4.6, CORRIDOR.z0 + 0.45, 2.4, 0);
    buildHedge(g, 4.0, CORRIDOR.z1 - 0.45, 2.4, 0);
    /* 过道绿植 */
    buildFicus(g, -12.2, -1.0, 1.1, 31);
    buildFicus(g, 12.2, 1.2, 1.05, 37);
    buildSnake(g, -12.3, 4.2, 0.95, 41);
    buildSnake(g, 12.3, 4.6, 0.95, 43);
    buildFicus(g, 6.6, ROOM.d / 2 - 1.2, 1.15, 47);
    buildFicus(g, -6.6, -ROOM.d / 2 + 0.7, 1, 53);
    buildPothos(g, -0.6, 1.7, CORRIDOR.z0 + 0.2, 1, 59);
  }

  /* ── 场景装配 ── */
  function buildScene() {
    var scene = new T.Scene();
    scene.background = new T.Color('#0A0C10');
    scene.fog = new T.Fog('#0A0C10', 38, 78);

    buildMaterials();
    buildRoom(scene);
    var g = new T.Group();
    buildZones(g);
    buildCommon(g);

    var desks = deskList();
    var variants = { d1: 1, d2: 3 };
    desks.forEach(function (d, i) {
      var zone = zoneOf(d.id);
      var built = buildDesk(d, zone, i);
      var info = deskInfo(d, zone);
      if (info.on) {
        var person = buildPerson(info.tone, d.note && d.note.indexOf('进行中') >= 0, variants[d.id] || (i % 4));
        built.group.add(person);
        built.group.userData.person = person;
        var pool = new T.Mesh(new T.PlaneGeometry(3.4, 2.8), new T.MeshBasicMaterial({
          map: makePoolTexture(), color: new T.Color(info.tone), transparent: true,
          opacity: 0.22, blending: T.AdditiveBlending, depthWrite: false
        }));
        pool.rotation.x = -Math.PI / 2;
        pool.position.set(0, 0.012, 0.1);
        built.group.add(pool);
      } else {
        var pts = [];
        var hw = 1.02, hd = 0.66, y = 0.02;
        var corners = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd], [-hw, -hd]];
        for (var k = 0; k < corners.length - 1; k++) {
          pts.push(new T.Vector3(corners[k][0], y, corners[k][1]));
          pts.push(new T.Vector3(corners[k + 1][0], y, corners[k + 1][1]));
        }
        var line = new T.LineSegments(new T.BufferGeometry().setFromPoints(pts), new T.LineDashedMaterial({
          color: new T.Color('#6B7280'), dashSize: 0.16, gapSize: 0.12, transparent: true, opacity: 0.8
        }));
        line.computeLineDistances();
        built.group.add(line);
      }
      var label = makeLabel();
      paintLabel(label, info);
      label.sprite.position.set(0, info.on ? 1.74 : 1.88, 0.16);
      built.group.add(label.sprite);

      var ring = new T.Mesh(new T.RingGeometry(1.08, 1.26, 48), new T.MeshBasicMaterial({
        color: new T.Color(info.tone), transparent: true, opacity: 0.9, side: T.DoubleSide, depthWrite: false
      }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(0, 0.028, 0.1);
      ring.visible = false;
      built.group.add(ring);

      var hover = new T.Mesh(new T.RingGeometry(1.08, 1.17, 48), new T.MeshBasicMaterial({
        color: new T.Color('#FFFFFF'), transparent: true, opacity: 0.32, side: T.DoubleSide, depthWrite: false
      }));
      hover.rotation.x = -Math.PI / 2;
      hover.position.set(0, 0.02, 0.1);
      hover.visible = false;
      built.group.add(hover);

      var badge = makeBadge();
      badge.sprite.visible = false;
      badge.sprite.position.set(0.68, 1.48, 0.12);
      built.group.add(badge.sprite);

      g.add(built.group);
      var pos = DESK_POS[d.id] || [0, 0];
      buildPendant(g, pos[0], pos[1] - 0.2);

      built.group.traverse(function (o) { if (o.isMesh) { o.userData.deskId = d.id; state.pickables.push(o); } });

      state.desks[d.id] = {
        id: d.id, data: d, group: built.group, led: built.led,
        label: label, badge: badge, ring: ring, hover: hover, info: info, zone: zone
      };
    });
    /* 老板：一个在办公室里走动的角色 */
    var boss = buildBoss();
    var blabel = new T.Sprite(new T.SpriteMaterial({ map: bossLabelTexture(), transparent: true, depthTest: false, depthWrite: false }));
    blabel.scale.set(0.92, 0.34, 1);
    blabel.position.set(0, 2.06, 0);
    blabel.renderOrder = 21;
    boss.add(blabel);
    /* 跟拍补光：只有跟拍时点亮，老板在暗处也看得清 */
    var blight = new T.PointLight(0xFFE2BC, 0, 9, 2);
    blight.position.set(0, 2.55, 0);
    boss.add(blight);
    g.add(boss);
    state.boss = {
      group: boss,
      hips: boss.userData.hips, legs: boss.userData.legs,
      arms: boss.userData.arms, head: boss.userData.head,
      pos: { x: BOSS_PATH[0].x, z: BOSS_PATH[0].z },
      yaw: Math.PI, lastYaw: Math.PI, walked: 0, idx: 0, pause: 0.6, moving: 1, faceYaw: null,
      label: blabel, light: blight
    };

    scene.add(g);

    /* 光：西侧窗光为主光，吊顶灯盘提供顶部亮度 */
    scene.add(new T.AmbientLight(0xA7B9D0, 1.3));
    scene.add(new T.HemisphereLight(0x8496B8, 0x22252B, 1.15));
    var key = new T.DirectionalLight(0xEAF2FF, 1.5);
    key.position.set(-18, 13, 5);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -17; key.shadow.camera.right = 17;
    key.shadow.camera.top = 14; key.shadow.camera.bottom = -14;
    key.shadow.camera.near = 1; key.shadow.camera.far = 55;
    key.shadow.bias = -0.0016;
    key.shadow.normalBias = 0.02;
    scene.add(key);
    var fill = new T.DirectionalLight(0xA8BEDC, 0.55);
    fill.position.set(12, 9, 14);
    scene.add(fill);
    var warm = new T.DirectionalLight(0xFFCF9A, 0.3);
    warm.position.set(4, 7, -12);
    scene.add(warm);
    return scene;
  }
  function buildPendant(g, x, z) {
    var p = new T.Group();
    p.add(cyl(0.008, 0.008, 0.7, M.dark2, 0, 0.35, 0, 6));
    p.add(cyl(0.05, 0.17, 0.17, M.lampShade, 0, -0.07, 0, 20));
    p.add(sph(0.05, M.bulb, 0, -0.13, 0, 12));
    p.position.set(x, 2.75, z);
    g.add(p);
    var light = new T.PointLight(0xFFE0B4, 13, 7.5, 2);
    light.position.set(x, 2.4, z);
    g.add(light);
  }

  /* ── 软光池 / 标签 / 角标 ── */
  var poolTex = null;
  function makePoolTexture() {
    if (poolTex) return poolTex;
    var c = cv(256, 256), g = c.getContext('2d');
    var grad = g.createRadialGradient(128, 128, 8, 128, 128, 126);
    grad.addColorStop(0, 'rgba(255,255,255,0.95)');
    grad.addColorStop(0.45, 'rgba(255,255,255,0.30)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
    poolTex = tex(c);
    return poolTex;
  }
  function measure(text, font) {
    var c = document.createElement('canvas').getContext('2d');
    c.font = font;
    return c.measureText(text).width;
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function makeLabel() {
    var canvas = cv(8, 8);
    var t = new T.CanvasTexture(canvas);
    t.colorSpace = T.SRGBColorSpace;
    t.minFilter = T.LinearFilter;
    var sprite = new T.Sprite(new T.SpriteMaterial({ map: t, transparent: true, depthTest: false, depthWrite: false }));
    sprite.renderOrder = 20;
    return { canvas: canvas, tex: t, sprite: sprite };
  }
  function paintLabel(label, info) {
    var canvas = label.canvas, ctx = canvas.getContext('2d');
    var titleFont = '600 30px ' + FONT, subFont = '400 22px ' + FONT;
    var dotW = info.on ? 26 : 0;
    var tw = measure(info.title, titleFont);
    var sw = info.sub ? measure(info.sub, subFont) : 0;
    var padX = 18, padY = 14, lineH = 36;
    var w = Math.ceil(padX * 2 + dotW + Math.max(tw, sw));
    var h = Math.ceil(padY * 2 + (info.sub ? lineH + 34 : 0));
    canvas.width = w; canvas.height = h;
    ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = info.on ? 'rgba(12,15,20,0.86)' : 'rgba(12,15,20,0.72)';
    roundRect(ctx, 1, 1, w - 2, h - 2, 12);
    ctx.fill();
    ctx.lineWidth = info.on ? 3 : 2;
    ctx.strokeStyle = info.on ? info.tone : 'rgba(122,131,148,0.85)';
    if (info.on) ctx.stroke();
    else { ctx.setLineDash([9, 7]); ctx.stroke(); ctx.setLineDash([]); }
    var tx = padX;
    if (info.on) {
      ctx.beginPath();
      ctx.arc(padX + 6, h / 2 - 4, 7, 0, Math.PI * 2);
      ctx.fillStyle = INK.jade; ctx.fill();
      tx += dotW;
    }
    ctx.font = titleFont;
    ctx.fillStyle = info.on ? INK.name : INK.dim;
    ctx.textBaseline = 'top';
    ctx.fillText(info.title, tx, info.sub ? padY : (h - 30) / 2);
    if (info.sub) {
      ctx.font = subFont;
      ctx.fillStyle = info.on ? INK.sub : 'rgba(124,133,148,0.9)';
      ctx.fillText(info.sub, tx, padY + lineH);
    }
    label.tex.needsUpdate = true;
    var k = 1 / 168;
    label.sprite.scale.set(w * k, h * k, 1);
  }
  function makeBadge() {
    var canvas = cv(56, 56);
    var t = new T.CanvasTexture(canvas);
    t.colorSpace = T.SRGBColorSpace;
    var sprite = new T.Sprite(new T.SpriteMaterial({ map: t, transparent: true, depthTest: false, depthWrite: false }));
    sprite.renderOrder = 22;
    return { canvas: canvas, tex: t, sprite: sprite };
  }
  function paintBadge(badge, n) {
    var s = 56, canvas = badge.canvas;
    var ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, s, s);
    ctx.beginPath();
    ctx.arc(s / 2, s / 2, s / 2 - 4, 0, Math.PI * 2);
    ctx.fillStyle = '#C8402B'; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = '700 30px ' + FONT;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(String(n), s / 2, s / 2 + 1);
    badge.tex.needsUpdate = true;
    badge.sprite.scale.set(0.5, 0.5, 1);
  }

  /* ── 轨道控制 ── */
  function Orbit(camera, dom) {
    this.cam = camera;
    this.dom = dom;
    this.target = new T.Vector3(0, 1.0, 0);
    this.gTarget = this.target.clone();
    this.theta = 0.55; this.phi = 0.92; this.radius = 34;
    this.gTheta = this.theta; this.gPhi = this.phi; this.gRadius = this.radius;
    this.minPhi = 0.06; this.maxPhi = 1.46;
    this.minR = 2.6; this.maxR = 58;
    this.drag = false; this.moved = 0; this.pan = false;
    this._px = 0; this._py = 0;
    this._bind();
  }
  Orbit.prototype._bind = function () {
    var self = this, d = this.dom;
    d.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 && e.button !== 2) return;
      self.drag = true; self.moved = 0;
      self.pan = (e.button === 2) || e.shiftKey;
      self._px = e.clientX; self._py = e.clientY;
      try { d.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    });
    d.addEventListener('pointermove', function (e) {
      if (!self.drag) return;
      var dx = e.clientX - self._px, dy = e.clientY - self._py;
      self._px = e.clientX; self._py = e.clientY;
      self.moved += Math.abs(dx) + Math.abs(dy);
      if (self.pan) {
        var right = new T.Vector3().setFromMatrixColumn(self.cam.matrix, 0);
        var up = new T.Vector3().setFromMatrixColumn(self.cam.matrix, 1);
        var k = self.radius * 0.0016;
        self.gTarget.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
        self.gTarget.x = Math.max(-12, Math.min(12, self.gTarget.x));
        self.gTarget.z = Math.max(-8, Math.min(8, self.gTarget.z));
        self.gTarget.y = Math.max(0, Math.min(2.6, self.gTarget.y));
      } else {
        self.gTheta -= dx * 0.005;
        self.gPhi = Math.max(self.minPhi, Math.min(self.maxPhi, self.gPhi - dy * 0.005));
      }
    });
    function up(e) {
      if (!self.drag) return;
      self.drag = false; self.pan = false;
      try { self.dom.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    }
    d.addEventListener('pointerup', up);
    d.addEventListener('pointercancel', up);
    d.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    d.addEventListener('wheel', function (e) {
      e.preventDefault();
      self.gRadius = Math.max(self.minR, Math.min(self.maxR, self.gRadius * (1 + e.deltaY * 0.0012)));
    }, { passive: false });
  };
  /* 相机收敛系数必须按时间算：固定每帧系数在低帧率下会让镜头追不上目标。
     传了 dt 就用 1-e^(-dt*k)（任意帧率同一条时间曲线），没传就退回旧的按帧系数。 */
  Orbit.prototype.update = function (dt) {
    var k = 0.14;
    if (dt && dt > 0) k = 1 - Math.exp(-dt * 9);
    this.theta += (this.gTheta - this.theta) * k;
    this.phi += (this.gPhi - this.phi) * k;
    this.radius += (this.gRadius - this.radius) * k;
    this.target.lerp(this.gTarget, k);
    var sp = Math.sin(this.phi), cp = Math.cos(this.phi);
    this.cam.position.set(
      this.target.x + this.radius * sp * Math.sin(this.theta),
      this.target.y + this.radius * cp,
      this.target.z + this.radius * sp * Math.cos(this.theta)
    );
    this.cam.lookAt(this.target);
  };
  Orbit.prototype.goTo = function (theta, phi, radius, tx, ty, tz) {
    this.gTheta = theta; this.gPhi = phi; this.gRadius = radius;
    this.gTarget.set(tx, ty, tz);
  };

  var CAM = {
    iso: { theta: 0.55, phi: 0.92, radius: 34, t: [0, 1.0, -0.4] },
    top: { theta: 0.0, phi: 0.07, radius: 33, t: [0, 0, 0] },
    eye: { theta: 0.0, phi: 1.522, radius: 9.6, t: [0, 1.35, -2.2] }
  };
  function setPreset(name) {
    if (name === 'boss') { startFollow(); return; }
    if (name === 'pov') { startPov(); return; }
    stopFollow();
    if (!state.ctl) return;
    var p = CAM[name] || CAM.iso;
    state.ctl.goTo(p.theta, p.phi, p.radius, p.t[0], p.t[1], p.t[2]);
  }

  /* ── 拾取 ── */
  var ray = new T.Raycaster();
  var ptr = new T.Vector2();
  function pickAt(clientX, clientY) {
    if (!state.container) return null;
    var r = state.container.getBoundingClientRect();
    ptr.x = ((clientX - r.left) / r.width) * 2 - 1;
    ptr.y = -((clientY - r.top) / r.height) * 2 + 1;
    ray.setFromCamera(ptr, state.camera);
    var hits = ray.intersectObjects(state.pickables, false);
    if (!hits.length) return null;
    return hits[0].object.userData.deskId || null;
  }

  /* ── 提示条 ── */
  function tipEl() { return state.container && state.container.querySelector('.o3d-tip'); }
  function showTip(id, x, y) {
    var el = tipEl();
    if (!el) return;
    var e = state.desks[id];
    if (!e) return;
    var info = e.info;
    var body = info.on
      ? (info.note || '在岗') + (info.pending ? ' · 待你拍板 ' + info.pending + ' 项' : ' · 今天没有要你拍板的事')
      : (info.why || '这个工位还没有派驻员工。');
    var zone = e.zone ? e.zone.name : '';
    el.innerHTML = '<b>' + esc(info.title) + '</b><span>' + esc(zone + (zone && info.sub ? ' · ' : '') + info.sub) + '</span><p>' + esc(body) + '</p>';
    el.style.display = 'block';
    var r = state.container.getBoundingClientRect();
    var w = el.offsetWidth, h = el.offsetHeight;
    el.style.left = Math.max(8, Math.min(r.width - w - 8, x + 16)) + 'px';
    el.style.top = Math.max(8, Math.min(r.height - h - 8, y - h - 12)) + 'px';
  }
  function hideTip() { var el = tipEl(); if (el) el.style.display = 'none'; }

  function applySelection(id) {
    state.selected = id || null;
    Object.keys(state.desks).forEach(function (k) {
      state.desks[k].ring.visible = (k === state.selected);
    });
  }

  function refreshInfo() {
    var b = bridge();
    if (!b) return;
    Object.keys(state.desks).forEach(function (id) {
      var e = state.desks[id];
      var info = deskInfo(e.data, e.zone);
      e.info = info;
      paintLabel(e.label, info);
      if (info.pending > 0) {
        paintBadge(e.badge, info.pending);
        e.badge.sprite.visible = true;
      } else {
        e.badge.sprite.visible = false;
      }
      e.led.material.color.set(info.on ? INK.jade : '#4A5058');
      e.led.material.emissive.set(info.on ? INK.jade : '#000000');
      e.led.material.emissiveIntensity = info.on ? 2.4 : 0;
    });
  }

  /* ── 渲染循环 ── */
  function loop() {
    state.raf = requestAnimationFrame(loop);
    if (!state.container || !state.container.isConnected) return;
    var t = state.clock.getElapsedTime();
    var dt = Math.min(0.05, t - (state.lastT || t));
    state.lastT = t;
    updateBoss(dt, t);
    if (!state.pov) state.ctl.update(dt);
    updateFollowCam(dt);
    if (state.boss) state.boss.label.visible = !state.follow;
    updateWalls();
    Object.keys(state.desks).forEach(function (k) {
      var e = state.desks[k];
      var p = e.group.userData.person;
      if (p) {
        p.position.y = Math.sin(t * 1.5 + k.length) * 0.012;
        p.rotation.y = Math.sin(t * 0.5) * 0.07;
        if (p.userData.torso) p.userData.torso.scale.y = 1 + Math.sin(t * 1.9) * 0.014;
        if (p.userData.head) p.userData.head.rotation.y = Math.sin(t * 0.42 + k.length) * 0.28;
        if (p.userData.working && p.userData.arms) {
          p.userData.arms[0].rotation.x = Math.sin(t * 8.2) * 0.08;
          p.userData.arms[1].rotation.x = Math.sin(t * 8.2 + 1.7) * 0.08;
        } else if (p.userData.arms) {
          p.userData.arms[0].rotation.x = Math.sin(t * 1.1) * 0.03;
          p.userData.arms[1].rotation.x = Math.sin(t * 1.1 + 1.2) * 0.03;
        }
      }
      if (e.ring.visible) {
        var s = 1 + Math.sin(t * 2.4) * 0.03;
        e.ring.scale.set(s, s, 1);
        e.ring.material.opacity = 0.65 + Math.sin(t * 2.4) * 0.2;
      }
    });
    state.renderer.render(state.scene, state.camera);
  }

  function resize() {
    if (!state.container || !state.renderer) return;
    var w = state.container.clientWidth, h = state.container.clientHeight;
    if (!w || !h) return;
    state.renderer.setSize(w, h, false);
    state.camera.aspect = w / h;
    state.camera.updateProjectionMatrix();
  }

  function ensureRenderer() {
    if (state.renderer) return;
    var renderer = new T.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = T.PCFSoftShadowMap;
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.domElement.className = 'o3d-canvas';
    state.renderer = renderer;
    state.camera = new T.PerspectiveCamera(42, 1, 0.1, 200);
    state.scene = buildScene();
    state.ctl = new Orbit(state.camera, renderer.domElement);
    state.clock = new T.Clock();

    renderer.domElement.addEventListener('pointermove', function (e) {
      if (state.ctl.drag) { hideTip(); return; }
      var id = pickAt(e.clientX, e.clientY);
      if (id !== state.hoverId) {
        state.hoverId = id;
        Object.keys(state.desks).forEach(function (k) {
          state.desks[k].hover.visible = (k === id);
        });
        renderer.domElement.style.cursor = id ? 'pointer' : 'grab';
      }
      if (id) {
        var r = state.container.getBoundingClientRect();
        showTip(id, e.clientX - r.left, e.clientY - r.top);
      } else hideTip();
    });
    renderer.domElement.addEventListener('pointerleave', function () {
      state.hoverId = null;
      Object.keys(state.desks).forEach(function (k) { state.desks[k].hover.visible = false; });
      hideTip();
    });
    renderer.domElement.addEventListener('pointerup', function (e) {
      if (state.ctl.moved > 6) return;
      var id = pickAt(e.clientX, e.clientY);
      if (!id) return;
      var b = bridge();
      if (b) b.select(id);
    });
    renderer.domElement.addEventListener('dblclick', function (e) {
      var id = pickAt(e.clientX, e.clientY);
      if (!id) return;
      var d = state.desks[id] && state.desks[id].data;
      var b = bridge();
      if (d && d.emp && b) b.openConv(d.emp);
    });
  }

  function mount(container) {
    ensureRenderer();
    if (!container) return;
    state.container = container;
    if (state.renderer.domElement.parentNode !== container) {
      container.appendChild(state.renderer.domElement);
    }
    if (!container.querySelector('.o3d-tip')) {
      var tip = document.createElement('div');
      tip.className = 'o3d-tip';
      tip.style.display = 'none';
      container.appendChild(tip);
    }
    if (!container.querySelector('.o3d-legend')) {
      var lg = document.createElement('div');
      lg.className = 'o3d-legend';
      lg.innerHTML = '<span><i class="dot on"></i>在岗</span><span><i class="dot off"></i>未派驻</span>' +
        '<span><i class="dot pend"></i>待拍板</span><span class="hint">拖动转视角 · 滚轮缩放 · 双击进会话</span>';
      container.appendChild(lg);
    }
    if (state.ro) state.ro.disconnect();
    if (window.ResizeObserver) {
      state.ro = new ResizeObserver(function () { resize(); });
      state.ro.observe(container);
    }
    resize();
    refreshInfo();
    applySelection(bridge() ? bridge().selected() : null);
    if (!state.raf) loop();
  }
  function unmount() {
    hideTip();
    if (state.ro) { state.ro.disconnect(); state.ro = null; }
    if (state.renderer && state.renderer.domElement.parentNode) {
      state.renderer.domElement.parentNode.removeChild(state.renderer.domElement);
    }
    state.container = null;
    if (state.raf) { cancelAnimationFrame(state.raf); state.raf = 0; }
  }

  function deskScreenPos(id) {
    var e = state.desks[id];
    if (!e || !state.camera || !state.container) return null;
    var v = new T.Vector3(0, 0.9, 0);
    e.group.localToWorld(v);
    v.project(state.camera);
    var r = state.container.getBoundingClientRect();
    return {
      x: r.left + (v.x * 0.5 + 0.5) * r.width,
      y: r.top + (-v.y * 0.5 + 0.5) * r.height
    };
  }

  /* 镜头飞到某个工位 */
  function focusDesk(id) {
    var e = state.desks[id];
    if (!e || !state.ctl) return;
    var p = new T.Vector3();
    e.group.getWorldPosition(p);
    state.ctl.goTo(state.ctl.gTheta, 1.22, 3.4, p.x, 1.05, p.z + 0.2);
  }

  /* ── 老板：在办公室里走动的角色 ── */
  /* 老板的巡查动线：电梯厅 → 茶水间 → 主走廊 → 各部门工位 → 洽谈区 → 回电梯厅
     走的是真实过道和门洞，不穿墙不穿桌；
     face = 停下来时要转向的角度（0 = 朝南，正对工位；-PI/2 = 朝西） */
  var BOSS_PATH = [
    { x: 12.0, z: 6.9, dwell: 1.8, face: -Math.PI / 2 },   // 电梯厅：刚出来
    { x: 11.0, z: 4.2 },                                   // 茶水间过道
    { x: 11.0, z: 1.6, dwell: 2.2, face: -Math.PI / 2 },   // 茶水间：看咖啡机
    { x: 11.0, z: -1.7, dwell: 0.8 },                      // 进主走廊
    { x: 6.4, z: -1.7 },
    { x: 6.4, z: -2.9 },                                   // 质检部门洞
    { x: 6.4, z: -3.5 },
    { x: 4.8, z: -3.5 },                                   // 让开工位，从西侧绕
    { x: 4.8, z: -6.7 },
    { x: 6.5, z: -6.7, dwell: 2.4, face: 0 },              // 质检部工位正前方
    { x: 4.8, z: -6.7 },
    { x: 4.8, z: -3.5 },
    { x: 6.4, z: -3.5 },
    { x: 6.4, z: -2.9 },
    { x: 6.4, z: -1.7 },
    { x: -1.5, z: -1.7 },
    { x: -1.5, z: -2.9 },                                  // 营销部门洞
    { x: -1.5, z: -6.7 },                                  // 两张桌中间走
    { x: 0.4, z: -6.7, dwell: 1.8, face: 0 },              // 营销部空岗前
    { x: -3.4, z: -6.7, dwell: 2.4, face: 0 },              // 获客员工工位前
    { x: -1.5, z: -6.7 },
    { x: -1.5, z: -2.9 },
    { x: -1.5, z: -1.7 },
    { x: -9.5, z: -1.7 },
    { x: -9.5, z: -2.9 },                                  // 总办门洞
    { x: -9.5, z: -3.4 },
    { x: -11.2, z: -3.4 },                                 // 让开工位，从西侧绕
    { x: -11.2, z: -6.7 },
    { x: -9.8, z: -6.7, dwell: 2.6, face: Math.PI / 2 },   // 总办工位前（面东看秘书工位）
    { x: -11.2, z: -6.7 },
    { x: -11.2, z: -3.4 },
    { x: -9.5, z: -3.4 },
    { x: -9.5, z: -2.9 },
    { x: -9.5, z: -1.7 },
    { x: -8.85, z: -1.7 },
    { x: -8.85, z: -0.5 },                                 // 开发部门洞
    { x: -8.85, z: 1.4, dwell: 2.4, face: 0 },              // 开发部工位前
    { x: -8.85, z: -0.5 },
    { x: -8.85, z: -1.7 },
    { x: -1.5, z: -1.7 },
    { x: -1.5, z: -0.5 },                                  // 预留工位门洞
    { x: -1.5, z: 1.4, dwell: 2.0, face: 0 },              // 预留工位前
    { x: -1.5, z: -0.5 },
    { x: -1.5, z: -1.7 },
    { x: 4.6, z: -1.7 },
    { x: 4.6, z: -0.5 },                                   // 洽谈区门洞
    { x: 4.6, z: 0.8 },
    { x: 5.7, z: 0.8, dwell: 2.0, face: Math.PI },         // 看洽谈区电视墙
    { x: 4.6, z: 0.8 },
    { x: 4.6, z: -0.5 },
    { x: 4.6, z: -1.7 },
    { x: 10.4, z: -1.7 },
    { x: 11.0, z: 4.2 },
    { x: 11.6, z: 6.9, dwell: 2.0, face: Math.PI / 2 }     // 回电梯厅
  ];
  /* 老板不能穿过去的物件：桌（含抽屉柜）和椅子。
     动线已经绕开了它们，这里再兜一层底，保证任何情况下都不穿模。 */
  var KEEPOUT = (function () {
    var arr = [];
    Object.keys(DESK_POS).forEach(function (id) {
      var p = DESK_POS[id];
      arr.push({ x0: p[0] - 0.95, x1: p[0] + 0.95, z0: p[1] - 0.55, z1: p[1] + 0.55 });  // 桌
      arr.push({ cx: p[0], cz: p[1] + SEAT_Z, r: 0.55 });                              // 椅子
    });
    return arr;
  })();
  function buildBoss() {
    var g = new T.Group();
    var suit = std('#2F3642', { rough: 0.78 });
    var shirt = std('#E9ECF1', { rough: 0.85 });
    var tie = std('#C8402B', { rough: 0.6 });
    var pants = std('#232830', { rough: 0.9 });
    var skin = M.skin;
    var shoe = std('#15181D', { rough: 0.5 });

    var hips = new T.Group();
    hips.position.y = 0.92;
    g.add(hips);
    /* 西装上衣 */
    var torso = new T.Mesh(new T.CylinderGeometry(0.205, 0.185, 0.58, 16), suit);
    torso.position.set(0, 0.29, 0);
    torso.castShadow = true;
    hips.add(torso);
    var shoulders = sph(0.225, suit, 0, 0.53, 0, 14);
    shoulders.scale.set(1.18, 0.55, 0.86);
    hips.add(shoulders);
    /* 衬衫 V 领 + 领带 */
    var placket = box(0.1, 0.4, 0.02, shirt, 0, 0.42, 0.115);
    hips.add(placket);
    var tieMesh = box(0.055, 0.3, 0.015, tie, 0, 0.4, 0.125);
    hips.add(tieMesh);
    hips.add(box(0.11, 0.06, 0.02, shirt, 0, 0.6, 0.1));
    /* 脖子 + 头 */
    hips.add(cyl(0.062, 0.072, 0.1, skin, 0, 0.6, 0, 12));
    var head = sph(0.113, skin, 0, 0.71, 0, 20);
    head.scale.set(1, 1.08, 1.02);
    head.castShadow = true;
    hips.add(head);
    var hair = sph(0.122, M.hair, 0, 0.745, 0.012);
    hair.scale.set(1.06, 0.9, 1.08);
    hips.add(hair);
    var backHair = box(0.2, 0.12, 0.12, M.hair, 0, 0.72, -0.075);
    hips.add(backHair);
    /* 耳朵 + 衬衫领口 */
    hips.add(sph(0.028, skin, -0.108, 0.7, 0.0, 10));
    hips.add(sph(0.028, skin, 0.108, 0.7, 0.0, 10));
    var collar = new T.Mesh(new T.TorusGeometry(0.115, 0.022, 6, 16), shirt);
    collar.position.set(0, 0.575, 0.0);
    collar.rotation.x = Math.PI / 2;
    hips.add(collar);
    /* 西装后背：中缝 + 分割线，远看不像一块方砖 */
    hips.add(box(0.012, 0.5, 0.012, std('#262C36', { rough: 0.8 }), 0, 0.3, -0.19));
    hips.add(box(0.42, 0.012, 0.012, std('#262C36', { rough: 0.8 }), 0, 0.36, -0.19));
    /* 眼镜 */
    [-0.045, 0.045].forEach(function (ex) {
      var ring = new T.Mesh(new T.TorusGeometry(0.035, 0.006, 5, 14), M.black);
      ring.position.set(ex, 0.73, 0.108);
      hips.add(ring);
    });
    hips.add(box(0.05, 0.006, 0.006, M.black, 0, 0.73, 0.112));
    /* 腿 */
    var legs = [];
    [-0.11, 0.11].forEach(function (lx) {
      var hip = new T.Group();
      hip.position.set(lx, 0.02, 0);
      var thigh = box(0.155, 0.44, 0.165, pants, 0, -0.22, 0);
      thigh.castShadow = true;
      hip.add(thigh);
      var knee = new T.Group();
      knee.position.set(0, -0.44, 0);
      var shin = box(0.13, 0.42, 0.14, pants, 0, -0.21, 0);
      shin.castShadow = true;
      knee.add(shin);
      knee.add(slab(0.145, 0.28, 0.075, 0.03, shoe, 0, -0.45, 0.05));
      hip.add(knee);
      hips.add(hip);
      legs.push({ hip: hip, knee: knee });
    });
    /* 手臂（左手夹着平板） */
    var arms = [];
    [-0.245, 0.245].forEach(function (ax) {
      var sh = new T.Group();
      sh.position.set(ax, 0.5, 0);
      var upper = box(0.11, 0.32, 0.12, suit, 0, -0.16, 0);
      upper.castShadow = true;
      sh.add(upper);
      var el = new T.Group();
      el.position.set(0, -0.32, 0);
      var fore = box(0.1, 0.3, 0.11, suit, 0, -0.15, 0);
      el.add(fore);
      var cuff = box(0.105, 0.04, 0.115, shirt, 0, -0.29, 0);
      el.add(cuff);
      var hand = sph(0.055, skin, 0, -0.33, 0, 12);
      hand.scale.set(1, 0.75, 1.1);
      el.add(hand);
      sh.add(el);
      hips.add(sh);
      arms.push({ sh: sh, el: el });
    });
    /* 手里那块平板 */
    var pad = slab(0.19, 0.26, 0.012, 0.012, M.dark2, 0, -0.44, 0.11);
    pad.rotation.x = 1.2;
    arms[1].el.add(pad);
    var padScreen = new T.Mesh(new T.PlaneGeometry(0.16, 0.22), new T.MeshBasicMaterial({ map: screenTexture('data') }));
    padScreen.position.set(0, -0.44, 0.12);
    padScreen.rotation.x = 1.2;
    arms[1].el.add(padScreen);

    g.userData = { hips: hips, legs: legs, arms: arms, head: head };
    return g;
  }
  /* 老板铭牌 */
  function bossLabelTexture() {
    var w = 256, h = 96, c = cv(w, h), g = c.getContext('2d');
    g.fillStyle = 'rgba(16,19,24,0.88)';
    roundRect(g, 2, 2, w - 4, h - 4, 10);
    g.fill();
    g.lineWidth = 3; g.strokeStyle = '#F0C46A';
    roundRect(g, 2, 2, w - 4, h - 4, 10);
    g.stroke();
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '700 34px ' + FONT;
    g.fillStyle = '#F0C46A';
    g.fillText('老板', w / 2, h / 2 - 2);
    g.font = '500 16px ' + FONT;
    g.fillStyle = 'rgba(216,222,232,0.6)';
    g.fillText('OWNER', w / 2, h / 2 + 26);
    return tex(c);
  }
  function updateBoss(dt, t) {
    var b = state.boss;
    if (!b) return;
    var wp = BOSS_PATH[b.idx];
    if (b.pause > 0) {
      b.pause -= dt;
      b.moving = 0;
      /* 停顿时慢慢转到指定朝向 */
      if (b.faceYaw != null) {
        var fd = b.faceYaw - b.yaw;
        while (fd > Math.PI) fd -= Math.PI * 2;
        while (fd < -Math.PI) fd += Math.PI * 2;
        b.yaw += fd * Math.min(1, dt * 3.2);
      }
    } else {
      var dx = wp.x - b.pos.x, dz = wp.z - b.pos.z;
      var d = Math.sqrt(dx * dx + dz * dz);
      if (d < 0.28) {
        var prev = BOSS_PATH[(b.idx - 1 + BOSS_PATH.length) % BOSS_PATH.length];
        b.idx = (b.idx + 1) % BOSS_PATH.length;
        b.pause = prev.dwell || 0;
        b.faceYaw = (prev.face != null) ? prev.face : null;
        b.moving = 0;
      } else {
        var step = Math.min(d, BOSS_SPEED * dt);
        b.pos.x += dx / d * step;
        b.pos.z += dz / d * step;
        b.walked += step;
        var targetYaw = Math.atan2(dx, dz);
        var diff = targetYaw - b.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        b.yaw += diff * Math.min(1, dt * 5);
        b.faceYaw = null;
        b.moving = 1;
      }
    }
    /* 不穿模：进了桌/椅的范围就沿最短方向推出来 */
    for (var ki = 0; ki < KEEPOUT.length; ki++) {
      var k = KEEPOUT[ki];
      if (k.r != null) {
        var kdx = b.pos.x - k.cx, kdz = b.pos.z - k.cz;
        var kd = Math.sqrt(kdx * kdx + kdz * kdz);
        if (kd < k.r) {
          var kux = kd > 0.001 ? kdx / kd : 1, kuz = kd > 0.001 ? kdz / kd : 0;
          b.pos.x = k.cx + kux * k.r;
          b.pos.z = k.cz + kuz * k.r;
        }
      } else if (b.pos.x > k.x0 && b.pos.x < k.x1 && b.pos.z > k.z0 && b.pos.z < k.z1) {
        var dLeft = b.pos.x - k.x0, dRight = k.x1 - b.pos.x, dUp = b.pos.z - k.z0, dDown = k.z1 - b.pos.z;
        var dMin = Math.min(dLeft, dRight, dUp, dDown);
        if (dMin === dLeft) b.pos.x = k.x0;
        else if (dMin === dRight) b.pos.x = k.x1;
        else if (dMin === dUp) b.pos.z = k.z0;
        else b.pos.z = k.z1;
      }
    }
    b.group.position.set(b.pos.x, 0, b.pos.z);
    b.group.rotation.y = b.yaw;
    /* 走路动作：腿摆 + 手臂反摆 + 身体起伏 */
    var u = b.hips;
    var ph = b.walked * 2.7;
    var sw = b.moving ? Math.sin(ph) : 0;
    b.legs[0].hip.rotation.x = sw * 0.55;
    b.legs[1].hip.rotation.x = -sw * 0.55;
    b.legs[0].knee.rotation.x = Math.max(0, -sw) * 0.95;
    b.legs[1].knee.rotation.x = Math.max(0, sw) * 0.95;
    b.arms[0].sh.rotation.x = -sw * 0.42;
    b.arms[1].sh.rotation.x = sw * 0.42 - 0.25;
    b.arms[0].el.rotation.x = -0.2 - Math.max(0, sw) * 0.35;
    b.arms[1].el.rotation.x = -0.55 - Math.max(0, -sw) * 0.2;
    u.position.y = 0.92 + Math.abs(Math.sin(ph)) * 0.035;
    b.head.rotation.y = Math.sin(t * 0.5) * 0.18;
    b.head.rotation.x = Math.sin(t * 0.31) * 0.05;
  }
  var BOSS_SPEED = 1.35;

  /* ── 老板机位：第三人称跟拍 + 第一人称 ── */
  function startFollow() {
    var b = state.boss;
    if (!b || !state.ctl) return;
    state.pov = null;
    state.follow = b;
    b.group.visible = true;
    b.light.intensity = 2.8;
    /* 镜头落在老板身后，phi 压低一点看人 */
    state.ctl.gTheta = b.yaw + Math.PI;
    state.ctl.gPhi = 1.30;
    state.ctl.gRadius = 4.2;
    state.ctl.gTarget.set(b.pos.x, 1.25, b.pos.z);
    state.ctl.theta = b.yaw + Math.PI;
    state.ctl.phi = 1.30;
    state.ctl.radius = 4.2;
  }
  function startPov() {
    var b = state.boss;
    if (!b) return;
    state.follow = null;
    state.pov = { yaw: 0, pitch: 0, dt: null, dp: null };
    b.group.visible = false;      // 第一人称：看不见自己
  }
  function stopFollow() {
    if (state.boss) {
      state.boss.group.visible = true;
      state.boss.light.intensity = 0;
      state.boss.label.visible = true;
    }
    state.follow = null;
    state.pov = null;
  }
  function updateFollowCam(dt) {
    var b = state.follow;
    if (b && state.ctl) {
      var d = b.yaw - (b.lastYaw || b.yaw);
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      b.lastYaw = b.yaw;
      state.ctl.gTheta += d;              // 老板转身，镜头跟着转
      /* 跟拍必须按时间收敛，不能按帧：低帧率下每帧固定系数会让镜头被老板甩开。
         1 - e^(-dt*k) 在任意帧率下都是同一条时间曲线。 */
      var kf = 1 - Math.exp(-Math.max(0.001, dt) * 9);
      state.ctl.gTarget.lerp(new T.Vector3(b.pos.x, 1.2, b.pos.z), kf);
    }
    /* 第一人称：镜头挂在老板头上，拖动可以转头 */
    var pv = state.pov;
    if (pv) {
      var boss = state.boss;
      var ctl = state.ctl;
      if (ctl) {
        if (ctl.drag) {
          if (pv.dt == null) { pv.dt = ctl.gTheta; pv.dp = ctl.gPhi; }
          else {
            pv.yaw += ctl.gTheta - pv.dt;
            pv.pitch += (ctl.gPhi - pv.dp) * 0.85;
            pv.dt = ctl.gTheta; pv.dp = ctl.gPhi;
          }
          pv.pitch = Math.max(-0.45, Math.min(0.45, pv.pitch));
        } else { pv.dt = null; pv.dp = null; }
      }
      if (boss) {
        var head = new T.Vector3();
        boss.head.getWorldPosition(head);
        var yaw = boss.yaw + pv.yaw;
        var cp = Math.cos(pv.pitch);
        var dir = new T.Vector3(Math.sin(yaw) * cp, Math.sin(pv.pitch), Math.cos(yaw) * cp);
        state.camera.position.copy(head).addScaledVector(dir, 0.18);
        state.camera.lookAt(state.camera.position.clone().add(dir));
      }
    }
  }
  /* 老板此刻在哪个区（给侧栏用） */
  function bossWhere() {
    var b = state.boss;
    if (!b) return '';
    var x = b.pos.x, z = b.pos.z, i;
    if (z > LOBBY_Z) return '门厅';
    for (i = 0; i < ZONES.length; i++) {
      var zn = ZONES[i];
      if (Math.abs(x - zn.x) <= zn.w / 2 && Math.abs(z - zn.z) <= zn.d / 2) return zn.name;
    }
    if (z > CORRIDOR.z0 && z < CORRIDOR.z1) return '主走廊';
    return '过道';
  }

  window.Office3D = {
    mount: mount,
    unmount: unmount,
    refresh: refreshInfo,
    preset: setPreset,
    select: applySelection,
    deskScreenPos: deskScreenPos,
    focusDesk: focusDesk,
    bossCam: startFollow,
    povCam: startPov,
    stopCam: stopFollow,
    bossPos: function () {
      var b = state.boss;
      return b ? { x: b.pos.x, z: b.pos.z, yaw: b.yaw } : null;
    },
    bossWhere: bossWhere,
    bossClip: function () {
      var b = state.boss;
      if (!b) return 0;
      var n = 0;
      for (var i = 0; i < KEEPOUT.length; i++) {
        var k = KEEPOUT[i];
        if (k.r != null) {
          if (Math.sqrt((b.pos.x - k.cx) * (b.pos.x - k.cx) + (b.pos.z - k.cz) * (b.pos.z - k.cz)) < k.r - 0.02) n++;
        } else if (b.pos.x > k.x0 && b.pos.x < k.x1 && b.pos.z > k.z0 && b.pos.z < k.z1) n++;
      }
      return n;
    },
    bossPose: function () {
      var b = state.boss;
      if (!b) return null;
      return {
        leg0: b.legs[0].hip.rotation.x, leg1: b.legs[1].hip.rotation.x,
        knee0: b.legs[0].knee.rotation.x, arm0: b.arms[0].sh.rotation.x,
        arm1: b.arms[1].sh.rotation.x, head: b.head.rotation.y,
        walked: b.walked, moving: b.moving, yaw: b.yaw
      };
    },
    camPos: function () {
      var c = state.camera;
      return c ? { x: c.position.x, y: c.position.y, z: c.position.z } : null;
    },
    /* 老板在屏幕上的位置（0–1 归一化，越界就是不在画面里）。
       跟拍视角要能客观验证「人在不在画面里」，不能只靠截图看。 */
    bossScreen: function () {
      var b = state.boss;
      if (!b || !state.camera || !state.container) return null;
      var v = new T.Vector3(b.pos.x, 1.2, b.pos.z);
      v.project(state.camera);
      return {
        x: (v.x + 1) / 2, y: (1 - v.y) / 2, z: v.z,
        inView: Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 && v.z < 1
      };
    },
    zones: ZONES,
    /* 物理工位清单：桌椅是装修出来的，跟数据里有没有人无关。
       页面标题和侧栏清单读这里，避免「3D 里有 6 张桌子、标题写 0 个工位」。 */
    deskSlots: function () {
      return Object.keys(DESK_POS).map(function (id) {
        var z = zoneOf(id);
        return {
          id: id,
          zone: z ? z.id : null,
          zoneName: z ? z.name : '',
          tone: z ? z.tone : ''
        };
      });
    }
  };
})();

